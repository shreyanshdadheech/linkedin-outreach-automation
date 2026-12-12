// A hand-written generic template is sent EXACTLY as written.
//
// The bug: the generic path did `filled.slice(0, 200)` on a connection note, so a template the
// user had deliberately written was chopped mid-sentence and the stump was sent. And 200 was never
// LinkedIn's limit — it is the writing target the AI is prompted to; LinkedIn allows 300.
//
// Two rules, both tested here:
//   1. Nothing truncates the user's own text, ever.
//   2. A generic campaign is measured against LinkedIn's real 300; anything the model drafts keeps
//      the tighter target.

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
import { validateDraft } from '../src/main/claude/validators.js'
import {
  CONNECTION_NOTE_LIMIT_AI,
  CONNECTION_NOTE_LIMIT_LINKEDIN_MAX,
  noteLimitFor
} from '../src/shared/types.js'
import type { AiCli, Draft } from '../src/main/claude/cli.js'
import type { Campaign, ProspectState } from '../src/shared/types.js'

const WED_11AM = new Date('2025-06-04T11:00:00+05:30').getTime()

let dir: string
let store: Store
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'generic-'))
  store = new Store(dir, () => WED_11AM)
})
afterEach(() => {
  store.flushNow()
  rmSync(dir, { recursive: true, force: true })
})

describe('noteLimitFor', () => {
  it('gives a generic campaign LinkedIn\'s real limit and everything else the AI target', () => {
    expect(noteLimitFor({ type: 'generic' })).toBe(CONNECTION_NOTE_LIMIT_LINKEDIN_MAX)
    expect(noteLimitFor({ type: 'generic' })).toBe(300)
    expect(noteLimitFor({ type: 'transcript' })).toBe(CONNECTION_NOTE_LIMIT_AI)
    expect(noteLimitFor({ type: 'pitch' })).toBe(CONNECTION_NOTE_LIMIT_AI)
  })
})

describe('validateDraft note length', () => {
  const base = { kind: 'connection-note' as const, confidence: 1, concern: '', transcript: '', prospectName: 'Mark Anderson' }

  it("accepts a note between the AI target and LinkedIn's ceiling on a generic campaign", () => {
    const text = 'Hi Mark, ' + 'a'.repeat(CONNECTION_NOTE_LIMIT_AI + 11)
    expect(text.length).toBeGreaterThan(CONNECTION_NOTE_LIMIT_AI)
    expect(text.length).toBeLessThan(CONNECTION_NOTE_LIMIT_LINKEDIN_MAX)
    const result = validateDraft({ ...base, text, noteMaxChars: noteLimitFor({ type: 'generic' }) })
    expect(result.ok).toBe(true)
  })

  it('still rejects the same note at the default AI target', () => {
    // Written against the CONSTANT, not the number of the day. Asserting "200" by hand is how this
    // test broke the moment the target moved — the same hand-copied-value problem the no-drift
    // suite exists to stop.
    const text = 'Hi Mark, ' + 'a'.repeat(CONNECTION_NOTE_LIMIT_AI + 11)
    const result = validateDraft({ ...base, text })
    expect(result.ok).toBe(false)
    expect(result.findings.some((f) => f.message.includes(String(CONNECTION_NOTE_LIMIT_AI)))).toBe(true)
  })

  it("blocks past LinkedIn's own ceiling rather than letting LinkedIn reject it", () => {
    const text = 'Hi Mark, ' + 'a'.repeat(CONNECTION_NOTE_LIMIT_LINKEDIN_MAX + 10)
    const result = validateDraft({ ...base, text, noteMaxChars: noteLimitFor({ type: 'generic' }) })
    expect(result.ok).toBe(false)
    expect(result.findings.some((f) => f.message.includes(String(CONNECTION_NOTE_LIMIT_LINKEDIN_MAX)))).toBe(true)
  })

  it('the AI target leaves real room, and real margin under LinkedIn', () => {
    // The point of the change: a 219-character note was being held for review, which is friction,
    // not craft. And the target must stay safely under the platform ceiling.
    expect(CONNECTION_NOTE_LIMIT_AI).toBeGreaterThanOrEqual(250)
    expect(CONNECTION_NOTE_LIMIT_AI).toBeLessThan(CONNECTION_NOTE_LIMIT_LINKEDIN_MAX)
    const realDraft =
      'Mahesh, saw Apex ITCS is hiring a contract SFMC specialist. SFMC implementation and Data Cloud work is exactly what my team delivers, happy to send a couple of vetted resources if that would ease the load. Worth a look?'
    expect(realDraft.length).toBe(219)
    expect(validateDraft({ ...base, text: realDraft, kind: 'connection-note' }).ok).toBe(true)
  })
})

describe('a generic campaign end to end', () => {
  function run(template: string): Campaign {
    const campaign = store.createCampaign({
      status: 'draft',
      haltReason: null,
      config: {
        name: 'Generic',
        type: 'generic',
        goal: 'Connect.',
        toneBrief: '',
        styleGuide: null,
        genericTemplate: template,
        dryRun: true,
        withdrawStaleInvites: false,
        withdrawOlderThanDays: 30,
        actions: { messaging: true, likes: false, comments: false }
      }
    })
    store.addProspects([
      {
        campaignId: campaign.id,
        name: 'Mark Anderson',
        title: 'Lead',
        company: 'Mojo',
        linkedinUrl: 'https://www.linkedin.com/in/markrobertanderson/',
        transcript: '',
        contextKind: 'pointers' as const,
        state: 'not-connected' as ProspectState,
        status: 'pending' as const,
        connectionNote: null,
        directMessage: null,
        confidence: null,
        approved: false,
        reviewReason: null,
        sentAt: null
      }
    ])
    return campaign
  }

  function runnerFor(campaign: Campaign): CampaignRunner {
    return new CampaignRunner({
      store,
      governor: new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM, dryRun: true }),
      driver: new DryRunDriver(() => {}),
      withdrawDriver: { withdrawStalePendingInvites: async () => [] } as unknown as import('../src/main/driver/driver.js').LinkedInDriver,
      claude: {
        setUsageContext: () => {},
        setModel: () => {},
        providerLabel: 'Claude Code',
        draftThreadReply: async (): Promise<Draft> => ({ message: 'x', confidence: 0.9, concern: '' })
      } as unknown as AiCli,
      tier: 'sales-navigator',
      log: () => {},
      onProspectUpdate: () => {},
      onProgress: () => {}
    })
  }

  it('sends a 250-character template WORD FOR WORD, with nothing cut', async () => {
    // Comfortably over the old 200 cut, comfortably under LinkedIn's 300.
    const template =
      'Hi {{firstName}}, we have not met, but I spend my days on Salesforce Marketing Cloud delivery and keep running into the same journey-builder problems your team probably sees. Happy to swap what has actually worked for us if that is useful to you.'
    const campaign = run(template)
    await runnerFor(campaign).run(campaign)

    const p = store.listProspects(campaign.id)[0]!
    const expected = template.replace('{{firstName}}', 'Mark')
    expect(expected.length).toBeGreaterThan(200)
    expect(expected.length).toBeLessThan(300)
    expect(p.connectionNote).toBe(expected)
    // The specific old symptom: the tail survives rather than being sliced off.
    expect(p.connectionNote).toMatch(/useful to you\.$/)
    expect(p.status).toBe('sent')
  })

  it('HOLDS an over-length template for review instead of cutting it', async () => {
    const template = 'Hi {{firstName}}, ' + 'we should talk about marketing cloud. '.repeat(10)
    const campaign = run(template)
    await runnerFor(campaign).run(campaign)

    const p = store.listProspects(campaign.id)[0]!
    expect(p.status).toBe('needs-review')
    expect(p.reviewReason).toMatch(/over the 300 limit/i)
    // Still not truncated — the whole thing is there for a human to shorten.
    expect((p.connectionNote ?? '').length).toBeGreaterThan(300)
  })
})
