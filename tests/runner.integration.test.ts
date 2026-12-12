// End-to-end exercise of the campaign runner — the orchestration heart of the app —
// against the dry-run driver and a stubbed Claude. This drives the real state machine:
// visit → draft → validate → send, across all the prospect states the dry-run driver
// simulates, and proves prospects reach terminal states and that a dry run records no
// budget against the governor.
//
// The human-pacing sleeps are mocked to no-ops so this completes instantly instead of
// taking the real 45s–900s between actions.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Mock the humanize module so delays are instant, but keep the real behavioural helpers
// the driver needs (they're pure and fast).
vi.mock('../src/main/humanize.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/humanize.js')>()
  return {
    ...actual,
    sleep: () => Promise.resolve(),
    nextActionDelayMs: () => 0,
    shouldDoNoiseAction: () => false // keep the run deterministic
  }
})

import { Store } from '../src/main/store.js'
import { Governor } from '../src/main/governor.js'
import { DryRunDriver } from '../src/main/driver/dryrun.js'
import { SessionLost } from '../src/main/driver/driver.js'
import { CampaignRunner } from '../src/main/runner.js'
import type { AiCli, Draft } from '../src/main/claude/cli.js'
import type { Campaign, Prospect } from '../src/shared/types.js'

const WED_11AM = new Date(2026, 6, 15, 11, 0, 0).getTime()

let dir: string
let store: Store

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'runner-'))
  store = new Store(dir, () => WED_11AM)
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** A Claude stub that returns a clean, grounded, confident draft for whichever single
 * message the runner asks for. */
function fakeClaude(): AiCli {
  return {
    setUsageContext: () => {},
    setModel: () => {},
    draftFromTranscript: async (args: { target: string }): Promise<Draft> => ({
      message:
        args.target === 'connection-note'
          ? 'Enjoyed the chat about scaling to 40. Worth 20 minutes next week?'
          : 'Following up on our chat about scaling to 40 — free for a quick call next week?',
      confidence: 0.95,
      concern: ''
    }),
    draftThreadReply: async (): Promise<Draft> => ({
      message: 'Following up on the notes I said I would send — free for a quick call next week?',
      confidence: 0.95,
      concern: ''
    })
  } as unknown as AiCli
}

function makeCampaign(overrides: Partial<Campaign['config']> = {}): Campaign {
  return store.createCampaign({
    status: 'draft',
    haltReason: null,
    config: {
      name: 'Test',
      type: 'transcript',
      goal: 'Book a follow-up call.',
      toneBrief: 'Warm and brief.',
      styleGuide: null,
      genericTemplate: '',
      dryRun: true,
      withdrawStaleInvites: false,
      withdrawOlderThanDays: 30,
      ...overrides
    }
  })
}

/** A no-op stand-in for the real driver's withdrawal pass (never called — no test enables it). */
const noopWithdrawDriver = {
  withdrawStalePendingInvites: async () => []
} as unknown as import('../src/main/driver/driver.js').LinkedInDriver

function seed(campaignId: string, n: number): void {
  const rows = Array.from({ length: n }, (_, i) => ({
    campaignId,
    name: `Prospect ${i}`,
    title: 'Head of Support',
    company: 'Acme',
    // The dry-run driver derives simulated state from the URL, so vary it per prospect.
    linkedinUrl: `https://www.linkedin.com/in/prospect-${i}/`,
    transcript: 'We spoke about scaling their support team to 40 people.',
    state: 'unknown' as const,
    status: 'pending' as const,
    connectionNote: null,
    directMessage: null,
    confidence: null,
    approved: false,
    reviewReason: null,
    sentAt: null
  }))
  store.addProspects(rows)
}

function runnerFor(campaign: Campaign): CampaignRunner {
  return new CampaignRunner({
    store,
    governor: new Governor(store, {
      tier: 'sales-navigator', // exempt from free-account note throttle, so notes send
      accountAgeDays: 400,
      now: () => WED_11AM,
      dryRun: true
    }),
    driver: new DryRunDriver(() => {}),
    withdrawDriver: noopWithdrawDriver,
    claude: fakeClaude(),
    tier: 'sales-navigator',
    log: () => {},
    onProspectUpdate: () => {},
    onProgress: () => {}
  })
}

describe('campaign runner (dry run, end to end)', () => {
  it('drives every prospect to a terminal state', async () => {
    const campaign = makeCampaign()
    seed(campaign.id, 8)

    await runnerFor(campaign).run(campaign)

    const prospects = store.listProspects(campaign.id)
    const terminal: Prospect['status'][] = ['sent', 'skipped', 'failed', 'needs-review']
    for (const p of prospects) {
      expect(terminal).toContain(p.status)
    }
    // The dry-run driver marks most as connectable, so most should be "sent".
    expect(prospects.filter((p) => p.status === 'sent').length).toBeGreaterThan(0)
  })

  it('records no governor budget during a dry run', async () => {
    const campaign = makeCampaign()
    seed(campaign.id, 6)

    await runnerFor(campaign).run(campaign)

    const gov = new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM })
    const usage = gov.usage()
    // Dry runs consult the governor but never consume budget.
    expect(usage.invitesToday).toBe(0)
    expect(usage.messagesToday).toBe(0)
    expect(usage.profileViewsToday).toBe(0)
  })

  it('holds a draft for review when it fails a validator', async () => {
    const campaign = makeCampaign()
    seed(campaign.id, 3)

    // A Claude stub that emits an over-length note with an unfilled placeholder — both
    // must be caught by the deterministic validators, not sent.
    const badClaude = {
      setUsageContext: () => {},
    setModel: () => {},
      draftFromTranscript: async (args: { target: string }): Promise<Draft> => ({
        // Over-length AND placeholder for notes; placeholder for messages — either way
        // the deterministic validators must catch it.
        message:
          args.target === 'connection-note'
            ? 'Hi {{firstName}}, ' + 'x'.repeat(250)
            : 'Hello {{name}}, great to connect.',
        confidence: 0.95,
        concern: ''
      }),
      draftThreadReply: async (): Promise<Draft> => ({
        message: 'Hello {{name}}.',
        confidence: 0.9,
        concern: ''
      })
    } as unknown as AiCli

    const runner = new CampaignRunner({
      store,
      governor: new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM, dryRun: true }),
      driver: new DryRunDriver(() => {}),
      withdrawDriver: noopWithdrawDriver,
      claude: badClaude,
      tier: 'sales-navigator',
      log: () => {},
      onProspectUpdate: () => {},
      onProgress: () => {}
    })
    await runner.run(campaign)

    const prospects = store.listProspects(campaign.id)
    // Nobody should have been "sent" — every draft was defective.
    expect(prospects.filter((p) => p.status === 'sent')).toHaveLength(0)
    expect(prospects.some((p) => p.status === 'needs-review')).toBe(true)
  })

  it('skips cold prospects in a generic campaign with no template', async () => {
    const campaign = makeCampaign({ type: 'generic', genericTemplate: '' })
    seed(campaign.id, 5)

    await runnerFor(campaign).run(campaign)

    const prospects = store.listProspects(campaign.id)
    // not-connected prospects have no template to send, so they're skipped; connected
    // ones with a thread go through Claude and can send.
    expect(prospects.some((p) => p.status === 'skipped')).toBe(true)
  })
})

// A controllable driver: every prospect is 'not-connected' (connection-note path) and every
// send succeeds, recording the URL it was asked to send to.
function recordingDriver(sends: string[]): import('../src/main/driver/driver.js').Driver {
  return {
    setAbortSignal: () => {},
    setEngagementPermission: () => {},
    setComposeContext: () => {},
    getProspectState: async () => 'not-connected',
    readThread: async () => [],
    sendConnectionRequest: async (url: string) => {
      sends.push(url)
      return { ok: true }
    },
    sendMessage: async (url: string) => {
      sends.push(url)
      return { ok: true }
    },
    doNoiseAction: async () => {}
  } as unknown as import('../src/main/driver/driver.js').Driver
}

function runnerWith(
  campaign: Campaign,
  driver: import('../src/main/driver/driver.js').Driver,
  claude: AiCli,
  tier: import('../src/shared/types.js').AccountTier = 'sales-navigator'
): CampaignRunner {
  return new CampaignRunner({
    store,
    governor: new Governor(store, { tier, accountAgeDays: 400, now: () => WED_11AM, dryRun: true }),
    driver,
    withdrawDriver: noopWithdrawDriver,
    claude,
    tier,
    log: () => {},
    onProspectUpdate: () => {},
    onProgress: () => {}
  })
}

describe('campaign runner — approvals and skips', () => {
  it('sends a draft that is APPROVED mid-run, in the same run (regression: approve did nothing)', async () => {
    const campaign = makeCampaign()
    seed(campaign.id, 2)
    const [A, B] = store.listProspects(campaign.id)

    const sends: string[] = []
    let approvedA = false
    // A's first draft is low-confidence → held for review. While B is being drafted (i.e.
    // mid-run, after A is already parked in review), the user "approves" A. The dynamic
    // re-select must then pick A back up and send it before the run ends.
    const claude = {
      setUsageContext: () => {},
    setModel: () => {},
      draftFromTranscript: async (args: { name: string }): Promise<Draft> => {
        if (args.name === B!.name && !approvedA) {
          store.updateProspect(A!.id, {
            status: 'pending',
            approved: true,
            connectionNote: 'Enjoyed the chat about scaling to 40 — worth 20 minutes next week?',
            reviewReason: null
          })
          approvedA = true
        }
        const low = args.name === A!.name
        return {
          message: 'Enjoyed the chat about scaling to 40 — worth 20 minutes next week?',
          confidence: low ? 0.2 : 0.95,
          concern: low ? 'thin transcript' : ''
        }
      },
      draftThreadReply: async (): Promise<Draft> => ({ message: 'x', confidence: 0.95, concern: '' })
    } as unknown as AiCli

    await runnerWith(campaign, recordingDriver(sends), claude).run(campaign)

    const aAfter = store.getProspect(A!.id)!
    expect(aAfter.status).toBe('sent')
    expect(sends).toContain(A!.linkedinUrl)
  })

  it('does not message a connected prospect twice across a resume (no double-send)', async () => {
    const campaign = makeCampaign()
    seed(campaign.id, 1)
    const [only] = store.listProspects(campaign.id)

    const sends: string[] = []
    const driver = {
      ...recordingDriver(sends),
      getProspectState: async () => 'connected-no-thread' as const
    } as unknown as import('../src/main/driver/driver.js').Driver

    await runnerWith(campaign, driver, fakeClaude()).run(campaign)
    expect(store.getProspect(only!.id)!.status).toBe('sent')
    expect(sends).toHaveLength(1)

    // Resume: a 'sent' prospect is terminal and must never be re-selected and re-messaged.
    await runnerWith(campaign, driver, fakeClaude()).run(campaign)
    expect(sends).toHaveLength(1)
  })

  it('counts an invite ONLY when it actually sends — a failed attempt must not inflate the tally', async () => {
    const campaign = makeCampaign({ type: 'transcript' })
    seed(campaign.id, 2)
    const [A, B] = store.listProspects(campaign.id)
    // Both pre-approved with a stored note + state, so they go straight to send (no review gate).
    for (const p of [A!, B!]) {
      store.updateProspect(p.id, {
        status: 'pending',
        approved: true,
        state: 'not-connected',
        connectionNote: 'Enjoyed the chat about scaling to 40 — worth 20 minutes next week?',
        confidence: 1
      })
    }

    // A's invite fails to go out (e.g. the dialog never opened); B's succeeds.
    const driver = {
      ...recordingDriver([]),
      getProspectState: async () => 'not-connected' as const,
      sendConnectionRequest: async (url: string) =>
        url === A!.linkedinUrl
          ? { ok: false, reason: 'The connection dialog did not open — skipped this one.' }
          : { ok: true }
    } as unknown as import('../src/main/driver/driver.js').Driver

    await runnerWith(campaign, driver, fakeClaude()).run(campaign)

    // B actually sent; A did not. Exactly ONE invite recorded — the old per-attempt recording
    // would have counted 2 (both attempts), which is how 20 piled up from 2 real sends.
    expect(store.getProspect(B!.id)!.status).toBe('sent')
    expect(store.pendingInviteCount()).toBe(1)
  })

  it('drafts a reply for a connected prospect with a conversation, but HOLDS it for review (never auto-sends into a thread)', async () => {
    const campaign = makeCampaign({ type: 'transcript' })
    seed(campaign.id, 1)
    const [only] = store.listProspects(campaign.id)

    const sends: string[] = []
    const driver = {
      ...recordingDriver(sends),
      getProspectState: async () => 'connected-with-thread' as const,
      readThread: async () => [{ fromThem: true, text: 'Sure, talk next week.' }]
    } as unknown as import('../src/main/driver/driver.js').Driver

    await runnerWith(campaign, driver, fakeClaude()).run(campaign)

    // An existing conversation is drafted (not skipped) but held — the human must read what the
    // other person said before a reply goes out, so nothing is auto-sent into the thread.
    const p = store.getProspect(only!.id)!
    expect(p.status).toBe('needs-review')
    expect(p.directMessage).toBeTruthy()
    expect(sends).not.toContain(only!.linkedinUrl)
  })

  it('PAUSES the campaign (resumable) when Claude hits a rate limit — does not fail the prospect', async () => {
    const campaign = makeCampaign({ type: 'transcript' })
    seed(campaign.id, 2)
    const [A, B] = store.listProspects(campaign.id)

    const notices: Array<{ title: string; message: string }> = []
    const sends: string[] = []
    const claude = {
      setUsageContext: () => {},
    setModel: () => {},
      draftFromTranscript: async (): Promise<Draft> => {
        throw new Error('The Claude CLI reported an error: rate limit exceeded (429). Please try again later.')
      },
      draftThreadReply: async (): Promise<Draft> => ({ message: 'x', confidence: 0.9, concern: '' })
    } as unknown as AiCli

    const runner = new CampaignRunner({
      store,
      governor: new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM, dryRun: true }),
      driver: recordingDriver(sends),
      withdrawDriver: noopWithdrawDriver,
      claude,
      tier: 'sales-navigator',
      log: () => {},
      onProspectUpdate: () => {},
      onProgress: () => {},
      onNotice: (n) => notices.push(n)
    })
    await runner.run(campaign)

    // The rate-limited prospect is put BACK to pending (retried on resume), never 'failed', and
    // nothing was sent. The campaign is left 'paused' (resumable), not 'stopped'/'done', with a
    // one-off notice explaining why.
    expect(store.getProspect(A!.id)!.status).toBe('pending')
    expect(store.getProspect(B!.id)!.status).toBe('pending')
    expect(sends).toHaveLength(0)
    expect(store.getCampaign(campaign.id)!.status).toBe('paused')
    expect(notices.some((n) => /limit/i.test(n.message))).toBe(true)
  })

  it('PAUSES and signals the app to auto-resume when the internet drops — does not fail the prospect', async () => {
    const campaign = makeCampaign({ type: 'transcript' })
    seed(campaign.id, 2)
    const [A, B] = store.listProspects(campaign.id)

    const sends: string[] = []
    let networkDownCalls = 0
    const driver = {
      ...recordingDriver(sends),
      // The very first profile visit fails with a Chromium internet error.
      getProspectState: async () => {
        throw new Error("ERR_INTERNET_DISCONNECTED (-106) loading 'https://www.linkedin.com/in/x/'")
      }
    } as unknown as import('../src/main/driver/driver.js').Driver

    const runner = new CampaignRunner({
      store,
      governor: new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM, dryRun: true }),
      driver,
      withdrawDriver: noopWithdrawDriver,
      claude: fakeClaude(),
      tier: 'sales-navigator',
      log: () => {},
      onProspectUpdate: () => {},
      onProgress: () => {},
      onNetworkDown: () => {
        networkDownCalls++
      }
    })
    await runner.run(campaign)

    // The prospect is put back to 'pending' (not 'failed'), nothing was sent, the app was told to
    // watch for reconnection, and the campaign is left 'paused' (resumable).
    expect(store.getProspect(A!.id)!.status).toBe('pending')
    expect(store.getProspect(B!.id)!.status).toBe('pending')
    expect(sends).toHaveLength(0)
    expect(networkDownCalls).toBeGreaterThan(0)
    expect(store.getCampaign(campaign.id)!.status).toBe('paused')
  })

  it('never calls the AI for skipped prospects, and calls it once with the right type for sendable ones (usage saver)', async () => {
    const draftSpy = vi.fn(async (_args: { target: string }): Promise<Draft> => ({
      message: 'Enjoyed the chat about scaling to 40 — worth 20 minutes next week?',
      confidence: 0.95,
      concern: ''
    }))
    const claude = {
      setUsageContext: () => {},
    setModel: () => {},
      draftFromTranscript: draftSpy,
      draftThreadReply: vi.fn(async (): Promise<Draft> => ({ message: 'x', confidence: 0.9, concern: '' }))
    } as unknown as AiCli

    const runForState = async (s: string): Promise<void> => {
      draftSpy.mockClear()
      const campaign = makeCampaign({ type: 'transcript' })
      seed(campaign.id, 1)
      const driver = {
        ...recordingDriver([]),
        getProspectState: async () => s
      } as unknown as import('../src/main/driver/driver.js').Driver
      await runnerWith(campaign, driver, claude).run(campaign)
    }

    // Skip states must NOT invoke the model. (connected-with-thread is NOT a skip — it now
    // continues the conversation, so it's excluded here.)
    for (const s of ['unreachable', 'invite-pending', 'not-connectable']) {
      await runForState(s)
      expect(draftSpy, `state "${s}" must not draft`).not.toHaveBeenCalled()
    }

    // Sendable states: exactly one call, asking only for the type that fits the state.
    await runForState('not-connected')
    expect(draftSpy).toHaveBeenCalledTimes(1)
    expect(draftSpy.mock.calls[0]?.[0]?.target).toBe('connection-note')

    await runForState('connected-no-thread')
    expect(draftSpy).toHaveBeenCalledTimes(1)
    expect(draftSpy.mock.calls[0]?.[0]?.target).toBe('direct-message')
  })

  it('sends an approved draft using the stored state, without re-visiting the profile', async () => {
    const campaign = makeCampaign({ type: 'transcript' })
    seed(campaign.id, 1)
    const [only] = store.listProspects(campaign.id)
    // Post-review state: approved, requeued, state already known, note stored.
    store.updateProspect(only!.id, {
      status: 'pending',
      approved: true,
      state: 'not-connected',
      connectionNote: 'Enjoyed the chat about scaling to 40 — worth 20 minutes next week?',
      confidence: 1
    })

    const getStateSpy = vi.fn(async () => 'not-connected' as const)
    const sends: string[] = []
    const driver = {
      ...recordingDriver(sends),
      getProspectState: getStateSpy
    } as unknown as import('../src/main/driver/driver.js').Driver

    await runnerWith(campaign, driver, fakeClaude()).run(campaign)

    expect(getStateSpy).not.toHaveBeenCalled() // did NOT re-visit the profile
    expect(sends).toContain(only!.linkedinUrl) // the approved invite was sent
    expect(store.getProspect(only!.id)!.status).toBe('sent')
  })

  it('re-queues a prospect WITH its draft when paused mid-send (regression: stranded "sending" broke resume)', async () => {
    const campaign = makeCampaign({ type: 'transcript' })
    seed(campaign.id, 2)
    const [A, B] = store.listProspects(campaign.id)
    // Both have a stored draft already (the exact situation when Pause lands mid-typing).
    for (const p of [A!, B!]) {
      store.updateProspect(p.id, {
        status: 'pending',
        approved: true,
        state: 'not-connected',
        connectionNote: 'Enjoyed the chat about scaling to 40. Worth 20 minutes next week?',
        confidence: 1
      })
    }

    // The driver's abort rejection fires mid-send for A — exactly what Pause during typing does.
    const sends: string[] = []
    const driver = {
      ...recordingDriver(sends),
      getProspectState: async () => 'not-connected' as const,
      sendConnectionRequest: async (url: string) => {
        if (url === A!.linkedinUrl) throw new Error('aborted')
        sends.push(url)
        return { ok: true }
      }
    } as unknown as import('../src/main/driver/driver.js').Driver

    await runnerWith(campaign, driver, fakeClaude()).run(campaign)

    // A goes BACK to the queue — not stranded in 'sending', not failed — with the drafted note
    // kept, so the user can edit it while paused and a resume retries exactly here.
    const aAfter = store.getProspect(A!.id)!
    expect(aAfter.status).toBe('pending')
    expect(aAfter.connectionNote).toBeTruthy()
    expect(aAfter.reviewReason).toMatch(/paused/i)
    // Nothing after the pause point was touched, and the campaign is resumable.
    expect(store.getProspect(B!.id)!.status).toBe('pending')
    expect(sends).toHaveLength(0)
    expect(store.getCampaign(campaign.id)!.status).toBe('paused')
  })

  it('tells the drafter NOT to claim a call for a pointers prospect, and holds a draft that does anyway', async () => {
    const campaign = makeCampaign({ type: 'transcript' })
    seed(campaign.id, 1)
    const [only] = store.listProspects(campaign.id)
    // A researched prospect: never called, context is a personalization pointer.
    store.updateProspect(only!.id, {
      contextKind: 'pointers',
      transcript: 'They are hiring a support lead right now.',
      callDate: undefined
    })

    // The model misbehaves and writes call language anyway. The deterministic validator must
    // catch it — the model's own 0.95 confidence must not be enough to send it.
    const seenArgs: Array<{ contextKind?: string; daysSinceCall?: number }> = []
    const claude = {
      setUsageContext: () => {},
    setModel: () => {},
      draftFromTranscript: async (args: { contextKind?: string; daysSinceCall?: number }): Promise<Draft> => {
        seenArgs.push({ contextKind: args.contextKind, daysSinceCall: args.daysSinceCall })
        return {
          message: 'Hey Prospect, great speaking with you last week. Worth 20 minutes?',
          confidence: 0.95,
          concern: ''
        }
      },
      draftThreadReply: async (): Promise<Draft> => ({ message: 'x', confidence: 0.9, concern: '' })
    } as unknown as AiCli

    const sends: string[] = []
    await runnerWith(campaign, recordingDriver(sends), claude).run(campaign)

    // The drafter was told this is a pointers prospect, and given NO call recency framing.
    expect(seenArgs[0]?.contextKind).toBe('pointers')
    expect(seenArgs[0]?.daysSinceCall).toBeUndefined()
    // Nothing was sent; it is waiting for a human because it claimed a call that never happened.
    const p = store.getProspect(only!.id)!
    expect(p.status).toBe('needs-review')
    expect(p.reviewReason).toMatch(/already spoke|never/i)
    expect(sends).toHaveLength(0)
  })

  it('REGRESSION: an unreadable profile is RETRYABLE, never a silent "nothing to send" skip', async () => {
    // Every "not-connectable" in the real logs turned out to be a page the tool failed to read
    // (no action bar, no ⋯, no degree badge) — real prospects dropped for good. An unreadable
    // page must land in the retryable bucket instead.
    const campaign = makeCampaign()
    seed(campaign.id, 1)
    const [only] = store.listProspects(campaign.id)

    const sends: string[] = []
    const driver = {
      ...recordingDriver(sends),
      getProspectState: async () => 'unreadable' as const
    } as unknown as import('../src/main/driver/driver.js').Driver

    await runnerWith(campaign, driver, fakeClaude()).run(campaign)

    const p = store.getProspect(only!.id)!
    expect(p.status).toBe('failed') // retryable, NOT 'skipped'
    expect(p.reviewReason).toMatch(/couldn't read|retried/i)
    expect(sends).toHaveLength(0)
  })

  it('HALTS (persisted) when LinkedIn signs the session out — and never retries or re-logins', async () => {
    // A forced logout is a safety event, not a transient error. Automating the obvious recovery
    // ("log back in and carry on") is what turns one dropped session into a string of
    // re-authentications, which is the pattern that gets accounts restricted.
    const campaign = makeCampaign()
    seed(campaign.id, 3)
    const [A, B] = store.listProspects(campaign.id)

    const sends: string[] = []
    let visits = 0
    const driver = {
      ...recordingDriver(sends),
      getProspectState: async () => {
        visits++
        throw new SessionLost()
      }
    } as unknown as import('../src/main/driver/driver.js').Driver

    await runnerWith(campaign, driver, fakeClaude()).run(campaign)

    // Stopped dead on the FIRST logout — it did not walk the rest of the queue.
    expect(visits).toBe(1)
    expect(sends).toHaveLength(0)
    // The prospect is back in the queue (nothing was sent to them), not failed.
    expect(store.getProspect(A!.id)!.status).toBe('pending')
    expect(store.getProspect(B!.id)!.status).toBe('pending')
    // The breaker is PERSISTED, so a restart cannot bypass it, and the campaign is halted.
    expect(store.haltState().halted).toBe(true)
    expect(store.haltState().reason).toMatch(/signed this session out/i)
    expect(store.getCampaign(campaign.id)!.status).toBe('halted')

    // And a resume attempt is refused by the governor while the halt stands.
    const gov = new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM })
    const decision = gov.request('profile-view')
    expect(decision.allow).toBe(false)
    expect(decision.allow === false && decision.halted).toBe(true)
  })

  it('a DRY RUN takes zero LinkedIn actions — it never runs the invite-withdrawal pass', async () => {
    // soul.md non-negotiable #6. The withdrawal pass used to run against the LIVE driver even in a
    // dry run, so the user's own safe-testing mode was quietly navigating the real account.
    const campaign = makeCampaign({ dryRun: true, withdrawStaleInvites: true, withdrawOlderThanDays: 30 })
    seed(campaign.id, 1)

    let withdrawCalls = 0
    const withdrawDriver = {
      withdrawStalePendingInvites: async () => {
        withdrawCalls++
        return []
      }
    } as unknown as import('../src/main/driver/driver.js').LinkedInDriver

    const runner = new CampaignRunner({
      store,
      governor: new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM, dryRun: true }),
      driver: recordingDriver([]),
      withdrawDriver,
      claude: fakeClaude(),
      tier: 'sales-navigator',
      log: () => {},
      onProspectUpdate: () => {},
      onProgress: () => {}
    })
    await runner.run(campaign)

    expect(withdrawCalls).toBe(0)
  })

  it('meters every withdrawal against the governor instead of running unbounded', async () => {
    // soul.md non-negotiable #2 — the withdrawal path used to reach the driver unmetered.
    const campaign = makeCampaign({ dryRun: false, withdrawStaleInvites: true, withdrawOlderThanDays: 30 })
    seed(campaign.id, 1)

    const withdrawDriver = {
      withdrawStalePendingInvites: async (opts: { onWithdrawn?: () => void }) => {
        // Three real withdrawals happen inside the pass.
        opts.onWithdrawn?.()
        opts.onWithdrawn?.()
        opts.onWithdrawn?.()
        return []
      }
    } as unknown as import('../src/main/driver/driver.js').LinkedInDriver

    const governor = new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM })
    const runner = new CampaignRunner({
      store,
      governor,
      driver: recordingDriver([]),
      withdrawDriver,
      claude: fakeClaude(),
      tier: 'sales-navigator',
      log: () => {},
      onProspectUpdate: () => {},
      onProgress: () => {}
    })
    await runner.run(campaign)

    // Each withdrawal drew on the real invite budget, so the ledger reflects them.
    expect(store.countActionsSince('connection-request', 0)).toBeGreaterThanOrEqual(3)
  })

  it('a LIKES-ONLY campaign never sends a message or a connection request', async () => {
    const campaign = makeCampaign({ actions: { messaging: false, likes: true, comments: false } })
    seed(campaign.id, 2)

    const sends: string[] = []
    const liked: string[] = []
    const driver = {
      ...recordingDriver(sends),
      getProspectState: async () => 'not-connected' as const,
      readRecentPosts: async () => [
        {
          id: 'urn:li:activity:1',
          text: 'We rebuilt how our support team handles escalations this quarter and the biggest surprise was that ownership, not triage, was the bottleneck. Writing up what worked for anyone scaling a team.',
          age: '3d',
          repost: false,
          alreadyLiked: false
        }
      ],
      likePost: async (_url: string, id: string) => {
        liked.push(id)
        return { ok: true }
      }
    } as unknown as import('../src/main/driver/driver.js').Driver

    const claude = {
      ...fakeClaude(),
      judgePostRelevance: async () => ({ postId: 'urn:li:activity:1', action: 'like' as const, reason: 'relevant' })
    } as unknown as AiCli

    await runnerWith(campaign, driver, claude).run(campaign)

    expect(liked.length).toBeGreaterThan(0) // it did engage
    expect(sends).toHaveLength(0) // and messaged nobody
    for (const p of store.listProspects(campaign.id)) {
      expect(['sent', 'skipped']).toContain(p.status)
      expect(p.category).toBe('commented') // engagement-only
    }
  })

  it('a MESSAGING-ONLY campaign never reads posts or likes anything', async () => {
    const campaign = makeCampaign({ actions: { messaging: true, likes: false, comments: false } })
    seed(campaign.id, 1)

    const sends: string[] = []
    let postsRead = 0
    const driver = {
      ...recordingDriver(sends),
      // Connected with no thread → a direct message, which sends without a review gate
      // (connection NOTES are held by design, so they would prove nothing here).
      getProspectState: async () => 'connected-no-thread' as const,
      readRecentPosts: async () => {
        postsRead++
        return []
      }
    } as unknown as import('../src/main/driver/driver.js').Driver

    await runnerWith(campaign, driver, fakeClaude()).run(campaign)

    expect(postsRead).toBe(0) // engagement never even looked
    expect(sends.length).toBeGreaterThan(0)
  })

  it('an engagement-only campaign visits with forMessaging:false (no message overlay)', async () => {
    const campaign = makeCampaign({ actions: { messaging: false, likes: true, comments: false } })
    seed(campaign.id, 1)

    const seen: Array<{ forMessaging?: boolean } | undefined> = []
    const driver = {
      ...recordingDriver([]),
      getProspectState: async (_url: string, opts?: { forMessaging?: boolean }) => {
        seen.push(opts)
        return 'connected-no-thread' as const
      },
      readRecentPosts: async () => []
    } as unknown as import('../src/main/driver/driver.js').Driver

    await runnerWith(campaign, driver, fakeClaude()).run(campaign)

    expect(seen.length).toBeGreaterThan(0)
    for (const opts of seen) expect(opts?.forMessaging).toBe(false)
  })

  it('a messaging campaign visits with forMessaging:true (reads the thread)', async () => {
    const campaign = makeCampaign({ actions: { messaging: true, likes: false, comments: false } })
    seed(campaign.id, 1)

    const seen: Array<{ forMessaging?: boolean } | undefined> = []
    const driver = {
      ...recordingDriver([]),
      getProspectState: async (_url: string, opts?: { forMessaging?: boolean }) => {
        seen.push(opts)
        return 'connected-no-thread' as const
      }
    } as unknown as import('../src/main/driver/driver.js').Driver

    await runnerWith(campaign, driver, fakeClaude()).run(campaign)

    expect(seen.length).toBeGreaterThan(0)
    for (const opts of seen) expect(opts?.forMessaging).toBe(true)
  })

  it('on a FREE tier, a connection invite still carries its personalized note (note-sending is not tier-gated)', async () => {
    const campaign = makeCampaign({ type: 'transcript' })
    seed(campaign.id, 1)
    const [only] = store.listProspects(campaign.id)
    // Pre-approved invite (connection notes are held for review by default; the approved path sends
    // the stored note directly, which is the path where the old free-tier gate used to strip it).
    store.updateProspect(only!.id, {
      status: 'pending',
      approved: true,
      state: 'not-connected',
      connectionNote: 'Enjoyed the chat about scaling to 40 — worth 20 minutes next week?',
      confidence: 1
    })

    const notes: Array<string | null> = []
    const driver = {
      ...recordingDriver([]),
      getProspectState: async () => 'not-connected' as const,
      sendConnectionRequest: async (_url: string, note: string | null) => {
        notes.push(note)
        return { ok: true }
      }
    } as unknown as import('../src/main/driver/driver.js').Driver

    await runnerWith(campaign, driver, fakeClaude(), 'free').run(campaign)

    expect(notes).toHaveLength(1)
    expect(notes[0]).toBeTruthy() // the note was NOT stripped just because the tier read as free
  })

  // Regression: engagement navigates AWAY from the profile (the activity feed via "Show all", and a
  // post's own /feed/update/ page to like or comment). Nothing brought the driver back, so the send
  // step then hunted for the Message button on a POST page, failed three times and skipped the
  // person — a real run showed `DIAG url=/feed/update/urn:li:activity:…` with the only editable box
  // on the page being that post's COMMENT editor.
  it('returns to the profile after engagement, BEFORE messaging', async () => {
    const campaign = makeCampaign({ actions: { messaging: true, likes: true, comments: false } })
    seed(campaign.id, 1)
    const [only] = store.listProspects(campaign.id)

    const order: string[] = []
    const sends: string[] = []
    const driver = {
      ...recordingDriver(sends),
      getProspectState: async () => 'connected-no-thread' as const,
      readRecentPosts: async () => {
        order.push('read-posts')
        return []
      },
      returnToProfile: async (url: string) => {
        order.push(`return:${url}`)
      },
      sendMessage: async (url: string) => {
        order.push('send')
        sends.push(url)
        return { ok: true }
      }
    } as unknown as import('../src/main/driver/driver.js').Driver

    await runnerWith(campaign, driver, fakeClaude()).run(campaign)

    // The profile must be restored between reading their posts and sending.
    expect(order).toEqual(['read-posts', `return:${only!.linkedinUrl}`, 'send'])
  })

  it('a campaign with NO actions selected does nothing to anyone', async () => {
    const campaign = makeCampaign({ actions: { messaging: false, likes: false, comments: false } })
    seed(campaign.id, 2)

    const sends: string[] = []
    await runnerWith(campaign, recordingDriver(sends), fakeClaude()).run(campaign)

    expect(sends).toHaveLength(0)
    for (const p of store.listProspects(campaign.id)) expect(p.status).toBe('skipped')
  })

  it('skips a not-connectable prospect (InMail-only) without sending', async () => {
    const campaign = makeCampaign()
    seed(campaign.id, 1)
    const [only] = store.listProspects(campaign.id)

    const sends: string[] = []
    const driver = {
      ...recordingDriver(sends),
      getProspectState: async () => 'not-connectable' as const
    } as unknown as import('../src/main/driver/driver.js').Driver

    await runnerWith(campaign, driver, fakeClaude()).run(campaign)

    expect(store.getProspect(only!.id)!.status).toBe('skipped')
    expect(sends).toHaveLength(0)
  })
})
