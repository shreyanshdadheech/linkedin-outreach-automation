// Hitting the daily connection-request cap must DIVERT the campaign, not end it.
//
// The report: a 50-person campaign sent 15 connection requests and stopped. The remaining 35 were
// left untouched — including people who only needed a message, a like, or a comment, none of which
// the invite cap has anything to do with.
//
// So the rules under test are:
//   1. capped invites never stop the run;
//   2. people who could only receive an invite are HELD (still `pending`, so the next window picks
//      them up) — never skipped, never failed;
//   3. holding them costs NOTHING: no profile visit, so the day's read budget is not spent
//      classifying people we already know we cannot act on;
//   4. everyone still messageable / likeable / commentable is worked through as normal.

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
import { SALES_NAV_DAILY_CAPS } from '../src/main/limits.js'
import type { AiCli, Draft } from '../src/main/claude/cli.js'
import type { Campaign, Prospect, ProspectState } from '../src/shared/types.js'

const WED_11AM = new Date('2025-06-04T11:00:00+05:30').getTime()

let dir: string
let store: Store
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'divert-'))
  store = new Store(dir, () => WED_11AM)
})
afterEach(() => {
  store.flushNow()
  rmSync(dir, { recursive: true, force: true })
})

/**
 * A driver that records every profile it was asked to visit, so "costs nothing" is measurable, and
 * reports whatever state the test seeded for that person.
 */
class CountingDriver extends DryRunDriver {
  readonly visited: string[] = []
  constructor(private readonly people: Array<{ slug: string; state: ProspectState }> = []) {
    super(() => {})
  }
  override async getProspectState(url: string): Promise<ProspectState> {
    this.visited.push(url)
    const match = this.people.find((p) => url.includes(p.slug))
    // 'unknown' is what the STORE holds before a visit; a visit always yields a real state, and
    // for these tests an unvisited person turns out to be cold.
    return !match || match.state === 'unknown' ? 'not-connected' : match.state
  }
}

function fakeClaude(): AiCli {
  return {
    setUsageContext: () => {},
    setModel: () => {},
    providerLabel: 'Claude Code',
    draftFromTranscript: async (): Promise<Draft> => ({
      message: 'Following up on our chat about scaling to 40. Free next week?',
      confidence: 0.95,
      concern: ''
    }),
    draftThreadReply: async (): Promise<Draft> => ({ message: 'x', confidence: 0.95, concern: '' })
  } as unknown as AiCli
}

function makeCampaign(overrides: Partial<Campaign['config']> = {}): Campaign {
  return store.createCampaign({
    status: 'draft',
    haltReason: null,
    config: {
      name: 'Divert test',
      type: 'transcript',
      goal: 'Book a follow-up call.',
      toneBrief: 'Warm and brief.',
      styleGuide: null,
      genericTemplate: '',
      dryRun: false, // the caps only bite on a real run
      withdrawStaleInvites: false,
      withdrawOlderThanDays: 30,
      actions: { messaging: true, likes: false, comments: false },
      ...overrides
    }
  })
}

/** Seed people whose connection state is ALREADY known, as it would be after an earlier run. */
function seed(campaignId: string, people: Array<{ slug: string; state: ProspectState }>): void {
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

/** Spend the whole day's invite budget, exactly as 18 real sends would have. */
function exhaustInvites(): void {
  for (let i = 0; i < SALES_NAV_DAILY_CAPS.invites; i++) store.recordAction('connection-request', 'earlier', `spent-${i}`)
}

function runnerFor(campaign: Campaign, driver: DryRunDriver): CampaignRunner {
  return new CampaignRunner({
    store,
    governor: new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM }),
    driver,
    withdrawDriver: {
      withdrawStalePendingInvites: async () => []
    } as unknown as import('../src/main/driver/driver.js').LinkedInDriver,
    claude: fakeClaude(),
    tier: 'sales-navigator',
    log: () => {},
    onProspectUpdate: () => {},
    onProgress: () => {}
  })
}

const byName = (list: Prospect[], slug: string): Prospect => list.find((p) => p.linkedinUrl.includes(slug))!

describe('the daily invite cap diverts the campaign instead of ending it', () => {
  it('keeps messaging connections after invites run out', async () => {
    exhaustInvites()
    const campaign = makeCampaign()
    const people: Array<{ slug: string; state: ProspectState }> = [
      { slug: 'cold-1', state: 'not-connected' },
      { slug: 'warm-1', state: 'connected-no-thread' },
      { slug: 'cold-2', state: 'not-connected' },
      { slug: 'warm-2', state: 'connected-no-thread' },
      { slug: 'cold-3', state: 'not-connected' }
    ]
    seed(campaign.id, people)
    const driver = new CountingDriver(people)

    await runnerFor(campaign, driver).run(campaign)

    const after = store.listProspects(campaign.id)
    // The people who only needed an invite are HELD — still queued for the next window.
    for (const slug of ['cold-1', 'cold-2', 'cold-3']) {
      const p = byName(after, slug)
      expect(p.status).toBe('pending')
      expect(p.reviewReason).toMatch(/held/i)
      expect(p.reviewReason).toMatch(/next window/i)
    }
    // And the ones who could be messaged were, rather than being left with the rest.
    for (const slug of ['warm-1', 'warm-2']) {
      expect(byName(after, slug).status).toBe('sent')
    }
  })

  it('holds them WITHOUT spending a profile view on anyone it already knows is cold', async () => {
    exhaustInvites()
    const campaign = makeCampaign()
    const people: Array<{ slug: string; state: ProspectState }> = [
      { slug: 'cold-1', state: 'not-connected' },
      { slug: 'cold-2', state: 'not-connected' },
      { slug: 'warm-1', state: 'connected-no-thread' }
    ]
    seed(campaign.id, people)
    const driver = new CountingDriver(people)

    await runnerFor(campaign, driver).run(campaign)

    // The cold ones are parked from what we already knew — no navigation at all.
    expect(driver.visited.filter((u) => u.includes('cold-'))).toEqual([])
    // The one there was still something to do for was visited, exactly once.
    expect(driver.visited.filter((u) => u.includes('warm-1'))).toHaveLength(1)
  })

  it('still works cold prospects when the campaign also likes or comments', async () => {
    // Engagement has nothing to do with the invite cap, so a cold prospect is still worth visiting.
    exhaustInvites()
    const campaign = makeCampaign({ actions: { messaging: true, likes: true, comments: false } })
    const people: Array<{ slug: string; state: ProspectState }> = [
      { slug: 'cold-1', state: 'not-connected' },
      { slug: 'cold-2', state: 'not-connected' }
    ]
    seed(campaign.id, people)
    const driver = new CountingDriver(people)

    await runnerFor(campaign, driver).run(campaign)

    expect(driver.visited.length).toBeGreaterThan(0)
    for (const p of store.listProspects(campaign.id)) expect(p.status).toBe('pending')
  })

  it('stops paying to classify UNVISITED people once a run of them all comes back cold', async () => {
    exhaustInvites()
    const campaign = makeCampaign()
    // 30 people we have never seen. The driver reports every one of them as cold.
    seed(
      campaign.id,
      Array.from({ length: 30 }, (_, i) => ({ slug: `unknown-${i}`, state: 'unknown' as ProspectState }))
    )
    const driver = new CountingDriver()

    await runnerFor(campaign, driver).run(campaign)

    // It gives the unknowns a fair look — they might have been connected — but not all 30 of them.
    expect(driver.visited.length).toBeGreaterThan(0)
    expect(driver.visited.length).toBeLessThan(30)
    // Nobody is lost: every one of them is still queued for the next window.
    expect(store.listProspects(campaign.id).every((p) => p.status === 'pending')).toBe(true)
  })

  it('leaves the campaign paused, saying it is the invites that are waiting', async () => {
    exhaustInvites()
    const campaign = makeCampaign()
    const people: Array<{ slug: string; state: ProspectState }> = [
      { slug: 'cold-1', state: 'not-connected' },
      { slug: 'warm-1', state: 'connected-no-thread' }
    ]
    seed(campaign.id, people)

    await runnerFor(campaign, new CountingDriver(people)).run(campaign)

    const after = store.getCampaign(campaign.id)!
    expect(after.status).toBe('paused')
    expect(after.haltReason).toMatch(/connection-request limit/i)
    expect(after.haltReason).toMatch(/held/i)
    // The distinction that matters: everything else was finished, not abandoned.
    expect(after.haltReason).toMatch(/worked through/i)
  })

  it('does none of this while invites are still available', async () => {
    const campaign = makeCampaign()
    const people: Array<{ slug: string; state: ProspectState }> = [
      { slug: 'cold-1', state: 'not-connected' },
      { slug: 'warm-1', state: 'connected-no-thread' }
    ]
    seed(campaign.id, people)
    const driver = new CountingDriver(people)

    await runnerFor(campaign, driver).run(campaign)

    // Both were visited and both were acted on — the divert only engages once the cap is reached.
    expect(driver.visited.filter((u) => u.includes('cold-1'))).toHaveLength(1)
    const cold = byName(store.listProspects(campaign.id), 'cold-1')
    expect(cold.status).not.toBe('pending')
  })
})
