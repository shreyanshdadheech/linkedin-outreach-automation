// The third campaign type: OFFER-LED ("pitch").
//
// Personalized campaigns are anchored in what the person said on a call; generic campaigns are a
// template. A pitch campaign is anchored in the OFFER — the user writes what they're selling and
// how they want it explained, and Claude writes a bespoke message per person from that brief.
//
// Two failure modes are what these tests actually guard:
//  - The drafter embellishing. A pitch prompt is exactly where a model starts inventing metrics,
//    customers, and guarantees, so the brief has to be stated as the ONLY source of product truth.
//  - The validator fighting the campaign. Grounding flags proper nouns that aren't in the
//    transcript — on a pitch campaign the product's own name IS the message, so without the brief
//    in the grounding set every single draft would be held for review.

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Same as the other runner tests: delays instant, noise off, everything else real.
vi.mock('../src/main/humanize.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/humanize.js')>()
  return { ...actual, sleep: () => Promise.resolve(), nextActionDelayMs: () => 0, shouldDoNoiseAction: () => false }
})

import { pitchBlock } from '../src/main/claude/cli.js'
import type { AiCli, Draft } from '../src/main/claude/cli.js'
import { pitchBriefIsUsable } from '../src/shared/types.js'
import { Store } from '../src/main/store.js'
import { Governor } from '../src/main/governor.js'
import { CampaignRunner } from '../src/main/runner.js'
import { DryRunDriver } from '../src/main/driver/dryrun.js'
import type { Campaign } from '../src/shared/types.js'

const WED_11AM = new Date('2025-06-04T11:00:00+05:30').getTime()

let dir: string
let store: Store
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pitch-'))
  store = new Store(dir, () => WED_11AM)
})
afterEach(() => {
  store.flushNow() // settle the debounced write before the directory disappears
  rmSync(dir, { recursive: true, force: true })
})

describe('pitchBriefIsUsable', () => {
  it('needs a real brief — the optional fields alone are not a campaign', () => {
    expect(pitchBriefIsUsable(undefined)).toBe(false)
    expect(pitchBriefIsUsable({ brief: '' })).toBe(false)
    expect(pitchBriefIsUsable({ brief: '   ' })).toBe(false)
    expect(pitchBriefIsUsable({ brief: '', proof: 'Used by 40 distributors', ask: 'Send the deck?' })).toBe(false)
    expect(pitchBriefIsUsable({ brief: 'A Salesforce add-on for FMCG distributors.' })).toBe(true)
  })
})

describe('pitchBlock (the offer, as the drafter sees it)', () => {
  it('is absent entirely when there is no brief, so it costs nothing on other campaign types', () => {
    expect(pitchBlock(undefined)).toBe('')
    expect(pitchBlock({ brief: '  ' })).toBe('')
  })

  it('states the brief as the ONLY source of product truth', () => {
    const b = pitchBlock({ brief: 'A Salesforce add-on that plans FMCG delivery routes.' })
    expect(b).toContain('A Salesforce add-on that plans FMCG delivery routes.')
    expect(b).toMatch(/ONLY thing you know about what we sell/i)
    expect(b).toMatch(/If it is not in here, you do not know it/i)
  })

  it('with NO proof points, forbids producing numbers and customer names at all', () => {
    const b = pitchBlock({ brief: 'A Salesforce add-on for FMCG distributors.' })
    expect(b).toMatch(/NO verified numbers, customer names, or results/i)
    expect(b).toMatch(/Do not produce any/i)
    expect(b).not.toMatch(/SPECIFIC CLAIMS YOU ARE ALLOWED/i)
  })

  it('with proof points, whitelists exactly those and rules out everything else', () => {
    const b = pitchBlock({
      brief: 'A Salesforce add-on for FMCG distributors.',
      proof: 'Cut route planning from 6 hours to 20 minutes at Britannia.'
    })
    expect(b).toMatch(/SPECIFIC CLAIMS YOU ARE ALLOWED TO MAKE/i)
    expect(b).toContain('Cut route planning from 6 hours to 20 minutes at Britannia.')
    expect(b).toMatch(/is NOT listed here is off limits, no matter how plausible/i)
  })

  it('makes "never say" override the brief, and passes the ask through', () => {
    const b = pitchBlock({
      brief: 'A Salesforce add-on for FMCG distributors.',
      avoid: 'Never promise a specific ROI.',
      ask: 'Ask if they want the 2-page breakdown.'
    })
    expect(b).toMatch(/NEVER SAY ANY OF THIS/i)
    expect(b).toContain('Never promise a specific ROI.')
    expect(b).toMatch(/overrides everything else in the brief/i)
    expect(b).toContain('Ask if they want the 2-page breakdown.')
    expect(b).toMatch(/phrased naturally in your own words rather than pasted/i)
  })

  it('bans brochure voice — the failure mode of every pitch prompt', () => {
    const b = pitchBlock({ brief: 'A Salesforce add-on for FMCG distributors.' })
    expect(b).toMatch(/never let the message read like marketing copy/i)
    expect(b).toMatch(/Do not stack benefits, do not list features/i)
  })
})

// --- the runner ------------------------------------------------------------------

function makePitchCampaign(overrides: Partial<Campaign['config']> = {}): Campaign {
  return store.createCampaign({
    status: 'draft',
    haltReason: null,
    config: {
      name: 'RouteIQ launch',
      type: 'pitch',
      goal: '',
      toneBrief: 'Direct and plain.',
      styleGuide: null,
      genericTemplate: '',
      pitch: { brief: 'RouteIQ is a Salesforce add-on that plans FMCG delivery routes.' },
      dryRun: true,
      withdrawStaleInvites: false,
      withdrawOlderThanDays: 30,
      ...overrides
    }
  })
}

function seed(campaignId: string, n: number, transcript = ''): void {
  store.addProspects(
    Array.from({ length: n }, (_, i) => ({
      campaignId,
      name: `Prospect ${i}`,
      title: 'Head of Distribution',
      company: 'Acme Foods',
      linkedinUrl: `https://www.linkedin.com/in/pitch-prospect-${i}/`,
      transcript,
      contextKind: 'pointers' as const,
      state: 'unknown' as const,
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

function runnerFor(campaign: Campaign, claude: AiCli): CampaignRunner {
  return new CampaignRunner({
    store,
    governor: new Governor(store, {
      tier: 'sales-navigator',
      accountAgeDays: 400,
      now: () => WED_11AM,
      dryRun: true
    }),
    driver: new DryRunDriver(() => {}),
    withdrawDriver: {
      withdrawStalePendingInvites: async () => []
    } as unknown as import('../src/main/driver/driver.js').LinkedInDriver,
    claude,
    tier: 'sales-navigator',
    log: () => {},
    onProspectUpdate: () => {},
    onProgress: () => {}
  })
}

describe('a pitch campaign, end to end (dry run)', () => {
  it('drafts through draftFromPitch and never through the transcript prompt', async () => {
    const calls: string[] = []
    const claude = {
      setUsageContext: () => {},
      setModel: () => {},
      draftFromPitch: async (args: { name: string; contextKind?: string }): Promise<Draft> => {
        calls.push(`pitch:${args.name}:${args.contextKind}`)
        return { message: 'Route planning eats a day a week at most distributors. Worth a look?', confidence: 0.9, concern: '' }
      },
      draftFromTranscript: async (): Promise<Draft> => {
        calls.push('transcript')
        return { message: 'x', confidence: 0.9, concern: '' }
      },
      draftThreadReply: async (): Promise<Draft> => ({ message: 'x', confidence: 0.9, concern: '' })
    } as unknown as AiCli

    const campaign = makePitchCampaign()
    seed(campaign.id, 4)
    await runnerFor(campaign, claude).run(campaign)

    expect(calls.length).toBeGreaterThan(0)
    expect(calls.every((c) => c.startsWith('pitch:'))).toBe(true)
    // A pitch list is people we have never called, and that fact has to survive the trip.
    expect(calls.every((c) => c.endsWith(':pointers'))).toBe(true)
  })

  it('names the product without being flagged as an invention', async () => {
    // The whole point of the campaign is to talk about RouteIQ. Before the brief was added to the
    // grounding set, this exact draft was held for "naming RouteIQ, which is not in the transcript".
    const claude = {
      setUsageContext: () => {},
      setModel: () => {},
      draftFromPitch: async (): Promise<Draft> => ({
        message: 'RouteIQ plans FMCG delivery routes inside Salesforce. Worth 5 minutes?',
        confidence: 0.9,
        concern: ''
      }),
      draftFromTranscript: async (): Promise<Draft> => ({ message: 'x', confidence: 0.9, concern: '' }),
      draftThreadReply: async (): Promise<Draft> => ({ message: 'x', confidence: 0.9, concern: '' })
    } as unknown as AiCli

    const campaign = makePitchCampaign()
    seed(campaign.id, 4)
    await runnerFor(campaign, claude).run(campaign)

    const held = store.listProspects(campaign.id).filter((p) => p.status === 'needs-review')
    for (const p of held) {
      expect(p.reviewReason ?? '').not.toMatch(/RouteIQ/)
    }
    expect(store.listProspects(campaign.id).filter((p) => p.status === 'sent').length).toBeGreaterThan(0)
  })

  it('still HARD BLOCKS a pitch that claims a call we never had', async () => {
    const claude = {
      setUsageContext: () => {},
      setModel: () => {},
      draftFromPitch: async (): Promise<Draft> => ({
        message: 'Great speaking with you last week — RouteIQ is the tool I mentioned.',
        confidence: 0.95,
        concern: ''
      }),
      draftFromTranscript: async (): Promise<Draft> => ({ message: 'x', confidence: 0.9, concern: '' }),
      draftThreadReply: async (): Promise<Draft> => ({ message: 'x', confidence: 0.9, concern: '' })
    } as unknown as AiCli

    const campaign = makePitchCampaign()
    seed(campaign.id, 4)
    await runnerFor(campaign, claude).run(campaign)

    const prospects = store.listProspects(campaign.id)
    expect(prospects.filter((p) => p.status === 'sent')).toHaveLength(0)
    expect(prospects.every((p) => p.status !== 'sent')).toBe(true)
    const reasons = prospects.map((p) => p.reviewReason ?? '').join(' ')
    expect(reasons).toMatch(/claims you already spoke/i)
  })

  it('skips rather than guesses when the brief is empty', async () => {
    let drafted = 0
    const claude = {
      setUsageContext: () => {},
      setModel: () => {},
      draftFromPitch: async (): Promise<Draft> => {
        drafted++
        return { message: 'x', confidence: 0.9, concern: '' }
      },
      draftFromTranscript: async (): Promise<Draft> => {
        drafted++
        return { message: 'x', confidence: 0.9, concern: '' }
      },
      draftThreadReply: async (): Promise<Draft> => ({ message: 'x', confidence: 0.9, concern: '' })
    } as unknown as AiCli

    const campaign = makePitchCampaign({ pitch: { brief: '   ' } })
    seed(campaign.id, 3)
    await runnerFor(campaign, claude).run(campaign)

    expect(drafted).toBe(0)
    const prospects = store.listProspects(campaign.id)
    expect(prospects.every((p) => p.status === 'skipped')).toBe(true)
    expect(prospects[0]!.reviewReason).toMatch(/no offer brief/i)
  })
})
