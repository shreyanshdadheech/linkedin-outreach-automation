// Every number in this file is researched, not invented. See soul.md.
//
// LinkedIn publishes no numeric action limits. The ~100 invites/week ceiling is
// inferred from the in-product error string and corroborated by every major vendor's
// telemetry. Where sources disagree, we take the most conservative value.
//
// There is NO India-specific limit and no SSI-based tier. Both are folklore. Do not
// add them.

import type { AccountTier } from '../shared/types.js'

/**
 * LinkedIn's real ceiling is ~100 invites per rolling 7 days. We stop at 80 to hold
 * 20% headroom, because the ceiling is per-account and we cannot see where ours is.
 */
export const WEEKLY_INVITE_CAP = 80

export interface DailyCaps {
  /** The binding safety limit for cold outreach. LinkedIn's real ceiling; can't be raised. */
  invites: number
  /**
   * Messages to existing 1st-degree connections. Much lower risk than invites — this is
   * ordinary LinkedIn use — so it's deliberately generous and is NOT what bounds
   * throughput in practice (profile-view reads bind first). A backstop, not a leash.
   */
  messages: number
  /** Profile visits + thread reads. The natural throughput bound for messaging. */
  profileViews: number
  /**
   * Reactions on other people's posts. Ordinary, low-risk LinkedIn use — no vendor reports
   * restrictions from liking at human pace — but it is still an action LinkedIn counts, so it
   * gets a real cap rather than running unbounded. Set well under the ~100/day that automation
   * vendors treat as the risk threshold, keeping the same 20% headroom discipline as invites.
   */
  likes: number
  /**
   * Comments on other people's posts. Much scarcer than likes: a comment is public, permanent
   * and attributable, and comment volume is the signal LinkedIn's spam heuristics actually
   * watch. Deliberately a small number — this is a warm-up tactic, not a broadcast channel.
   */
  comments: number
  /** Combined ceiling on WRITES only (invites + messages). Reads have their own cap. */
  writesPerDay: number
}

export const DAILY_CAPS: DailyCaps = {
  invites: 18,
  messages: 100,
  profileViews: 90,
  likes: 30,
  comments: 10,
  writesPerDay: 120
}

/**
 * Engagement shape per prospect, per run. The user's spec: mostly a like or two, sometimes a
 * comment, sometimes engagement plus a message — never a burst of activity on one person.
 */
export const ENGAGEMENT = {
  /** Hard ceiling on touchpoints for ONE prospect in ONE run, counting a message as a touch. */
  maxTouchpointsPerProspect: 3,
  /** At most one public comment per person per run, whatever else happens. */
  maxCommentsPerProspect: 1,
  /** At most two likes per person per run. */
  maxLikesPerProspect: 2,
  /** How many of their recent posts to consider. The activity feed is virtualised and mixes in
   * reposts (which we skip), so we scan a few more to be sure a genuine recent post isn't missed. */
  maxPostsToScan: 10,
  /** Posts older than this are stale — engaging them looks like an archive crawl, not a human. */
  maxPostAgeDays: 60,
  /** A post needs some actual substance before it's worth commenting on. */
  minPostCharsForComment: 120,
  /** Comments are capped shorter than messages: long comments read as marketing. */
  maxCommentChars: 300,
  /** A comment this short and this generic ("Congratulations Harry.") may auto-send. */
  autoSendMaxChars: 60,
  /** Weighted split of how prospects are categorised when engagement is enabled. */
  categoryWeights: { message: 0.45, dual: 0.4, commented: 0.15 },
  /** Chance a 'dual'/'commented' prospect gets a second like on another post. */
  secondLikeChance: 0.45,
  /** Chance we attempt a comment at all for an engagement prospect (a comment also needs a
   * post that clears the safety and substance gates, so the real rate is lower). */
  commentChance: 0.5,
  /** Prospects are processed in the user's queue order, but shuffled within a window this size
   * so the run isn't perfectly predictable. */
  shuffleWindow: 4
} as const

/** Sales Navigator lifts the read limits (but NOT the invite cap — LinkedIn is explicit). */
export const SALES_NAV_DAILY_CAPS: DailyCaps = {
  ...DAILY_CAPS,
  profileViews: 180
}

/**
 * How long a note the AI drafts may be.
 *
 * LinkedIn's own ceiling is 300. This sat at 200 as a house style — shorter notes read better — but
 * in practice it was friction rather than craft: perfectly good 210-character notes were held for
 * review, and the model burned retries shaving words off a message nobody objected to. 270 leaves a
 * real margin under LinkedIn's limit while almost never blocking a draft on length alone.
 *
 * Enforced by (a) asking the model to regenerate up to 3 times if it overshoots, then (b) if it
 * still won't comply, the validator HOLDS it for review — deliberately NOT auto-trimmed, since a
 * hard cut mangles the tone and would send a sentence with its ending missing.
 *
 * NOTE for free LinkedIn accounts: their real invite-note cap is 200, so a 270-character note would
 * be refused at the dialog. Premium/Sales Navigator allow 300.
 */
export const CONNECTION_NOTE_MAX_CHARS = 270

/**
 * New or long-idle accounts ramp instead of starting at the full cap. Blended from
 * Expandi's shipped default, LaGrowthMachine's, and PhantomBuster's published ramps.
 * Index = weeks since the account started sending (or since it went idle).
 */
export const WARMUP_RAMP_INVITES_PER_DAY = [5, 10, 14, 16] as const
export const WARMUP_WEEKS = WARMUP_RAMP_INVITES_PER_DAY.length

/** An account younger than this is treated as new and must ramp. */
export const NEW_ACCOUNT_DAYS = 90

export const PACING = {
  /**
   * Delay between actions, in ms. Sampled from a bursty, non-uniform distribution —
   * NOT a flat random range. Uniformly random delays are themselves a detection
   * signal now; real humans cluster and then pause.
   */
  actionDelayMs: { min: 45_000, max: 150_000 },
  /** Invites and messages are the highest-risk actions, so they wait longer. */
  inviteDelayMs: { min: 120_000, max: 180_000 },
  messageDelayMs: { min: 120_000, max: 180_000 },
  /** Reading a post and reacting is quick — a person does it in seconds, not minutes. Padding
   * this to invite-length gaps would be LESS human, not more. */
  likeDelayMs: { min: 15_000, max: 55_000 },
  /** Writing a public comment takes a beat longer: you read it, then you type. */
  commentDelayMs: { min: 45_000, max: 110_000 },
  /** Roughly one action in six is a longer "stepped away" pause — but capped at 5 minutes, since
   * a single step waiting 10–15 min is unusable. The daily caps and the 2–3 min between-action
   * gaps are the real anti-ban protection, not a rare 15-minute tail. */
  longPauseChance: 0.17,
  longPauseMs: { min: 180_000, max: 300_000 },
  /** Hard ceiling on ANY single pacing wait — nothing the tool does should block for longer. */
  maxStepMs: 300_000,
  /** Today's cap is scaled by a random factor so the daily count never repeats. */
  dailyQuotaJitter: { min: 0.8, max: 1.0 },
  /** Local time. Outside this window the governor refuses to act. Widened to the full day
   * so runs aren't parked for hours when you kick one off in the evening — the real
   * anti-ban protection is the 2–3 min gap between actions and the daily caps, not the
   * clock. Narrow this back to daytime hours (e.g. 9–18) for hands-off production runs. */
  workingHours: { startHour: 0, endHour: 24 },
  /** Disabled (start === end) — kept so the shape doesn't change. Restore a real window
   * like { startHour: 13, endHour: 14 } if you want a midday pause. */
  lunchPause: { startHour: 0, endHour: 0 },
  /** 'pause' = weekends off (the most-cited single pacing recommendation); 'run' = every day.
   * Set to 'run' at the user's request so campaigns aren't parked Sat/Sun — the real
   * anti-ban protection is the 2–3 min gap between actions and the daily caps, not the day. */
  weekendMode: 'run' as 'pause' | 'run',
  /** Sessions per day, and how long each runs, before a long break. */
  sessionsPerDay: { min: 2, max: 4 },
  sessionMinutes: { min: 20, max: 60 },
  /** Chance of drifting to the feed / notifications between real actions. */
  noiseActionChance: 0.3
} as const

export const CIRCUIT_BREAKERS = {
  /**
   * A low acceptance rate is a LinkedIn-documented restriction trigger, not a vanity
   * metric. Below this, we stop and make the human look at the messaging.
   */
  minAcceptanceRate: 0.2,
  /** Don't judge acceptance rate until there's enough signal to judge it on. */
  acceptanceRateMinSample: 20,
  /** A CAPTCHA is the earliest visible rung on LinkedIn's escalation ladder. */
  haltOnCaptcha: true,
  haltOnWarningBanner: true,
  /** Keep the pending-invite backlog well under the reported ~500 danger zone. */
  maxPendingInvites: 400
} as const

/**
 * The Chromium major version we are ACTUALLY running, read from the runtime.
 *
 * This used to be hardcoded to 131 while the bundled Electron shipped Chromium 130 — and that is a
 * self-inflicted fingerprint. Chromium generates the `Sec-CH-UA` client-hint headers itself from
 * its real version, so every single request carried a User-Agent claiming 131 alongside client
 * hints saying 130. That contradiction is checkable server-side with no JavaScript at all, and
 * `navigator.userAgentData.getHighEntropyValues()` exposes the same mismatch client-side to any
 * bot-detection sensor. Deriving it means it can never drift out of sync again on an upgrade.
 */
const CHROME_MAJOR = ((): string => {
  const v = typeof process !== 'undefined' ? process.versions?.chrome : undefined
  const major = v?.split('.')[0]
  return major && /^\d+$/.test(major) ? major : '130'
})()

const MAC_UA = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`

/**
 * Real, current User-Agent strings. We present the one matching the browser the user
 * said they took their cookies from, so the session stays consistent with where it was
 * minted. (God rule 4 asks us to *invoke* that browser; see soul.md for why we match
 * its fingerprint instead — Electron cannot drive Gecko, and the alternative carries
 * automation flags that are far more detectable.)
 */
export const USER_AGENTS = {
  chrome: MAC_UA,
  // Brave deliberately presents an identical User-Agent to Chrome to avoid being
  // fingerprinted, so we match that — which is also exactly what LinkedIn saw when you
  // exported the cookies from Brave. Both are Chromium, matching Electron's own engine.
  brave: MAC_UA
} as const

export function dailyCapsForTier(tier: AccountTier): DailyCaps {
  return tier === 'sales-navigator' ? SALES_NAV_DAILY_CAPS : DAILY_CAPS
}
