// Working hours in the user's chosen time zone, and the tool picking its own pauses back up.
//
// Every instant here is written in UTC on purpose: the laptop running the tests can be in any zone,
// and the point of the feature is that the laptop's zone no longer matters.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../src/main/humanize.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/humanize.js')>()
  return { ...actual, sleep: () => Promise.resolve(), nextActionDelayMs: () => 0, shouldDoNoiseAction: () => false }
})

import {
  blockAt,
  formatResumeTime,
  hoursContain,
  isValidTimeZone,
  nextOpen,
  startOfDay,
  startOfNextDay,
  zonedParts,
  type WorkingWindow
} from '../src/shared/schedule.js'
import { Store } from '../src/main/store.js'
import { Governor } from '../src/main/governor.js'
import { dailyCapsForTier } from '../src/main/limits.js'
import { DryRunDriver } from '../src/main/driver/dryrun.js'
import { CampaignRunner, classifyPause, type PauseKind } from '../src/main/runner.js'
import type { AiCli } from '../src/main/claude/cli.js'
import type { Campaign, ScheduleSettings } from '../src/shared/types.js'

const T = (iso: string): number => new Date(iso).getTime()
const NY = 'America/New_York'
const NO_BREAKS = { weekendPause: false, lunch: { startHour: 0, endHour: 0 } }
const nineToSix = (timeZone: string): WorkingWindow => ({ timeZone, startHour: 9, endHour: 18, ...NO_BREAKS })

describe('time zone arithmetic', () => {
  it('reads the wall clock in the chosen zone, not the laptop’s', () => {
    // 14:00 UTC on 14 Oct 2026 is 10:00 in New York (EDT, UTC-4) and 19:30 in India (UTC+5:30).
    expect(zonedParts(T('2026-10-14T14:00:00Z'), NY)).toMatchObject({ hour: 10, minute: 0, weekday: 3 })
    expect(zonedParts(T('2026-10-14T14:00:00Z'), 'Asia/Kolkata')).toMatchObject({ hour: 19, minute: 30 })
  })

  it('finds midnight correctly on both daylight-saving change days', () => {
    // Clocks spring forward on 8 Mar 2026: that day starts in EST (05:00Z), the next in EDT (04:00Z).
    expect(startOfDay(T('2026-03-08T12:00:00Z'), NY)).toBe(T('2026-03-08T05:00:00Z'))
    expect(startOfNextDay(T('2026-03-08T12:00:00Z'), NY)).toBe(T('2026-03-09T04:00:00Z'))
    // And fall back on 1 Nov 2026.
    expect(startOfDay(T('2026-11-01T12:00:00Z'), NY)).toBe(T('2026-11-01T04:00:00Z'))
    expect(startOfNextDay(T('2026-11-01T12:00:00Z'), NY)).toBe(T('2026-11-02T05:00:00Z'))
  })

  it('rejects a zone name the computer does not know', () => {
    expect(isValidTimeZone(NY)).toBe(true)
    expect(isValidTimeZone('Mars/Olympus_Mons')).toBe(false)
    expect(isValidTimeZone('')).toBe(false)
  })
})

describe('the working window', () => {
  it('opens at the next 9 AM in the chosen zone after hours, and later the same day before hours', () => {
    const w = nineToSix(NY)
    // 19:30 New York → tomorrow 09:00 New York.
    expect(blockAt(T('2026-10-14T23:30:00Z'), w)).toBe('after')
    expect(nextOpen(T('2026-10-14T23:30:00Z'), w)).toBe(T('2026-10-15T13:00:00Z'))
    // 07:00 New York → 09:00 the same day.
    expect(blockAt(T('2026-10-14T11:00:00Z'), w)).toBe('before')
    expect(nextOpen(T('2026-10-14T11:00:00Z'), w)).toBe(T('2026-10-14T13:00:00Z'))
    // Inside the window: now.
    expect(nextOpen(T('2026-10-14T14:00:00Z'), w)).toBe(T('2026-10-14T14:00:00Z'))
  })

  it('lands on the hour in a half-hour zone (India)', () => {
    // 18:30 in Kolkata → 09:00 Kolkata the next day, which is 03:30 UTC.
    expect(nextOpen(T('2026-10-14T13:00:00Z'), nineToSix('Asia/Kolkata'))).toBe(T('2026-10-15T03:30:00Z'))
  })

  it('supports an overnight window', () => {
    const w: WorkingWindow = { timeZone: NY, startHour: 22, endHour: 6, ...NO_BREAKS }
    expect(hoursContain(23, 22, 6)).toBe(true)
    expect(hoursContain(12, 22, 6)).toBe(false)
    // Noon New York → 22:00 New York the same day.
    expect(nextOpen(T('2026-10-14T16:00:00Z'), w)).toBe(T('2026-10-15T02:00:00Z'))
  })

  it('skips the weekend when weekends are off', () => {
    const w: WorkingWindow = { ...nineToSix(NY), weekendPause: true }
    // Saturday noon → Monday 09:00.
    expect(blockAt(T('2026-10-17T16:00:00Z'), w)).toBe('weekend')
    expect(nextOpen(T('2026-10-17T16:00:00Z'), w)).toBe(T('2026-10-19T13:00:00Z'))
  })

  it('treats 12 AM to 12 AM as all day', () => {
    const w: WorkingWindow = { timeZone: NY, startHour: 0, endHour: 24, ...NO_BREAKS }
    expect(blockAt(T('2026-10-14T07:00:00Z'), w)).toBeNull()
  })
})

describe('the governor in the chosen zone', () => {
  let dir: string
  let clock = 0
  let store: Store
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sched-'))
    store = new Store(dir, () => clock)
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const gov = (schedule: ScheduleSettings): Governor =>
    new Governor(store, { tier: 'premium', accountAgeDays: 400, now: () => clock, schedule })

  it('acts inside New York working hours and refuses outside them', () => {
    const ny = gov({ timeZone: NY, startHour: 9, endHour: 18 })
    clock = T('2026-10-14T14:00:00Z') // 10:00 New York
    expect(ny.request('profile-view').allow).toBe(true)

    clock = T('2026-10-14T23:30:00Z') // 19:30 New York
    const d = ny.request('profile-view')
    expect(d.allow).toBe(false)
    if (d.allow) return
    expect(d.reason).toBe('After working hours')
    expect(d.retryAt).toBe(T('2026-10-15T13:00:00Z'))
  })

  it('resets daily caps at midnight in the chosen zone', () => {
    const cap = dailyCapsForTier('premium').messages
    clock = T('2026-10-14T03:30:00Z') // 23:30 on the 13th in New York; 09:00 on the 14th in India
    for (let i = 0; i < cap; i++) store.recordAction('message', null, null)

    clock = T('2026-10-14T05:00:00Z') // 01:00 on the 14th in New York; 10:30 on the 14th in India
    // New York has crossed midnight since those messages: a fresh day.
    expect(gov({ timeZone: NY, startHour: 0, endHour: 24 }).request('message').allow).toBe(true)
    // In India it is still the same day: the cap holds until India's midnight.
    const india = gov({ timeZone: 'Asia/Kolkata', startHour: 0, endHour: 24 }).request('message')
    expect(india.allow).toBe(false)
    if (india.allow) return
    expect(india.retryAt).toBe(T('2026-10-14T18:30:00Z'))
  })

  it('schedules a daily-limit resume for the first working hour of the next day', () => {
    clock = T('2026-10-14T15:00:00Z') // 11:00 New York
    expect(gov({ timeZone: NY, startHour: 9, endHour: 18 }).resumeTime('daily-limit')).toBe(T('2026-10-15T13:00:00Z'))
  })
})

describe('resume wording', () => {
  it('says when, in the user’s own clock', () => {
    const now = T('2026-10-14T23:30:00Z') // Wednesday 19:30 New York
    expect(formatResumeTime(T('2026-10-15T13:00:00Z'), NY, now)).toMatch(/^tomorrow at 9:00\sAM \(New York time\)$/)
    expect(formatResumeTime(T('2026-10-15T00:30:00Z'), NY, now)).toMatch(/^at 8:30\sPM/)
    expect(formatResumeTime(T('2026-10-17T13:00:00Z'), NY, now)).toMatch(/^on Saturday at 9:00\sAM/)
    expect(formatResumeTime(now, NY, now)).toBe('in a moment')
  })
})

describe('classifying why a run paused', () => {
  it('maps each pause message the runner writes to the right kind', () => {
    expect(classifyPause('The internet connection was lost. The campaign is paused and will resume automatically when the connection is back.')).toBe('network')
    expect(classifyPause('Claude Code hit a usage or rate limit while drafting. The campaign is paused — resume it later (these limits usually reset within a few hours).')).toBe('ai-limit')
    expect(classifyPause('Daily invite cap reached (18/18)')).toBe('daily-limit')
    expect(classifyPause('Rolling 7-day invite cap reached (80/80)')).toBe('daily-limit')
    expect(classifyPause('The daily connection-request limit is reached, so 4 connection requests are being held.')).toBe('daily-limit')
    expect(classifyPause('After working hours')).toBe('hours')
    expect(classifyPause('Before working hours')).toBe('hours')
    expect(classifyPause('Weekend — paused until Monday morning')).toBe('hours')
    expect(classifyPause(null)).toBeNull()
  })
})

describe('a run that ends outside working hours', () => {
  let dir: string
  let store: Store
  const AFTER_HOURS = T('2026-10-14T23:30:00Z') // 19:30 New York
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sched-run-'))
    store = new Store(dir, () => AFTER_HOURS)
  })
  afterEach(() => {
    store.flushNow()
    rmSync(dir, { recursive: true, force: true })
  })

  function campaign(): Campaign {
    const c = store.createCampaign({
      status: 'draft',
      haltReason: null,
      config: {
        name: 'Hours test',
        type: 'transcript',
        goal: 'Reconnect.',
        toneBrief: '',
        styleGuide: null,
        genericTemplate: '',
        dryRun: false,
        withdrawStaleInvites: false,
        withdrawOlderThanDays: 30,
        actions: { connect: true, message: true, likes: false, comments: false }
      }
    })
    store.addProspects([
      {
        campaignId: c.id,
        name: 'Sam Ruiz',
        title: '',
        company: '',
        linkedinUrl: 'https://www.linkedin.com/in/sam-ruiz/',
        transcript: 'We spoke about scaling to 40 people.',
        state: 'unknown' as const,
        status: 'pending' as const,
        connectionNote: null,
        directMessage: null,
        confidence: null,
        approved: false,
        reviewReason: null,
        sentAt: null
      }
    ])
    return c
  }

  function runner(notices: string[], described: PauseKind[]): CampaignRunner {
    return new CampaignRunner({
      store,
      governor: new Governor(store, {
        tier: 'premium',
        accountAgeDays: 400,
        now: () => AFTER_HOURS,
        schedule: { timeZone: NY, startHour: 9, endHour: 18 }
      }),
      driver: new DryRunDriver(() => {}),
      withdrawDriver: { withdrawStalePendingInvites: async () => [] } as unknown as import('../src/main/driver/driver.js').LinkedInDriver,
      claude: { setUsageContext: () => {}, setModel: () => {}, providerLabel: 'Claude Code' } as unknown as AiCli,
      tier: 'premium',
      log: () => {},
      onProspectUpdate: () => {},
      onProgress: () => {},
      onNotice: (n) => notices.push(n.message),
      describeAutoResume: (kind) => {
        described.push(kind)
        return 'It will resume by itself tomorrow at 9:00 AM (New York time).'
      }
    })
  }

  it('pauses as an hours pause, touches nobody, and says when it resumes', async () => {
    const c = campaign()
    const notices: string[] = []
    const described: PauseKind[] = []
    const r = runner(notices, described)
    await r.run(c)
    expect(store.getCampaign(c.id)!.status).toBe('paused')
    expect(r.pauseKind()).toBe('hours')
    expect(described).toEqual(['hours'])
    expect(notices[0]).toContain('resume by itself tomorrow')
    expect(store.listProspects(c.id)[0]!.status).toBe('pending')
  })

  it('reports no pause kind when it was asked to stop, so a hand-made pause is never auto-resumed', async () => {
    const c = campaign()
    const notices: string[] = []
    const r = runner(notices, [])
    const done = r.run(c)
    r.stop()
    await done
    expect(r.pauseKind()).toBeNull()
    expect(notices).toEqual([])
  })
})

describe('auto-resume bookkeeping in the store', () => {
  let dir: string
  let store: Store
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sched-store-'))
    store = new Store(dir)
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('drops a pending resume the moment a campaign halts, stops or finishes', () => {
    for (const status of ['halted', 'stopped', 'done'] as const) {
      const c = store.createCampaign({ status: 'paused', haltReason: null, config: {} as Campaign['config'] })
      store.setCampaignAutoResume(c.id, { at: 1, why: 'daily-limit', attempts: 0 })
      store.setCampaignStatus(c.id, status, 'x')
      expect(store.getCampaign(c.id)!.autoResume).toBeNull()
    }
  })

  it('keeps it while the campaign is merely paused', () => {
    const c = store.createCampaign({ status: 'running', haltReason: null, config: {} as Campaign['config'] })
    store.setCampaignAutoResume(c.id, { at: 1, why: 'sleep', attempts: 0 })
    store.setCampaignStatus(c.id, 'paused')
    expect(store.getCampaign(c.id)!.autoResume).toEqual({ at: 1, why: 'sleep', attempts: 0 })
  })
})
