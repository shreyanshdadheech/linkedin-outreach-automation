// The governor is the safety core — if it's wrong, the account is at risk. These tests
// run against a fake clock so the rolling 7-day window, the warm-up ramp, working hours,
// and the circuit breakers are all deterministic.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/main/store.js'
import { Governor } from '../src/main/governor.js'
import { WEEKLY_INVITE_CAP } from '../src/main/limits.js'

let dir: string
let store: Store

// A Wednesday at 11:00 local — squarely inside working hours, mid-week.
const WED_11AM = new Date(2026, 6, 15, 11, 0, 0).getTime()

// Store shares the governor's fake clock, so seeded actions land on the same "today"
// the governor is reasoning about.
function makeStore(): Store {
  dir = mkdtempSync(join(tmpdir(), 'gov-'))
  return new Store(dir, () => WED_11AM)
}

beforeEach(() => {
  store = makeStore()
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('working-hours schedule', () => {
  it('allows action mid-morning on a weekday', () => {
    const gov = new Governor(store, { tier: 'premium', accountAgeDays: 400, now: () => WED_11AM })
    expect(gov.request('profile-view').allow).toBe(true)
  })

  // The working-hours window was widened to the full day so evening/late runs aren't parked
  // for hours (the 2–3 min inter-action pacing + daily caps are the real protection).
  it('allows early morning now the window is full-day', () => {
    const early = new Date(2026, 6, 15, 7, 30).getTime()
    const gov = new Governor(store, { tier: 'premium', accountAgeDays: 400, now: () => early })
    expect(gov.request('connection-request').allow).toBe(true)
  })

  it('allows late evening now the window is full-day', () => {
    const late = new Date(2026, 6, 15, 23, 30).getTime()
    const gov = new Governor(store, { tier: 'premium', accountAgeDays: 400, now: () => late })
    expect(gov.request('connection-request').allow).toBe(true)
  })

  it('runs on the weekend (weekendMode is "run")', () => {
    const saturday = new Date(2026, 6, 18, 11, 0).getTime()
    const gov = new Governor(store, { tier: 'premium', accountAgeDays: 400, now: () => saturday })
    const d = gov.request('connection-request')
    expect(d.allow).toBe(true)
  })

  it('no longer pauses at midday (lunch pause disabled)', () => {
    const lunch = new Date(2026, 6, 15, 13, 30).getTime()
    const gov = new Governor(store, { tier: 'premium', accountAgeDays: 400, now: () => lunch })
    expect(gov.request('connection-request').allow).toBe(true)
  })
})

describe('rolling 7-day invite window', () => {
  it('blocks once the weekly cap is hit', () => {
    const gov = new Governor(store, { tier: 'premium', accountAgeDays: 400, now: () => WED_11AM })
    for (let i = 0; i < WEEKLY_INVITE_CAP; i++) {
      store.recordAction('connection-request', 'c', `p${i}`)
    }
    const d = gov.request('connection-request')
    expect(d.allow).toBe(false)
    if (!d.allow) expect(d.reason).toMatch(/7-day/i)
  })

  it('frees up slots as old invites age past 7 days', () => {
    const eightDaysAgo = WED_11AM - 8 * 24 * 60 * 60 * 1000

    // Record a full week's worth of invites, but with the store's clock set to 8 days
    // ago, so they carry old timestamps.
    const tdir = mkdtempSync(join(tmpdir(), 'gov-roll-'))
    try {
      const oldStore = new Store(tdir, () => eightDaysAgo)
      for (let i = 0; i < WEEKLY_INVITE_CAP; i++) {
        oldStore.recordAction('connection-request', 'c', `old${i}`)
      }

      // Reopen the same data with the clock at "now". Those invites are now 8 days old,
      // outside the rolling 7-day window, so a fresh invite must be allowed again.
      const nowStore = new Store(tdir, () => WED_11AM)
      const gov = new Governor(nowStore, { tier: 'premium', accountAgeDays: 400, now: () => WED_11AM })
      expect(nowStore.countActionsSince('connection-request', WED_11AM - 7 * 24 * 60 * 60 * 1000)).toBe(0)
      expect(gov.request('connection-request').allow).toBe(true)
    } finally {
      rmSync(tdir, { recursive: true, force: true })
    }
  })
})

describe('daily caps', () => {
  it('enforces the daily message cap', () => {
    const gov = new Governor(store, { tier: 'premium', accountAgeDays: 400, now: () => WED_11AM })
    for (let i = 0; i < 100; i++) store.recordAction('message', 'c', `p${i}`)
    const d = gov.request('message')
    expect(d.allow).toBe(false)
  })

  it('does not count a message against the connection-request budget (they are separate)', () => {
    const gov = new Governor(store, { tier: 'premium', accountAgeDays: 400, now: () => WED_11AM })
    // Send a pile of messages; invites must still be fully available.
    for (let i = 0; i < 60; i++) store.recordAction('message', 'c', `m${i}`)
    expect(gov.request('connection-request').allow).toBe(true)
    expect(gov.usage().invitesToday).toBe(0)
  })

  it('counts thread reads against the profile-view budget', () => {
    const gov = new Governor(store, { tier: 'free', accountAgeDays: 400, now: () => WED_11AM })
    for (let i = 0; i < 45; i++) store.recordAction('profile-view', 'c', `p${i}`)
    for (let i = 0; i < 45; i++) store.recordAction('thread-read', 'c', `t${i}`)
    // 90 combined = the free-tier profile-view cap.
    expect(gov.request('profile-view').allow).toBe(false)
  })
})

describe('warm-up ramp', () => {
  it('caps a brand-new account far below the steady-state limit', () => {
    const gov = new Governor(store, { tier: 'premium', accountAgeDays: 5, now: () => WED_11AM })
    // Week 0 of the ramp is 5/day; with jitter the cap is at most 5.
    expect(gov.inviteCapToday()).toBeLessThanOrEqual(5)
  })

  it('treats unknown account age as brand new (conservative)', () => {
    const gov = new Governor(store, { tier: 'premium', accountAgeDays: null, now: () => WED_11AM })
    expect(gov.inviteCapToday()).toBeLessThanOrEqual(5)
  })

  it('lets a mature account use the full steady-state cap', () => {
    const gov = new Governor(store, { tier: 'premium', accountAgeDays: 400, now: () => WED_11AM })
    // Steady-state daily invite cap is 18; jitter takes 80-100% of it.
    expect(gov.inviteCapToday()).toBeGreaterThanOrEqual(14)
    expect(gov.inviteCapToday()).toBeLessThanOrEqual(18)
  })
})

describe('acceptance-rate circuit breaker (disabled — unmeasurable)', () => {
  // The breaker is deliberately OFF: a sent invite is stored as accepted:false = PENDING, not
  // declined, and nothing ever marks acceptance, so any computed rate is ~0% and would falsely
  // halt every campaign once 20 invites are out. These tests lock in that pending invites do NOT
  // trip a halt. maxPendingInvites is the active guard for the ignored-invite-backlog risk.
  it('does NOT halt on many pending (unaccepted) invites — pending is not declined', () => {
    // Seed 25 invites on Wednesday (all pending, 0% "accepted"), then ask on THURSDAY — so they're
    // in the acceptance sample but NOT in today's daily-cap count. This is the exact real-world
    // state that used to false-halt at the 20th invite; the old code halted here, the fix does not.
    for (let i = 0; i < 25; i++) store.recordInviteSent(`p${i}`)
    const THU_11AM = WED_11AM + 24 * 60 * 60 * 1000
    const gov = new Governor(store, { tier: 'premium', accountAgeDays: 400, now: () => THU_11AM })
    expect(gov.request('connection-request').allow).toBe(true)
  })
})

describe('global halt', () => {
  it('blocks every action type once tripped, and never auto-clears', () => {
    const gov = new Governor(store, { tier: 'premium', accountAgeDays: 400, now: () => WED_11AM })
    gov.trip('CAPTCHA detected')
    for (const t of ['profile-view', 'connection-request', 'message', 'thread-read'] as const) {
      const d = gov.request(t)
      expect(d.allow).toBe(false)
      if (!d.allow) expect(d.halted).toBe(true)
    }
    store.clearHalt()
    expect(gov.request('profile-view').allow).toBe(true)
  })

  it('never blocks noise actions (they are what make real actions look human)', () => {
    const gov = new Governor(store, { tier: 'premium', accountAgeDays: 400, now: () => WED_11AM })
    expect(gov.request('noise').allow).toBe(true)
  })
})

describe('dry run', () => {
  it('consults the governor but consumes no budget', () => {
    const gov = new Governor(store, { tier: 'premium', accountAgeDays: 400, now: () => WED_11AM, dryRun: true })
    gov.record('connection-request', 'c', 'p1')
    gov.record('connection-request', 'c', 'p2')
    // Nothing was actually recorded, so the count is still zero.
    expect(gov.usage().invitesToday).toBe(0)
  })

  it('a preview is not blocked by lunch, off-hours, or weekends', () => {
    const saturdayNight = new Date(2026, 6, 18, 2, 0).getTime() // weekend + the middle of the night
    const gov = new Governor(store, { tier: 'premium', accountAgeDays: 400, now: () => saturdayNight, dryRun: true })
    expect(gov.request('connection-request').allow).toBe(true)

    // The schedule is now 24/7, every day (working hours 0–24, weekendMode 'run'), so a live
    // run at the same moment is also allowed — the anti-ban protection is the pacing gap and
    // the daily caps, not the clock.
    const live = new Governor(store, { tier: 'premium', accountAgeDays: 400, now: () => saturdayNight })
    expect(live.request('connection-request').allow).toBe(true)
  })
})
