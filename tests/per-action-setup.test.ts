// Each action gets its own box, and each box reaches the thing it configures.
//
// The problem this fixes: a generic campaign had ONE template, labelled "connection message
// template", and it was sent to everyone — the stranger receiving a 300-character introduction and
// the existing connection receiving that same introduction as a direct message. Those are not the
// same message and never were. Likes and comments, meanwhile, had no way at all to say WHICH posts
// were worth engaging with; the only lever was the campaign goal.
//
// So four things are pinned here:
//   1. A connection request sends the connection-note template.
//   2. An existing connection gets the MESSAGE template — a different field, no 300-char limit.
//   3. A campaign written before the split (one template only) is unchanged: it falls back.
//   4. The like/comment criteria actually reach the model, framed as a filter that can only
//      NARROW what qualifies — never as permission to engage with something the gate refused.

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
import { genericTemplateFor } from '../src/shared/types.js'
import type { AiCli, Draft } from '../src/main/claude/cli.js'
import type { Campaign, CampaignConfig, Prospect, ProspectState } from '../src/shared/types.js'

const WED_11AM = new Date('2025-06-04T11:00:00+05:30').getTime()

const NOTE = 'Hi {{firstName}}, we have not met — I work on Marketing Cloud delivery and would like to connect.'
const MESSAGE =
  'Hi {{firstName}}, we are connected here but have never spoken properly. I spend my days on Marketing Cloud and Data Cloud delivery, and I thought a short conversation might be worth both our time. Would twenty minutes suit you next week?'

let dir: string
let store: Store
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'per-action-'))
  store = new Store(dir, () => WED_11AM)
})
afterEach(() => {
  store.flushNow()
  rmSync(dir, { recursive: true, force: true })
})

// --- which template applies to whom ----------------------------------------------

describe('genericTemplateFor', () => {
  it('gives a connection request the note, and an existing connection the message', () => {
    const config = { genericTemplate: NOTE, genericMessageTemplate: MESSAGE }
    expect(genericTemplateFor(config, 'connection-note')).toBe(NOTE)
    expect(genericTemplateFor(config, 'direct-message')).toBe(MESSAGE)
  })

  it('falls back to the note when no message template was written', () => {
    // Backwards compatibility, and the whole reason the fallback exists: a campaign built before
    // the split has one template, and it must keep behaving exactly as it did.
    expect(genericTemplateFor({ genericTemplate: NOTE }, 'direct-message')).toBe(NOTE)
    expect(genericTemplateFor({ genericTemplate: NOTE, genericMessageTemplate: '   ' }, 'direct-message')).toBe(NOTE)
  })

  it('never leaks the message template into a connection note', () => {
    // The note is the length-capped one. Falling back the other way would push a 230-character
    // message into a 300-character envelope and, worse, silently change what a stranger reads.
    expect(genericTemplateFor({ genericTemplate: '', genericMessageTemplate: MESSAGE }, 'connection-note')).toBe('')
  })
})

// --- end to end: two people, two different messages ------------------------------

function makeCampaign(config: Partial<CampaignConfig>): Campaign {
  return store.createCampaign({
    status: 'draft',
    haltReason: null,
    config: {
      name: 'Generic split',
      type: 'generic',
      goal: 'Get a short conversation going.',
      toneBrief: '',
      styleGuide: null,
      genericTemplate: NOTE,
      dryRun: true,
      withdrawStaleInvites: false,
      withdrawOlderThanDays: 30,
      actions: { connect: true, message: true, likes: false, comments: false },
      ...config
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
      name: `Priya ${p.slug}`,
      title: 'Head of CRM',
      company: 'Acme',
      linkedinUrl: `https://www.linkedin.com/in/${p.slug}/`,
      transcript: '',
      contextKind: 'pointers' as const,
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
      draftThreadReply: async (): Promise<Draft> => ({ message: 'reply', confidence: 0.95, concern: '' })
    } as unknown as AiCli,
    tier: 'sales-navigator',
    log: () => {},
    onProspectUpdate: () => {},
    onProgress: () => {}
  })
}

const find = (list: Prospect[], slug: string): Prospect => list.find((p) => p.linkedinUrl.includes(slug))!

describe('a generic campaign with both templates', () => {
  it('sends the note to the stranger and the message to the existing connection', async () => {
    const campaign = makeCampaign({ genericMessageTemplate: MESSAGE })
    seed(campaign.id)
    await runnerFor(campaign).run(campaign)

    const after = store.listProspects(campaign.id)
    expect(find(after, 'stranger').connectionNote).toBe(NOTE.replace('{{firstName}}', 'Priya'))
    expect(find(after, 'friend').directMessage).toBe(MESSAGE.replace('{{firstName}}', 'Priya'))
    // The exact old bug: the connection note going out as a direct message.
    expect(find(after, 'friend').directMessage).not.toContain('we have not met')
  })

  it('lets the message run past the 300 characters a connection note is capped at', async () => {
    // The cap belongs to LinkedIn's invite envelope, not to messages. A message template longer
    // than 300 characters is ordinary and must send, not land in the review queue.
    const long = 'Hi {{firstName}}, ' + 'there is a real conversation to be had about this. '.repeat(8)
    const campaign = makeCampaign({ genericMessageTemplate: long, actions: { connect: false, message: true, likes: false, comments: false } })
    seed(campaign.id)
    await runnerFor(campaign).run(campaign)

    const friend = find(store.listProspects(campaign.id), 'friend')
    expect((friend.directMessage ?? '').length).toBeGreaterThan(300)
    expect(friend.status).toBe('sent')
  })

  it('reuses the note for existing connections when no message template was written', async () => {
    const campaign = makeCampaign({})
    seed(campaign.id)
    await runnerFor(campaign).run(campaign)

    const friend = find(store.listProspects(campaign.id), 'friend')
    expect(friend.directMessage).toBe(NOTE.replace('{{firstName}}', 'Priya'))
  })

  it('skips existing connections, with a reason, when there is no text for them at all', async () => {
    const campaign = makeCampaign({ genericTemplate: '', genericMessageTemplate: '' })
    seed(campaign.id)
    await runnerFor(campaign).run(campaign)

    const after = store.listProspects(campaign.id)
    expect(find(after, 'friend').status).toBe('skipped')
    expect(find(after, 'friend').reviewReason).toMatch(/no message template for existing connections/i)
    // And the cold prospect's skip still names ITS own missing field, not the other one.
    expect(find(after, 'stranger').reviewReason).toMatch(/no connection-request template/i)
  })
})

// --- the post criteria reach the judgement ---------------------------------------

describe('like and comment criteria', () => {
  /** Capture the prompt the judgement is actually given, without running a CLI. */
  async function judgeWith(criteria: { likeCriteria?: string; commentCriteria?: string }): Promise<string> {
    const { AiCli: Cli } = await import('../src/main/claude/cli.js')
    // Built off the prototype with only `run` replaced, so the REAL prompt-building code runs and
    // the assertions below are about what the model would actually be sent.
    const cli = Object.create(Cli.prototype) as AiCli
    let seen = ''
    ;(cli as unknown as { run: (s: string, p: string) => Promise<string> }).run = async (system, prompt) => {
      seen = `${system}\n\n${prompt}`
      return '{"index": -1, "action": "none", "reason": "nothing relevant"}'
    }
    await cli.judgePostRelevance({
      name: 'Priya Nair',
      title: 'Head of CRM',
      company: 'Acme',
      goal: 'Start a conversation about Marketing Cloud delivery.',
      ...criteria,
      posts: [{ id: 'urn:li:activity:1', text: 'We shipped a new onboarding journey this week.', age: '3d', repost: false, alreadyLiked: false }]
    })
    return seen
  }

  it('puts what the user asked for into the prompt, labelled per action', async () => {
    const seen = await judgeWith({
      likeCriteria: 'anything about their marketing stack',
      commentCriteria: 'only posts where they describe a problem they hit'
    })
    expect(seen).toContain('anything about their marketing stack')
    expect(seen).toContain('only posts where they describe a problem they hit')
    expect(seen).toContain('LIKED')
    expect(seen).toContain('COMMENTED')
  })

  it('frames the criteria as a filter that can only narrow', async () => {
    // The safety property. A user writing "like anything positive" must not be able to talk the
    // model past the gate — the criteria rule posts OUT, never back in.
    const seen = await judgeWith({ likeCriteria: 'anything positive' })
    expect(seen).toMatch(/NARROWS|narrows/)
    expect(seen).toMatch(/never rule one back in|never widen/i)
  })

  it('says nothing at all when no criteria were written', async () => {
    const seen = await judgeWith({})
    expect(seen).not.toMatch(/Posts they want LIKED/)
    expect(seen).not.toMatch(/Posts they want COMMENTED/)
    // The goal is still there — an empty criteria box changes nothing else.
    expect(seen).toContain('Start a conversation about Marketing Cloud delivery.')
  })
})
