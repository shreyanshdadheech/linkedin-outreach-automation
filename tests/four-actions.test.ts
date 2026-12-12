// Connect and Message are separate choices.
//
// They used to be one flag on the reasoning that "which one a prospect gets is decided by whether
// you are already connected". True — but it is not the same DECISION. "Invite strangers, leave my
// existing connections alone" and "message the people I already know, send no new invites" are both
// things a campaign should be able to say, and one flag could say neither.
//
// Also pinned here: campaigns saved BEFORE the split still run. Their single `messaging: true`
// expands to both, so nothing silently changes behaviour on an existing campaign.

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../src/main/humanize.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/humanize.js')>()
  return { ...actual, sleep: () => Promise.resolve(), nextActionDelayMs: () => 0, shouldDoNoiseAction: () => false }
})

import { Store } from '../src/main/store.js'
import { Governor } from '../src/main/governor.js'
import { DryRunDriver } from '../src/main/driver/dryrun.js'
import { CampaignRunner } from '../src/main/runner.js'
import { resolveActions, campaignActionsOf } from '../src/shared/types.js'
import type { AiCli, Draft } from '../src/main/claude/cli.js'
import type { Campaign, CampaignActions, Prospect, ProspectState } from '../src/shared/types.js'

const WED_11AM = new Date('2025-06-04T11:00:00+05:30').getTime()

let dir: string
let store: Store
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'actions-'))
  store = new Store(dir, () => WED_11AM)
})
afterEach(() => {
  store.flushNow()
  rmSync(dir, { recursive: true, force: true })
})

describe('resolveActions', () => {
  it('expands a legacy `messaging` flag to BOTH connect and message', () => {
    expect(resolveActions({ messaging: true, likes: false, comments: false })).toEqual({
      connect: true,
      message: true,
      likes: false,
      comments: false,
      messaging: true
    })
    expect(resolveActions({ messaging: false, likes: true, comments: false })).toEqual({
      connect: false,
      message: false,
      likes: true,
      comments: false,
      messaging: false
    })
  })

  it('keeps the new flags when they are present, ignoring any legacy one', () => {
    expect(resolveActions({ connect: true, message: false, likes: false, comments: false, messaging: true })).toEqual({
      connect: true,
      message: false,
      likes: false,
      comments: false,
      messaging: true
    })
  })

  it('derives `messaging` as "writes to anyone at all"', () => {
    expect(resolveActions({ connect: true, message: false, likes: false, comments: false }).messaging).toBe(true)
    expect(resolveActions({ connect: false, message: true, likes: false, comments: false }).messaging).toBe(true)
    expect(resolveActions({ connect: false, message: false, likes: true, comments: true }).messaging).toBe(false)
  })

  it('defaults a campaign with no actions at all to outreach, as it always did', () => {
    expect(campaignActionsOf({})).toEqual({ connect: true, message: true, likes: false, comments: false, messaging: true })
  })
})

// --- the runner honours each flag independently ----------------------------------

function makeCampaign(actions: CampaignActions): Campaign {
  return store.createCampaign({
    status: 'draft',
    haltReason: null,
    config: {
      name: 'Split actions',
      type: 'transcript',
      goal: 'Book a follow-up call.',
      toneBrief: 'Warm and brief.',
      styleGuide: null,
      genericTemplate: '',
      dryRun: true,
      withdrawStaleInvites: false,
      withdrawOlderThanDays: 30,
      actions
    }
  })
}

function seed(campaignId: string): void {
  const people: Array<{ slug: string; state: ProspectState }> = [
    { slug: 'stranger', state: 'not-connected' },
    { slug: 'friend', state: 'connected-no-thread' }
  ]
  store.addProspects(
    people.map((p) => ({
      campaignId,
      name: `Prospect ${p.slug}`,
      title: 'Head of Support',
      company: 'Acme',
      linkedinUrl: `https://www.linkedin.com/in/${p.slug}/`,
      transcript: 'We spoke about scaling their support team to 40 people.',
      state: p.state,
      status: 'pending' as const,
      connectionNote: null,
      directMessage: null,
      confidence: null,
      approved: false,
      reviewReason: null,
      sentAt: null
    }))
  )
}

/** The dry-run driver hashes the URL for a state, so pin it to what the test seeded. */
class FixedDriver extends DryRunDriver {
  constructor() {
    super(() => {})
  }
  override async getProspectState(url: string): Promise<ProspectState> {
    return url.includes('friend') ? 'connected-no-thread' : 'not-connected'
  }
}

function runnerFor(campaign: Campaign): CampaignRunner {
  return new CampaignRunner({
    store,
    governor: new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM, dryRun: true }),
    driver: new FixedDriver(),
    withdrawDriver: { withdrawStalePendingInvites: async () => [] } as unknown as import('../src/main/driver/driver.js').LinkedInDriver,
    claude: {
      setUsageContext: () => {},
      setModel: () => {},
      providerLabel: 'Claude Code',
      draftFromTranscript: async (args: { target: string }): Promise<Draft> => ({
        message:
          args.target === 'connection-note'
            ? 'Enjoyed the chat about scaling to 40. Worth 20 minutes next week?'
            : 'Following up on our chat about scaling to 40 — free next week?',
        confidence: 0.95,
        concern: ''
      }),
      draftThreadReply: async (): Promise<Draft> => ({ message: 'x', confidence: 0.95, concern: '' })
    } as unknown as AiCli,
    tier: 'sales-navigator',
    log: () => {},
    onProspectUpdate: () => {},
    onProgress: () => {}
  })
}

const find = (list: Prospect[], slug: string): Prospect => list.find((p) => p.linkedinUrl.includes(slug))!

describe('the runner routes connect and message independently', () => {
  it('connect ON, message OFF: invites the stranger and leaves the connection alone', async () => {
    const campaign = makeCampaign({ connect: true, message: false, likes: false, comments: false })
    seed(campaign.id)
    await runnerFor(campaign).run(campaign)

    const after = store.listProspects(campaign.id)
    // Connection notes are held for review by default, so "acted on" here means drafted and
    // queued for approval — the point is that the invite path RAN for them.
    expect(find(after, 'stranger').status).toBe('needs-review')
    expect(find(after, 'stranger').connectionNote).toBeTruthy()

    const friend = find(after, 'friend')
    expect(friend.status).toBe('skipped')
    expect(friend.reviewReason).toMatch(/this campaign does not message people you are already connected to/i)
    expect(friend.directMessage).toBeNull()
  })

  it('message ON, connect OFF: messages the connection and leaves the stranger alone', async () => {
    const campaign = makeCampaign({ connect: false, message: true, likes: false, comments: false })
    seed(campaign.id)
    await runnerFor(campaign).run(campaign)

    const after = store.listProspects(campaign.id)
    expect(find(after, 'friend').status).toBe('sent')
    expect(find(after, 'friend').directMessage).toBeTruthy()

    const stranger = find(after, 'stranger')
    expect(stranger.status).toBe('skipped')
    expect(stranger.reviewReason).toMatch(/this campaign does not send connection requests/i)
    expect(stranger.connectionNote).toBeNull()
  })

  it('both ON behaves exactly as before', async () => {
    const campaign = makeCampaign({ connect: true, message: true, likes: false, comments: false })
    seed(campaign.id)
    await runnerFor(campaign).run(campaign)

    const after = store.listProspects(campaign.id)
    // Nobody is skipped for "this campaign does not do that" — both paths are open.
    expect(after.some((p) => /this campaign does not/i.test(p.reviewReason ?? ''))).toBe(false)
    expect(find(after, 'stranger').connectionNote).toBeTruthy() // invite drafted (held for review)
    expect(find(after, 'friend').status).toBe('sent') // message sent
  })

  it('a campaign saved BEFORE the split still contacts everyone', async () => {
    const campaign = makeCampaign({ messaging: true, likes: false, comments: false })
    seed(campaign.id)
    await runnerFor(campaign).run(campaign)

    const after = store.listProspects(campaign.id)
    expect(after.some((p) => /this campaign does not/i.test(p.reviewReason ?? ''))).toBe(false)
    expect(find(after, 'stranger').connectionNote).toBeTruthy()
    expect(find(after, 'friend').status).toBe('sent')
  })

  it('routes per DISPOSITION, so one list can invite some people and message others', async () => {
    const campaign = store.createCampaign({
      status: 'draft',
      haltReason: null,
      config: {
        ...makeCampaign({ connect: true, message: true, likes: false, comments: false }).config,
        dispositionActions: {
          interested: { connect: false, message: true, likes: false, comments: false },
          'never reached': { connect: true, message: false, likes: false, comments: false }
        }
      }
    })
    store.addProspects([
      {
        campaignId: campaign.id,
        name: 'Warm Friend',
        title: 'Head',
        company: 'Acme',
        linkedinUrl: 'https://www.linkedin.com/in/friend/',
        transcript: 'We spoke about scaling to 40 people.',
        disposition: 'Interested',
        state: 'connected-no-thread' as ProspectState,
        status: 'pending' as const,
        connectionNote: null,
        directMessage: null,
        confidence: null,
        approved: false,
        reviewReason: null,
        sentAt: null
      },
      {
        campaignId: campaign.id,
        name: 'Cold Friend',
        title: 'Head',
        company: 'Acme',
        linkedinUrl: 'https://www.linkedin.com/in/friend2/',
        transcript: 'We spoke about scaling to 40 people.',
        disposition: 'Never reached',
        state: 'connected-no-thread' as ProspectState,
        status: 'pending' as const,
        connectionNote: null,
        directMessage: null,
        confidence: null,
        approved: false,
        reviewReason: null,
        sentAt: null
      }
    ])
    await runnerFor(campaign).run(campaign)

    const after = store.listProspects(campaign.id)
    // "Interested" → message allowed, and they are connected, so it goes.
    expect(after.find((p) => p.name === 'Warm Friend')!.status).toBe('sent')
    // "Never reached" → invite only, but they are ALREADY connected, so there is nothing to do.
    const cold = after.find((p) => p.name === 'Cold Friend')!
    expect(cold.status).toBe('skipped')
    expect(cold.reviewReason).toMatch(/this campaign does not message people you are already connected to/i)
  })
})
