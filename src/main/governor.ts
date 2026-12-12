// The safety core. God rule 5 lives here.
//
// Every LinkedIn action must call `request()` first and may be told no. Nothing in this
// codebase is permitted to reach the driver without passing through here — a code path
// that skips the governor is a bug even if it appears to work, because it makes the
// account limits unenforceable.
//
// The clock is injected so this is unit-testable against a fake one; the rolling
// 7-day window and the warm-up ramp are the two things most worth testing, and both
// are untestable if we call Date.now() directly.

import {
  CIRCUIT_BREAKERS,
  DAILY_CAPS,
  NEW_ACCOUNT_DAYS,
  PACING,
  WARMUP_RAMP_INVITES_PER_DAY,
  WARMUP_WEEKS,
  WEEKLY_INVITE_CAP,
  dailyCapsForTier
} from './limits.js'
import { blockAt, dayKey, nextOpen, startOfDay, startOfNextDay, systemTimeZone, type WorkingWindow } from '../shared/schedule.js'
import type { Store } from './store.js'
import type { AccountTier, ActionType, GovernorDecision, LimitUsage, ScheduleSettings } from '../shared/types.js'

const DAY_MS = 24 * 60 * 60 * 1000
const WEEK_MS = 7 * DAY_MS

export interface GovernorOptions {
  tier: AccountTier
  /** Drives the warm-up ramp. Null means unknown, which we treat as new (conservative). */
  accountAgeDays: number | null
  now?: () => number
  /** Dry runs still consult the governor, but never consume budget. */
  dryRun?: boolean
  /** The user's working hours and zone. Unset = the laptop's zone and the defaults in limits.ts. */
  schedule?: ScheduleSettings
}

export class Governor {
  private readonly store: Store
  /** The clock every decision is made by. Callers timing a wait against a `retryAt` must use
   *  this one, not Date.now(), or a test's fixed clock and the real one disagree. */
  readonly now: () => number
  private opts: GovernorOptions
  /** Today's cap, jittered once per day so the daily count never repeats exactly. */
  private jitterSeed: { day: string; factor: number } | null = null

  constructor(store: Store, opts: GovernorOptions) {
    this.store = store
    this.opts = opts
    this.now = opts.now ?? Date.now
  }

  // --- window helpers ------------------------------------------------------------

  /** The schedule in force: the user's zone and hours, plus the fixed weekend/lunch policy. */
  workingWindow(): WorkingWindow {
    const s = this.opts.schedule
    return {
      timeZone: s?.timeZone ?? systemTimeZone(),
      startHour: s?.startHour ?? PACING.workingHours.startHour,
      endHour: s?.endHour ?? PACING.workingHours.endHour,
      weekendPause: PACING.weekendMode === 'pause',
      lunch: PACING.lunchPause
    }
  }

  /** Start of the calendar day in the user's working zone — daily caps reset at THAT midnight,
   * not the laptop's and not UTC, so a day's budget lines up with the working day it belongs to. */
  private startOfToday(): number {
    return startOfDay(this.now(), this.workingWindow().timeZone)
  }

  /** When today's daily caps reset. */
  private startOfTomorrow(): number {
    return startOfNextDay(this.now(), this.workingWindow().timeZone)
  }

  /**
   * The invite window is a *rolling* 7 days, not a calendar week. If you send 20 invites
   * on Tuesday at 3pm, those 20 slots free up the following Tuesday at 3pm. Treating it
   * as a calendar week would let you send 80 on Sunday night and 80 again on Monday
   * morning, which is exactly how accounts get restricted.
   */
  private rollingWeekStart(): number {
    return this.now() - WEEK_MS
  }

  // --- caps ----------------------------------------------------------------------

  /** Weeks the account has been warming up. Anything older than the ramp is fully warm. */
  private warmupWeek(): number | null {
    const age = this.opts.accountAgeDays
    if (age === null) return 0 // unknown age → assume brand new → ramp from the bottom
    if (age >= NEW_ACCOUNT_DAYS) return null // fully warmed up
    return Math.min(WARMUP_WEEKS - 1, Math.floor(age / 7))
  }

  private dailyJitterFactor(): number {
    const day = dayKey(this.now(), this.workingWindow().timeZone)
    if (this.jitterSeed?.day !== day) {
      const { min, max } = PACING.dailyQuotaJitter
      this.jitterSeed = { day, factor: min + Math.random() * (max - min) }
    }
    return this.jitterSeed.factor
  }

  /** Today's invite cap: the lower of the warm-up ramp and the steady-state cap, jittered. */
  inviteCapToday(): number {
    const caps = dailyCapsForTier(this.opts.tier)
    const week = this.warmupWeek()
    const base =
      week === null ? caps.invites : Math.min(caps.invites, WARMUP_RAMP_INVITES_PER_DAY[week] ?? 5)
    return Math.max(1, Math.floor(base * this.dailyJitterFactor()))
  }

  // --- schedule ------------------------------------------------------------------

  /** Working hours, lunch, and weekends, in the user's working zone. Nobody sends 40 connection
   * requests at 3am. */
  withinWorkingWindow(): { ok: boolean; reason?: string; retryAt?: number } {
    const w = this.workingWindow()
    const now = this.now()
    const block = blockAt(now, w)
    if (block === null) return { ok: true }
    const reason =
      block === 'weekend'
        ? 'Weekend — paused until Monday morning'
        : block === 'lunch'
          ? 'Lunch break'
          : block === 'before'
            ? 'Before working hours'
            : 'After working hours'
    return { ok: false, reason, retryAt: nextOpen(now, w) }
  }

  /**
   * When a campaign the tool paused should pick itself back up: the next open moment of the
   * working window, or for a daily cap the first open moment after the caps reset at midnight.
   */
  resumeTime(kind: 'now' | 'daily-limit', from: number = this.now()): number {
    const w = this.workingWindow()
    return nextOpen(kind === 'daily-limit' ? Math.max(from, this.startOfTomorrow()) : from, w)
  }

  // --- the decision --------------------------------------------------------------

  /**
   * Ask permission to take one action. This is the only gate, so it checks everything:
   * the global halt, the schedule, the rolling invite window, the daily caps, and the
   * acceptance-rate breaker.
   */
  request(type: ActionType): GovernorDecision {
    // 1. A tripped breaker blocks everything, and never clears itself. Only a human
    //    can clear it — retrying through a block is how a restriction becomes a ban.
    const halt = this.store.haltState()
    if (halt.halted) {
      return { allow: false, reason: halt.reason ?? 'Halted', retryAt: null, halted: true }
    }

    // Noise actions are deliberately exempt from caps — they're what makes the real
    // actions look human, and they don't carry the same risk.
    if (type === 'noise') return { allow: true, waitMs: 0 }

    // 2. Schedule — skipped entirely for a dry run. A dry run takes zero LinkedIn
    // actions, so there is nothing to protect; it should preview instantly rather than
    // sit through lunch, off-hours, or the weekend.
    if (!this.opts.dryRun) {
      const window = this.withinWorkingWindow()
      if (!window.ok) {
        return {
          allow: false,
          reason: window.reason ?? 'Outside working hours',
          retryAt: window.retryAt ?? null,
          halted: false
        }
      }
    }

    const caps = dailyCapsForTier(this.opts.tier)
    const today = this.startOfToday()

    // 3. Combined ceiling on WRITES (invites + messages), a backstop against sending too
    // much in a day. Reads (profile views) are bounded separately and don't count here,
    // so a message to a connection is never blocked by read volume.
    if (type === 'connection-request' || type === 'message') {
      const writesToday =
        this.store.countActionsSince('connection-request', today) +
        this.store.countActionsSince('message', today)
      if (writesToday >= caps.writesPerDay) {
        return { allow: false, reason: 'Daily message + invite ceiling reached', retryAt: this.startOfTomorrow(), halted: false }
      }
    }

    // 4. Type-specific caps.
    switch (type) {
      case 'connection-request': {
        const weekCount = this.store.countActionsSince('connection-request', this.rollingWeekStart())
        if (weekCount >= WEEKLY_INVITE_CAP) {
          return {
            allow: false,
            reason: `Rolling 7-day invite cap reached (${weekCount}/${WEEKLY_INVITE_CAP})`,
            retryAt: null, // frees up gradually as old invites age out of the window
            halted: false
          }
        }

        const todayCount = this.store.countActionsSince('connection-request', today)
        const capToday = this.inviteCapToday()
        if (todayCount >= capToday) {
          return {
            allow: false,
            reason: `Daily invite cap reached (${todayCount}/${capToday})`,
            retryAt: this.startOfTomorrow(),
            halted: false
          }
        }

        // Too many invites left hanging is itself a documented restriction trigger.
        if (this.store.pendingInviteCount() >= CIRCUIT_BREAKERS.maxPendingInvites) {
          return {
            allow: false,
            reason: `Too many pending invites (${this.store.pendingInviteCount()}). Withdraw some before sending more.`,
            retryAt: null,
            halted: false
          }
        }

        // Acceptance-rate circuit breaker — DISABLED, because we cannot measure acceptance.
        //
        // A sent invite is recorded as accepted:false, meaning PENDING (awaiting a response) —
        // NOT declined. Nothing ever flips it to accepted: LinkedIn doesn't notify us, and we do
        // not scrape the "sent invitations" page to reconcile. So the computed rate is ~0% the
        // instant the sample reaches acceptanceRateMinSample (20), which would FALSELY halt every
        // campaign at its 20th invite with a misleading "acceptance rate too low" — when in truth
        // the invites are simply pending. A breaker that fires on data it can't actually observe
        // is worse than none, so it's off until real acceptance detection exists.
        //
        // The measurable guard for the same underlying risk (a large ignored-invite backlog, which
        // LinkedIn treats as a spam signal) is the maxPendingInvites check above — that one halts
        // on data we genuinely have. See [[project-overview]] for the acceptance-detection TODO.
        break
      }

      case 'message': {
        const count = this.store.countActionsSince('message', today)
        if (count >= caps.messages) {
          return {
            allow: false,
            reason: `Daily message cap reached (${count}/${caps.messages})`,
            retryAt: this.startOfTomorrow(),
            halted: false
          }
        }
        break
      }

      case 'post-like': {
        const count = this.store.countActionsSince('post-like', today)
        if (count >= caps.likes) {
          return {
            allow: false,
            reason: `Daily like cap reached (${count}/${caps.likes})`,
            retryAt: this.startOfTomorrow(),
            halted: false
          }
        }
        break
      }

      case 'post-comment': {
        const count = this.store.countActionsSince('post-comment', today)
        if (count >= caps.comments) {
          return {
            allow: false,
            reason: `Daily comment cap reached (${count}/${caps.comments})`,
            retryAt: this.startOfTomorrow(),
            halted: false
          }
        }
        break
      }

      case 'profile-view':
      case 'thread-read': {
        // Reads have limits too (God rule 5 calls this out explicitly). Both a profile
        // visit and a thread read cost a profile view against the same budget.
        const count =
          this.store.countActionsSince('profile-view', today) +
          this.store.countActionsSince('thread-read', today)
        if (count >= caps.profileViews) {
          return {
            allow: false,
            reason: `Daily profile-view cap reached (${count}/${caps.profileViews})`,
            retryAt: this.startOfTomorrow(),
            halted: false
          }
        }
        break
      }
    }

    return { allow: true, waitMs: 0 }
  }

  /** Called after an action actually happened. Dry runs never consume budget. */
  record(type: ActionType, campaignId: string | null, prospectId: string | null): void {
    if (this.opts.dryRun) return
    this.store.recordAction(type, campaignId, prospectId)
  }

  /** Trip the breaker. Persisted, so restarting the app cannot bypass it. */
  trip(reason: string): void {
    this.store.halt(reason)
  }

  usage(): LimitUsage {
    const caps = dailyCapsForTier(this.opts.tier)
    const today = this.startOfToday()
    const halt = this.store.haltState()
    return {
      invitesToday: this.store.countActionsSince('connection-request', today),
      invitesThisWeek: this.store.countActionsSince('connection-request', this.rollingWeekStart()),
      messagesToday: this.store.countActionsSince('message', today),
      profileViewsToday:
        this.store.countActionsSince('profile-view', today) +
        this.store.countActionsSince('thread-read', today),
      totalActionsToday: this.store.countAllActionsSince(today),
      inviteCapToday: this.inviteCapToday(),
      weeklyInviteCap: WEEKLY_INVITE_CAP,
      messageCapToday: caps.messages,
      profileViewCapToday: caps.profileViews,
      // We can't observe who accepted (LinkedIn doesn't tell us), so acceptance rate is
      // unmeasurable — report null ("unknown") rather than a misleading 0%.
      acceptanceRate: null,
      withinWorkingHours: this.withinWorkingWindow().ok,
      halted: halt.halted,
      haltReason: halt.reason
    }
  }
}

export { DAILY_CAPS }
