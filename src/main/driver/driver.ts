// The ONLY module in this codebase permitted to touch LinkedIn (soul.md,
// non-negotiable #1). Everything else is LinkedIn-agnostic.
//
// Why Electron's own BrowserWindow rather than Playwright: Electron *is* Chromium, and
// it sets no `navigator.webdriver`, no `--enable-automation`, and drives nothing over
// CDP. Input goes through `sendInputEvent`, which produces genuinely trusted mouse and
// keyboard events at Chromium's input layer — `isTrusted: true`, real mousemove
// streams, the lot. There is no automation fingerprint to hide, because there isn't
// one. It also runs on the user's own machine, so the IP is residential and matches
// where the session cookie was minted; research is unambiguous that a datacenter IP is
// the single highest-risk signal.

import { BrowserWindow, session } from 'electron'
import { resolveConnectionEvidence } from './connection-evidence.js'
import { threadHasMessageScript } from './thread-scan.js'
import { describeTargetScript, verifiedPointScript } from './click-target.js'
import { loadMoreFinderScript } from './load-more.js'
import { conversationListScript, type ConversationRow } from './inbox-list.js'
import { peopleResultsScript, peopleSearchUrl, type SearchResultRow } from './people-search.js'
import { postCardsScript, type PostCard } from './feed-posts.js'
import {
  bezierPath,
  dwellMs,
  pickNoiseAction,
  planScroll,
  planTyping,
  sleep,
  type Point
} from '../humanize.js'
import { SELECTORS, URLS, isSpecificConversationUrl, normalizeProfileUrl } from './selectors.js'
import { USER_AGENTS } from '../limits.js'
import { parseAgeDays } from '../../shared/age.js'
import type {
  AccountTier,
  BrowserProfile,
  ProspectPost,
  ProspectState,
  WithdrawnInvite
} from '../../shared/types.js'

/**
 * Turn LinkedIn's "Connected …" line into a timestamp.
 *
 * It renders either a relative age ("Connected 3 months ago") or an explicit date ("Connected on
 * 21 May 2026"), depending on how long ago it was. Relative ages are approximate by nature — a
 * "3 months ago" is anywhere in a month-wide band — so a date-range filter built on this is
 * necessarily fuzzy at the edges, and callers should treat the boundary as soft.
 *
 * Returns null when nothing parseable is present, so a missing date is never silently treated as
 * "now" (which would wrongly include people in every range).
 */
export function parseConnectedDate(text: string, now: number = Date.now()): number | null {
  const t = (text || '').trim()
  if (!t) return null

  // Explicit date first — it is exact, so prefer it whenever LinkedIn gives one.
  const explicit = t.replace(/^connected\s+(on\s+)?/i, '')
  const parsed = Date.parse(explicit)
  if (!Number.isNaN(parsed) && /\d{4}/.test(explicit)) return parsed

  const m = t.match(/(\d+)\s*(second|minute|hour|day|week|month|year)s?\s*ago/i)
  if (m) {
    const n = Number(m[1])
    const unit = (m[2] ?? '').toLowerCase()
    const ms: Record<string, number> = {
      second: 1000,
      minute: 60_000,
      hour: 3_600_000,
      day: 86_400_000,
      week: 604_800_000,
      month: 2_592_000_000, // 30 days — approximate, as LinkedIn's own label is
      year: 31_536_000_000
    }
    return now - n * (ms[unit] ?? 0)
  }

  if (/\b(today|just now)\b/i.test(t)) return now
  if (/\byesterday\b/i.test(t)) return now - 86_400_000
  return null
}

export interface WithdrawOptions {
  olderThanDays: number
  /** Safety cap on how many to pull in one run, so it never looks like a bulk script. */
  max: number
  /** false = identify only (dry-run preview); true = actually withdraw. */
  commit: boolean
  signal?: AbortSignal
  onProgress?: (message: string) => void
  /** Called after EACH real withdrawal, so the caller can meter it against the governor as it
   * happens rather than after a long pass has already run unbounded. */
  onWithdrawn?: () => void
}

/** One entry from an Edit This Cookie export. All fields past name/value are optional. */
export interface EtcCookie {
  name: string
  value: string
  domain?: string
  path?: string
  secure?: boolean
  httpOnly?: boolean
  hostOnly?: boolean
  session?: boolean
  expirationDate?: number
  sameSite?: string
}

/**
 * Translate an Edit This Cookie entry into the exact shape Electron's `cookies.set`
 * wants — faithfully, rather than forcing defaults. Getting `domain`/`secure`/`sameSite`
 * wrong is the difference between LinkedIn accepting the session and silently dropping it.
 */
function etcToElectron(c: EtcCookie): Electron.CookiesSetDetails {
  const rawDomain = c.domain ?? '.linkedin.com'
  const bareHost = rawDomain.replace(/^\./, '')
  const host = bareHost.includes('linkedin.com') ? bareHost : 'www.linkedin.com'

  // Chrome's SameSite tokens differ from Electron's; map them, and remember that a
  // SameSite=None cookie is only valid when it is also Secure.
  const sameSite = mapSameSite(c.sameSite)
  const secure = sameSite === 'no_restriction' ? true : c.secure ?? true

  const details: Electron.CookiesSetDetails = {
    url: `https://${host}/`,
    name: c.name,
    value: c.value,
    path: c.path ?? '/',
    secure,
    httpOnly: c.httpOnly ?? false
  }

  // Host-only cookies (no leading dot) must NOT carry a domain; domain cookies must.
  const hostOnly = c.hostOnly === true || !rawDomain.startsWith('.')
  if (!hostOnly) details.domain = rawDomain
  if (sameSite) details.sameSite = sameSite
  // Keep real session cookies as session cookies; only pass a future expiry.
  if (!c.session && typeof c.expirationDate === 'number') {
    details.expirationDate = c.expirationDate
  }
  return details
}

function mapSameSite(value?: string): Electron.CookiesSetDetails['sameSite'] | undefined {
  switch ((value ?? '').toLowerCase()) {
    case 'no_restriction':
    case 'none':
      return 'no_restriction'
    case 'lax':
      return 'lax'
    case 'strict':
      return 'strict'
    default:
      return undefined // 'unspecified' / null — let Electron decide
  }
}

export interface ThreadMessage {
  fromThem: boolean
  text: string
  /** How many days ago this message was sent, parsed from LinkedIn's day headings ("TODAY",
   * "SATURDAY", "May 26"). null when the date couldn't be determined. */
  daysAgo?: number | null
}

/** Normalise a message for duplicate comparison: lowercase, letters+digits only, single-spaced.
 * Strips away punctuation, emoji, and whitespace differences so "Hi Dhavan — no worries!" and
 * "hi dhavan no worries" compare equal. */
function normalizeForCompare(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/** Spelling-tolerant first-name comparison for the wrong-recipient guard. `a` is the expected
 * first name (already normalised: lowercase, letters only); `tokenRaw` is one token of a candidate
 * name off the page. Matches on: exact, one-is-prefix-of-other (Al/Albert), a shared 4+ char
 * opening (Vivan/Vivaan), or edit distance ≤ 1 (single typo). Different names (Vivan/Ripul) don't
 * match, so the guard still catches a genuinely wrong recipient. */
function firstNameMatches(a: string, tokenRaw: string): boolean {
  const b = tokenRaw.toLowerCase().replace(/[^a-z]/g, '')
  if (!a || !b) return false
  if (a === b) return true
  if (a.startsWith(b) || b.startsWith(a)) return true
  const k = Math.min(4, a.length, b.length)
  if (k >= 3 && a.slice(0, k) === b.slice(0, k)) return true
  return editDistanceAtMostOne(a, b)
}

/** True if the two strings are within an edit distance of 1 (one insert/delete/substitution). */
function editDistanceAtMostOne(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false
  let i = 0
  let j = 0
  let edits = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++
      j++
      continue
    }
    if (++edits > 1) return false
    if (a.length > b.length) i++
    else if (a.length < b.length) j++
    else {
      i++
      j++
    }
  }
  if (i < a.length || j < b.length) edits++
  return edits <= 1
}

/** True when `candidate` is essentially the same message as `existing` — used to refuse sending a
 * near-verbatim duplicate of something already in the thread. Catches exact repeats, one being a
 * prefix/substring of the other, and long shared openings (the usual "same reconnect again" case). */
function nearlyDuplicate(candidate: string, existing: string): boolean {
  const a = normalizeForCompare(candidate)
  const b = normalizeForCompare(existing)
  if (a.length < 12 || b.length < 12) return a === b // too short to judge — only exact matches count
  if (a === b) return true
  if (a.includes(b) || b.includes(a)) return true
  // A verbatim-ish repeat shares its whole opening AND is about the same length. Requiring
  // similar length avoids flagging a genuinely-longer follow-up that just starts the same way.
  const head = Math.min(80, a.length, b.length)
  const sameHead = a.slice(0, head) === b.slice(0, head)
  const ratio = Math.min(a.length, b.length) / Math.max(a.length, b.length)
  return sameHead && ratio > 0.7
}

export interface SendResult {
  ok: boolean
  /** Set when the DOM didn't look the way we expected. Always a halt, never a retry. */
  domMismatch?: boolean
  /** LinkedIn refused the invite because a prior one was recently withdrawn (a per-person
   * cooldown of up to ~3 weeks). Not an error and not a retry — the prospect is parked. */
  blockedRecentlyWithdrawn?: boolean
  /** The Message button only opened an InMail composer (we're not connected), so there's
   * nothing safe to send. Not an error — skip the prospect. */
  notConnectable?: boolean
  /** LinkedIn is demanding the person's EMAIL before it will send the invite. We don't have it and
   * must never guess one, so the prospect is skipped for a human to handle. */
  requiresEmail?: boolean
  reason?: string
}

/**
 * The surface the campaign runner sees. The dry-run driver implements the same thing,
 * which is what lets an entire campaign execute end-to-end with zero LinkedIn traffic.
 */
export interface Driver {
  /** Wire the run's abort signal so long waits (browsing, composing) can be interrupted. */
  setAbortSignal(signal: AbortSignal | null): void
  /** Wire governed permission to react to posts. Without it the driver likes nothing. */
  setEngagementPermission(permit: EngagementPermission | null): void
  /** Hint how long the current call transcript is, so the pre-send pause can scale with it. */
  setComposeContext(transcriptLength: number): void
  /** Resolve the relationship state. `forMessaging: false` (an engagement-only campaign) does a
   * light visit — no ⋯-menu connection dance and NO message overlay — since nothing is sent. */
  getProspectState(
    url: string,
    opts?: {
      forMessaging?: boolean
      /** We are standing on this post; reach the profile by clicking the author's name on it. */
      fromPost?: string
    }
  ): Promise<ProspectState>
  readThread(url: string): Promise<ThreadMessage[]>
  sendConnectionRequest(url: string, note: string | null): Promise<SendResult>
  /** `expectedName` is the prospect's name from our records — used as a final guard to confirm
   * the open compose box is actually addressed to THEM before anything is typed or sent. */
  sendMessage(url: string, text: string, expectedName?: string): Promise<SendResult>
  /** Harvest personalization from the profile page already open (headline / About / role).
   * Returns '' when there is nothing usable. */
  readProfileHighlights(): Promise<string>
  /** Open ONE profile and return its readable text, labelled by section ("About: …",
   * "Skills: …"), for a keyword sweep. A governed page visit — the caller asks permission and
   * records it. Returns `ok: false` with a reason rather than throwing when the page won't load. */
  readProfileSections(url: string): Promise<{ ok: boolean; text: string; reason?: string }>
  /** Read your connections, newest first — name, profile link, headline and when you connected. */
  readRecentConnections(
    max?: number,
    opts?: { onProgress?: (found: number) => void; signal?: AbortSignal; stopBeforeMs?: number }
  ): Promise<Array<{ name: string; url: string; headline: string; connectedText: string; connectedAt: number | null }>>
  /** Read the prospect's recent posts from their activity page, newest first. Never throws for
   * an empty/absent activity page — returns []. */
  readRecentPosts(url: string, max: number): Promise<ProspectPost[]>
  /** Go back to the prospect's profile. Called after the engagement step, which navigates away to
   * the activity feed / a post's own page — leaving the driver there broke every later send. */
  returnToProfile(url: string): Promise<void>
  /** Like one specific post. `permalink` (the post's own /feed/update/ page) is preferred when
   * known — acting there is far more reliable than the virtualised feed. Verified: only ok when the
   * button really flips to pressed. */
  likePost(url: string, postId: string, permalink?: string): Promise<SendResult>
  /** Post a public comment on one specific post (on its own page when `permalink` is known),
   * verified by the comment appearing. */
  commentOnPost(url: string, postId: string, text: string, permalink?: string): Promise<SendResult>
  doNoiseAction(): Promise<void>
}

/** Thrown when LinkedIn challenges us. Always a halt — never automate through a CAPTCHA. */
export class ChallengeDetected extends Error {
  constructor(what: string) {
    super(`LinkedIn is showing a ${what}. Stopped — solve it manually in the window, then resume.`)
    this.name = 'ChallengeDetected'
  }
}

/**
 * Thrown when LinkedIn has logged the session out mid-run. Deliberately its own type, and
 * deliberately NOT auto-recoverable: signing back in and carrying on is the reflex that turns one
 * dropped session into a string of re-authentications, which is itself what gets accounts
 * restricted. A human decides what to do.
 */
export class SessionLost extends Error {
  constructor() {
    super(
      'LinkedIn signed this session out while the tool was working. Stopped — nothing further was attempted. ' +
        'Log in again from the Setup screen when you are ready, then clear this stop to resume. ' +
        'If this keeps happening, leave the account alone for a day rather than repeatedly logging back in.'
    )
    this.name = 'SessionLost'
  }
}

/**
 * Governed permission to react to a post. The runner supplies this, backed by the governor and
 * the deterministic post-safety gate, so the driver never decides for itself whether a public
 * write is allowed.
 */
export interface EngagementPermission {
  /** Ask the governor for one like. False = out of budget / not allowed. */
  requestLike(): boolean
  /** Record a like that actually happened, so the ledger and the caps stay truthful. */
  recordLike(): void
  /** Is this post's text something we should react to at all? */
  mayEngageText(text: string): boolean
}

export class LinkedInDriver implements Driver {
  private win: BrowserWindow | null = null
  private readonly profile: BrowserProfile
  private cursor: Point = { x: 400, y: 300 }
  /** Governed permission for reacting to posts. Null = like nothing (fail closed). */
  private engagement: EngagementPermission | null = null
  /** Abort signal for a single long-running read, so its Stop button interrupts waits promptly. */
  private taskSignal: AbortSignal | null = null

  /** Optional sink for step-by-step diagnostics (wired to the activity log). Lets the user
   * SEE what the connection check is doing, instead of it looking like a silent scroll. */
  onDiag: ((msg: string) => void) | null = null
  /** Called with the reason the moment a challenge or a dropped session is seen, from ANY job
   *  (campaign, inbox, sweep, feed research), so the saved safety stop is always set, not only
   *  when a campaign happens to be the one that hit it. */
  onSafetyStop: ((reason: string) => void) | null = null

  /** Set the safety stop, then throw: no job may carry on past a challenge or a lost session. */
  private stopFor(err: ChallengeDetected | SessionLost): never {
    this.onSafetyStop?.(err.message)
    throw err
  }

  /** When set (during a campaign run), every internal wait becomes interruptible — so
   * hitting Pause/Stop halts the CURRENT prospect's browsing/composing promptly, instead of
   * only stopping between prospects. */
  private abortSignal: AbortSignal | null = null

  constructor(profile: BrowserProfile) {
    this.profile = profile
  }

  /** Wire (or clear) the run's abort signal so the driver's waits can be interrupted. */
  setAbortSignal(signal: AbortSignal | null): void {
    this.abortSignal = signal
  }

  /**
   * Wire (or clear) permission to react to posts while browsing. The driver holds no policy of
   * its own: without this it likes NOTHING, which is the correct default, since an un-permitted
   * like is an uncounted public write that makes the daily cap a fiction.
   */
  setEngagementPermission(permit: EngagementPermission | null): void {
    this.engagement = permit
  }

  private diag(msg: string): void {
    this.onDiag?.(msg)
  }

  /** An interruptible pause: rejects with 'aborted' the instant Pause/Stop is pressed. All
   * of the driver's own waits go through this so a stop takes effect quickly. */
  private nap(ms: number): Promise<void> {
    // Hard 5-minute ceiling on any single wait — no step should ever block longer than that.
    // `taskSignal` is a short-lived signal for a one-off job (reading the connections list, say)
    // so its Stop button interrupts the small waits inside scrolling, not just the gaps between
    // passes — which is why Stop previously appeared to do nothing for seconds at a time.
    const signal = this.taskSignal ?? this.abortSignal ?? undefined
    return sleep(Math.min(ms, 300_000), signal)
  }

  /** Wire a signal for a single long read so its waits are interruptible. Always cleared after. */
  private withTaskSignal<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    const prev = this.taskSignal
    this.taskSignal = signal ?? null
    return fn().finally(() => {
      this.taskSignal = prev
    })
  }

  /** Is this the rejection nap()/sleep() throws when Pause/Stop is pressed? */
  private static isAborted(err: unknown): boolean {
    return err instanceof Error && err.message === 'aborted'
  }

  /**
   * Run a bounded step with abort interruption SUSPENDED, so a Pause pressed mid-step can't
   * leave LinkedIn half-done — a composer stranded with unsent text, or a send clicked but
   * never verified (which is how a real send gets recorded as "not sent" and risks a
   * double-send on resume). `fn` receives an `interrupted()` probe so it can still honor the
   * pause at its own safe points (before anything irreversible has been clicked). The abort
   * takes normal effect again the moment the wrapped work finishes.
   */
  private async suspendAbort<T>(fn: (interrupted: () => boolean) => Promise<T>): Promise<T> {
    const prev = this.abortSignal
    this.abortSignal = null
    try {
      return await fn(() => prev?.aborted ?? false)
    } finally {
      this.abortSignal = prev
    }
  }

  // --- lifecycle ------------------------------------------------------------------

  /**
   * `persist:linkedin` is what makes God rule 3 true: the cookie jar lives on this
   * laptop, in Electron's own session store, and survives a restart with no cookie
   * juggling of our own.
   */
  static partition(): string {
    return 'persist:linkedin'
  }

  async open(show = true): Promise<BrowserWindow> {
    if (this.win && !this.win.isDestroyed()) {
      // Show WITHOUT stealing focus, and only if it isn't already visible. This is what lets
      // the campaign run in the background while you keep working: the driver drives the page
      // with sendInputEvent (which works on an unfocused window), so it never needs to pull
      // the LinkedIn window to the front on every navigation. Use bringToFront() when the user
      // genuinely needs it up (a CAPTCHA, or the login window).
      if (show && !this.win.isVisible()) this.win.showInactive()
      return this.win
    }

    const ses = session.fromPartition(LinkedInDriver.partition())
    const ua = USER_AGENTS[this.profile]

    // Match the User-Agent to the browser the user said they took cookies from, so the
    // session stays consistent with where it was minted (God rule 4, as-implemented —
    // see soul.md for why we match the fingerprint rather than launching that browser).
    ses.setUserAgent(ua)

    this.win = new BrowserWindow({
      width: 1280,
      height: 900,
      show: false, // created hidden; revealed below without focus so it doesn't interrupt you
      title: 'LinkedIn',
      // A real background colour (not transparent) so the compositor always paints the window —
      // another nudge toward the renderer laying out its content when the window isn't on top.
      backgroundColor: '#ffffff',
      webPreferences: {
        partition: LinkedInDriver.partition(),
        // The LinkedIn page is untrusted third-party content. It gets no Node, no
        // preload, and its own isolated context — it must never be able to reach into
        // this app.
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        // CRITICAL for background operation: do NOT throttle/suspend this renderer when the
        // window is hidden or occluded. Otherwise LinkedIn's message composer renders at 0x0 and
        // we can't type into it (the exact intermittent send failure we kept hitting).
        backgroundThrottling: false
      }
    })

    this.win.webContents.setUserAgent(ua)

    // ACCOUNT SAFETY — never let the page spawn a window of its own.
    //
    // LinkedIn sprinkles target="_blank" links and window.open() calls around profiles, including
    // **Sales Navigator** entry points. Without this handler Electron happily opens each one as a
    // NEW BrowserWindow — which is how a stray Sales Nav window appeared while the tool was only
    // trying to open a message box. Programmatic Sales Navigator loads are exactly what gets a
    // session flagged/revoked (see the Sales Nav memory), so every popup is DENIED. The user opens
    // Sales Navigator themselves; the tool only ever reads a page they navigated to.
    this.win.webContents.setWindowOpenHandler(({ url }) => {
      this.diag(`Blocked a pop-up window the page tried to open${/\/sales\//i.test(url) ? ' (Sales Navigator)' : ''}: ${url.slice(0, 120)}`)
      return { action: 'deny' }
    })
    // NOTE: backgroundThrottling is set at CONSTRUCTION (webPreferences above), deliberately not
    // via webContents.setBackgroundThrottling() at runtime — calling that while the window is
    // already occluded/minimised desyncs Chromium's visibility state (Electron bug), which is the
    // very failure we're fixing. Construction-time is the correct, safe place.
    this.win.on('closed', () => {
      this.win = null
    })

    if (show) this.win.showInactive() // visible, but does not take focus from your work
    return this.win
  }

  /** Pull the LinkedIn window to the front and focus it — for moments the user must act in
   * it themselves (solving a CAPTCHA, or logging in). Everything else runs in the background. */
  bringToFront(): void {
    if (!this.win || this.win.isDestroyed()) return
    this.win.show()
    this.win.focus()
    this.win.moveTop()
  }

  close(): void {
    if (this.win && !this.win.isDestroyed()) this.win.close()
    this.win = null
  }

  /** Is the LinkedIn window currently open AND on screen? */
  isWindowVisible(): boolean {
    return !!this.win && !this.win.isDestroyed() && this.win.isVisible()
  }

  /** Position/size the LinkedIn window (used to tile it to one half of the screen). No-op if the
   * window isn't open. Restores it first if minimised so setBounds actually takes effect. */
  setWindowBounds(bounds: Electron.Rectangle): void {
    if (!this.win || this.win.isDestroyed()) return
    if (this.win.isMinimized()) this.win.restore()
    this.win.setBounds(bounds)
  }

  /** Hide the LinkedIn window (the campaign keeps running in the background — sendInputEvent
   * works on a hidden window). Used by the show/hide toggle. */
  hideWindow(): void {
    if (this.win && !this.win.isDestroyed()) this.win.hide()
  }

  /** Ensure the window exists and is visible (without stealing focus), creating it if the user
   * closed it. Used when a run starts so the LinkedIn window always reappears. */
  async ensureVisible(): Promise<void> {
    await this.open(true)
    if (this.win && !this.win.isDestroyed() && !this.win.isVisible()) this.win.showInactive()
  }

  /**
   * Bring the LinkedIn window to the front so the user can act in it directly — e.g. solve
   * a security challenge / CAPTCHA that tripped the safety stop. If the window was closed,
   * it's recreated and LinkedIn is reloaded so the checkpoint reappears to be solved.
   */
  async revealWindow(): Promise<void> {
    const fresh = !this.win || this.win.isDestroyed()
    await this.open(true)
    if (fresh) await this.navigate(URLS.feed, true)
    this.bringToFront()
  }

  private async wc(show = true): Promise<Electron.WebContents> {
    const win = await this.open(show)
    return win.webContents
  }

  /**
   * Is there a stored LinkedIn session on this machine? Just a cookie check — no
   * navigation. Used on startup to decide whether it's worth silently confirming the
   * session, so a fresh install doesn't load LinkedIn for nothing.
   */
  async hasStoredSession(): Promise<boolean> {
    const ses = session.fromPartition(LinkedInDriver.partition())
    const cookies = await ses.cookies.get({ url: 'https://www.linkedin.com' })
    return cookies.some((c) => c.name === 'li_at')
  }

  // --- primitives -----------------------------------------------------------------

  /**
   * Navigate, wait for the page to settle, then read it like a person would — a beat to
   * register what loaded, then a scroll. God rule 4 asks for exactly this: "you scroll
   * when you open a page".
   */
  private async goto(url: string, opts: { scroll?: boolean; allowLogin?: boolean } = {}): Promise<void> {
    await this.navigate(url)
    await this.nap(Math.round(800 + Math.random() * 1800)) // the page settling; we're "looking"
    // `allowLogin` is ONLY for the deliberate login flow, where landing on /login is the goal.
    // Everywhere else, a bounce to the login page means the session died under us.
    if (!opts.allowLogin) await this.assertSessionAlive()
    await this.assertNoChallenge()
    if (opts.scroll !== false) await this.humanScroll()
  }

  /**
   * Load a URL, tolerating the navigation rejections LinkedIn constantly triggers.
   * `loadURL` REJECTS on `ERR_ABORTED` — which fires whenever a page starts loading and
   * then redirects (LinkedIn does this on nearly every auth-related navigation). That is
   * not a failure: the redirect is the page doing its job. Swallowing it here is the
   * difference between a working login and a promise that rejects all the way up to a
   * button stuck on "Importing…".
   */
  private async navigate(url: string, show = true): Promise<void> {
    // HARD STOP: the tool must NEVER navigate itself to Sales Navigator. Programmatic Sales Nav
    // loads are what got the session revoked before (PerimeterX), so this is a code-level rule, not
    // a convention — the user navigates Sales Nav by hand and the tool only READS what's on screen.
    if (/linkedin\.com\/sales\//i.test(url)) {
      this.diag(`Refused to navigate to Sales Navigator (${url.slice(0, 100)}) — the tool never opens Sales Nav itself.`)
      throw new Error('Refusing to navigate to Sales Navigator — open it yourself and the tool will read it.')
    }
    const wc = await this.wc(show)
    // ERR_ABORTED (redirects / superseded loads) is expected — swallow it. ERR_FAILED and
    // similar are often transient (a flaky load right after a message send), so retry a
    // couple of times with a short backoff before giving up.
    let lastErr: unknown = null
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await wc.loadURL(url)
        return
      } catch (err) {
        const s = String(err)
        if ((err as { code?: string }).code === 'ERR_ABORTED' || /ERR_ABORTED/.test(s)) return
        lastErr = err
        await this.nap(1200 + attempt * 800 + Math.random() * 600)
      }
    }
    if (lastErr) throw lastErr
  }

  /**
   * Did LinkedIn just log us out?
   *
   * A bounce to the login page mid-campaign is a SAFETY event, not a transient error. Before this
   * existed the run simply carried on against a logged-out page — every following action failed,
   * and the obvious "fix" (log back in and continue) is the single worst thing to automate:
   * repeated re-authentication in one session is a pattern LinkedIn scores against the account.
   * So this stops the campaign and hands it to the human, who can decide whether logging back in
   * is wise. It NEVER re-authenticates by itself.
   */
  private async assertSessionAlive(): Promise<void> {
    const url = (await this.wc()).getURL()
    if (/linkedin\.com\/(login|uas\/login|signup)/i.test(url) || /session_redirect=/i.test(url)) {
      this.stopFor(new SessionLost())
    }
  }

  /**
   * A CAPTCHA or a restriction banner is the earliest visible rung on LinkedIn's
   * escalation ladder. Seeing one and continuing is how a 24-hour block becomes a
   * permanent one, so this throws and the runner halts the whole campaign.
   */
  private async assertNoChallenge(): Promise<void> {
    const wc = await this.wc()

    // The most reliable signal: a real challenge navigates to a checkpoint / auth-wall URL.
    const url = wc.getURL()
    if (/\/checkpoint\//i.test(url) || /\/authwall/i.test(url) || /\/uas\/consumer/i.test(url)) {
      this.stopFor(new ChallengeDetected('security checkpoint'))
    }

    // Otherwise require the element to be actually VISIBLE. The old existence-only check
    // false-tripped on invisible recaptcha iframes and generic inline form errors, halting
    // campaigns with a "CAPTCHA" that wasn't on screen.
    if (await this.visibleSelectorAny(wc, SELECTORS.challenge)) {
      this.stopFor(new ChallengeDetected('security challenge / CAPTCHA'))
    }
    if (await this.visibleSelectorAny(wc, SELECTORS.warningBanner)) {
      this.stopFor(new ChallengeDetected('restriction or warning banner'))
    }
  }

  /** Like querySelectorAny, but only matches elements that are actually rendered and
   * on-screen — so invisible iframes / zero-size nodes don't cause false halts. */
  private async visibleSelectorAny(
    wc: Electron.WebContents,
    selectors: readonly string[]
  ): Promise<boolean> {
    const usable = selectors.filter((s) => !s.includes(':has-text') && !s.includes(':contains'))
    return (await wc.executeJavaScript(
      `
      (() => {
        const list = ${JSON.stringify(usable)};
        for (const sel of list) {
          try {
            for (const el of document.querySelectorAll(sel)) {
              const r = el.getBoundingClientRect();
              const cs = getComputedStyle(el);
              if (r.width > 8 && r.height > 8 && cs.visibility !== 'hidden' && cs.display !== 'none') return true;
            }
          } catch (e) {}
        }
        return false;
      })()
      `,
      true
    )) as boolean
  }

  /** Returns the first selector in the list that matches, or null. */
  private async querySelectorAny(
    wc: Electron.WebContents,
    selectors: readonly string[]
  ): Promise<string | null> {
    // `:has-text` / `:contains` are Playwright-isms and are not valid CSS — filter them
    // out rather than letting querySelector throw on the whole batch.
    const usable = selectors.filter((s) => !s.includes(':has-text') && !s.includes(':contains'))
    const script = `
      (() => {
        const list = ${JSON.stringify(usable)};
        for (const sel of list) {
          try { if (document.querySelector(sel)) return sel } catch (e) {}
        }
        return null
      })()
    `
    return (await wc.executeJavaScript(script, true)) as string | null
  }

  /** The visible centre of an element, in viewport coordinates, or null if not visible. */
  private async elementCenter(
    wc: Electron.WebContents,
    selectors: readonly string[]
  ): Promise<Point | null> {
    const usable = selectors.filter((s) => !s.includes(':has-text') && !s.includes(':contains'))
    const script = `
      (() => {
        const list = ${JSON.stringify(usable)};
        for (const sel of list) {
          try {
            const el = document.querySelector(sel);
            if (!el) continue;
            const r = el.getBoundingClientRect();
            // A zero-size or off-screen element is not clickable, whatever the DOM says.
            if (r.width < 2 || r.height < 2) continue;
            if (r.bottom < 0 || r.top > window.innerHeight) continue;
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
          } catch (e) {}
        }
        return null
      })()
    `
    return (await wc.executeJavaScript(script, true)) as Point | null
  }

  /** Like elementCenter, but ALSO looks inside same-origin iframes (LinkedIn's message
   * overlay renders in an iframe, src="/preload/"). Returns the element's centre in TOP-WINDOW
   * coordinates (iframe offset + element offset), so a coordinate click lands correctly. */
  private async elementCenterDeep(
    wc: Electron.WebContents,
    selectors: readonly string[]
  ): Promise<Point | null> {
    const usable = selectors.filter((s) => !s.includes(':has-text') && !s.includes(':contains'))
    const script = `
      (() => {
        const list = ${JSON.stringify(usable)};
        // Recurse through the light DOM AND shadow roots (LinkedIn's message overlay compose
        // box lives in a shadow root in the top document), returning the first ON-SCREEN match.
        const pick = (root, offX, offY) => {
          for (const sel of list) {
            try {
              for (const el of root.querySelectorAll(sel)) {
                const r = el.getBoundingClientRect();
                if (r.width < 2 || r.height < 2) continue;
                const ax = offX + r.left, ay = offY + r.top;
                if (ay + r.height < 0 || ay > window.innerHeight || ax > window.innerWidth || ax + r.width < 0) continue;
                return { x: ax + r.width / 2, y: ay + r.height / 2 };
              }
            } catch (e) {}
          }
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) { const p = pick(el.shadowRoot, offX, offY); if (p) return p; }
          }
          return null;
        };
        let p = pick(document, 0, 0);
        if (p) return p;
        for (const f of document.querySelectorAll('iframe')) {
          try { const fr = f.getBoundingClientRect(); const d = f.contentDocument; if (d) { p = pick(d, fr.left, fr.top); if (p) return p; } } catch (e) {}
        }
        return null;
      })()
    `
    return (await wc.executeJavaScript(script, true)) as Point | null
  }

  /** Fire a real `input`/`beforeinput` on the open composer so LinkedIn's React registers the
   * typed text and enables the Send button. Trusted keystrokes usually do this on their own; this
   * is a belt-and-suspenders for the cases where Send stays stubbornly disabled. */
  private async nudgeComposerInput(wc: Electron.WebContents): Promise<void> {
    const usable = SELECTORS.messageBox.filter((s) => !s.includes(':has-text'))
    await wc.executeJavaScript(
      `
      (() => {
        const list = ${JSON.stringify(usable)};
        const find = (root) => {
          for (const s of list) { try { const el = root.querySelector(s); if (el) return el } catch (e) {} }
          for (const el of root.querySelectorAll('*')) { if (el.shadowRoot) { const f = find(el.shadowRoot); if (f) return f } }
          return null;
        };
        let el = find(document);
        if (!el) { for (const f of document.querySelectorAll('iframe')) { try { const d = f.contentDocument; if (d) { el = find(d); if (el) break } } catch (e) {} } }
        if (!el) return;
        try {
          el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, inputType: 'insertText', data: '' }));
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '' }));
        } catch (e) {
          try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e2) {}
        }
      })()
      `,
      true
    )
  }

  /** Is the messaging Send button present AND enabled (not disabled/aria-disabled)? LinkedIn keeps
   * it disabled until the composer has registered content, so we wait for this before clicking. */
  private async sendButtonEnabled(wc: Electron.WebContents): Promise<boolean> {
    const usable = SELECTORS.messageSend.filter((s) => !s.includes(':has-text'))
    return (await wc.executeJavaScript(
      `
      (() => {
        const list = ${JSON.stringify(usable)};
        const ok = (b) => b && !b.disabled && b.getAttribute('aria-disabled') !== 'true';
        const scan = (root) => {
          for (const s of list) { try { for (const b of root.querySelectorAll(s)) { if (ok(b)) return true } } catch (e) {} }
          // Also a button whose visible text is exactly "Send".
          for (const b of root.querySelectorAll('button')) {
            const t = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
            if (t === 'send' && ok(b)) return true;
          }
          for (const el of root.querySelectorAll('*')) { if (el.shadowRoot && scan(el.shadowRoot)) return true; }
          return false;
        };
        if (scan(document)) return true;
        for (const f of document.querySelectorAll('iframe')) { try { if (f.contentDocument && scan(f.contentDocument)) return true; } catch (e) {} }
        return false;
      })()
      `,
      true
    )) as boolean
  }

  /** Fire a real `input`/`beforeinput` on the OPEN invite note box so LinkedIn's React registers
   * the typed note and enables Send. Same belt-and-suspenders as nudgeComposerInput, but for the
   * connection-invite modal's textarea (#custom-message). Without this, if trusted keystrokes
   * don't register (e.g. the window is occluded/throttled), Send stays disabled forever. */
  private async inviteNudge(wc: Electron.WebContents): Promise<void> {
    const usable = SELECTORS.noteTextarea.filter((s) => !s.includes(':has-text'))
    await wc.executeJavaScript(
      `
      (() => {
        const list = ${JSON.stringify(usable)};
        let el = null;
        for (const s of list) { try { const e = document.querySelector(s); if (e) { el = e; break } } catch (e) {} }
        if (!el) return;
        try {
          el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, inputType: 'insertText', data: '' }));
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '' }));
        } catch (e) {
          try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e2) {}
        }
      })()
      `,
      true
    )
  }

  /** Is the invite modal's Send button (matching one of `labels`) present AND enabled (not
   * disabled/aria-disabled)? LinkedIn keeps it disabled until the note registers, so we wait for
   * this before clicking — a disabled-button click is a silent no-op we'd wrongly record as
   * "sent". `labels` is the SAME set we then click, so the note path ("send"/"send now") and the
   * deliberate noteless path ("send without a note") each gate on their own real button. */
  private async inviteSendEnabled(wc: Electron.WebContents, labels: string[]): Promise<boolean> {
    return (await wc.executeJavaScript(
      `
      (() => {
        const labels = ${JSON.stringify(labels.map((l) => l.toLowerCase()))};
        const ok = (b) => b && !b.disabled && b.getAttribute('aria-disabled') !== 'true';
        const scope = document.querySelector('.artdeco-modal') || document.querySelector('[role=dialog]') || document;
        for (const b of scope.querySelectorAll('button, [role=button]')) {
          const t = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          const a = (b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          if ((labels.includes(t) || labels.includes(a)) && ok(b)) return true;
        }
        return false;
      })()
      `,
      true
    )) as boolean
  }

  /** True if the invite modal (note box or the "Add a note to your invitation?" dialog) is STILL
   * on screen. Used to VERIFY a send actually went through — LinkedIn closes the modal on a real
   * send, so if it's still up, the invite did NOT go out. */
  private async inviteDialogStillOpen(wc: Electron.WebContents): Promise<boolean> {
    return (await wc.executeJavaScript(
      `
      (() => {
        for (const d of document.querySelectorAll('[role=dialog], .artdeco-modal, [class*="artdeco-modal"], [class*="send-invite"]')) {
          const r = d.getBoundingClientRect();
          if (r.width > 40 && r.height > 40) {
            const t = (d.textContent || '').toLowerCase();
            if (t.includes('invitation') || t.includes('add a note') || d.querySelector('textarea')) return true;
          }
        }
        return false;
      })()
      `,
      true
    )) as boolean
  }

  /** True if any selector matches in the top document, a shadow root, OR a same-origin iframe. */
  private async querySelectorAnyDeep(
    wc: Electron.WebContents,
    selectors: readonly string[]
  ): Promise<boolean> {
    const usable = selectors.filter((s) => !s.includes(':has-text') && !s.includes(':contains'))
    return (await wc.executeJavaScript(
      `
      (() => {
        const list = ${JSON.stringify(usable)};
        const has = (root) => {
          if (list.some((s) => { try { return !!root.querySelector(s) } catch (e) { return false } })) return true;
          for (const el of root.querySelectorAll('*')) { if (el.shadowRoot && has(el.shadowRoot)) return true; }
          return false;
        };
        if (has(document)) return true;
        for (const f of document.querySelectorAll('iframe')) { try { if (f.contentDocument && has(f.contentDocument)) return true; } catch (e) {} }
        return false;
      })()
      `,
      true
    )) as boolean
  }

  /**
   * Mark the composer we are about to type into, so every later check is about THAT box.
   *
   * The reason this exists: LinkedIn's message overlays stack, and a session routinely ends up
   * with several open at once (the logs showed ten leftover tabs being closed in one run). Every
   * composer lookup in this file scanned the whole document and took the FIRST match, so the
   * "is the text still in the box?" check could easily be reading an empty composer belonging to a
   * different conversation. An empty box reads as "the message went", which is how a send that
   * never happened was recorded as successful — the one error nobody can spot afterwards, because
   * a prospect marked messaged is never tried again.
   *
   * Tagging costs one attribute and removes the ambiguity entirely: from here on, "the composer"
   * means one specific element, not whichever one the DOM happens to yield first.
   */
  private async tagComposer(wc: Electron.WebContents): Promise<boolean> {
    const usable = SELECTORS.messageBox.filter((s) => !s.includes(':has-text'))
    return (await wc.executeJavaScript(
      `
      (() => {
        const list = ${JSON.stringify(usable)};
        // Clear any tag left over from a previous prospect before claiming a new one.
        for (const old of document.querySelectorAll('[data-lo-compose]')) old.removeAttribute('data-lo-compose');
        const find = (root) => {
          for (const s of list) { try { const el = root.querySelector(s); if (el) return el } catch (e) {} }
          for (const el of root.querySelectorAll('*')) { if (el.shadowRoot) { const f = find(el.shadowRoot); if (f) return f } }
          return null;
        };
        const el = find(document);
        if (!el) return false;
        el.setAttribute('data-lo-compose', '1');
        return true;
      })()
      `,
      true
    )) as boolean
  }

  /** JS expression resolving the tagged composer, or null when it is no longer in the page. */
  private composerRefJs(): string {
    return `(() => {
      const scan = (root) => {
        const el = root.querySelector('[data-lo-compose]');
        if (el) return el;
        for (const n of root.querySelectorAll('*')) { if (n.shadowRoot) { const f = scan(n.shadowRoot); if (f) return f } }
        return null;
      };
      return scan(document);
    })()`
  }

  /**
   * The text currently in the composer we typed into.
   *
   * Returns '__NO_BOX__' only when THAT composer is gone — not when some other one is missing.
   * The distinction is the whole point of tagging: a vanished composer is ambiguous evidence and
   * has to be treated as such, while a different composer being empty is not evidence at all.
   */
  private async taggedComposerText(wc: Electron.WebContents): Promise<string> {
    return (await wc.executeJavaScript(
      `
      (() => {
        const el = (${this.composerRefJs()});
        if (!el) return '__NO_BOX__';
        return (el.textContent || '').replace(/\\s+/g, ' ').trim();
      })()
      `,
      true
    )) as string
  }

  /**
   * The JS expression that finds the Send button, wherever LinkedIn has put it this month.
   *
   * Kept as one expression so the same definition is used to measure it, to verify what is under
   * the cursor, and to check it is enabled. Three slightly different finders is how you end up
   * measuring one button and clicking another.
   */
  private sendButtonFinder(): string {
    const usable = SELECTORS.messageSend.filter((s) => !s.includes(':has-text'))
    return `(() => {
      const list = ${JSON.stringify(usable)};
      const visible = (el) => { const r = el.getBoundingClientRect(); return r.width >= 2 && r.height >= 2; };
      // Look inside OUR composer's own overlay first. With several message overlays open, a
      // document-wide scan happily returns the Send button of a different conversation — a click
      // that sends nothing here, and might send something there.
      const mine = (${this.composerRefJs()});
      const ownScope = mine
        ? mine.closest('form, [class*="msg-form"], [class*="msg-overlay-conversation"], [class*="msg-overlay"], [role="dialog"]')
        : null;
      const scan = (root) => {
        for (const sel of list) {
          try { for (const el of root.querySelectorAll(sel)) if (visible(el)) return el; } catch (e) {}
        }
        // Fall back to a button that SAYS Send. Exact match only: "Send" is the button, while
        // "Send options"/"Sending as" are the dropdown beside it and must never be clicked.
        for (const b of root.querySelectorAll('button')) {
          const t = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          const a = (b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          if ((t === 'send' || a === 'send') && visible(b)) return b;
        }
        for (const el of root.querySelectorAll('*')) { if (el.shadowRoot) { const f = scan(el.shadowRoot); if (f) return f; } }
        return null;
      };
      // Our own overlay wins. Only if it genuinely has no Send button do we widen the search —
      // some layouts render the button outside the form element.
      if (ownScope) { const own = scan(ownScope); if (own) return own; }
      return scan(document);
    })()`
  }

  /**
   * Where to click an element, but only if that point actually lands ON it.
   *
   * This is the guard that was missing, and its absence is how a send click ended up on the
   * overlay's close button. The old path measured an element's centre and then clicked there
   * several hundred milliseconds later, after the mouse had travelled its path — with nothing in
   * between checking that the coordinates still meant anything. Any reflow in that window (the
   * overlay finishing its animation, the composer growing as text is typed, LinkedIn re-laying
   * out the bubble stack) moved the button out from under the point, and the click landed on
   * whatever had taken its place. Worse, the old measurement accepted an element that was only
   * PARTIALLY on screen and returned its centre, which for a half-clipped button is a coordinate
   * outside the window entirely.
   *
   * `elementFromPoint` answers the only question that matters: if I press here, what gets pressed?
   * Candidate points step inward from the centre, because a button's exact centre can be covered
   * by its own label or an icon child — those still count, since they are inside the button.
   *
   * Returns null when nothing verifies, and null means DO NOT CLICK. Refusing to click is always
   * better than clicking blind: the send is retried or reported, rather than dismissing the
   * composer and throwing the message away.
   */
  private async verifiedPoint(wc: Electron.WebContents, finderJs: string): Promise<Point | null> {
    // The hit-test lives in click-target.ts and is serialised in whole, helpers included, so the
    // page runs the same source the tests run. Its predecessor used document.elementFromPoint,
    // which stops at a shadow host and so reported LinkedIn's own overlay container as "on top of"
    // a Send button that was rendered inside it — refusing every click, on every run.
    return (await wc.executeJavaScript(
      verifiedPointScript(finderJs),
      true
    )) as Point | null
  }

  /**
   * Move to an element and click it, re-checking at the destination that the thing under the
   * cursor is still the thing we meant to press.
   *
   * The second check is the point. The first one happens before the mouse sets off; the page has
   * a few hundred milliseconds of travel time in which to move underneath it. Only the check
   * performed with the cursor already at the destination can say what the click will hit.
   */
  private async clickVerified(
    wc: Electron.WebContents,
    finderJs: string,
    what: string
  ): Promise<'clicked' | 'refused' | 'missing'> {
    const target = await this.verifiedPoint(wc, finderJs)
    if (!target) {
      // Say WHY, not just that it failed. "Could not click it" sent the last round of debugging
      // after the wrong cause; the element's own geometry and whatever is sitting on top of it
      // are the facts that identify which of those it is.
      const why = await this.describeClickTarget(wc, finderJs)
      this.diag(`Could not get a clear click on ${what} — ${why} Nothing clicked.`)
      // "missing" and "refused" are different situations for the caller: no button at all may
      // mean Enter-to-send mode, whereas a button we could not click is a button that exists.
      return /no element matched/.test(why) ? 'missing' : 'refused'
    }

    const path = bezierPath(this.cursor, target, 20 + Math.floor(Math.random() * 15))
    for (const p of path) {
      wc.sendInputEvent({ type: 'mouseMove', x: Math.round(p.x), y: Math.round(p.y) })
      await this.nap(6 + Math.random() * 16)
    }
    this.cursor = target
    await this.nap(90 + Math.random() * 260) // people hover a moment before committing

    // Re-measure now that we are standing on it. If it moved while we travelled, take the new
    // position when it is a small correction, and give up rather than click the wrong control.
    const confirmed = await this.verifiedPoint(wc, finderJs)
    if (!confirmed) {
      this.diag(`${what} moved out from under the cursor before the click — nothing clicked.`)
      return 'refused'
    }
    const drift = Math.hypot(confirmed.x - target.x, confirmed.y - target.y)
    if (drift > 4) {
      this.diag(`${what} shifted ${Math.round(drift)}px while moving to it — correcting before the click.`)
      wc.sendInputEvent({ type: 'mouseMove', x: Math.round(confirmed.x), y: Math.round(confirmed.y) })
      await this.nap(120 + Math.random() * 180)
      this.cursor = confirmed
    }

    const x = Math.round(confirmed.x)
    const y = Math.round(confirmed.y)
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    await this.nap(45 + Math.random() * 90)
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
    await this.nap(400 + Math.random() * 900)
    return 'clicked'
  }

  /** Why a click target could not be resolved, in facts rather than adjectives. */
  private async describeClickTarget(wc: Electron.WebContents, finderJs: string): Promise<string> {
    try {
      return (await wc.executeJavaScript(
        describeTargetScript(finderJs),
        true
      )) as string
    } catch {
      return 'could not inspect it.'
    }
  }

  /**
   * Does the open conversation now contain the message we just typed?
   *
   * Positive proof that a send happened, needed because the previous check could not tell a send
   * from a dismissal: it asked only whether the compose box still held the text, and treated the
   * box VANISHING as success. A click that closed the overlay therefore looked exactly like a
   * successful send, and the person was recorded as messaged having received nothing — the one
   * error that is invisible afterwards, because a contacted prospect is never retried.
   */
  private async threadContainsText(wc: Electron.WebContents, marker: string): Promise<boolean> {
    if (!marker) return false
    // The function is serialised and run in the page, and the SAME source is executed against a
    // fake DOM in `tests/thread-scan.test.ts`. This check has been wrong twice in the permissive
    // direction, each time marking people as messaged who were not, so it is deliberately not a
    // one-off script buried in a template string any more.
    const script = threadHasMessageScript(marker, [...SELECTORS.threadMessages])
    try {
      return (await wc.executeJavaScript(script, true)) as boolean
    } catch (err) {
      // Failing to read the page is not evidence that the message went. Say so and treat it as
      // not sent — the safe direction, since a false "sent" can never be discovered later.
      this.diag(`Could not check the conversation for the sent message (${err instanceof Error ? err.message : String(err)}) — treating it as NOT sent.`)
      return false
    }
  }

  /** Bring an element into view the way a person does — by scrolling to it. */
  private async scrollIntoView(wc: Electron.WebContents, selectors: readonly string[]): Promise<void> {
    const usable = selectors.filter((s) => !s.includes(':has-text') && !s.includes(':contains'))
    await wc.executeJavaScript(
      `
      (() => {
        const list = ${JSON.stringify(usable)};
        for (const sel of list) {
          try {
            const el = document.querySelector(sel);
            if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); return true }
          } catch (e) {}
        }
        return false
      })()
      `,
      true
    )
    await this.nap(600 + Math.random() * 900)
  }

  /**
   * Move the mouse along a curve and click. The moves are real `sendInputEvent` calls,
   * so the page sees a genuine mousemove stream with `isTrusted: true` ending in a
   * click — not a synthetic `el.click()`, which produces no pointer trail at all and is
   * trivially distinguishable.
   */
  private async humanClick(wc: Electron.WebContents, target: Point): Promise<void> {
    const path = bezierPath(this.cursor, target, 20 + Math.floor(Math.random() * 15))
    for (const p of path) {
      wc.sendInputEvent({ type: 'mouseMove', x: Math.round(p.x), y: Math.round(p.y) })
      await this.nap(6 + Math.random() * 16)
    }
    this.cursor = target

    // People hover for a moment before they commit to a click.
    await this.nap(90 + Math.random() * 260)

    const x = Math.round(target.x)
    const y = Math.round(target.y)
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    await this.nap(45 + Math.random() * 90) // real mouse-down duration
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
    await this.nap(400 + Math.random() * 900)
  }

  /**
   * Scroll a target element into view and return its on-screen centre — reliably. `finderJs` is a
   * JS expression that evaluates to the target Element (or null). We scroll with behavior:'instant'
   * (LinkedIn's default scroll-behavior is SMOOTH, and a smooth scroll animates AFTER the call
   * returns, so reading the rect in the same tick — as the old code did — gave a stale position and
   * the trusted click landed where the element USED to be, opening nothing), then settle briefly and
   * RE-READ the rect in a second pass so the coordinates are guaranteed post-scroll.
   */
  private async scrolledCenter(wc: Electron.WebContents, finderJs: string): Promise<Point | null> {
    const scrolled = (await wc.executeJavaScript(
      `(() => { const el = (${finderJs}); if (!el) return false; try { el.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch (e) { el.scrollIntoView(); } return true; })()`,
      true
    )) as boolean
    if (!scrolled) return null
    await this.nap(220 + Math.random() * 160) // let any residual layout/scroll settle
    return (await wc.executeJavaScript(
      `(() => { const el = (${finderJs}); if (!el) return null; const r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2) return null; return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
      true
    )) as Point | null
  }

  /** Click by selector list. Returns false if nothing matched — caller decides what that means. */
  private async clickAny(wc: Electron.WebContents, selectors: readonly string[]): Promise<boolean> {
    await this.scrollIntoView(wc, selectors)
    const center = await this.elementCenter(wc, selectors)
    if (!center) return false
    await this.humanClick(wc, center)
    return true
  }

  /**
   * Click a dialog button identified by its label, verifying the click lands on it.
   *
   * Shares `clickVerified` with the message Send for one reason: this presses the button that
   * fires a connection request, and the failure mode it used to allow is the same one that dropped
   * messages — measure a rect, travel to it, then press whatever happens to be there. The old
   * in-viewport test only looked at the button's TOP edge and ignored horizontal bounds entirely,
   * so a button hanging off the bottom or side of a tiled window read as clickable.
   */
  private async clickButtonByText(wc: Electron.WebContents, labels: string[]): Promise<boolean> {
    const wanted = labels.map((l) => l.toLowerCase())
    const finder = `(() => {
      const wanted = ${JSON.stringify(wanted)};
      const scopes = [
        document.querySelector('[role=dialog]'),
        document.querySelector('.artdeco-modal'),
        document.querySelector('[class*="artdeco-modal"]'),
        document
      ];
      for (const scope of scopes) {
        if (!scope) continue;
        for (const b of scope.querySelectorAll('button, [role=button]')) {
          if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
          const a = (b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          const t = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          if (!(wanted.includes(a) || wanted.includes(t))) continue;
          const r = b.getBoundingClientRect();
          if (r.width > 2 && r.height > 2) return b;
        }
      }
      return null;
    })()`
    return (await this.clickVerified(wc, finder, `the "${labels[0] ?? 'button'}" button`)) === 'clicked'
  }

  /**
   * Type character by character with human cadence, including the occasional typo and
   * backspace. Setting `.value` in one shot fires no key events at all, which is one of
   * the loudest automation tells there is.
   */
  private async humanType(wc: Electron.WebContents, text: string): Promise<void> {
    for (const stroke of planTyping(text)) {
      // Every key gets the full keyDown → char → keyUp sequence, held for a realistic moment.
      //
      // This used to emit ONLY a `char` event for ordinary characters, which Chromium turns into a
      // DOM `keypress` with NO `keydown` and NO `keyup` — while backspace (below) sent a proper
      // down/up pair. A page therefore saw 200 keypresses with zero keydowns, punctuated by
      // backspace downs that no keypress preceded: impossible on real hardware. Keystroke dynamics
      // (down/up timing) is precisely what behavioural bot detection instruments, and this path
      // types every note, message, comment AND the account password.
      const hold = 25 + Math.random() * 55 // how long a key is physically held
      if (stroke.kind === 'backspace' || stroke.char === '\b') {
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' })
        await this.nap(hold)
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
      } else if (stroke.kind === 'newline') {
        // SHIFT+Enter, never a bare Enter.
        //
        // In LinkedIn's message composer a plain Enter SENDS. Typing a template's line break as
        // one therefore fired the message off mid-sentence: the box cleared, the remaining text
        // went into an empty composer, the formatting the user had written never appeared, and the
        // cleared box then read as proof of a successful send. Shift+Enter is what inserts a line
        // break, and it does the same in the invite note's textarea, so this is safe everywhere
        // this typing path is used.
        // keyDown/keyUp only, with NO char event — the same shape as the Backspace branch above.
        // Chromium's editor performs "insert line break" from the keydown's default action, so
        // adding a char event on top would insert the break twice (or a stray carriage return).
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter', modifiers: ['shift'] })
        await this.nap(hold)
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter', modifiers: ['shift'] })
      } else {
        wc.sendInputEvent({ type: 'keyDown', keyCode: stroke.char })
        wc.sendInputEvent({ type: 'char', keyCode: stroke.char }) // the event that inserts the text
        await this.nap(hold)
        wc.sendInputEvent({ type: 'keyUp', keyCode: stroke.char })
      }
      // Keep the overall cadence planTyping asked for; the hold is part of that interval, not
      // added on top, so typing speed stays human rather than doubling in length.
      await this.nap(Math.max(0, stroke.delayMs - hold))
    }
  }

  private async humanScroll(distance = 1200, direction: 'down' | 'up' = 'down'): Promise<void> {
    const wc = await this.wc()
    // Negative deltaY scrolls the page DOWN, positive scrolls UP — so flip the sign by direction.
    const sign = direction === 'down' ? -1 : 1
    for (const step of planScroll(distance)) {
      if (step.deltaY !== 0) {
        wc.sendInputEvent({
          type: 'mouseWheel',
          x: Math.round(this.cursor.x),
          y: Math.round(this.cursor.y),
          deltaX: 0,
          deltaY: sign * step.deltaY,
          canScroll: true
        } as Electron.MouseWheelInputEvent)
      }
      await this.nap(step.delayMs)
    }
  }

  // --- auth -----------------------------------------------------------------------

  /**
   * Determine login state AND account tier from a SINGLE feed load.
   *
   * This is deliberately one navigation, not three. LinkedIn's risk engine watches for a
   * session token being hammered from a new device; loading the feed repeatedly in
   * seconds is exactly that signal, and it can make LinkedIn revoke the token — logging
   * you out of both this tool and the browser you copied the cookie from. So every login
   * path funnels through here and touches the feed exactly once.
   *
   * URL-first, DOM-second: LinkedIn's logged-in markup class names change often, so a
   * bounce to a login/authwall page is the reliable signal, not the presence of a
   * specific element.
   */
  async establishSession(reveal = true): Promise<{ loggedIn: boolean; tier: AccountTier }> {
    // reveal=false runs the check in a hidden window — used on startup to silently
    // restore the logged-in state without popping a LinkedIn window on every launch.
    await this.navigate(URLS.feed, reveal)
    await this.nap(2200 + Math.random() * 1500) // one settle, generous, human-ish

    const wc = await this.wc(reveal)
    const url = wc.getURL()

    if (/\/(login|uas\/login|authwall|checkpoint|signup|error)/i.test(url)) {
      console.log(`[auth] logged out — redirected to ${url}`)
      return { loggedIn: false, tier: 'unknown' }
    }
    if (await this.querySelectorAny(wc, SELECTORS.loginEmail)) {
      console.log('[auth] logged out — login form present on page')
      return { loggedIn: false, tier: 'unknown' }
    }

    const marker = await this.querySelectorAny(wc, SELECTORS.loggedIn)
    const onFeed = /linkedin\.com\/feed/i.test(url)
    const loggedIn = marker !== null || onFeed
    if (!loggedIn) {
      console.log(`[auth] logged out — url=${url}, marker=${marker ?? 'none'}`)
      return { loggedIn: false, tier: 'unknown' }
    }

    // Read the tier from the SAME already-loaded page — no extra navigation.
    let tier: AccountTier = 'free'
    if (await this.querySelectorAny(wc, SELECTORS.salesNavLink)) tier = 'sales-navigator'
    else if (await this.querySelectorAny(wc, SELECTORS.premiumBadge)) tier = 'premium'

    console.log(`[auth] logged in — url=${url}, tier=${tier}`)
    return { loggedIn: true, tier }
  }

  /** God rule 2, path B: email + password, typed into the real login form. */
  async loginWithPassword(email: string, password: string): Promise<{ ok: boolean; reason?: string }> {
    // allowLogin: landing on the login page is the POINT here, not a lost session.
    await this.goto(URLS.login, { scroll: false, allowLogin: true })
    const wc = await this.wc()

    const emailField = await this.elementCenter(wc, SELECTORS.loginEmail)
    if (!emailField) return { ok: false, reason: 'Could not find the login form on the page.' }

    await this.humanClick(wc, emailField)
    await this.humanType(wc, email)
    await this.nap(400 + Math.random() * 900)

    const pwField = await this.elementCenter(wc, SELECTORS.loginPassword)
    if (!pwField) return { ok: false, reason: 'Could not find the password field.' }
    await this.humanClick(wc, pwField)
    await this.humanType(wc, password)
    await this.nap(500 + Math.random() * 1100)

    await this.clickAny(wc, SELECTORS.loginSubmit)
    await this.nap(4000 + Math.random() * 3000)

    // LinkedIn very often sends a 2FA/e-mail PIN on a new device. That is a human step
    // by design, and trying to automate around it is both futile and a red flag — so we
    // leave the window open and let them finish it themselves.
    const challenge = await this.querySelectorAny(wc, SELECTORS.challenge)
    if (challenge) {
      return {
        ok: false,
        reason:
          'LinkedIn asked for a verification step (2FA, PIN, or CAPTCHA). Complete it in the LinkedIn window that is open, then press "I have finished logging in".'
      }
    }

    // Submitted without an immediate challenge. The caller confirms the actual login with
    // a single establishSession() — we do NOT navigate again here (that extra feed load
    // is part of what trips LinkedIn's session-revocation).
    return { ok: true }
  }

  /**
   * God rule 2, path A: cookies pasted from the Edit This Cookie extension.
   *
   * `li_at` is the session; `JSESSIONID` is required for any write action (LinkedIn uses
   * it as the CSRF token), so importing `li_at` alone gives you a session that can read
   * but silently fails to send anything.
   *
   * Store the imported cookies. Storage ONLY — no navigation here; the caller does a
   * single feed load afterwards via establishSession(). Two important details:
   *  - We CLEAR any existing LinkedIn cookies first, so a stale (already-revoked) li_at
   *    from a previous attempt can't linger and conflict with the fresh one.
   *  - Missing JSESSIONID is not fatal to storage — it's a send-time concern — so we
   *    surface it as a note rather than a failure.
   */
  async importCookies(cookies: EtcCookie[]): Promise<{ ok: boolean; reason?: string; jsessionMissing?: boolean }> {
    const ses = session.fromPartition(LinkedInDriver.partition())

    const linkedin = cookies.filter((c) => (c.domain ?? '').includes('linkedin.com') || !c.domain)
    const liAt = linkedin.find((c) => c.name === 'li_at')
    if (!liAt) {
      return { ok: false, reason: 'No `li_at` cookie found in the export. That is the LinkedIn session cookie — make sure you exported while logged in to LinkedIn.' }
    }

    await this.clearLinkedInCookies(ses)

    let stored = 0
    const failures: string[] = []
    for (const c of linkedin) {
      try {
        await ses.cookies.set(etcToElectron(c))
        stored++
      } catch (e) {
        failures.push(`${c.name}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }

    const jar = await ses.cookies.get({ url: 'https://www.linkedin.com' })
    const haveLiAt = jar.some((c) => c.name === 'li_at')
    const haveJsession = jar.some((c) => c.name === 'JSESSIONID')

    console.log(
      `[cookies] received ${cookies.length}, linkedin ${linkedin.length}, stored ${stored}, ` +
        `li_at ${haveLiAt ? 'yes' : 'NO'}, JSESSIONID ${haveJsession ? 'yes' : 'NO'}` +
        (failures.length ? `, failures: ${failures.join('; ')}` : '')
    )

    if (!haveLiAt) {
      return {
        ok: false,
        reason: `The li_at cookie could not be stored${failures.length ? ` (${failures[0]})` : ''}. Re-export from LinkedIn and paste the full JSON array.`
      }
    }
    return { ok: true, jsessionMissing: !haveJsession }
  }

  /** Remove every stored LinkedIn cookie from the partition. */
  private async clearLinkedInCookies(ses: Electron.Session): Promise<void> {
    const all = await ses.cookies.get({})
    for (const c of all) {
      if (!c.domain?.includes('linkedin.com')) continue
      const host = c.domain.replace(/^\./, '')
      const url = `https://${host}${c.path ?? '/'}`
      try {
        await ses.cookies.remove(url, c.name)
      } catch {
        /* best-effort clear */
      }
    }
  }

  // --- reading --------------------------------------------------------------------

  /**
   * Visit the profile and work out where we stand with this person. This costs a real
   * profile view against the read budget, which is why it happens once, at send time,
   * rather than in a separate scanning pass over the whole CSV.
   */
  async getProspectState(url: string, opts: { forMessaging?: boolean; fromPost?: string } = {}): Promise<ProspectState> {
    const forMessaging = opts.forMessaging !== false
    // Coming off their post, reach the profile the way a person does: click their name on the post
    // they just read. Verified against the URL we already have and it falls back to navigating
    // directly, so a mis-click can never land us on a commenter's profile and message the wrong person.
    const clickedThrough = opts.fromPost ? await this.openAuthorFromPost(opts.fromPost, url) : false
    if (!clickedThrough) await this.goto(url) // goto() scrolls, so the visit looks like a read
    const wc = await this.wc()

    // Wait for the profile to actually render before judging it. A single immediate check
    // (what the old code did) races the SPA load and a stale name selector, and wrongly
    // calls a perfectly good profile "unreachable". We accept ANY of: the name heading,
    // the top card with a heading, or a real action button — any one means it loaded.
    if (!(await this.waitForProfile(wc))) return 'unreachable'

    // A message overlay from the PREVIOUS prospect stays pinned bottom-right and rides across
    // navigations — and LinkedIn RESTORES it a moment AFTER the page loads, so closing it once,
    // immediately, misses it (it reappears a beat later and then pollutes the action bar / ⋯ menu
    // and gets mistaken for THIS person's chat). Give it time to restore, then clear persistently.
    await this.nap(1500 + Math.random() * 1200)
    await this.clearResidualMessageBoxes(wc)

    // ENGAGEMENT-ONLY (likes/comments campaign, no message): nothing here will be sent, so we do
    // NOT run the connection-status check or open the conversation — opening a message box on a
    // profile we're only going to like is both pointless work and confusing to watch. Browse the
    // profile like a person (this also scrolls the Activity section within reach) and hand straight
    // off to the engagement step. The returned state is a neutral "reachable"; messaging is off, so
    // its exact value is never used downstream.
    if (!forMessaging) {
      this.diag('Engagement-only campaign — reading the profile, not checking connection or opening messages.')
      await this.browseProfile(wc)
      return 'connected-no-thread'
    }

    // Vary the ORDER of "reading" and "checking" per prospect so the session never repeats the
    // same robotic scroll → check → message rhythm. Most visits read the profile first and then
    // check the connection; some check first and read afterwards. (browseProfile also varies HOW
    // it scrolls — a quick skim, a half-page read, a long linger, or a back-and-forth.)
    const browseFirst = Math.random() < 0.6
    if (browseFirst) await this.browseProfile(wc)
    else await this.nap(dwellMs()) // a brief glance before diving straight into the check

    // Always return to the very top before checking — the ⋯ menu, degree badge, and action bar
    // live in the first section, and checking them while scrolled down is exactly what was
    // making connections look "not connected".
    await this.scrollToTop(wc)
    await this.nap(dwellMs()) // actually look at the page before acting on it

    this.diag('Checking connection status…')
    // The name can be up while the action buttons are still hydrating. Judging then reads zero
    // signals and (before this) wrongly declared the person un-connectable, silently dropping a
    // real prospect. Wait for a real affordance first.
    if (!(await this.waitForActionBar(wc))) {
      this.diag(`The profile's action bar never appeared. ${await this.describeProfilePage(wc)}`)
    }
    const bar = await this.readActionBar(wc)
    this.diag(
      `Action bar: ${[
        bar.connect ? 'Connect' : null,
        bar.message ? 'Message' : null,
        bar.pending ? 'Pending' : null,
        bar.more ? 'More(⋯)' : null
      ]
        .filter(Boolean)
        .join(', ') || 'none found'}.`
    )

    // An invite already sent and awaiting acceptance → skip.
    if (bar.pending) {
      this.diag('A "Pending" button is showing → a connection request is already out. Skipping.')
      return 'invite-pending'
    }

    // The ⋯ menu is the profile's OWN menu, so unlike the action bar (which can pick up a stray
    // "Connect" from a recommendation card) its items can't be fooled: "Remove Connection" means
    // connected, "Connect" means not, "Pending" means an invite is out.
    this.diag('Opening the ⋯ menu to check connection status…')
    const menu = await this.inspectMoreMenu(wc)
    this.diag(
      `⋯ menu: ${[
        menu.removeConnection ? 'Remove Connection' : null,
        menu.connect ? 'Connect' : null,
        menu.pending ? 'Pending' : null
      ]
        .filter(Boolean)
        .join(', ') || 'no connection-related items'}.`
    )

    // The badge is the weakest signal and costs a DOM read, so it is only consulted when the menu
    // settled nothing. Everything is then weighed in one place — `resolveConnectionEvidence` in
    // connection-evidence.ts, which is unit-tested — rather than by an if-chain here that once put
    // the badge above a plain Connect button and turned ~15 strangers into "connections".
    let degree: '1st' | '2nd' | '3rd' | null = null
    if (!menu.removeConnection && !menu.connect && !menu.pending) {
      degree = await this.readDegreeBadge(wc)
      this.diag(degree ? `Fallback — degree badge: ${degree}.` : 'Fallback — no degree badge found.')
    }

    const evidence = resolveConnectionEvidence({ bar, menu, degree })
    if (evidence.pending) {
      this.diag('⋯ menu shows a pending invite → skipping.')
      return 'invite-pending'
    }
    this.diag(evidence.reason)
    const connected = evidence.connected
    const connectInMenu = menu.connect

    // If we checked the connection FIRST (didn't browse yet), do the reading now — then come
    // back to the top so the Message button / action bar are on screen for the next step. This
    // is the "check, then scroll down halfway and back up, then message" variation.
    if (!browseFirst) {
      await this.browseProfile(wc)
      await this.scrollToTop(wc)
      await this.nap(dwellMs())
    }

    // 2) Connected → open the conversation and read the chat. Empty chat → draft & send.
    //    Existing messages → we've already been in touch, so skip ("already messaged").
    //    The Message button opens a bottom-right overlay that does NOT bootstrap in Electron,
    //    so we navigate to the button's own /messaging/compose URL instead — that loads the
    //    full messaging view with the real conversation and compose box.
    if (connected === true) {
      this.diag('Connected → opening the conversation to check for an existing chat.')
      const opened = await this.openConversation(wc, url)
      if (!opened) {
        // We KNOW they're connected but couldn't read the conversation. Do NOT treat this as an
        // empty chat and fire off a fresh message — there could be an unread reply waiting (this
        // is exactly what happened with an unopened reply). Flag it for a manual check instead.
        this.diag('Could not open the conversation — flagging for a manual check (possible unread reply), not sending blind.')
        return 'connected-unread'
      }
      // SAFETY: "connected" here can be a false positive — an Open-Profile non-connection also shows
      // a Message button, but its compose is an InMail / free message (a Subject line, "Free
      // message"). Messaging them would be an unsolicited InMail to a stranger. If we see that, they
      // are NOT a 1st-degree connection: close it and route them to a CONNECTION REQUEST instead.
      if (await this.looksLikeInMailCompose(wc)) {
        await this.clearResidualMessageBoxes(wc)
        // Careful: an InMail-looking compose means one of TWO things, and they need opposite
        // handling. If we have POSITIVE proof they are a 1st-degree connection (a "1st" degree badge
        // or "Remove Connection" in the ⋯ menu), then this compose is simply the WRONG page — e.g.
        // LinkedIn's generic composer — and treating them as a stranger would fire a connection
        // request at someone we are already connected to. Flag for a manual look instead.
        // "Positive proof" has to mean proof. A tentative read — a Message button, or a degree
        // badge contradicted by a Connect CTA — does NOT get to override the InMail in front of us.
        if (evidence.degreeIsProof) {
          this.diag(
            'The compose looks like an InMail, but this person IS a 1st-degree connection — so the wrong conversation opened, not a stranger. Flagging for a manual check; NOT sending an invite.'
          )
          return 'connected-unread'
        }
        this.diag('The compose is an InMail / free message (Subject line present) → NOT a 1st-degree connection. Will send a connection request instead of messaging a stranger.')
        return 'not-connected'
      }
      const thread = await this.readOpenThread(wc)
      this.diag(
        thread.length > 0
          ? `Found ${thread.length} existing message(s) → will craft a reply that fits the conversation.`
          : 'Chat is empty → will draft and send a message.'
      )
      return thread.length > 0 ? 'connected-with-thread' : 'connected-no-thread'
    }

    // 3) Not connected → send a connection request (Connect in the bar, or hidden in ⋯). If
    //    there's genuinely no Connect affordance and only InMail, there's nothing to send.
    if (connected === false) {
      if (bar.connect || connectInMenu) {
        this.diag('Not connected → will send a connection request with a note.')
        return 'not-connected'
      }
      this.diag('Not connected and no Connect in the bar — checking the ⋯ menu for Connect.')
      const inMenu = await this.connectHiddenInMoreMenu(wc)
      await this.closeMoreMenu(wc)
      if (inMenu) {
        this.diag('Found Connect in the ⋯ menu → will send a connection request.')
        return 'not-connected'
      }
      // A 2nd/3rd-degree badge is DEFINITIVE proof they're not connected — even when we couldn't
      // find the Connect control (it's often behind a ⋯ that won't open, or the profile shows only
      // Follow). Send a connection request anyway: the invite flow navigates straight to the invite
      // URL and skips gracefully if the person genuinely can't be connected to. This is what stops a
      // 3rd-degree stranger from ever being messaged.
      if (degree === '2nd' || degree === '3rd') {
        this.diag(`Degree badge says ${degree} → not connected. Will send a connection request via the invite URL.`)
        return 'not-connected'
      }
      // Only call it "nothing to send" if we actually READ the menu. If the ⋯ never opened, we
      // simply don't know — and a 2nd/3rd-degree person almost always has a Connect somewhere.
      if (!menu.opened) {
        if (await this.looksLikeDeadProfile(wc)) {
          this.diag('LinkedIn says this profile does not exist (404). The URL is wrong or the account is gone — skipping for good rather than retrying it every run.')
          return 'unreachable'
        }
        this.diag(
          `Never managed to open the ⋯ menu, so "no Connect option" is not established — treating as unreadable (retryable). ${await this.describeProfilePage(wc)}`
        )
        return 'unreadable'
      }
      this.diag('The ⋯ menu opened and offers no Connect, and only InMail is possible → skipping.')
      return 'not-connectable'
    }

    // 4) Couldn't determine status any other way. If a Message affordance exists, treat as
    //    a reachable connection and read the conversation; otherwise nothing to do.
    this.diag('Connection status still unclear — trying the conversation as a last resort.')
    if (bar.message) {
      const opened = await this.openConversation(wc, url)
      if (opened) {
        // Same InMail/Open-Profile guard as the connected branch: a Subject line means this is a
        // free message to a NON-connection → route to a connection request, don't message them.
        if (await this.looksLikeInMailCompose(wc)) {
          this.diag('Last resort: the compose is an InMail / free message → NOT a 1st-degree connection. Routing to a connection request.')
          await this.clearResidualMessageBoxes(wc)
          return 'not-connected'
        }
        const thread = await this.readOpenThread(wc)
        return thread.length > 0 ? 'connected-with-thread' : 'connected-no-thread'
      }
      // There IS a Message button (so they're reachable) but the chat wouldn't open — flag for a
      // manual check rather than declaring them unmessageable.
      this.diag('A Message button exists but the conversation would not open — flagging for a manual check.')
      return 'connected-unread'
    }

    // NOTHING was found: no Connect, no Message, no Pending, no ⋯, no degree badge. That is not a
    // finding about this person — it means we failed to read the page. Calling it
    // 'not-connectable' here is what silently dropped real prospects (every single
    // "not-connectable" in the logs was one of these empty reads, never a genuine one). Report it
    // as unreadable so it stays retryable, and dump the markup so the cause is visible.
    if (!bar.connect && !bar.message && !bar.pending && !bar.more) {
      if (await this.looksLikeDeadProfile(wc)) {
        this.diag('LinkedIn says this profile does not exist (404). The URL is wrong or the account is gone — skipping for good rather than retrying it every run.')
        return 'unreachable'
      }
      this.diag(
        `Found no action bar, no ⋯ menu and no degree badge on this profile — treating it as unreadable (retryable), NOT as "nothing to send". ${await this.describeProfilePage(wc)}`
      )
      return 'unreadable'
    }

    // A ⋯ menu (or some affordance) existed but offered no Connect and no Message — that IS a real
    // finding about the person: nothing we can send them.
    return 'not-connectable'
  }

  /** Read the "1st / 2nd / 3rd" degree-of-connection badge, the primary connection signal.
   * Returns the ordinal, or null if it isn't on the page. Ordered most- to least-reliable so
   * a stray "2nd"/"3rd" in prose can't be mistaken for the badge. */
  private async readDegreeBadge(wc: Electron.WebContents): Promise<'1st' | '2nd' | '3rd' | null> {
    return (await wc.executeJavaScript(
      `
      (() => {
        const ord = (s) => {
          if (!s) return null;
          const m = s.toLowerCase().match(/\\b([123])(?:st|nd|rd)\\b/);
          return m ? (m[1] === '1' ? '1st' : m[1] === '2' ? '2nd' : '3rd') : null;
        };

        // ANCHOR ON THE NAME, not an absolute pixel cutoff. With a big cover photo the name +
        // "· 1st" badge sit well down the viewport (~550–650px), which is why a fixed "top < 520"
        // was missing them entirely. Find the profile name in <main>, then only trust an ordinal
        // that sits right next to it (same band, a little below), left of the recommendations rail.
        const nameSels = ${JSON.stringify(SELECTORS.profileName)};
        let nameRect = null;
        const main = document.querySelector('main') || document.body;
        for (const s of nameSels) { try { const el = main.querySelector(s); if (el) { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0) { nameRect = r; break; } } } catch (e) {} }
        // Fallback anchor: the ⋯ "More" button in the action bar.
        if (!nameRect) { for (const b of main.querySelectorAll('button')) { const a = (b.getAttribute('aria-label')||'').trim().toLowerCase(); if (a === 'more' || a === 'more actions') { const r = b.getBoundingClientRect(); if (r.width>0&&r.height>0){ nameRect = r; break; } } } }

        const nearName = (r) => {
          if (r.width <= 0 || r.height <= 0) return false;
          if (!nameRect) return r.top >= 0 && r.top < 760 && r.left < window.innerWidth * 0.6;
          // Within ~200px vertically of the name, and not off in the right-hand rail.
          return Math.abs(r.top - nameRect.top) < 220 && r.left < Math.max(nameRect.right + 260, window.innerWidth * 0.6);
        };

        // 1) Most reliable: an accessible "1st degree connection" label by the name.
        for (const el of main.querySelectorAll('span, div, li, p')) {
          if (el.childElementCount !== 0) continue;
          const t = (el.textContent || '').trim();
          if (t.length < 60 && /degree connection/i.test(t) && nearName(el.getBoundingClientRect())) { const r = ord(t); if (r) return r; }
        }

        // 1b) The degree embedded right AFTER the name — "Christopher Findon • 3rd+". LinkedIn's SDUI
        //     renders the name and the ordinal together in ONE element, so it is not a standalone
        //     leaf (which is why the old leaf-only checks missed it and a 3rd-degree stranger read as
        //     connected). Match a "<separator> <ordinal>" inside a short, name-band element.
        for (const el of main.querySelectorAll('a, h1, h2, span, div, li')) {
          const t = (el.textContent || '').replace(/\\s+/g, ' ').trim();
          if (!t || t.length > 90) continue;
          const m = t.match(/[·•‧]\\s*([123])(?:st|nd|rd)\\+?/i);
          if (m && nearName(el.getBoundingClientRect())) { const r = ord(m[0]); if (r) return r; }
        }

        // 2) Explicit distance-badge selectors (older layouts).
        for (const sel of ${JSON.stringify(SELECTORS.degreeBadge)}) {
          try { const el = document.querySelector(sel); if (el && nearName(el.getBoundingClientRect())) { const r = ord(el.textContent); if (r) return r; } } catch (e) {}
        }

        // 3) A short leaf whose whole text is exactly the ordinal ("· 1st", "1st", "3rd+"),
        //    nearest the name.
        let best = null, bestDist = Infinity;
        for (const el of main.querySelectorAll('span, div, li')) {
          if (el.childElementCount !== 0) continue;
          const t = (el.textContent || '').trim().replace(/^[·•‧]\\s*/, '');
          if (/^([123])(?:st|nd|rd)\\+?$/i.test(t)) {
            const r = el.getBoundingClientRect();
            if (!nearName(r)) continue;
            const dist = nameRect ? Math.abs(r.top - nameRect.top) + Math.abs(r.left - nameRect.left) : r.top;
            if (dist < bestDist) { bestDist = dist; best = ord(t); }
          }
        }
        return best;
      })()
      `,
      true
    )) as '1st' | '2nd' | '3rd' | null
  }

  /** Locate the profile's OWN ⋯ ("More actions") button — the top-most one in the action bar,
   * not a post's ⋯ lower down. The profile's ⋯ is aria-label "More" (NOT "More actions" as older
   * UIs used), on the LEFT (never the right-hand recommendations). Scrolls it into view and
   * returns its centre, so a tall cover photo pushing the action bar down the page no longer
   * hides it (the old fixed `top < 720` cap did). */
  private async findMorePoint(wc: Electron.WebContents): Promise<Point | null> {
    // Match the ⋯ generously: LinkedIn ships "More", "More actions", and "More profile actions"
    // across layouts, and on some the control carries no aria-label at all (just a "…" glyph).
    // Requiring exactly "more"/"more actions" is what made this return null on perfectly normal
    // profiles. The rail exclusion + top-most pick still keep it to the profile's OWN button.
    const finder = `(() => {
      let best = null, bestTop = Infinity;
      for (const b of document.querySelectorAll('main button, main a, main [role=button]')) {
        const a = (b.getAttribute('aria-label') || '').trim().toLowerCase();
        const t = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        const looksMore =
          a === 'more' || a === 'more actions' || /^more\\b/.test(a) ||
          t === 'more' || t === '…' || t === '...' || t === '⋯';
        if (!looksMore) continue;
        const r = b.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        if (r.left >= window.innerWidth * 0.6) continue; // skip the recommendations rail
        if (r.top < bestTop) { bestTop = r.top; best = b; }
      }
      return best;
    })()`
    let moreRect = await this.scrolledCenter(wc, finder)
    if (!moreRect) {
      // Probably not at the top — force it up and try once more.
      await this.scrollToTop(wc)
      moreRect = await this.scrolledCenter(wc, finder)
    }
    return moreRect
  }

  /** Scan the ALREADY-OPEN ⋯ menu for connection-status items. Does NOT open or close the menu —
   * the caller owns that, so the send path can open once and click Connect in the same open menu
   * (a close-then-reopen left a stale dropdown overlapping the invite dialog). */
  private async scanMoreMenu(
    wc: Electron.WebContents
  ): Promise<{ removeConnection: boolean; connect: boolean; pending: boolean; labels: string[] }> {
    const scan = `
      (() => {
        // Items are plain <div>/<a> with TEXT (aria is often null), e.g. "Remove connection",
        // "Following". Scan any visible short-text node in an open dropdown/menu container.
        const items = Array.from(document.querySelectorAll(
          '[role=menuitem], [role=menu] *, .artdeco-dropdown__content *, div[class*="dropdown"] *, ul[class*="dropdown"] *'
        ));
        let removeConnection = false, connect = false, pending = false;
        const seenLabels = new Set();
        for (const b of items) {
          const r = b.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) continue; // only visible menu items
          const a = (b.getAttribute('aria-label') || '').toLowerCase();
          const t = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          if (t.length > 60) continue;
          if (t && b.childElementCount === 0) seenLabels.add(t);
          const s = a + ' ' + t;
          if (/remove connection|remove your connection/.test(s)) removeConnection = true;
          else if (/\\bto connect\\b/.test(a) || a.startsWith('invite ') || t === 'connect') connect = true;
          else if (/\\bpending\\b/.test(s)) pending = true;
        }
        return { removeConnection, connect, pending, labels: [...seenLabels].slice(0, 10) };
      })()
    `
    // Poll a few times — the dropdown renders asynchronously, and reading it a single beat after
    // the click sometimes catches it before the items exist.
    let res = { removeConnection: false, connect: false, pending: false, labels: [] as string[] }
    for (let i = 0; i < 6; i++) {
      await this.nap(320 + Math.random() * 300)
      res = (await wc.executeJavaScript(scan, true)) as typeof res
      if (res.removeConnection || res.connect || res.pending) break
    }
    return res
  }

  /** Open the ⋯ menu, note whether it offers "Remove Connection" (we're connected),
   * "Connect" (we're not), or "Pending", then close it. Used by the CHECK phase, which only
   * reads status. The SEND path opens the menu itself so it can click Connect while it's open. */
  private async inspectMoreMenu(
    wc: Electron.WebContents
  ): Promise<{ removeConnection: boolean; connect: boolean; pending: boolean; opened: boolean }> {
    const moreRect = await this.findMorePoint(wc)
    if (!moreRect) {
      this.diag('Could not find the profile’s ⋯ button, so the connection status could not be read from it.')
      return { removeConnection: false, connect: false, pending: false, opened: false }
    }
    await this.humanClick(wc, moreRect)
    const res = await this.scanMoreMenu(wc)
    // "opened" means we genuinely saw menu content. Without it, "the menu offers no Connect" is
    // not a fact about this person — it's us failing to open the menu, and the two must never be
    // confused (that difference is what silently dropped real prospects).
    const opened = res.removeConnection || res.connect || res.pending || res.labels.length > 0
    if (!res.removeConnection && !res.connect && !res.pending) {
      this.diag(
        res.labels.length > 0
          ? `⋯ menu items seen: ${res.labels.join(' | ')}.`
          : 'Clicked the ⋯ button but no menu items were readable.'
      )
    }
    await this.closeMoreMenu(wc)
    return { removeConnection: res.removeConnection, connect: res.connect, pending: res.pending, opened }
  }

  /** Poll up to ~5s for the invite modal ("Add a note to your invitation?" / the note box) to
   * actually render after Connect is clicked. The modal appears asynchronously; the old code
   * checked immediately and so declared "note box did not open" against a dialog that simply
   * hadn't mounted yet. */
  private async waitForInviteDialog(wc: Electron.WebContents): Promise<boolean> {
    // Detect the invite UI by its CONTENT, not a container class: LinkedIn quietly changes the
    // modal's wrapper, so keying off `.artdeco-modal`/`[role=dialog]` alone silently misses a modal
    // that is plainly open. We instead look for the buttons/textarea we actually interact with,
    // anywhere on the page — the intent step ("Add a note" / "Send without a note"), the note step
    // (a note textarea + "Send"), or the "Add a note to your invitation?" heading.
    for (let i = 0; i < 16; i++) {
      const ok = (await wc.executeJavaScript(
        `
        (() => {
          const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          const labels = ['add a note', 'send without a note', 'send invitation', 'send now'];
          for (const b of document.querySelectorAll('button, [role=button]')) {
            const r = b.getBoundingClientRect();
            if (r.width < 2 || r.height < 2) continue;
            const t = norm(b.textContent), a = norm(b.getAttribute('aria-label'));
            if (labels.includes(t) || labels.includes(a)) return true;
          }
          for (const sel of ['#custom-message', 'textarea[name="message"]', 'textarea[id*="message" i]']) {
            const el = document.querySelector(sel);
            if (el) { const r = el.getBoundingClientRect(); if (r.width > 2 && r.height > 2) return true; }
          }
          for (const d of document.querySelectorAll('[role=dialog], .artdeco-modal, [class*="modal"]')) {
            if (norm(d.textContent).includes('add a note to your invitation')) return true;
          }
          return false;
        })()
        `,
        true
      )) as boolean
      if (ok) return true
      await this.nap(350 + Math.random() * 250)
    }
    return false
  }

  /** Rich diagnostic dump of the page's invite state, logged when something can't be found so the
   * next debug log reveals the real markup instead of a bare "not found". Reports every visible
   * dialog/modal, the first one's text, any invite-related buttons anywhere on the page (with
   * disabled state), and whether the note textarea (#custom-message) exists. */
  private async describeInviteDialog(wc: Electron.WebContents): Promise<string> {
    return (await wc.executeJavaScript(
      `
      (() => {
        const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
        const out = [];
        const modals = [...document.querySelectorAll('[role=dialog], .artdeco-modal, [class*="artdeco-modal"], [class*="send-invite"], [class*="modal"]')]
          .filter(d => { const r = d.getBoundingClientRect(); return r.width > 40 && r.height > 40; });
        out.push('visible dialogs/modals: ' + modals.length);
        if (modals.length) out.push('first modal text: "' + norm(modals[0].textContent).slice(0, 120) + '"');
        const want = ['add a note', 'send without a note', 'send invitation', 'send now', 'connect'];
        const btns = [];
        for (const b of document.querySelectorAll('button, [role=button]')) {
          const r = b.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) continue;
          const label = norm(b.getAttribute('aria-label') || b.textContent);
          const ll = label.toLowerCase();
          if (want.some(x => ll === x || ll.includes(x))) btns.push(label + (b.disabled ? ' (disabled)' : ''));
        }
        out.push('invite-related buttons on page: [' + btns.slice(0, 8).join(' | ') + ']');
        out.push('#custom-message present: ' + !!document.querySelector('#custom-message'));
        return out.join('; ') + '.';
      })()
      `,
      true
    )) as string
  }

  /**
   * Read the profile like a curious human before acting on it: a slow scroll down through
   * their page and recent activity, a longer pause as if reading a post, an occasional Like
   * on one of their posts, then back to the top ready to Connect / Message. This is the
   * "doing other things first" the god rules ask for — and it makes the eventual action
   * look like a natural end to a visit rather than a drive-by click.
   */
  private async browseProfile(wc: Electron.WebContents): Promise<void> {
    // Pick a DIFFERENT reading pattern each time so the session never repeats one robotic
    // scroll rhythm. Some visits are a quick skim, some a half-page read, some a long linger,
    // some a back-and-forth — the way different people actually skim a profile. Every wait
    // goes through nap(), so Pause/Stop still interrupts mid-browse (even a long dwell).
    const roll = Math.random()

    if (roll < 0.28) {
      // Quick skim: a short scroll down, a glance, back up.
      await this.humanScroll(380 + Math.random() * 480, 'down')
      await this.nap(1500 + Math.random() * 2600)
      await this.humanScroll(300 + Math.random() * 420, 'up')
      await this.nap(800 + Math.random() * 1400)
    } else if (roll < 0.55) {
      // Half-page read: down into their experience, read a beat, maybe react, back up.
      await this.humanScroll(680 + Math.random() * 620, 'down')
      await this.nap(2200 + Math.random() * 3200)
      if (Math.random() < 0.4) await this.tryLikeAPost(wc)
      await this.humanScroll(480 + Math.random() * 520, 'up')
      await this.nap(1000 + Math.random() * 1800)
    } else if (roll < 0.8) {
      // Unhurried multi-step reader: several short scrolls with reading pauses.
      const steps = 3 + Math.floor(Math.random() * 3) // 3–5 scrolls
      for (let i = 0; i < steps; i++) {
        await this.humanScroll(360 + Math.random() * 520, 'down')
        await this.nap(1400 + Math.random() * 2800) // reading
      }
      await this.nap(1800 + Math.random() * 3000)
      if (Math.random() < 0.4) await this.tryLikeAPost(wc)
    } else {
      // Deep linger: scroll down, sit and read for a good while (~40–65s), then drift up and
      // down again before moving on — the "really reading this one" visitor.
      await this.humanScroll(600 + Math.random() * 640, 'down')
      await this.nap(40_000 + Math.random() * 25_000)
      await this.humanScroll(500 + Math.random() * 420, 'up')
      await this.nap(1600 + Math.random() * 2400)
      await this.humanScroll(520 + Math.random() * 560, 'down')
      await this.nap(2400 + Math.random() * 3400)
      if (Math.random() < 0.3) await this.tryLikeAPost(wc)
      await this.humanScroll(640 + Math.random() * 460, 'up')
      await this.nap(1200 + Math.random() * 2000)
    }
    // (getProspectState calls scrollToTop after this, so we don't need to finish at the top.)
  }

  /**
   * Return to the very top of the profile so the action bar, ⋯ menu, and degree badge (all
   * in the first section) are on-screen and clickable. LinkedIn sometimes scrolls a nested
   * container rather than the window, so we reset window, documentElement, body, AND any
   * scrollable ancestor of the name, then confirm we're actually at the top (retrying once).
   */
  private async scrollToTop(wc: Electron.WebContents): Promise<void> {
    this.diag('Scrolling back up to the top…')
    // LinkedIn's current UI scrolls an inner element (observed: <main id="workspace"> with
    // overflow-y:scroll), NOT the window. Rather than snap it to 0 (which looks robotic), we
    // scroll UP gradually with real wheel events — a natural glide back to the top — measuring
    // the actual scroll offset (max scrollTop across the page) until we're there.
    const measure = `(() => { let m = window.scrollY || 0; for (const el of document.querySelectorAll('*')) { if (el.scrollTop > m) m = el.scrollTop; } return Math.round(m); })()`
    this.cursor = { x: 620, y: 440 } // wheel over the main content column
    for (let i = 0; i < 50; i++) {
      const y = (await wc.executeJavaScript(measure, true)) as number
      if (y <= 30) break
      // Positive deltaY scrolls UP (humanScroll uses negative to go down). Vary the step so
      // it isn't a metronome.
      wc.sendInputEvent({
        type: 'mouseWheel',
        x: 620,
        y: 440,
        deltaX: 0,
        deltaY: Math.round(280 + Math.random() * 320),
        canScroll: true
      } as Electron.MouseWheelInputEvent)
      await this.nap(55 + Math.random() * 85)
    }
    // Settle: if the wheel stalled just shy of the top, nudge the container the rest of the way.
    await wc.executeJavaScript(
      `(() => { for (const el of document.querySelectorAll('*')) { if (el.scrollTop > 0) { const oy = getComputedStyle(el).overflowY; if ((oy === 'scroll' || oy === 'auto') && el.scrollHeight > el.clientHeight + 4) el.scrollTop = 0; } } try { window.scrollTo(0,0); } catch (e) {} })()`,
      true
    )
    await this.nap(350 + Math.random() * 300)
  }

  /**
   * Best-effort: Like one un-liked post that's currently in view.
   *
   * A LIKE IS A REAL, PUBLIC, ATTRIBUTABLE WRITE, and this used to perform one with no governor
   * permission, no record in the ledger, and no idea what the post said — on roughly a third of
   * all profile visits. That made the daily like cap unenforceable (soul.md non-negotiable #2:
   * nothing reaches the driver without passing the governor) and meant the tool could react
   * cheerfully to a post about a redundancy or a bereavement.
   *
   * It now FAILS CLOSED: without a permission hook wired by the runner, nothing is liked. The
   * hook owns the policy (governor budget + which post text is safe); the driver only executes.
   */
  private async tryLikeAPost(wc: Electron.WebContents): Promise<void> {
    const permit = this.engagement
    if (!permit) return // no governed permission wired → do not like anything

    const found = (await wc.executeJavaScript(
      `
      (() => {
        const btns = Array.from(document.querySelectorAll('button[aria-label]'));
        for (const b of btns) {
          const a = (b.getAttribute('aria-label') || '').trim().toLowerCase();
          const isLike = a === 'like' || a === 'react like' || a.startsWith('like ');
          if (!isLike) continue;
          if (b.getAttribute('aria-pressed') === 'true') continue; // already liked
          const r = b.getBoundingClientRect();
          if (r.width > 2 && r.height > 2 && r.top >= 60 && r.top <= window.innerHeight - 20) {
            // Pull the surrounding post's text so the caller can judge whether it is something
            // we should be reacting to at all.
            let host = b.closest('[data-urn], [data-id], .feed-shared-update-v2, article') || b.parentElement;
            for (let i = 0; i < 4 && host && (host.innerText || '').length < 40; i++) host = host.parentElement;
            const text = ((host && host.innerText) || '').replace(/\\s+/g, ' ').trim().slice(0, 600);
            return { x: r.left + r.width / 2, y: r.top + r.height / 2, text };
          }
        }
        return null;
      })()
      `,
      true
    )) as (Point & { text: string }) | null
    if (!found) return

    // Policy checks BEFORE the click: is this post safe to react to, and is there budget?
    if (!permit.mayEngageText(found.text)) {
      this.diag('Skipped liking a post while browsing — its subject is not something to react to.')
      return
    }
    if (!permit.requestLike()) return

    await this.humanClick(wc, { x: found.x, y: found.y })
    await this.nap(900 + Math.random() * 1400)
    permit.recordLike()
  }

  /** Poll for the profile to render. Returns false only if, after several seconds, there's
   * genuinely no profile content and no action buttons (a real 404 / out-of-network wall). */
  private async waitForProfile(wc: Electron.WebContents): Promise<boolean> {
    const probe = `
      (() => {
        const nameSels = ${JSON.stringify(SELECTORS.profileName)};
        for (const s of nameSels) { try { if (document.querySelector(s)) return true } catch (e) {} }
        const topSels = ${JSON.stringify(SELECTORS.profileTopCard)};
        let scope = null;
        for (const s of topSels) { try { const el = document.querySelector(s); if (el) { scope = el; break } } catch (e) {} }
        if (scope && scope.querySelector('h1')) return true;
        const root = scope || document.querySelector('main') || document.body;
        const btns = Array.from(root.querySelectorAll('button, a'));
        for (const b of btns) {
          const r = b.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) continue;
          const a = (b.getAttribute('aria-label') || '').toLowerCase();
          const t = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          if (a.startsWith('message') || a.startsWith('pending') || a.includes('to connect') ||
              a.startsWith('invite ') || a === 'more actions' || a === 'more' ||
              t === 'message' || t === 'connect' || t === 'pending') return true;
        }
        return false;
      })()
    `
    for (let i = 0; i < 12; i++) {
      if ((await wc.executeJavaScript(probe, true)) as boolean) return true
      await this.nap(600 + Math.random() * 500)
    }
    return false
  }

  /** What's in the profile's primary action bar. Classified by aria-label / visible text,
   * which survives LinkedIn's class-name churn far better than structural selectors. */
  private async readActionBar(
    wc: Electron.WebContents
  ): Promise<{ connect: boolean; message: boolean; pending: boolean; more: boolean }> {
    return (await wc.executeJavaScript(
      `
      (() => {
        const main = document.querySelector('main') || document.body;
        // Anchor on the profile's OWN ⋯ "More" button (aria "More"/"More actions", a real
        // button on the LEFT). The action bar is the row of buttons aligned with it. This is
        // far more reliable than the profile name (now an <a>, not an <h1>) and it cleanly
        // excludes the right-hand recommendations sidebar, which has its own Connect/Message.
        let moreEl = null, moreRect = null;
        for (const b of main.querySelectorAll('button, [role=button]')) {
          const a = (b.getAttribute('aria-label') || '').trim().toLowerCase();
          if (a !== 'more' && a !== 'more actions') continue;
          const r = b.getBoundingClientRect();
          if (r.width > 2 && r.height > 2 && r.top >= 0 && r.top < 760 && r.left < window.innerWidth * 0.6) { moreEl = b; moreRect = r; break; }
        }
        const inActionBar = (r) => {
          if (moreRect) return Math.abs(r.top - moreRect.top) <= 60 && r.left <= moreRect.left + 60;
          // Fallback if no ⋯ found: left half of the page, upper area.
          return r.left < window.innerWidth * 0.55 && r.top >= 0 && r.top < 760;
        };
        let connect = false, message = false, pending = false, more = !!moreEl;
        for (const b of main.querySelectorAll('button, a, [role=button]')) {
          const r = b.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) continue;
          if (!inActionBar(r)) continue;
          const a = (b.getAttribute('aria-label') || '').toLowerCase();
          const t = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          if (a.startsWith('pending') || t === 'pending') pending = true;
          else if (a.includes('to connect') || a.startsWith('invite ') || t === 'connect') connect = true;
          else if (a.startsWith('message') || t === 'message') message = true;
        }
        return { connect, message, pending, more };
      })()
      `,
      true
    )) as { connect: boolean; message: boolean; pending: boolean; more: boolean }
  }

  /**
   * Wait for the profile's ACTION BAR to actually exist, not just the name.
   *
   * `waitForProfile` returns as soon as the name renders, but LinkedIn hydrates the top-card
   * buttons separately — so the status check could run against a page that had a name and nothing
   * else, read zero signals, and then wrongly conclude the person was un-connectable. Polls for
   * any real affordance (Connect / Message / Pending / ⋯ / a degree badge) before we judge.
   */
  private async waitForActionBar(wc: Electron.WebContents): Promise<boolean> {
    const probe = `
      (() => {
        const main = document.querySelector('main') || document.body;
        for (const b of main.querySelectorAll('button, a, [role=button]')) {
          const r = b.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) continue;
          if (r.left >= window.innerWidth * 0.6) continue; // ignore the recommendations rail
          const a = (b.getAttribute('aria-label') || '').trim().toLowerCase();
          const t = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          if (a.startsWith('message') || a.startsWith('pending') || a.includes('to connect') ||
              a.startsWith('invite ') || /^more\\b/.test(a) ||
              t === 'message' || t === 'connect' || t === 'pending' || t === 'more' ||
              t === '…' || t === '...' || t === '⋯') return true;
        }
        // A degree badge on its own also proves the top card is up.
        for (const el of main.querySelectorAll('span, div, li')) {
          if (el.childElementCount !== 0) continue;
          const t = (el.textContent || '').trim().replace(/^[·•‧]\\s*/, '');
          if (/^([123])(?:st|nd|rd)\\+?$/i.test(t) || /degree connection/i.test(t)) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0 && r.left < window.innerWidth * 0.6) return true;
          }
        }
        return false;
      })()
    `
    for (let i = 0; i < 14; i++) {
      if ((await wc.executeJavaScript(probe, true)) as boolean) return true
      await this.nap(600 + Math.random() * 500)
    }
    return false
  }

  /**
   * Describe what the profile page ACTUALLY contains when no status signal was found. Printed to
   * the activity log so an unreadable page shows us its real markup instead of leaving us to
   * guess (the same lesson that cracked the connection-request bug).
   */
  private async describeProfilePage(wc: Electron.WebContents): Promise<string> {
    try {
      return (await wc.executeJavaScript(
        `
        (() => {
          const main = document.querySelector('main');
          const labels = [];
          const root = main || document.body;
          for (const b of root.querySelectorAll('button, a[role=button], [role=button]')) {
            const r = b.getBoundingClientRect();
            if (r.width < 2 || r.height < 2) continue;
            if (r.left >= window.innerWidth * 0.6) continue;
            if (r.top > 900) continue;
            const l = (b.getAttribute('aria-label') || b.textContent || '').replace(/\\s+/g, ' ').trim();
            if (l) labels.push(l.slice(0, 34));
            if (labels.length >= 12) break;
          }
          const body = (document.body.innerText || '').replace(/\\s+/g, ' ').trim();
          return 'url=' + location.pathname +
            ' main=' + (main ? 'yes' : 'NO') +
            ' h1=' + document.querySelectorAll('h1').length +
            ' buttons(top-left)=' + labels.length +
            (labels.length ? ' [' + labels.join(' | ') + ']' : '') +
            ' bodyText=' + body.length + 'ch' +
            (body.length < 400 ? ' :: "' + body.slice(0, 200) + '"' : '');
        })()
        `,
        true
      )) as string
    } catch {
      return '(could not inspect the page)'
    }
  }

  /** After opening the ⋯ menu, is there a Connect item inside it? */
  private async connectHiddenInMoreMenu(wc: Electron.WebContents): Promise<boolean> {
    const opened = await this.clickAny(wc, SELECTORS.moreButton)
    if (!opened) return false
    await this.nap(500 + Math.random() * 500)
    return (await wc.executeJavaScript(
      `
      (() => {
        const items = Array.from(document.querySelectorAll(
          '[role=menuitem], [role=menu] *, .artdeco-dropdown__content *, div[class*="dropdown"] *, ul[class*="dropdown"] *'
        ));
        for (const b of items) {
          const r = b.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) continue;
          const a = (b.getAttribute('aria-label') || '').toLowerCase();
          const t = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          if (t.length > 60) continue;
          if (/\\bto connect\\b/.test(a) || a.startsWith('invite ') || t === 'connect') return true;
        }
        return false;
      })()
      `,
      true
    )) as boolean
  }

  /** Click the Connect item inside an already-open ⋯ dropdown (it's often a div, not a button, so
   * the plain selector-based click misses it). Scrolls the item into view first (via scrolledCenter)
   * so a long menu that runs off-screen doesn't yield a stale/off-screen coordinate. Returns false
   * if not found. */
  private async clickConnectInMenu(wc: Electron.WebContents): Promise<boolean> {
    const rect = await this.scrolledCenter(
      wc,
      `(() => {
        const items = Array.from(document.querySelectorAll(
          '.artdeco-dropdown__content li, .artdeco-dropdown__content [role=button], .artdeco-dropdown__content button, div[role=menu] [role=menuitem]'
        ));
        for (const b of items) {
          const a = (b.getAttribute('aria-label') || '').toLowerCase();
          const t = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          if (a.includes('to connect') || a.startsWith('invite ') || t === 'connect') {
            // The actual interactive element, not an outer <li> wrapper — a coordinate click on the
            // wrapper can land on padding and fail to trigger the invite.
            return (b.matches('button, a, [role=button], [role=menuitem]') ? b : b.querySelector('button, a, [role=button], [role=menuitem]')) ||
              b.closest('[role=button], button, a, li') || b;
          }
        }
        return null;
      })()`
    )
    if (!rect) return false
    await this.humanClick(wc, rect)
    return true
  }

  /**
   * Open this person's conversation from the ⋯ menu's "Message <name>" item.
   *
   * On many profiles LinkedIn no longer puts Message in the action bar at all — the real logs show
   * `Action bar: Connect, More(⋯)` on a 1st-degree connection whose ⋯ menu contains "Message Ahmed".
   * Without this the driver ran out of options and fell back to a URL, which is how it ended up on
   * the wrong person's compose page. This is the human path: open ⋯, click "Message <name>".
   */
  private async clickMessageInMoreMenu(wc: Electron.WebContents): Promise<boolean> {
    if (!(await this.clickAny(wc, SELECTORS.moreButton))) return false
    await this.nap(500 + Math.random() * 500)
    const rect = await this.scrolledCenter(
      wc,
      `(() => {
        const items = Array.from(document.querySelectorAll(
          '.artdeco-dropdown__content li, .artdeco-dropdown__content [role=button], .artdeco-dropdown__content button, .artdeco-dropdown__content a, div[role=menu] [role=menuitem]'
        ));
        for (const b of items) {
          const a = (b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          const t = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          const href = (b.getAttribute('href') || '');
          if (/\\/sales\\//i.test(href)) continue;            // never the Sales Navigator item
          if (/send profile in a message/.test(t) || /send profile in a message/.test(a)) continue; // NOT messaging them
          // "Message Ahmed" / aria "Message Ahmed Othman"
          if (/^message\\b/.test(t) || /^message\\b/.test(a)) {
            return (b.matches('button, a, [role=button], [role=menuitem]') ? b : b.querySelector('button, a, [role=button], [role=menuitem]')) ||
              b.closest('[role=button], button, a, li') || b;
          }
        }
        return null;
      })()`
    )
    if (!rect) {
      await this.closeMoreMenu(wc)
      return false
    }
    await this.humanClick(wc, rect)
    return true
  }

  /**
   * From a post we are already on, open its AUTHOR's profile by clicking their name.
   *
   * Why click rather than navigate: this is the one place the tool has a genuine reason to follow a
   * link, and reading a post then tapping the poster's name is exactly the trail a person leaves.
   *
   * Why it is verified: a post page is full of names — commenters, reactors, "others you may
   * know". Landing on the wrong one and then messaging them would be the worst failure this tool
   * has. So the click only counts if we end up on the profile we already knew we wanted; anything
   * else falls back to navigating there directly, which is always safe.
   */
  private async openAuthorFromPost(permalink: string, expectedProfileUrl: string): Promise<boolean> {
    try {
      const wc = await this.wc()
      if (!(await this.gotoPostPermalink(wc, permalink))) return false
      await this.nap(900 + Math.random() * 800)

      const slug = expectedProfileUrl.match(/\/in\/([^/?#]+)/i)?.[1]
      if (!slug) return false

      // Only a link that points at THIS person, and only inside the post's own header — never a
      // name from the comments below it.
      const point = await wc.executeJavaScript(`(() => {
        const slug = ${JSON.stringify(slug)}
        const links = [...document.querySelectorAll('a[href*="/in/' + slug + '"]')]
        for (const a of links) {
          if (a.closest('[class*="comment" i], [class*="reactions" i], aside')) continue
          const r = a.getBoundingClientRect()
          if (r.width < 8 || r.height < 8) continue
          if (r.top < 0 || r.top > innerHeight - 20) continue
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
        }
        return null
      })()`)
      if (!point) return false

      await this.humanClick(wc, point)
      await this.nap(1500 + Math.random() * 1200)
      await this.assertNoChallenge()

      if (this.isSameProfileUrl(wc.getURL(), expectedProfileUrl)) {
        this.diag('Opened their profile by clicking their name on the post.')
        await this.nap(600 + Math.random() * 600)
        return true
      }
      this.diag('Clicking through from the post did not land on their profile — navigating to it directly instead.')
      return false
    } catch {
      return false // any trouble at all: fall back to navigating, never guess
    }
  }

  /** Close any open ⋯ dropdown with Escape, so the page is clean for the next step. */
  private async closeMoreMenu(wc: Electron.WebContents): Promise<void> {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
    await this.nap(400 + Math.random() * 400)
  }

  /** Confirm the currently-open message overlay is addressed to the expected person. Two signals,
   * strongest first: (1) the overlay links to the target's OWN profile (/in/<slug>) — definitive;
   * (2) a spelling-tolerant first-name match against the recipient name. Name matching must be
   * tolerant because the CSV name and the LinkedIn display name often differ ("Vivan" vs "Vivaan"),
   * which used to cause a legitimate send to be wrongly skipped. Returns true if either matches, or
   * if nothing readable could be found (we don't block a send just because the header wouldn't
   * parse — the close+reopen flow already guards the common wrong-overlay case). */
  private async recipientMatches(
    wc: Electron.WebContents,
    expectedName: string,
    url: string
  ): Promise<boolean> {
    const expFirst = (expectedName.trim().split(/\s+/)[0] ?? '').toLowerCase().replace(/[^a-z]/g, '')
    const targetSlug = (normalizeProfileUrl(url)?.match(/\/in\/([^/?#]+)/i)?.[1] ?? '').toLowerCase()

    const data = (await wc.executeJavaScript(
      `
      (() => {
        const names = [], slugs = [];
        const pushName = (t) => { if (t) { const s = t.replace(/\\s+/g, ' ').trim(); if (s && s.length < 80) names.push(s); } };
        const scan = (root) => {
          for (const sel of ['.msg-overlay-bubble-header__title', '.msg-overlay-bubble-header__details', '[class*="bubble-header"] [class*="title"]', '[class*="participant"]', '.msg-thread__link-to-profile']) {
            try { for (const el of root.querySelectorAll(sel)) pushName(el.textContent); } catch (e) {}
          }
          // Profile links WITHIN the messaging overlay identify the recipient definitively.
          for (const a of root.querySelectorAll('[class*="msg-overlay"] a[href*="/in/"], [class*="bubble-header"] a[href*="/in/"], .msg-thread__link-to-profile[href*="/in/"], [class*="conversation-bubble"] a[href*="/in/"]')) {
            try { pushName(a.textContent); const m = (a.getAttribute('href') || '').match(/\\/in\\/([^/?#]+)/i); if (m) slugs.push(m[1].toLowerCase()); } catch (e) {}
          }
          for (const el of root.querySelectorAll('*')) { if (el.shadowRoot) scan(el.shadowRoot); }
        };
        scan(document);
        for (const f of document.querySelectorAll('iframe')) { try { if (f.contentDocument) scan(f.contentDocument); } catch (e) {} }
        return { names: names.slice(0, 40), slugs: slugs.slice(0, 40) };
      })()
      `,
      true
    )) as { names: string[]; slugs: string[] }

    // (1) Definitive: the overlay links to the target person's own profile.
    if (targetSlug && data.slugs.some((s) => s === targetSlug)) return true
    // Nothing readable at all — don't block the send on that alone.
    if (data.names.length === 0 && data.slugs.length === 0) return true
    // (2) Spelling-tolerant first-name match against any recipient-name token.
    if (!expFirst) return true
    return data.names.some((full) => full.split(/\s+/).some((tok) => firstNameMatches(expFirst, tok)))
  }

  /** Are we already on this exact profile? Compares the canonical /in/<slug> form, so query
   * strings and trailing slashes don't matter, and a non-profile page (feed, messaging, own
   * profile) never counts as a match. */
  private isSameProfileUrl(current: string, target: string): boolean {
    const a = normalizeProfileUrl(current)
    const b = normalizeProfileUrl(target)
    return a !== null && a === b
  }

  /** Find the Message button's own URL (`/messaging/compose/?recipient=…`). The Message
   * button is an <a> with text "Message" whose href points at the messaging view. */
  private async messageComposeUrl(wc: Electron.WebContents): Promise<string | null> {
    const href = (await wc.executeJavaScript(
      `
      (() => {
        // Only a link that identifies WHO we're messaging. A bare /messaging/compose/ (LinkedIn's
        // generic composer, which lives in the global nav on every page) is NOT this person's
        // conversation — following it opens someone else's chat entirely.
        const specific = (h) =>
          !!h && !/\\/sales\\//i.test(h) &&
          (/\\/messaging\\/thread\\/[A-Za-z0-9._%-]{6,}/i.test(h) ||
            (/\\/messaging\\/compose\\//i.test(h) && /[?&](recipient|recipients|connectionOf|profileUrn|threadId)=[^&\\s]+/i.test(h)));
        for (const a of document.querySelectorAll('main a')) {
          const t = (a.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          const al = (a.getAttribute('aria-label') || '').toLowerCase();
          const href = a.getAttribute('href') || '';
          if ((t === 'message' || al.startsWith('message')) && specific(href)) return href;
        }
        for (const a of document.querySelectorAll('a[href*="/messaging/"]')) {
          const href = a.getAttribute('href') || '';
          if (specific(href)) return href;
        }
        return null;
      })()
      `,
      true
    )) as string | null
    if (!href) return null
    return href.startsWith('http') ? href : 'https://www.linkedin.com' + href
  }

  /** The action-bar Message button's clickable centre (an <a> "Message" on the left). */
  private async messageButtonRect(wc: Electron.WebContents): Promise<Point | null> {
    return (await wc.executeJavaScript(
      `
      (() => {
        let moreLeft = 99999;
        for (const b of document.querySelectorAll('main button')) { const a=(b.getAttribute('aria-label')||'').trim().toLowerCase(); if (a==='more'||a==='more actions'){ const r=b.getBoundingClientRect(); if(r.top>=0&&r.top<760&&r.left<window.innerWidth*0.6){moreLeft=r.left;break;} } }
        for (const b of document.querySelectorAll('main a, main button')) {
          const t=(b.textContent||'').replace(/\\s+/g,' ').trim().toLowerCase();
          const a=(b.getAttribute('aria-label')||'').toLowerCase();
          if (!(t==='message'||a.startsWith('message'))) continue;
          // NEVER the Sales Navigator "Message" (LinkedIn injects Sales Nav widgets on profiles for
          // Sales Nav users). Clicking it opens Sales Navigator — a programmatic load there is what
          // gets a session flagged. Skip any /sales/ link, and anything that opens a new window.
          const href=(b.getAttribute('href')||'');
          if (/\\/sales\\//i.test(href) || (b.getAttribute('target')||'')==='_blank') continue;
          if (/sales navigator/.test(a) || /sales navigator/.test(t)) continue;
          if (b.closest('[class*="sales" i], [data-sn-view-name], [id*="sales" i]')) continue;
          const r=b.getBoundingClientRect();
          if (r.width<2||r.height<2||r.top<0||r.top>window.innerHeight||r.left>moreLeft+60) continue;
          return { x: r.left + r.width/2, y: r.top + r.height/2 };
        }
        return null;
      })()
      `,
      true
    )) as Point | null
  }

  /**
   * Is this a dead profile URL rather than a page we failed to read?
   *
   * The distinction is the difference between retrying forever and skipping once. Two people in a
   * real run had URLs that 404, and every single run re-visited them: the page has LinkedIn's nav
   * chrome (so it passes the "did the profile load" check) but no profile at all, which came out as
   * "unreadable (retryable)". LinkedIn is explicit about it — the URL becomes /404/ and the body
   * says the page does not exist — so we can tell the two apart instead of guessing.
   */
  private async looksLikeDeadProfile(wc: Electron.WebContents): Promise<boolean> {
    try {
      if (/linkedin\.com\/404(\/|$)/i.test(wc.getURL())) return true
      return await wc.executeJavaScript(`(() => {
        const t = (document.body?.innerText || '').toLowerCase()
        return /this page doesn.?t exist|page not found|profile is not available|page doesn.?t exist/.test(t)
      })()`)
    } catch {
      return false
    }
  }

  /**
   * Is the OPEN compose box an InMail / Open-Profile "free message" rather than a real 1st-degree
   * DM? These are the ONLY composes that carry a SUBJECT line and "Premium · Free message / InMail"
   * chrome — a 1st-degree message has neither.
   *
   * This matters for account safety: an Open-Profile member (a Premium setting) shows a "Message"
   * button to ANYONE, so a non-connection can read as connected and get a message — which is an
   * unsolicited InMail to a stranger, exactly the spam signal a connection campaign must avoid.
   * Detecting this lets us route them to a CONNECTION REQUEST instead, and refuse the send outright.
   */
  private async looksLikeInMailCompose(wc: Electron.WebContents): Promise<boolean> {
    return (await wc.executeJavaScript(
      `(() => {
        const SUBJ = 'input[name*="subject" i], input[placeholder*="subject" i], input[aria-label*="subject" i], textarea[placeholder*="subject" i], textarea[aria-label*="subject" i]';
        const INMAIL = /\\bin ?mail\\b|free message|premium message|this message is free|open to receiv/i;
        const hasSubjectIn = (root) => { try { return !!root.querySelector(SUBJ); } catch (e) { return false; } };
        // A subject field anywhere with a compose open is the clean, structural signal.
        if (hasSubjectIn(document)) return true;
        // Collect compose editors across shadow roots and same-origin iframes, then look in their
        // surrounding overlay for a subject field or the InMail/free-message chrome.
        const editors = [];
        const collect = (root) => {
          try { for (const e of root.querySelectorAll('.ql-editor[contenteditable="true"], div[contenteditable="true"][role="textbox"]')) editors.push(e); } catch (e) {}
          try { for (const el of root.querySelectorAll('*')) if (el.shadowRoot) collect(el.shadowRoot); } catch (e) {}
        };
        collect(document);
        for (const f of document.querySelectorAll('iframe')) { try { if (f.contentDocument) { if (hasSubjectIn(f.contentDocument)) return true; collect(f.contentDocument); } } catch (e) {} }
        for (const ed of editors) {
          let n = ed;
          for (let i = 0; i < 9 && n; i++) {
            if (hasSubjectIn(n)) return true;
            const t = (n.innerText || n.textContent || '');
            if (INMAIL.test(t)) return true;
            n = n.parentElement || (n.getRootNode && n.getRootNode().host) || null;
          }
        }
        return false;
      })()`,
      true
    )) as boolean
  }

  /** Open the conversation with this person. First we click the Message button like a human
   * (if LinkedIn's bottom-right overlay mounts, we use it). The overlay does not bootstrap in
   * Electron, so if no composer appears we fall back to NAVIGATING to the Message link's URL,
   * which loads the full messaging view. Returns true once the compose box is present. */
  private async openConversation(wc: Electron.WebContents, expectedProfileUrl?: string): Promise<boolean> {
    // BE ON THE RIGHT PAGE FIRST.
    //
    // This used to assume "wherever we are IS the profile" — it just recorded `wc.getURL()`. But the
    // engagement step navigates AWAY (to the activity feed, or to a post's own /feed/update/ page to
    // like/comment), and nothing brought us back. The tool then hunted for the Message button on a
    // POST page, failed all three tries, and reported "couldn't open the conversation" — while the
    // only editable box it could see was that post's COMMENT editor. So: if we know whose profile we
    // want and we're not on it, go there before looking for anything.
    if (expectedProfileUrl && !this.isSameProfileUrl(wc.getURL(), expectedProfileUrl)) {
      this.diag('Not on their profile (the engagement step navigated away) — going back before opening the conversation.')
      await this.goto(expectedProfileUrl, { scroll: false })
      await this.assertNoChallenge()
      if (!(await this.waitForProfile(wc))) return false
      // The action bar needs the page settled before the Message control is clickable.
      await this.nap(1200 + Math.random() * 900)
      await this.scrollToTop(wc)
    }
    const profileUrl = expectedProfileUrl ?? wc.getURL() // where a failed fallback should return to

    // CLEAR FIRST. Any composer visible right now belongs to a DIFFERENT conversation (we have
    // not opened this person's yet) — a leftover overlay LinkedIn restored after the navigation.
    // If we don't remove it, we'd either read/send into the wrong chat, or try (and fail) to
    // "expand" someone else's collapsed bubble. Once it's gone, the target's overlay is the only
    // one on the page, so it mounts clean. We persist through the async restore.
    await this.clearResidualMessageBoxes(wc)

    // A trusted click on a minimised conversation bubble's header expands it into a usable
    // composer. Returns true once the composer is on-screen. (A scripted .click() does NOT work —
    // LinkedIn ignores it — which is why the earlier expand attempt failed.)
    const tryExpandMinimised = async (): Promise<boolean> => {
      const pt = await this.minimisedBubblePoint(wc)
      if (!pt) return false
      await this.humanClick(wc, pt)
      for (let i = 0; i < 8; i++) {
        await this.nap(350 + Math.random() * 300)
        if (await this.elementCenterDeep(wc, SELECTORS.messageBox)) {
          this.diag('Expanded the minimised conversation — composing in it.')
          return true
        }
      }
      return false
    }

    // For someone we already have a thread with, clicking Message re-opens that conversation as a
    // MINIMISED bubble (a collapsed lower-right tab) — the composer is in the page but off-screen,
    // and the Message button then disappears. So on every attempt we FIRST try to expand any
    // minimised bubble already present, then (only if needed) click the Message button.
    for (let attempt = 0; attempt < 3; attempt++) {
      // Already have a collapsed composer in the page? Expand it with a real click.
      if (await this.querySelectorAnyDeep(wc, SELECTORS.messageBox)) {
        if (await tryExpandMinimised()) return true
      }

      await this.scrollToTop(wc)
      const rect = await this.messageButtonRect(wc)
      if (rect) {
        await this.humanClick(wc, rect)
        for (let i = 0; i < 12; i++) {
          await this.nap(400 + Math.random() * 300)
          if (await this.elementCenterDeep(wc, SELECTORS.messageBox)) {
            this.diag('The message overlay opened — composing in it directly.')
            return true
          }
          // Opened as a minimised bubble? Expand it.
          if (await this.querySelectorAnyDeep(wc, SELECTORS.messageBox)) {
            if (await tryExpandMinimised()) return true
          }
        }
      } else {
        this.diag(`Couldn't find the Message button (try ${attempt + 1} of 3) — it may be hidden behind an open chat.`)
      }

      const inDom = await this.querySelectorAnyDeep(wc, SELECTORS.messageBox)
      this.diag(
        `No usable composer yet (composer in page: ${inDom ? 'yes, collapsed — will keep trying to expand' : 'no'}; try ${attempt + 1} of 3).`
      )
      await this.nap(700 + Math.random() * 500)
    }

    // The action bar had no usable Message button. On current layouts Message is often ONLY in the
    // ⋯ menu ("Message <name>"), so try that before considering any URL — it is the human path and
    // it opens THIS person's conversation, which a generic compose URL does not.
    this.diag('No Message button in the action bar — trying "Message …" in the ⋯ menu.')
    if (await this.clickMessageInMoreMenu(wc)) {
      for (let i = 0; i < 14; i++) {
        await this.nap(400 + Math.random() * 350)
        if (await this.elementCenterDeep(wc, SELECTORS.messageBox)) {
          this.diag('Opened the conversation from the ⋯ menu.')
          return true
        }
        if (await this.querySelectorAnyDeep(wc, SELECTORS.messageBox)) {
          if (await tryExpandMinimised()) return true
        }
      }
    }

    // Last resort: a SPECIFIC conversation thread URL — never the plain /messaging/ inbox or the
    // generic composer, which open someone else's chat entirely. If we can't find a link that names
    // this person, stay on the profile rather than derail.
    const composeUrl = await this.messageComposeUrl(wc)
    if (composeUrl && isSpecificConversationUrl(composeUrl)) {
      this.diag('Overlay would not open — trying the conversation thread page.')
      await this.navigate(composeUrl, true)
      for (let i = 0; i < 16; i++) {
        await this.nap(500 + Math.random() * 400)
        if (await this.elementCenterDeep(wc, SELECTORS.messageBox)) return true
      }
      // The thread page didn't show a composer either — dump what IS there (so the debug log
      // shows the real markup), then go back to the profile so the tool is not left in messaging.
      this.diag(`The conversation page showed no composer. ${await this.describeComposers(wc)}`)
      await this.goto(profileUrl, { scroll: false })
    } else {
      this.diag(`No specific conversation link to open — staying on the profile. ${await this.describeComposers(wc)}`)
    }
    return false
  }

  /** Diagnostic: describe every composer-like element actually on the page (contenteditables,
   * textboxes, and messaging containers), with their class / aria / placeholder — across shadow
   * roots and same-origin iframes. Printed to the activity log when composer detection fails, so
   * we can see the REAL markup instead of guessing at selectors. */
  private async describeComposers(wc: Electron.WebContents): Promise<string> {
    return (await wc.executeJavaScript(
      `
      (() => {
        const out = [];
        const seen = new Set();
        const brief = (el) => {
          const cls = (el.getAttribute('class') || '').split(/\\s+/).filter(Boolean).slice(0, 3).join('.');
          const aria = el.getAttribute('aria-label') || '';
          const ph = el.getAttribute('data-placeholder') || el.getAttribute('placeholder') || '';
          const role = el.getAttribute('role') || '';
          const ce = el.getAttribute('contenteditable') || '';
          return el.tagName.toLowerCase() +
            (cls ? '.' + cls : '') +
            (role ? '[role=' + role + ']' : '') +
            (ce ? '[ce=' + ce + ']' : '') +
            (aria ? ' aria="' + aria.slice(0, 30) + '"' : '') +
            (ph ? ' ph="' + ph.slice(0, 30) + '"' : '');
        };
        const scan = (root) => {
          for (const el of root.querySelectorAll('[contenteditable], [role="textbox"], textarea')) {
            if (seen.has(el)) continue; seen.add(el);
            const r = el.getBoundingClientRect();
            out.push(brief(el) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
          }
          for (const el of root.querySelectorAll('*')) { if (el.shadowRoot) scan(el.shadowRoot); }
        };
        scan(document);
        for (const f of document.querySelectorAll('iframe')) { try { if (f.contentDocument) scan(f.contentDocument); } catch (e) {} }
        const forms = document.querySelectorAll('[class*="msg-form"]').length;
        const overlays = document.querySelectorAll('[class*="msg-overlay"]').length;
        const url = location.pathname;
        return 'DIAG url=' + url + ' msg-form=' + forms + ' msg-overlay=' + overlays +
          ' | editable elements: ' + (out.length ? out.slice(0, 8).join(' ;; ') : 'NONE');
      })()
      `,
      true
    )) as string
  }

  /** The on-screen point to click to EXPAND a minimised conversation bubble (a collapsed
   * lower-right tab whose composer is off-screen). We click the bubble HEADER — a minimised
   * bubble is a short strip (~header height) pinned bottom-right — so a real trusted click
   * toggles it open. Returns the header centre, or null if no minimised bubble is present. */
  private async minimisedBubblePoint(wc: Electron.WebContents): Promise<Point | null> {
    return (await wc.executeJavaScript(
      `
      (() => {
        const cands = [];
        const consider = (el) => {
          const r = el.getBoundingClientRect();
          // A minimised bubble: a smallish strip pinned in the lower-right of the viewport. An
          // EXPANDED conversation is tall (300px+), so the height cap is what tells them apart.
          if (r.width >= 110 && r.width <= 480 && r.height >= 26 && r.height <= 150 &&
              r.top > window.innerHeight * 0.35 && r.bottom <= window.innerHeight + 8 &&
              r.right > window.innerWidth * 0.4 && r.right <= window.innerWidth + 8) {
            cands.push(r);
          }
        };
        for (const el of document.querySelectorAll(
          '.msg-overlay-conversation-bubble, [class*="conversation-bubble"], [class*="msg-overlay-list-bubble"] > *, [class*="msg-overlay"] > div'
        )) consider(el);
        if (!cands.length) return null;
        cands.sort((a, b) => a.height - b.height); // shortest = most collapsed = the header strip
        const r = cands[0];
        // Click near the top of the strip (the header), not its centre, to avoid landing in a field.
        return { x: r.left + r.width / 2, y: r.top + Math.min(18, r.height / 2) };
      })()
      `,
      true
    )) as Point | null
  }

  /**
   * LinkedIn asks for confirmation when a message box holding UNSENT text is closed ("You have
   * an unsent message… Discard / Go back"-style dialog). Left unanswered, that dialog silently
   * blocks every later close — which is exactly how ONE abandoned half-typed draft (e.g. from a
   * Pause pressed mid-typing) made every following prospect's send get skipped. Find the
   * confirm's Discard button — top document or the overlay iframe — and click it. Deliberately
   * narrow: only fires inside a dialog whose text is about an unsent/discarded message, so it
   * can never "confirm" anything else.
   */
  private async clickDiscardConfirm(wc: Electron.WebContents): Promise<boolean> {
    const pt = (await wc.executeJavaScript(
      `
      (() => {
        const find = (root, offX, offY) => {
          for (const dlg of root.querySelectorAll('[role=dialog], [role=alertdialog], .artdeco-modal')) {
            const dr = dlg.getBoundingClientRect();
            if (dr.width < 2 || dr.height < 2) continue;
            const text = (dlg.textContent || '').replace(/\\s+/g, ' ').toLowerCase();
            // Only a discard-unsent-message confirm — never any other dialog.
            if (!/(unsent|discard|draft)/.test(text) || !/message|note|invitation/.test(text)) continue;
            for (const b of dlg.querySelectorAll('button')) {
              if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
              const label = ((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '')).replace(/\\s+/g, ' ').trim().toLowerCase();
              if (!/discard|delete draft/.test(label)) continue;
              const r = b.getBoundingClientRect();
              if (r.width > 2 && r.height > 2) return { x: offX + r.left + r.width / 2, y: offY + r.top + r.height / 2 };
            }
          }
          return null;
        };
        const top = find(document, 0, 0);
        if (top) return top;
        for (const f of document.querySelectorAll('iframe')) {
          try {
            if (f.contentDocument) {
              const fr = f.getBoundingClientRect();
              const p = find(f.contentDocument, fr.left, fr.top);
              if (p) return p;
            }
          } catch (e) {}
        }
        return null;
      })()
      `,
      true
    )) as Point | null
    if (!pt) return false
    await this.humanClick(wc, pt)
    this.diag('Confirmed discarding an unsent draft so the message box could actually close.')
    await this.nap(400 + Math.random() * 400)
    return true
  }

  /** Close any pinned message overlay bubble(s) — the bottom-right "New message" composer or
   * an open conversation. These persist across profile navigations and, left open, sit over
   * the action bar / ⋯ menu and get mistaken for the current person's compose box. Closing is
   * our own housekeeping (not a page action LinkedIn scores), so a plain click is fine. */
  private async closeMessageOverlays(wc: Electron.WebContents): Promise<void> {
    // These tabs persist across the whole session (a reply turns one blue; an unanswered one
    // stays white) and pile up bottom-right. Left open they cover the action bar / ⋯ menu and
    // get mistaken for the current person's compose box. We find each tab's close (X) control
    // and click it with a REAL trusted click (el.click() doesn't always fire LinkedIn's React
    // handler), looping because closing one re-flows the rest.
    let total = 0
    let confirms = 0
    /** Close controls pressed that changed nothing — used to stop looping on a stuck overlay. */
    let attemptedWithoutClosing = 0
    for (let pass = 0; pass < 5; pass++) {
      const probe = (await wc.executeJavaScript(
        `
        (() => {
          const pts = [], labels = [], seen = new Set();
          const consider = (b, offX, offY) => {
            if (seen.has(b)) return;
            const a = (b.getAttribute('aria-label') || '').toLowerCase();
            const t = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
            // Icon-based close: an <svg>/<use>/<li-icon>/[data-test-icon] whose ref says close/cancel.
            let iconClose = false;
            for (const ic of b.querySelectorAll('use, li-icon, svg, [data-test-icon]')) {
              const h = (ic.getAttribute('href') || ic.getAttribute('xlink:href') || ic.getAttribute('type') || ic.getAttribute('data-test-icon') || '').toLowerCase();
              if (/close|cancel|dismiss/.test(h)) { iconClose = true; break; }
            }
            const looksClose = /close|dismiss/.test(a) || iconClose || t === '×' || t === '✕' || t === 'close';
            if (!looksClose) return;
            const r = b.getBoundingClientRect();
            if (r.width < 1 || r.height < 1) return;
            const ax = offX + r.left, ay = offY + r.top;
            const inOverlay = !!b.closest('#msg-overlay, [class*="msg-overlay"], [class*="conversation-bubble"], [class*="msg-thread"], [class*="messaging"]');
            const bottomRight = ay > window.innerHeight * 0.5 && ax > window.innerWidth * 0.4;
            const namesConvo = /conversation|chat|messaging|message/.test(a);
            // Only act on things that are actually the messaging tabs: inside a messaging
            // container, OR a close button pinned bottom-right, OR one that names the conversation.
            if (!(inOverlay || bottomRight || namesConvo)) return;
            seen.add(b);
            pts.push({ x: ax + r.width / 2, y: ay + r.height / 2 });
            labels.push(a || t || (iconClose ? '(close-icon)' : '(close)'));
          };
          const scan = (root, offX, offY) => {
            for (const b of root.querySelectorAll('button')) consider(b, offX, offY);
            for (const el of root.querySelectorAll('*')) { if (el.shadowRoot) scan(el.shadowRoot, offX, offY); }
          };
          scan(document, 0, 0);
          for (const f of document.querySelectorAll('iframe')) {
            try { const fr = f.getBoundingClientRect(); if (f.contentDocument) scan(f.contentDocument, fr.left, fr.top); } catch (e) {}
          }
          // Diagnostics: how many messaging bubbles are present, and every button label inside
          // them — so if we still can't close one, the activity log shows us the real markup.
          const bubbleSel = '#msg-overlay [class*="conversation"], [class*="msg-overlay-conversation"], [class*="msg-overlay-list-bubble"] li';
          const bubbles = document.querySelectorAll(bubbleSel);
          const bubbleBtns = [];
          for (const bub of bubbles) for (const b of bub.querySelectorAll('button')) {
            const l = (b.getAttribute('aria-label') || b.textContent || '').replace(/\\s+/g, ' ').trim();
            if (l) bubbleBtns.push(l.slice(0, 40));
          }
          return { pts, labels, bubbles: bubbles.length, bubbleBtns: bubbleBtns.slice(0, 8) };
        })()
        `,
        true
      )) as { pts: Point[]; labels: string[]; bubbles: number; bubbleBtns: string[] }

      if (probe.pts.length === 0) {
        // Nothing to click — but a leftover discard-confirm from an earlier close attempt can
        // sit over everything with no ✕ of its own. Answer it and re-check before concluding
        // there is nothing left to close. Counted separately from real tab closes so the
        // summary below stays truthful.
        if (await this.clickDiscardConfirm(wc)) {
          confirms++
          continue
        }
        // If tabs are clearly still open, surface the markup so we can fix it. Gated on "no tab
        // has actually been closed yet" rather than "first pass" — a pass consumed by answering a
        // confirm must not silently suppress the one diagnostic that shows us the real markup.
        if (total === 0 && probe.bubbles > 0) {
          this.diag(
            `Note: ${probe.bubbles} message tab(s) appear open but I found no close button to click. Buttons seen: ${probe.bubbleBtns.join(' | ') || '(none)'}.`
          )
        }
        break
      }
      const before = probe.bubbles
      for (const p of probe.pts) {
        await this.humanClick(wc, p) // trusted click on the X
        await this.nap(300 + Math.random() * 300)
        // Closing a box that holds UNSENT text pops a confirm dialog. Answer it, or the box
        // never actually closes and every later send gets skipped "to protect the recipient".
        await this.clickDiscardConfirm(wc)
      }
      await this.nap(300 + Math.random() * 300)
      // Count what actually CLOSED, not what we clicked at.
      //
      // This used to add the number of close buttons pressed, so a pass where every close was
      // refused — which is what happens when the box holds unsent text and the discard confirm is
      // not answered — still reported five tabs closed. A log that reports work it did not do is
      // worse than no log: it was read as evidence the composer had been cleaned up when it had
      // not, which is exactly the state that made the next send fail.
      const after = await this.countMessageBubbles(wc)
      const reallyClosed = Math.max(0, before - after)
      total += reallyClosed
      if (reallyClosed === 0 && probe.pts.length > 0) {
        this.diag(
          `Clicked ${probe.pts.length} close control(s) but ${after} message tab(s) are still open — something is holding them (an unanswered "discard draft?" prompt, usually).`
        )
        attemptedWithoutClosing += probe.pts.length
        // Re-clicking controls that just refused will not help; stop rather than spin.
        if (attemptedWithoutClosing >= 2) break
      }
    }
    if (total > 0 || confirms > 0) {
      if (total > 0) {
        this.diag(`Closed ${total} leftover message tab(s) so the profile and next steps stay clean.`)
      }
      await this.nap(300 + Math.random() * 300)
    }
    const left = await this.countMessageBubbles(wc)
    if (left > 0) this.diag(`${left} message tab(s) could not be closed and are still open.`)
  }

  /** How many message overlay bubbles/tabs are currently open. The honest denominator for
   * "did closing them actually work". */
  private async countMessageBubbles(wc: Electron.WebContents): Promise<number> {
    // Through shadow roots too: the current composer lives in one, and a count of zero for an
    // overlay that was plainly open is what produced "clicked 1 but 0 are still open".
    return (await wc.executeJavaScript(
      `(() => {
        const sel = '#msg-overlay [class*="conversation"], [class*="msg-overlay-conversation"], [class*="msg-overlay-list-bubble"] li, [data-lo-compose]';
        const count = (root) => {
          let n = 0;
          try { n = root.querySelectorAll(sel).length; } catch (e) {}
          for (const el of root.querySelectorAll('*')) { if (el.shadowRoot) n += count(el.shadowRoot); }
          return n;
        };
        return count(document);
      })()`,
      true
    )) as number
  }

  /**
   * Try HARD to leave the page with no message box open, before we open our own. Residual boxes
   * (a bubble we just sent from, or an unread-message tab LinkedIn restores in the lower-right)
   * mount asynchronously, so a single close can miss one that appears a beat later. We loop:
   * close everything, wait, re-check — several rounds over a few seconds. Returns true only once
   * no on-screen compose box remains; false if one stubbornly survives every attempt (the caller
   * then skips rather than risk sending into someone else's conversation).
   */
  private async clearResidualMessageBoxes(wc: Electron.WebContents): Promise<boolean> {
    for (let round = 0; round < 6; round++) {
      if (!(await this.elementCenterDeep(wc, SELECTORS.messageBox))) return true
      await this.closeMessageOverlays(wc)
      await this.nap(700 + Math.random() * 700) // let the close settle / a late tab finish mounting
    }
    return !(await this.elementCenterDeep(wc, SELECTORS.messageBox))
  }

  /**
   * Read the open conversation, in full. Messages render asynchronously and LinkedIn
   * lazy-loads older ones only when the list is scrolled to the top, so a single read races
   * an empty overlay (which is how a real chat came back as "no thread"). We poll for the
   * first messages, scroll the list up to pull in the history, and stop once the count stops
   * growing. Returns oldest-first, or [] if there genuinely is no conversation.
   */
  private async readOpenThread(wc: Electron.WebContents): Promise<ThreadMessage[]> {
    let last = -1
    let stable = 0
    for (let i = 0; i < 10 && stable < 2; i++) {
      const msgs = (await wc.executeJavaScript(this.threadReadScript(), true)) as ThreadMessage[]
      if (msgs.length === last) stable++
      else stable = 0
      last = msgs.length
      // Scroll the message list to the top to trigger loading of older messages, then wait
      // for them to render before the next read.
      await this.scrollThreadToTop(wc)
      await this.nap(500 + Math.random() * 500)
    }
    return (await wc.executeJavaScript(this.threadReadScript(), true)) as ThreadMessage[]
  }

  /** Scroll the conversation's message list to the very top, so LinkedIn loads older messages.
   * Reading history is low-risk (no writes), so a direct scroll is fine here — searches the
   * top document, shadow roots, and same-origin iframes for the scrollable list container. */
  private async scrollThreadToTop(wc: Electron.WebContents): Promise<void> {
    await wc.executeJavaScript(
      `
      (() => {
        const sels = ['.msg-s-message-list-container', '.msg-s-message-list', '.msg-overlay-conversation-bubble__content', '[class*="message-list"]', '[class*="msg-s-message-list"]'];
        const top = (root) => {
          for (const s of sels) { for (const el of root.querySelectorAll(s)) { try { el.scrollTop = 0; } catch (e) {} } }
          // Any scrollable element inside the overlay, as a fallback.
          for (const el of root.querySelectorAll('*')) {
            try { const oy = getComputedStyle(el).overflowY; if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 8 && el.scrollTop > 0) el.scrollTop = 0; } catch (e) {}
            if (el.shadowRoot) top(el.shadowRoot);
          }
        };
        top(document);
        for (const f of document.querySelectorAll('iframe')) { try { if (f.contentDocument) top(f.contentDocument); } catch (e) {} }
      })()
      `,
      true
    )
  }

  /** Open the conversation (via overlay or navigation) and read it back, so Claude can write
   * something that fits an existing thread. */
  async readThread(url: string): Promise<ThreadMessage[]> {
    const wc = await this.wc()
    if (!(await this.elementCenterDeep(wc, SELECTORS.messageBox))) {
      if (wc.getURL() !== url && !/\/messaging\//.test(wc.getURL())) await this.goto(url)
      await this.openConversation(wc, url)
      await this.nap(1200 + Math.random() * 1200)
    }
    // Full read: wait for messages and scroll the list up to load the whole history, rather
    // than a single racy read that can miss an existing conversation.
    return this.readOpenThread(wc)
  }

  /**
   * Read the conversation list on /messaging/ without opening any conversation, so nothing is
   * marked read. `diagnostic` describes the page when no row could be read, instead of guessing.
   */
  async readInboxList(): Promise<{ rows: ConversationRow[]; diagnostic?: string }> {
    const wc = await this.wc()
    await this.goto('https://www.linkedin.com/messaging/', { scroll: false })
    let rows: ConversationRow[] = []
    for (let i = 0; i < 8 && rows.length === 0; i++) {
      await this.nap(900 + Math.random() * 700)
      rows = (await wc.executeJavaScript(conversationListScript(), true)) as ConversationRow[]
    }
    if (rows.length > 0) return { rows }
    return { rows, diagnostic: await this.describeCurrentPage() }
  }

  /**
   * Read one page of LinkedIn people-search results (the caller asks the governor first and paces
   * between pages). Scrolls once so the lower results render. `diagnostic` describes the page when
   * nothing could be read.
   */
  async readPeopleSearchPage(
    keywords: string,
    page: number,
    network?: Array<'F' | 'S' | 'O'>
  ): Promise<{ rows: SearchResultRow[]; diagnostic?: string }> {
    const wc = await this.wc()
    await this.goto(peopleSearchUrl(keywords, page, network), { scroll: true })
    let rows: SearchResultRow[] = []
    for (let i = 0; i < 6 && rows.length === 0; i++) {
      await this.nap(800 + Math.random() * 700)
      rows = (await wc.executeJavaScript(peopleResultsScript(), true)) as SearchResultRow[]
    }
    if (rows.length > 0) return { rows }
    return { rows, diagnostic: await this.describeCurrentPage() }
  }

  /**
   * Read posts from your home feed, scrolling like a person until `max` posts are read or the feed
   * stops giving new ones. Sponsored posts are skipped. One feed open, many scrolls: the caller
   * spends one governed page view on it.
   */
  async readFeedPosts(
    max: number,
    opts: { onProgress?: (found: number) => void; signal?: AbortSignal } = {}
  ): Promise<{ posts: PostCard[]; diagnostic?: string }> {
    return this.withTaskSignal(opts.signal, async () => {
      const wc = await this.wc()
      const out = new Map<string, PostCard>()
      let stagnant = 0
      try {
        await this.goto('https://www.linkedin.com/feed/', { scroll: false })
        await this.nap(1500 + Math.random() * 1500)
        for (let pass = 0; pass < 200 && out.size < max && stagnant < 5; pass++) {
          if (opts.signal?.aborted) break
          const before = out.size
          for (const p of (await wc.executeJavaScript(postCardsScript(2), true)) as PostCard[]) {
            const key = p.urn || p.text.slice(0, 200)
            if (!p.promoted && !out.has(key)) out.set(key, p)
          }
          stagnant = out.size === before ? stagnant + 1 : 0
          opts.onProgress?.(Math.min(out.size, max))
          // read a little, scroll on: sometimes a longer pause, the way a person stops on a post
          await this.nap(900 + Math.random() * 1600 + (Math.random() < 0.15 ? 3000 + Math.random() * 5000 : 0))
          await this.humanScroll(900 + Math.round(Math.random() * 700))
          await this.assertNoChallenge()
        }
      } catch (err) {
        // Stop keeps what was already read; anything else (a challenge, a lost session) surfaces
        if (!LinkedInDriver.isAborted(err)) throw err
      }
      const posts = [...out.values()].slice(0, max)
      return posts.length || opts.signal?.aborted ? { posts } : { posts, diagnostic: await this.describeCurrentPage() }
    })
  }

  /** Open one post's own page and read it. Null when the page shows no post. */
  async readPostPage(url: string, signal?: AbortSignal): Promise<PostCard | null> {
    return this.withTaskSignal(signal, async () => {
      const wc = await this.wc()
      await this.goto(url, { scroll: false })
      for (let i = 0; i < 8; i++) {
        await this.nap(900 + Math.random() * 700)
        const [card] = (await wc.executeJavaScript(postCardsScript(2), true)) as PostCard[]
        if (card) return card
      }
      this.diag(`Read no post at ${url}. What the page showed: ${(await this.describeCurrentPage()).slice(0, 400)}`)
      return null
    })
  }

  /**
   * Read ONE prospect's thread, starting from their profile. Unlike `readThread`, this never
   * reads whatever composer is already open: on /messaging/ one always is, and it belongs to
   * whichever conversation LinkedIn happened to select. Null when the conversation won't open.
   */
  async readThreadFresh(url: string): Promise<ThreadMessage[] | null> {
    const wc = await this.wc()
    await this.goto(url, { scroll: false })
    await this.assertNoChallenge()
    // openConversation clears any other composer first and checks the recipient is this person.
    if (!(await this.openConversation(wc, url))) return null
    await this.nap(1200 + Math.random() * 1200)
    return this.readOpenThread(wc)
  }

  /** The pause between finishing a message and hitting Send — a person reads the call
   * transcript, composes, re-reads, then commits. It SCALES WITH THE TRANSCRIPT: a longer
   * call takes longer to digest. ~30s floor, up to ~2min for a long transcript, plus jitter.
   * Only the real driver calls this; dry runs never reach it. */
  private composeTranscriptLen = 0
  setComposeContext(transcriptLength: number): void {
    this.composeTranscriptLen = Math.max(0, transcriptLength || 0)
  }
  private async composePause(): Promise<void> {
    const scaled = Math.min(90_000, this.composeTranscriptLen * 30) // ~30ms/char, capped at 90s
    const base = 30_000 + scaled // 30s floor + transcript-proportional
    const jitter = Math.random() * 12_000 + (Math.random() < 0.15 ? Math.random() * 30_000 : 0)
    await this.nap(base + jitter)
  }

  /** The JS that scrapes messages out of an open conversation, oldest first — searching the
   * top document AND any same-origin iframe (the overlay lives in one). */
  private threadReadScript(): string {
    return `
      (() => {
        const itemSels = ${JSON.stringify(SELECTORS.threadMessages)};
        const bodySels = ${JSON.stringify(SELECTORS.threadMessageBody)};
        const otherSels = ${JSON.stringify(SELECTORS.threadMessageOutgoing)};
        const now = new Date();
        // Parse a LinkedIn day heading ("TODAY" / "YESTERDAY" / "SATURDAY" / "May 26" / "Jul 18")
        // into "days ago". The page's own Date is available here, so this is real calendar math.
        const parseDay = (raw) => {
          if (!raw) return null;
          const t = raw.replace(/\\s+/g, ' ').trim().toLowerCase();
          if (!t) return null;
          if (t.indexOf('today') >= 0) return 0;
          if (t.indexOf('yesterday') >= 0) return 1;
          const wd = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
          for (let i = 0; i < 7; i++) { if (t === wd[i]) { let d = now.getDay() - i; if (d <= 0) d += 7; return d; } }
          const months = {jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11};
          let m = t.match(/([a-z]{3,})\\.?\\s+(\\d{1,2})/) || t.match(/(\\d{1,2})\\s+([a-z]{3,})/);
          if (m) {
            let monName, day;
            if (/^\\d/.test(m[1])) { day = parseInt(m[1], 10); monName = m[2]; } else { monName = m[1]; day = parseInt(m[2], 10); }
            const mon = months[monName.slice(0, 3)];
            if (mon !== undefined && day >= 1 && day <= 31) {
              let dt = new Date(now.getFullYear(), mon, day);
              if (dt.getTime() - now.getTime() > 86400000) dt = new Date(now.getFullYear() - 1, mon, day);
              return Math.max(0, Math.floor((now.getTime() - dt.getTime()) / 86400000));
            }
          }
          return null;
        };
        const readDoc = (root) => {
          let items = [];
          for (const sel of itemSels) { const found = root.querySelectorAll(sel); if (found.length) { items = Array.from(found); break } }
          if (!items.length) {
            for (const el of root.querySelectorAll('*')) { if (el.shadowRoot) { const m = readDoc(el.shadowRoot); if (m.length) return m; } }
            return [];
          }
          // Day headings in this root, so each message can be dated by the nearest heading above it.
          const headings = Array.from(root.querySelectorAll('.msg-s-message-list__time-heading, time.msg-s-message-list__time-heading, [class*="time-heading"]'));
          const dayForItem = (item) => {
            let best = null;
            for (const h of headings) {
              // (compareDocumentPosition & 4) === DOCUMENT_POSITION_FOLLOWING → item follows h.
              if (h.compareDocumentPosition(item) & 4) best = h;
            }
            return best ? parseDay(best.textContent) : null;
          };
          const msgs = items.map((el) => {
            let text = '';
            for (const bs of bodySels) { const b = el.querySelector(bs); if (b && b.textContent) { text = b.textContent.trim(); break } }
            const fromThem = otherSels.some((os) => { try { return el.matches(os) || el.querySelector(os) } catch (e) { return false } });
            return { fromThem, text, daysAgo: dayForItem(el) };
          }).filter((m) => m.text.length > 0);
          return msgs;
        };
        let msgs = readDoc(document);
        if (msgs.length) return msgs;
        for (const f of document.querySelectorAll('iframe')) {
          try { const d = f.contentDocument; if (d) { const m = readDoc(d); if (m.length) return m; } } catch (e) {}
        }
        return [];
      })()
    `
  }

  // --- writing ---------------------------------------------------------------------

  /**
   * When a connection invite was withdrawn recently, LinkedIn won't let you re-invite that
   * person for a cooldown (it says "up to 3 weeks"). Clicking Connect then surfaces a
   * toast/dialog to that effect. This looks for that message and returns its text, so the
   * runner can park the prospect instead of treating it as a failure. Returns null if no
   * such block is showing.
   */
  private async detectResendBlock(wc: Electron.WebContents): Promise<string | null> {
    const script = `
      (() => {
        const rel = /(can(?:'|\\u2019)?t resend|able to resend|resend an? (?:invitation|invite)|recently withdr|withdrawn (?:this|your) invitation|up to \\d+\\s*(?:week|month))/i;
        const containers = Array.from(document.querySelectorAll('[role=alert], [role=dialog], .artdeco-toast-item, .artdeco-modal__content, .artdeco-modal, .ip-fuse-limit-alert, .artdeco-inline-feedback'));
        for (const n of containers) {
          const txt = (n.textContent || '').replace(/\\s+/g, ' ').trim();
          if (txt && txt.length < 400 && rel.test(txt)) {
            const r = n.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) return txt.slice(0, 220);
          }
        }
        return null;
      })()
    `
    return (await wc.executeJavaScript(script, true)) as string | null
  }

  /** The profile's Connect button in the top action bar, matched by aria ("Invite … to connect")
   * OR by exact visible text "Connect" — since the action-bar button is frequently just labelled
   * "Connect" with no matching aria-label. Rect-based (excludes the right-hand recommendations
   * rail via the left-half constraint). Returns its on-screen centre, or null. */
  private async connectButtonPoint(wc: Electron.WebContents): Promise<Point | null> {
    // Pick the TOP-MOST Connect control in the left ~60% of the page (the action bar — this excludes
    // the right-hand "More profiles" rail). Include <a> anchors: LinkedIn migrated the primary
    // Connect control from a <button> to an <a> in late 2025, so scanning only buttons made the SEND
    // phase miss a Connect the CHECK phase (which scans anchors) could see. No fixed pixel cap — a
    // tall cover photo pushes the action bar below 760px. scrolledCenter handles the scroll+read.
    return this.scrolledCenter(
      wc,
      `(() => {
        const main = document.querySelector('main') || document.body;
        let best = null, bestTop = Infinity;
        for (const b of main.querySelectorAll('button, a, [role=button]')) {
          const a = (b.getAttribute('aria-label') || '').toLowerCase();
          const t = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          if (!(a.startsWith('invite ') || a.includes('to connect') || t === 'connect')) continue;
          // Never a Connect inside the open ⋯ dropdown, an invite dialog, or the recommendations rail.
          if (b.closest('[role=menu], .artdeco-dropdown__content, [role=dialog], .artdeco-modal, [class*="artdeco-modal"]')) continue;
          const r = b.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) continue;
          if (r.left >= window.innerWidth * 0.6) continue;
          if (r.top < bestTop) { bestTop = r.top; best = b; }
        }
        return best;
      })()`
    )
  }

  /**
   * Is LinkedIn demanding the person's email address before it will send this invite?
   *
   * On some profiles the invite dialog adds an email field — "To verify this member knows you,
   * please enter their email to connect". There is nothing safe to do about it here: we do not have
   * their email, and typing a guessed one at a verification prompt is both useless and exactly the
   * kind of thing that gets an account flagged. So we detect it, send nothing, and hand the person
   * back to the user to do by hand.
   *
   * Read from the DIALOG only, never the whole page, so an unrelated email input elsewhere on
   * LinkedIn can't trigger it.
   */
  private async detectEmailRequired(wc: Electron.WebContents): Promise<string | null> {
    try {
      return await wc.executeJavaScript(`(() => {
        const dialogs = [...document.querySelectorAll('[role=dialog], .artdeco-modal, [class*="artdeco-modal"], [class*="send-invite"]')]
          .filter((d) => d.offsetParent !== null || d.getClientRects().length > 0)
        for (const d of dialogs) {
          const text = (d.innerText || '').replace(/\\s+/g, ' ').trim()
          const asksForEmail =
            /enter (their|the recipient.?s|his|her) e-?mail/i.test(text) ||
            /please enter .{0,30}e-?mail/i.test(text) ||
            /verify (that )?(you know|this member knows)/i.test(text) ||
            /e-?mail address to (connect|invite)/i.test(text)
          const hasEmailField = !!d.querySelector(
            'input[type="email"], input[name*="email" i], input[id*="email" i], input[aria-label*="email" i], input[placeholder*="email" i]'
          )
          // BOTH signals: a field alone could be some other flow, and wording alone could be a
          // hint under a normal note box.
          if (hasEmailField && asksForEmail) return text.slice(0, 200)
          if (hasEmailField && /connect|invit/i.test(text)) return text.slice(0, 200)
        }
        return null
      })()`)
    } catch {
      return null
    }
  }

  /**
   * Send a connection request, with a note if we have one.
   *
   * A DOM mismatch here returns `domMismatch` rather than throwing, because the runner
   * treats it as "LinkedIn changed, stop and show me" — not as a transient failure to
   * retry. Retrying a click into a page that isn't the page we think it is, is how you
   * end up clicking something you didn't mean to.
   */
  async sendConnectionRequest(url: string, note: string | null): Promise<SendResult> {
    const wc = await this.wc()

    // Open the invite modal by NAVIGATION, not by clicking Connect. The Connect control is an
    // <a href="/preload/custom-invite/?vanityName=SLUG"> whose click LinkedIn's client router
    // intercepts to show the invite modal — but a synthetic trusted click does NOT trigger that
    // router (verified against the live DOM: every mouse event fires, none is prevented, yet no
    // modal opens), which is why every coordinate-click attempt failed to open the dialog.
    // Navigating straight to that href renders the modal deterministically
    // (.artdeco-modal.send-invite — "Add a note to your invitation?" → "Add a note" / "Send
    // without a note") in the top document, for BOTH layouts (Connect in the action bar AND
    // Connect tucked inside the ⋯ menu). The vanityName is simply the /in/<slug> from the URL.
    const slug = ((normalizeProfileUrl(url) || url).match(/\/in\/([^/?#]+)/i)?.[1] || '').trim()
    if (!slug) {
      return { ok: false, reason: `Could not read the profile handle from ${url} to open the invite — skipped.` }
    }
    const inviteUrl = `https://www.linkedin.com/preload/custom-invite/?vanityName=${encodeURIComponent(slug)}`

    // CLICK FIRST, like a person: try the real Connect control on the profile (action bar, then the
    // ⋯ menu). Historically a synthetic click did NOT trigger LinkedIn's router, which is why this
    // used to jump straight to the invite URL — but layouts change, so we now ATTEMPT the human path
    // every time and only fall back to the URL when the modal genuinely doesn't appear.
    let opened = false
    try {
      const bar = await this.connectButtonPoint(wc)
      if (bar) {
        this.diag('Clicking Connect on the profile…')
        await this.humanClick(wc, bar)
        opened = await this.waitForInviteDialog(wc)
      }
      if (!opened && (await this.connectHiddenInMoreMenu(wc))) {
        this.diag('Clicking Connect inside the ⋯ menu…')
        if (await this.clickConnectInMenu(wc)) opened = await this.waitForInviteDialog(wc)
      }
    } catch {
      opened = false // any trouble clicking → fall through to the URL below
    }

    if (opened) this.diag('The invite dialog opened from the Connect button.')
    else this.diag('The Connect click did not open the invite dialog — opening the invitation dialog by URL…')
    // Only load the invite URL when the human path didn't work. When the click DID open the modal we
    // are already exactly where we need to be, so we don't navigate at all.
    if (!opened) {
      await this.goto(inviteUrl, { scroll: false })
      await this.assertNoChallenge()
    }

    // Wait for the invite modal to render. If it never does, the person isn't invitable from here
    // (already connected / pending / restricted) — skip with a diagnostic. Connection status is
    // already vetted in the CHECK phase, so this is a backstop, not the primary gate.
    if (!opened && !(await this.waitForInviteDialog(wc))) {
      this.diag(`The invite modal did not render at the invite URL. ${await this.describeInviteDialog(wc)}`)
      return {
        ok: false,
        reason: 'The connection dialog did not open — skipped this one (it can be re-queued to try again).'
      }
    }

    // A recently-withdrawn invite shows a "can't resend for up to 3 weeks" block instead of the
    // compose modal. Park it, don't fail.
    const blockedEarly = await this.detectResendBlock(wc)
    if (blockedEarly) {
      return {
        ok: false,
        blockedRecentlyWithdrawn: true,
        reason: `Invite can't be completed — it was recently cancelled, so LinkedIn is blocking a resend for now (“${blockedEarly}”).`
      }
    }

    // Some invites are gated behind "enter their email to connect". We do not have it, and a
    // guessed address at a verification prompt is worse than useless — so nothing is sent and the
    // person is handed back for a manual invite.
    const emailWall = await this.detectEmailRequired(wc)
    if (emailWall) {
      this.diag(`LinkedIn is asking for this person's email address before it will send the invite (“${emailWall.slice(0, 120)}”). Nothing sent — this one needs to be done by hand.`)
      await this.closeMoreMenu(wc) // Escape closes the dialog, so the next prospect starts clean
      return {
        ok: false,
        requiresEmail: true,
        reason: 'Requires their email address to send a connection request. LinkedIn asked to verify you know them, so nothing was sent — send this one manually from LinkedIn.'
      }
    }

    // `note` is what we WANT to send; `effectiveNote` is what we actually can. LinkedIn caps
    // *noted* invites on free accounts to a handful a month; when it shows that wall, we send this
    // one without a note rather than skip the person. Premium/business accounts never hit it.
    let effectiveNote = note
    if (note) {
      // The dialog first asks "Add a note to your invitation?" ("Add a note" / "Send without a
      // note"). Reveal the note box, then WAIT for the textarea. Retry the reveal a couple of
      // times, since one trusted click can miss right as the dialog animates in.
      let box: Point | null = null
      let quotaBlocked = false
      for (let attempt = 0; attempt < 3 && !box; attempt++) {
        // The monthly-noted-invite wall (a free-account limit). If it's up, no note is possible —
        // send this one WITHOUT a note (the connection still gets made; the message waits until
        // they accept). This is NOT a tier check — it reads LinkedIn's actual response.
        if (await this.querySelectorAny(wc, SELECTORS.noteQuotaWarning)) {
          quotaBlocked = true
          break
        }
        box = await this.elementCenter(wc, SELECTORS.noteTextarea)
        if (box) break
        const revealed =
          (await this.clickButtonByText(wc, ['add a note'])) || (await this.clickAny(wc, SELECTORS.addNoteButton))
        await this.nap((revealed ? 700 : 500) + Math.random() * 700)
        box = await this.elementCenter(wc, SELECTORS.noteTextarea)
      }

      if (quotaBlocked) {
        this.diag(
          'This account has hit its monthly limit for invitations WITH a note — sending this one without a note (the connection is still made).'
        )
        effectiveNote = null
      } else if (!box) {
        // Could not open the note box, and no explicit limit wall was shown — this is a tool/timing
        // failure, not a known "notes are capped" state. Skip and let it be re-queued rather than
        // guess: a retry usually opens the box, and blindly firing a noteless invite here would
        // strip the note on a mere glitch.
        this.diag(`Could not open the note box after several tries. ${await this.describeInviteDialog(wc)}`)
        await this.closeMoreMenu(wc) // Escape the invite dialog so the next prospect starts clean
        return {
          ok: false,
          reason:
            'Could not open the note box on the invite dialog — skipped (a timing issue, not a limit). It can be re-queued to try again.'
        }
      }
    }

    if (effectiveNote) {
      const box = await this.elementCenter(wc, SELECTORS.noteTextarea)
      if (!box) {
        this.diag(`The note box disappeared before typing. ${await this.describeInviteDialog(wc)}`)
        await this.closeMoreMenu(wc)
        return { ok: false, reason: 'The note box closed before the note could be typed — skipped; it can be re-queued.' }
      }
      // Type the finalised note into the overlay's textbox, then NUDGE so React registers it and
      // enables Send (trusted keystrokes usually do, but not when the window is occluded/throttled).
      // A Pause during typing stays instant, but must close the invite dialog on the way out so
      // neither the next prospect nor a resume finds a half-filled modal sitting over the page.
      try {
        await this.humanClick(wc, box)
        await this.humanType(wc, effectiveNote)
        await this.inviteNudge(wc)
        await this.nap(800 + Math.random() * 1200) // re-reading what they just wrote
        await this.composePause() // sit with it a while before committing to send
      } catch (err) {
        if (LinkedInDriver.isAborted(err)) {
          this.diag('Paused mid-note — closing the invite dialog so nothing is left half-done.')
          await this.suspendAbort(async () => {
            await this.closeMoreMenu(wc) // Escape closes the invite modal
            await this.clickDiscardConfirm(wc) // …and answer a discard-confirm if one appears
          }).catch(() => undefined)
        }
        throw err
      }
    }

    // COMMIT WINDOW — a Pause from here on waits for the verified outcome instead of
    // interrupting: breaking between the Send click and its verification is how a real invite
    // goes out uncounted (the governor never records it) or a failed one gets recorded. Until
    // the first click, a pending pause is still honored at the loop's safe points.
    return await this.suspendAbort(async (interrupted) => {
      // Hit Send — but ONLY once the button is actually ENABLED. LinkedIn keeps Send disabled until
      // the note registers; a click on a disabled button is a silent no-op we must never record as a
      // send. We poll enabled + re-nudge, and we do NOT fall back to a raw selector click (that could
      // "click" a disabled button and wrongly report success). clickButtonByText already skips
      // disabled buttons, so it only ever clicks a truly-enabled Send.
      const sendLabels = effectiveNote
        ? ['send invitation', 'send now', 'send']
        : ['send without a note', 'send invitation', 'send now', 'send']
      let sent = false
      let clicked = false
      for (let i = 0; i < 10 && !sent; i++) {
        // Pause pressed and no Send click attempted yet → close the dialog and honor it.
        if (!clicked && interrupted()) {
          this.diag('Paused before Send was clicked — closing the invite dialog.')
          await this.closeMoreMenu(wc)
          await this.clickDiscardConfirm(wc)
          throw new Error('aborted')
        }
        for (let j = 0; j < 6 && !(await this.inviteSendEnabled(wc, sendLabels)); j++) {
          if (effectiveNote) await this.inviteNudge(wc)
          await this.nap(350 + Math.random() * 300)
        }
        if (await this.inviteSendEnabled(wc, sendLabels)) {
          // Only mark the commit as begun once a click ACTUALLY landed. inviteSendEnabled can say
          // "enabled" while clickButtonByText declines (it also requires the button in-viewport) —
          // setting clicked=true on that no-op would swallow a pending Pause for the whole loop.
          sent = await this.clickButtonByText(wc, sendLabels)
          if (sent) clicked = true
        }
        if (!sent) await this.nap(400 + Math.random() * 350)
      }
      if (!sent) {
        // Tool-side failure — plain ok:false so it's retried, not parked as "unconnectable".
        this.diag(`Could not click an enabled Send button on the invite dialog. ${await this.describeInviteDialog(wc)}`)
        return { ok: false, reason: 'Could not send the invite (the Send button never became clickable) — skipped this one (it can be re-queued).' }
      }

      await this.nap(1500 + Math.random() * 2000)

      // The cooldown block can also appear only on submit — catch it here FIRST (before the
      // dialog-still-open check below, since that block dialog also contains the word "invitation").
      const blockedLate = await this.detectResendBlock(wc)
      if (blockedLate) {
        return {
          ok: false,
          blockedRecentlyWithdrawn: true,
          reason: `Invite can't be completed — it was recently cancelled, so LinkedIn is blocking a resend for now (“${blockedLate}”).`
        }
      }

      // VERIFY the invite actually went out. LinkedIn closes the modal on a real send, so if the note
      // dialog is still open, the send didn't register — do NOT record a phantom "sent". Retry-able.
      if (await this.inviteDialogStillOpen(wc)) {
        await this.nap(1200 + Math.random() * 800) // give a slow close one more beat
        if (await this.inviteDialogStillOpen(wc)) {
          this.diag('Clicked Send but the invite dialog is still open — treating as not sent.')
          return { ok: false, reason: 'Clicked Send but the invite dialog stayed open — the invite may not have registered; skipped so it can be re-queued.' }
        }
      }

      // As in sendMessage: the invite is already sent, so we don't throw on a post-send
      // challenge (it's caught on the next navigation). The 'sent' record must stand.
      return { ok: true }
    })
  }

  async sendMessage(url: string, text: string, expectedName?: string): Promise<SendResult> {
    const wc = await this.wc()

    // STEP 1 — GO TO the profile of the person we're composing for. Never send from wherever the
    // page happens to be (the feed after noise-browsing, or someone else's messaging page). Skip
    // the nav only if we're already on this exact profile. No down-scroll — we need the top
    // action bar where the Message button lives.
    const navigated = !this.isSameProfileUrl(wc.getURL(), url)
    if (navigated) {
      await this.goto(url, { scroll: false })
      await this.assertNoChallenge()
      if (!(await this.waitForProfile(wc))) {
        return { ok: false, reason: "Couldn't load the profile to send the message — skipped this one." }
      }
      // Warm-up: the Message overlay opens reliably only after the profile has been interacted
      // with and fully hydrated (in the CHECK phase we browse first, and it works; a bare send
      // that clicks Message immediately is where it failed to open). A short scroll down and back
      // up settles the SPA and the action bar before we try to open the composer.
      await this.nap(1800 + Math.random() * 1800)
      await this.humanScroll(360 + Math.random() * 320, 'down')
      await this.nap(700 + Math.random() * 700)
      await this.scrollToTop(wc)
    }

    // STEP 2 — Persistently clear any residual message box. Right after a profile load LinkedIn
    // restores minimised conversation bubbles and unread tabs (the little panels in the lower-
    // right) asynchronously, so we close them — expanded overlays AND the minimised lower-right
    // tabs via their ✕ — re-checking over several seconds. This tries HARD before skipping.
    await this.nap(navigated ? 400 + Math.random() * 400 : 700 + Math.random() * 700)
    const residualCleared = await this.clearResidualMessageBoxes(wc)

    // STEP 3 — Only if a box STILL won't close after all that: skip rather than risk typing into
    // someone else's conversation. A skip is recoverable; a wrong-recipient send is not.
    if (!residualCleared) {
      this.diag('A leftover message box would not close after several attempts — skipping so it cannot go to the wrong person.')
      return { ok: false, reason: "A message box for another conversation wouldn't close even after retrying, so I skipped this one rather than risk sending to the wrong person." }
    }

    // STEP 4 — OPEN this person's conversation, fresh. Passing the profile URL means that even if
    // something navigated us elsewhere since STEP 1, we return to the right page instead of hunting
    // for a Message button on a post.
    const opened = await this.openConversation(wc, url)
    if (!opened) {
      // Non-halting: one profile whose chat won't open shouldn't stop the whole campaign.
      return { ok: false, reason: "Couldn't open the conversation to send a message — skipped this one." }
    }

    // STEP 5 — VERIFY the open box is addressed to the RIGHT person before typing a single
    // character. If the recipient in the overlay header doesn't match our records, bail.
    if (expectedName && !(await this.recipientMatches(wc, expectedName, url))) {
      await this.closeMessageOverlays(wc)
      this.diag(`The open message box is not addressed to ${expectedName} — refusing to send. Skipped.`)
      return { ok: false, reason: `The message box that opened was not addressed to ${expectedName}, so I skipped it rather than risk sending to the wrong person.` }
    }

    // STEP 5b — HARD SAFETY NET. If the box that opened is an InMail / Open-Profile "free message"
    // (a Subject line, "Premium · Free message"), the recipient is NOT a 1st-degree connection.
    // Sending it would be an unsolicited InMail to a stranger — never do that from a message flow.
    // Skip (so it can be re-checked and sent a connection request instead).
    if (await this.looksLikeInMailCompose(wc)) {
      await this.closeMessageOverlays(wc)
      this.diag('Refusing to send — the open compose is an InMail / free message (Subject line), so this person is NOT a 1st-degree connection. Nothing sent.')
      return {
        ok: false,
        reason: 'LinkedIn opened an InMail / free-message compose (Subject line present), so this person is not a 1st-degree connection — nothing was sent. Re-queue to send them a connection request instead.'
      }
    }

    // STEP 6 — DUPLICATE GUARD. Read the open conversation and refuse to send a message that is
    // essentially identical to something already in it — even if a human approved it. Sending the
    // same reconnect twice is almost always a mistake (and this is the exact thing that slipped
    // through: a near-verbatim reconnect that was approved past the confidence flag).
    const existing = (await wc.executeJavaScript(this.threadReadScript(), true)) as ThreadMessage[]
    const dup = existing.find((m) => !m.fromThem && nearlyDuplicate(text, m.text))
    if (dup) {
      await this.closeMessageOverlays(wc)
      this.diag('This message is almost identical to one already in the conversation — refusing to send a duplicate. Skipped.')
      return {
        ok: false,
        reason: 'This message is almost identical to one already sent in this conversation, so I skipped it to avoid sending a duplicate. Edit it to something different if you want to follow up.'
      }
    }

    // The compose box may be inside the overlay iframe — elementCenterDeep returns its position
    // in top-window coordinates so the click lands correctly. Poll for it to have a REAL size:
    // with background-throttling now disabled the composer lays out even when occluded, but we
    // still wait a bounded moment rather than failing instantly if it's a beat behind.
    let box = await this.elementCenterDeep(wc, SELECTORS.messageBox)
    for (let i = 0; i < 8 && !box; i++) {
      await this.nap(400 + Math.random() * 300)
      box = await this.elementCenterDeep(wc, SELECTORS.messageBox)
    }
    if (!box) {
      return { ok: false, reason: 'Message compose box did not lay out (stayed hidden/0×0) — skipped this one.' }
    }

    // Type the message. A Pause here stays instant (typing + the compose pauses are the longest
    // waits, and nothing has been sent yet) — but it must NOT strand the half-typed draft in the
    // composer: LinkedIn restores that bubble on every later page, and its discard-confirm then
    // blocks every later close, which made every following prospect's send get skipped. So on
    // abort: discard the draft cleanly (with interruption suspended), then let the pause proceed.
    try {
      await this.humanClick(wc, box)
      // Claim THIS composer before a single character goes in, so every check from here on is
      // about the box we typed into rather than whichever one the DOM yields first.
      if (!(await this.tagComposer(wc))) {
        this.diag('Could not identify the compose box to type into — skipping rather than typing blind.')
        return { ok: false, reason: 'Could not identify the message compose box — skipped this one (it can be re-queued).' }
      }
      await this.humanType(wc, text)
      // LinkedIn's composer is React-controlled and the Send button stays DISABLED until it sees a
      // real input event. Trusted keystrokes normally fire it, but dispatch one explicitly as a
      // belt-and-suspenders so Send reliably enables.
      await this.nudgeComposerInput(wc)
      await this.nap(1200 + Math.random() * 2200) // people re-read a message before sending it
      await this.composePause() // sit with it a while before committing to send
    } catch (err) {
      if (LinkedInDriver.isAborted(err)) {
        this.diag('Paused mid-compose — discarding the unsent draft so nothing is left half-typed.')
        await this.suspendAbort(() => this.closeMessageOverlays(wc)).catch(() => undefined)
      }
      throw err
    }

    // COMMIT WINDOW — from here through the verified outcome, a Pause has to wait a few seconds
    // rather than interrupt: breaking between the send click and its verification is how a real
    // send gets recorded as "not sent" (a double-send risk on resume) or a failed one as sent.
    // stop() has always promised "never mid-send"; this enforces it at the driver level. Before
    // anything has been clicked, a pending pause is still honored at the loop's safe points.
    return await this.suspendAbort(async (interrupted) => {
      // Send AND VERIFY. LinkedIn clears the compose box once a message actually posts, so we
      // check that the box no longer holds our text. We try the Send button, then Enter, and
      // only report success if the box actually cleared — no more "logged as sent but wasn't".
      const marker = text.replace(/\s+/g, ' ').trim().slice(0, 24).toLowerCase()
      const finder = this.sendButtonFinder()

      /**
       * Did it actually send?
       *
       * Two facts, and the combination is what makes this trustworthy. The box no longer holding
       * the text is necessary but not sufficient — the box also stops holding it when the overlay
       * is dismissed. So a vanished box is only accepted once the message is FOUND in the
       * conversation. Previously `__NO_BOX__` counted as success on its own, which meant a click
       * that closed the composer was indistinguishable from a send: the prospect was marked
       * messaged, and because a messaged prospect is never retried, nobody ever found out.
       */
      const didSend = async (): Promise<boolean> => {
        // Positive proof first: our words visible in the conversation.
        if (await this.threadContainsText(wc, marker)) return true

        const t = (await this.taggedComposerText(wc)).toLowerCase()
        if (t === '__no_box__') {
          this.diag('Our compose box is gone and the message is not in the conversation — treating it as NOT sent.')
          return false
        }
        if (marker.length > 0 && t.includes(marker)) return false // still sitting there unsent

        // The box we typed into is now empty. That is what LinkedIn does on a successful post,
        // but it is also what happens if the draft was discarded, so it is only accepted when the
        // conversation backs it up. Give the thread a moment to render and ask once more.
        await this.nap(1200 + Math.random() * 800)
        if (await this.threadContainsText(wc, marker)) return true
        this.diag('The compose box emptied but the message never appeared in the conversation — treating it as NOT sent.')
        return false
      }

      let sent = false
      let clicked = false
      for (let attempt = 0; attempt < 3 && !sent; attempt++) {
        // Pause pressed and nothing irreversible clicked yet → discard the draft and honor it.
        if (!clicked && interrupted()) {
          this.diag('Paused before the send was clicked — discarding the unsent draft.')
          await this.closeMessageOverlays(wc)
          throw new Error('aborted')
        }
        // Wait (bounded) for the Send button to actually become ENABLED before clicking — it's
        // disabled until the composer's text registers. If it never enables, fall through to Enter.
        for (let i = 0; i < 6; i++) {
          if (await this.sendButtonEnabled(wc)) break
          await this.nudgeComposerInput(wc)
          await this.nap(350 + Math.random() * 300)
        }
        // Click ONLY if the point verifiably lands on the Send button. When it does not, fall
        // through to Enter rather than clicking anyway — a blind click near the composer is how
        // the overlay's close button got pressed and the message was thrown away.
        const pressed = await this.clickVerified(wc, finder, 'the Send button')
        if (pressed === 'clicked') {
          clicked = true
        } else if (pressed === 'missing') {
          // No Send button anywhere: LinkedIn's Enter-to-send mode hides it. Enter is the send.
          clicked = true
          this.diag('No Send button in this composer — sending with the Enter key.')
          wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
          wc.sendInputEvent({ type: 'char', keyCode: '\r' })
          wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
        } else {
          // The button is there and we could not land a click on it. Enter is NOT a fallback for
          // that: when Enter-to-send is off it inserts a line break into the draft instead, which
          // is what turned every refused click into a corrupted, unsent message. Try again after
          // a beat, and if it never verifies, report it honestly rather than gamble.
          this.diag('The Send button exists but the click could not be verified — not pressing Enter, since that would edit the draft rather than send it.')
          await this.nap(900 + Math.random() * 700)
          continue
        }
        await this.nap(1600 + Math.random() * 1200)
        sent = await didSend()
      }

      if (!sent) {
        // Which way it failed decides what the user should do about it, so say which.
        const leftover = (await this.taggedComposerText(wc)).toLowerCase()
        const stillThere = leftover !== '__no_box__' && marker.length > 0 && leftover.includes(marker)
        // Close the overlay so its half-typed text can't be mistaken for the next prospect's box.
        await this.closeMessageOverlays(wc)
        return {
          ok: false,
          reason: stillThere
            ? 'Typed the message but it did not send — the text is still sitting in the compose box. Nothing was sent; re-queue to try again.'
            : // The uncertain case, and it is reported as uncertain on purpose. Recording a send we
              // cannot see would mean this person is never contacted again; claiming certainty we
              // do not have would be worse than asking someone to glance at the thread.
              'The compose box emptied but the message could not be found in the conversation, so this is NOT being recorded as sent. Check the thread on LinkedIn before re-queueing, in case it did go out.'
        }
      }
      // Sent — close the overlay so it doesn't linger over the next prospect's profile and
      // poison the next connection check.
      await this.closeMessageOverlays(wc)
      // Deliberately DO NOT assertNoChallenge() here: the message posted, so throwing would
      // discard a real success and risk a double-send on resume (non-negotiable #5).
      return { ok: true }
    })
  }

  /** The URL of the LinkedIn page inspection would look at (same selection as describeCurrentPage).
   * Logged before the read so a slow/stuck inspection still tells the user which page it's on. */
  async currentUrl(): Promise<string> {
    const pages = BrowserWindow.getAllWindows()
      .filter((w) => !w.isDestroyed())
      .map((w) => w.webContents)
      .filter((c) => /linkedin\.com/i.test(c.getURL()))
    const wc =
      pages.find((c) => /\/sales\//i.test(c.getURL())) ??
      pages.find((c) => !/\/feed\/?$/i.test(c.getURL())) ??
      pages[0] ??
      (await this.wc(false))
    return wc.getURL()
  }

  /**
   * Describe whatever page is currently open in the LinkedIn window — READ ONLY.
   *
   * This exists so Sales Navigator's markup can be learned without the tool navigating there.
   * Programmatic navigation of Sales Nav killed this account's session twice (it runs PerimeterX
   * bot detection), so the deal is: the USER navigates by hand, and the tool only looks at the
   * page already in front of them. It clicks nothing, changes nothing, and loads nothing.
   *
   * Deliberately generic — it reports the structures we need to identify people and their public
   * profile links on any LinkedIn surface.
   */
  async describeCurrentPage(): Promise<string> {
    // Clicking "Sales Nav" on LinkedIn opens a SEPARATE window, so the page the user is looking
    // at is often not the driver's own. Consider every open LinkedIn window and prefer a Sales
    // Navigator one; otherwise fall back to whichever LinkedIn page is open, then to ours.
    const linkedInPages = BrowserWindow.getAllWindows()
      .filter((w) => !w.isDestroyed())
      .map((w) => w.webContents)
      .filter((c) => /linkedin\.com/i.test(c.getURL()))
    const wc =
      linkedInPages.find((c) => /\/sales\//i.test(c.getURL())) ??
      linkedInPages.find((c) => !/\/feed\/?$/i.test(c.getURL())) ??
      linkedInPages[0] ??
      (await this.wc(false)) // do not force a window visible just to read it

    const windowList = linkedInPages.map((c) => c.getURL().slice(0, 90)).join('\n  - ')
    const header = `LINKEDIN WINDOWS OPEN: ${linkedInPages.length}\n  - ${windowList || '(none)'}\n\n`
    return (
      header +
      ((await wc.executeJavaScript(
      `
      (() => {
        const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
        const out = [];
        out.push('URL: ' + location.href);
        out.push('TITLE: ' + document.title);
        out.push('BODY CHARS: ' + (document.body.innerText || '').length);
        // Layout state. DOM queries work on a window with no layout, but innerText and element
        // rects do not — so a report full of links but with no text and no buttons means the
        // window was not rendering, NOT that the page is empty.
        out.push('VIEWPORT: ' + window.innerWidth + 'x' + window.innerHeight + '  visibility=' + document.visibilityState);
        if (window.innerWidth < 50 || window.innerHeight < 50 || (document.body.innerText || '').length < 100) {
          out.push('>>> WARNING: this window has little or no layout. Make the LinkedIn window VISIBLE');
          out.push('>>> (Show LinkedIn), scroll the page, then inspect again — otherwise text and');
          out.push('>>> buttons cannot be read even though the page is loaded.');
        }

        // The decisive question for importing a saved list: do rows expose the PUBLIC profile
        // URL (/in/<slug>), which is what every other part of this tool works from?
        const inLinks = [...document.querySelectorAll('a[href*="/in/"]')];
        out.push('');
        out.push('PUBLIC PROFILE LINKS (/in/): ' + inLinks.length);
        inLinks.slice(0, 8).forEach((a, i) => out.push('  [' + i + '] ' + (a.getAttribute('href') || '').slice(0, 110) + '  text="' + clean(a.textContent).slice(0, 40) + '"'));

        const leadLinks = [...document.querySelectorAll('a[href*="/sales/lead/"], a[href*="/sales/people/"]')];
        out.push('');
        out.push('SALES NAV LEAD LINKS: ' + leadLinks.length);
        leadLinks.slice(0, 8).forEach((a, i) => out.push('  [' + i + '] ' + (a.getAttribute('href') || '').slice(0, 110) + '  text="' + clean(a.textContent).slice(0, 40) + '"'));

        const listLinks = [...document.querySelectorAll('a[href*="/sales/lists/"]')];
        out.push('');
        out.push('SAVED LIST LINKS: ' + listLinks.length);
        listLinks.slice(0, 10).forEach((a, i) => out.push('  [' + i + '] ' + (a.getAttribute('href') || '').slice(0, 100) + '  text="' + clean(a.textContent).slice(0, 50) + '"'));

        // Row anatomy: for the first few lead rows, what identifiers does the row itself carry?
        out.push('');
        out.push('ROW ANATOMY (first 3 lead rows):');
        leadLinks.slice(0, 3).forEach((a, i) => {
          const row = a.closest('tr, li, [role=row], article') || a.parentElement;
          if (!row) { out.push('  [' + i + '] (no row container found)'); return; }
          const attrs = [...row.attributes].filter((at) => /^data-|^id$/.test(at.name)).map((at) => at.name + '="' + String(at.value).slice(0, 60) + '"');
          const rowIn = [...row.querySelectorAll('a[href*="/in/"]')].map((x) => x.getAttribute('href'));
          out.push('  [' + i + '] tag=' + row.tagName + ' attrs=[' + attrs.join(' ') + ']');
          out.push('       publicLinksInRow=' + (rowIn.length ? rowIn.join(' , ').slice(0, 160) : 'NONE'));
          out.push('       text="' + clean(row.textContent).slice(0, 150) + '"');
        });

        // Anything on the page carrying a public-identifier-looking attribute.
        const dataAttrs = new Set();
        for (const el of [...document.querySelectorAll('*')].slice(0, 4000)) {
          for (const at of el.attributes) {
            if (/^data-/.test(at.name) && /urn:li|profile|member|vanity/i.test(String(at.value))) {
              dataAttrs.add(at.name + '=' + String(at.value).slice(0, 70));
            }
          }
        }
        out.push('');
        out.push('IDENTIFIER-LIKE ATTRIBUTES: ' + dataAttrs.size);
        [...dataAttrs].slice(0, 10).forEach((d) => out.push('  ' + d));

        // On an activity page, report how posts are actually marked up — this is what the
        // like/comment code needs and it is the thing most likely to have been re-skinned.
        if (/recent-activity/.test(location.pathname)) {
          const urnEls = document.querySelectorAll('[data-urn], [data-id], [data-activity-urn]');
          out.push('');
          out.push('POST CONTAINERS (data-urn/data-id): ' + urnEls.length);
          let shown = 0;
          for (const el of urnEls) {
            const raw = el.getAttribute('data-urn') || el.getAttribute('data-id') || el.getAttribute('data-activity-urn') || '';
            if (!/urn:li:(activity|share|ugcPost)/.test(String(raw))) continue;
            const r = el.getBoundingClientRect();
            const btns = [...el.querySelectorAll('button')]
              .map((b) => clean(b.getAttribute('aria-label') || b.textContent).slice(0, 26))
              .filter(Boolean)
              .slice(0, 8);
            out.push('  urn=' + String(raw).slice(0, 60) + '  tag=' + el.tagName + '  size=' + Math.round(r.width) + 'x' + Math.round(r.height));
            out.push('    buttons=[' + btns.join(' | ') + ']');
            out.push('    text="' + clean(el.textContent).slice(0, 120) + '"');
            if (++shown >= 3) break;
          }
          if (shown === 0) {
            // Nothing with a URN — dump whatever repeating blocks DO exist so the real shape shows.
            const arts = document.querySelectorAll('main article, main [role=article], main li');
            out.push('  (no URN containers found) repeating blocks in main: ' + arts.length);
            let n = 0;
            for (const el of arts) {
              const t = clean(el.textContent);
              if (t.length < 60) continue;
              const attrs = [...el.attributes].map((a) => a.name).slice(0, 8).join(',');
              out.push('    tag=' + el.tagName + ' attrs=[' + attrs + '] text="' + t.slice(0, 100) + '"');
              if (++n >= 3) break;
            }
          }
        }

        const btns = [];
        for (const b of document.querySelectorAll('button, a[role=button]')) {
          const r = b.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) continue;
          const l = clean(b.getAttribute('aria-label') || b.textContent);
          if (l) btns.push(l.slice(0, 36));
          if (btns.length >= 25) break;
        }
        out.push('');
        out.push('VISIBLE BUTTONS: ' + btns.join(' | '));
        return out.join('\\n');
      })()
      `,
        true
      )) as string)
    )
  }

  /**
   * Return to a prospect's profile after the engagement step wandered off.
   *
   * Engagement legitimately navigates away: the activity feed via "Show all", and a post's own
   * /feed/update/ page to like or comment on it. Nothing brought the driver back, so the message
   * step then looked for the Message button on a POST page and gave up. Cheap and idempotent — it
   * does nothing when we are already on the right profile.
   */
  async returnToProfile(url: string): Promise<void> {
    const wc = await this.wc()
    if (this.isSameProfileUrl(wc.getURL(), url)) return
    this.diag('Back to their profile after reading their posts.')
    await this.goto(url, { scroll: false })
    await this.assertNoChallenge()
    await this.waitForProfile(wc)
    await this.nap(900 + Math.random() * 700)
    await this.scrollToTop(wc)
  }

  /**
   * Read the SENDER's own LinkedIn profile (`/in/me/`) so the campaign can auto-fill who is sending:
   * their name, headline, current role and company.
   *
   * Safe by construction: it is your own profile, the same page the tool already drifts to as a
   * noise action, and it is read-only — no Sales Navigator, no other member's page.
   */
  async readOwnProfile(): Promise<{ name: string; text: string }> {
    const wc = await this.wc()
    await this.goto(URLS.ownProfile, { scroll: false })
    await this.assertNoChallenge()
    if (!(await this.waitForProfile(wc))) return { name: '', text: '' }
    await this.nap(900 + Math.random() * 700)

    const name = (await wc.executeJavaScript(
      `(() => {
        const sels = ${JSON.stringify(SELECTORS.profileName)};
        const main = document.querySelector('main') || document.body;
        for (const sel of sels) {
          try {
            const el = main.querySelector(sel);
            const t = (el && (el.textContent || '')).replace(/\\s+/g, ' ').trim();
            // The heading carries the degree badge too ("Shreyansh Saha 1st") — cut it off.
            if (t) return t.replace(/\\s*[·•|]?\\s*\\d(?:st|nd|rd)\\+?\\b.*$/i, '').trim();
          } catch (e) {}
        }
        return '';
      })()`,
      true
    )) as string

    // Reuse the same reader the personalization path uses: headline, About, current role.
    const text = await this.readProfileHighlights()
    return { name: (name || '').trim(), text: (text || '').trim() }
  }

  /**
   * Harvest personalization from the profile we are ALREADY on.
   *
   * For a prospect who came with no context — a Sales Navigator list row, or a CSV with no
   * transcript — this is what makes the message about *them* rather than a template. It reads what
   * the profile itself says: the headline, the About section, and their current role. No extra
   * navigation: the CHECK phase has already loaded this page, so this is free.
   *
   * Returns '' when the page offers nothing worth using, which is a fine outcome — a thin message
   * grounded in the campaign goal beats an invented one.
   */
  async readProfileHighlights(): Promise<string> {
    // Prefer whichever LinkedIn window is actually showing a profile — during a campaign that is
    // the driver's own window, but for the manual "preview" it may be one the user opened.
    const profilePages = BrowserWindow.getAllWindows()
      .filter((w) => !w.isDestroyed())
      .map((w) => w.webContents)
      .filter((c) => /linkedin\.com\/in\//i.test(c.getURL()))
    const wc = profilePages[0] ?? (await this.wc(false))

    // Read by VISIBLE SECTION HEADINGS, not CSS classes.
    //
    // LinkedIn has moved profiles to server-driven UI (data-sdui-component=...profileCards...),
    // which renamed every class the old extractor keyed on — so it silently found nothing on a
    // page with 23k characters of content. Headings like "About" and "Experience" are what the
    // USER sees, so they survive re-skins in a way class names demonstrably do not.
    return (await wc.executeJavaScript(
      `
      (() => {
        const main = document.querySelector('main') || document.body;
        const raw = (main.innerText || '').replace(/\\r/g, '');
        // LinkedIn renders each label twice (once for screen readers); collapse repeats.
        const lines = [];
        for (const l of raw.split('\\n').map((x) => x.trim()).filter(Boolean)) {
          if (lines[lines.length - 1] !== l) lines.push(l);
        }

        const SECTIONS = ['About','Experience','Education','Skills','Recommendations','Featured','Activity',
          'Interests','Licenses & certifications','Licenses and certifications','Projects','Honors & awards',
          'Volunteering','Courses','Languages','Publications','Organizations','Causes','People also viewed',
          'Explore Premium','More profiles for you','Show all'];
        const isSection = (l) => SECTIONS.some((s) => l === s || l === s + ':');

        const sectionBody = (heading) => {
          const i = lines.findIndex((l) => l === heading);
          if (i === -1) return '';
          const body = [];
          for (let j = i + 1; j < lines.length; j++) {
            if (isSection(lines[j])) break;
            body.push(lines[j]);
            if (body.join(' ').length > 1200) break;
          }
          return body.join(' ').trim();
        };

        const parts = [];

        // Headline: the line under the name. Skip the name itself and the metadata furniture.
        const skip = /^(\\d|·|followers?$|connections?$|Contact info|Open to|Add profile|Enhance profile|Message|More|Follow|Connect|Save to PDF|Premium)/i;
        for (let i = 1; i < Math.min(lines.length, 10); i++) {
          const l = lines[i];
          if (skip.test(l) || l.length < 12 || l.length > 220) continue;
          parts.push('Headline: ' + l);
          break;
        }

        // LinkedIn collapses a long About behind "…more", and innerText only returns the visible
        // part — which both truncates the richest signal and feeds the literal string "… more"
        // to the drafter. The FULL text is still in the DOM, so prefer that.
        let about = '';
        const aboutHeading = [...main.querySelectorAll('h2, h3, span, div')].find(
          (el) => (el.textContent || '').trim() === 'About' && el.children.length === 0
        );
        const aboutCard = aboutHeading ? aboutHeading.closest('section, [data-sdui-component], div[class*="card"]') : null;
        if (aboutCard) {
          // The complete string usually sits on a span that is visually clipped.
          const candidates = [...aboutCard.querySelectorAll('span[aria-hidden="true"], span, p, div')]
            .map((el) => (el.textContent || '').replace(/\\s+/g, ' ').trim())
            .filter((t) => t.length > 60 && !/^About$/i.test(t));
          for (const t of candidates) if (t.length > about.length) about = t;
        }
        if (!about) about = sectionBody('About');
        // Drop the collapse affordance and any doubled screen-reader copy.
        about = about.replace(/\\s*(…|\\.\\.\\.)\\s*(see )?more\\s*$/i, '').trim();
        const aboutHalf = Math.floor(about.length / 2);
        if (about.length > 80 && about.slice(0, aboutHalf).trim() === about.slice(aboutHalf).trim()) {
          about = about.slice(0, aboutHalf).trim();
        }
        if (about.length > 40) parts.push('About: ' + about.slice(0, 1100));

        const exp = sectionBody('Experience');
        if (exp.length > 8) parts.push('Current role: ' + exp.slice(0, 350));

        // If nothing matched, hand back a diagnostic instead of an empty string, so a failure
        // shows what the page actually contains rather than just "nothing found".
        if (parts.length === 0) {
          return 'DIAG no sections matched. First lines seen: ' + lines.slice(0, 18).join(' | ').slice(0, 700);
        }
        return parts.join('\\n\\n').slice(0, 1600);
      })()
      `,
      true
    )) as string
  }


  /**
   * Open ONE profile and return everything readable on it, labelled by section.
   *
   * Deliberately broader than `readProfileHighlights`, which exists to feed a drafter and so takes
   * only the richest three blocks. A keyword sweep needs the opposite: "Salesforce" is at least as
   * likely to sit in Skills, a certification, or a five-year-old job title as it is in the About
   * section, and a sweep that only read the headline would confidently report "no match" for
   * someone who has done nothing but Salesforce for a decade.
   *
   * The "Heading: body" shape is not cosmetic — it is what lets the matcher say WHERE a term was
   * found, which is the difference between a list you can act on and a list of bare names.
   *
   * Never throws for an ordinary failure. A profile that will not load is reported as `ok: false`
   * so the sweep can mark that person unread and carry on; one bad page must not end the run.
   */
  async readProfileSections(url: string): Promise<{ ok: boolean; text: string; reason?: string }> {
    try {
      const wc = await this.wc()
      await this.goto(url, { scroll: false })
      await this.assertNoChallenge()
      if (!(await this.waitForProfile(wc))) {
        return { ok: false, text: '', reason: 'the profile page did not load' }
      }
      // A real read, and a functional one: LinkedIn lazy-loads Skills and Experience, so a profile
      // read without scrolling is missing exactly the sections a keyword is most often in.
      await this.nap(700 + Math.random() * 900)
      await this.humanScroll(520 + Math.random() * 400, 'down')
      await this.nap(900 + Math.random() * 1200)
      await this.humanScroll(560 + Math.random() * 460, 'down')
      await this.nap(800 + Math.random() * 1100)

      const text = (await wc.executeJavaScript(
        `
        (() => {
          const main = document.querySelector('main') || document.body;
          const raw = (main.innerText || '').replace(/\\r/g, '');
          // LinkedIn renders many labels twice (once for screen readers); collapse repeats so a
          // snippet doesn't read "Salesforce Salesforce".
          const lines = [];
          for (const l of raw.split('\\n').map((x) => x.trim()).filter(Boolean)) {
            if (lines[lines.length - 1] !== l) lines.push(l);
          }

          const SECTIONS = ['About','Experience','Education','Skills','Recommendations','Featured','Activity',
            'Interests','Licenses & certifications','Licenses and certifications','Projects','Honors & awards',
            'Volunteering','Courses','Languages','Publications','Organizations','Causes'];
          const STOP = SECTIONS.concat(['People also viewed','Explore Premium','More profiles for you',
            'Show all','Promoted','You might like']);
          const isStop = (l) => STOP.some((s) => l === s || l === s + ':');

          const sectionBody = (heading, cap) => {
            const i = lines.findIndex((l) => l === heading);
            if (i === -1) return '';
            const body = [];
            for (let j = i + 1; j < lines.length; j++) {
              if (isStop(lines[j])) break;
              body.push(lines[j]);
              if (body.join(' ').length > cap) break;
            }
            return body.join(' ').trim();
          };

          const parts = [];

          // Headline: the line under the name, skipping the metadata furniture.
          const skip = /^(\\d|·|followers?$|connections?$|Contact info|Open to|Add profile|Enhance profile|Message|More|Follow|Connect|Save to PDF|Premium)/i;
          for (let i = 1; i < Math.min(lines.length, 10); i++) {
            const l = lines[i];
            if (skip.test(l) || l.length < 6 || l.length > 260) continue;
            parts.push('Headline: ' + l);
            break;
          }

          // About, preferring the full DOM string over the visually clipped innerText.
          let about = '';
          const aboutHeading = [...main.querySelectorAll('h2, h3, span, div')].find(
            (el) => (el.textContent || '').trim() === 'About' && el.children.length === 0
          );
          const aboutCard = aboutHeading ? aboutHeading.closest('section, [data-sdui-component], div[class*="card"]') : null;
          if (aboutCard) {
            const candidates = [...aboutCard.querySelectorAll('span[aria-hidden="true"], span, p, div')]
              .map((el) => (el.textContent || '').replace(/\\s+/g, ' ').trim())
              .filter((t) => t.length > 60 && !/^About$/i.test(t));
            for (const t of candidates) if (t.length > about.length) about = t;
          }
          if (!about) about = sectionBody('About', 2000);
          about = about.replace(/\\s*(…|\\.\\.\\.)\\s*(see )?more\\s*$/i, '').trim();
          const half = Math.floor(about.length / 2);
          if (about.length > 80 && about.slice(0, half).trim() === about.slice(half).trim()) {
            about = about.slice(0, half).trim();
          }
          if (about.length > 20) parts.push('About: ' + about.slice(0, 2000));

          // The rest, each capped so one enormous section can't crowd out the others.
          for (const [heading, cap] of [['Experience', 2500], ['Skills', 1200], ['Education', 800],
            ['Licenses & certifications', 800], ['Licenses and certifications', 800], ['Projects', 800],
            ['Courses', 500], ['Publications', 500], ['Honors & awards', 500], ['Volunteering', 500],
            ['Organizations', 400], ['Languages', 300], ['Interests', 400]]) {
            const body = sectionBody(heading, cap);
            if (body.length > 2) parts.push(heading + ': ' + body.slice(0, cap));
          }

          return parts.join('\\n\\n');
        })()
        `,
        true
      )) as string

      const out = (text || '').trim()
      if (!out) return { ok: false, text: '', reason: 'nothing readable on the page' }
      return { ok: true, text: out }
    } catch (err) {
      // An aborted run and a dead session must reach the caller as themselves, so Stop stops and a
      // logged-out session is not quietly recorded as "no keywords found" on everyone left.
      if (err instanceof ChallengeDetected || err instanceof SessionLost) throw err
      return { ok: false, text: '', reason: err instanceof Error ? err.message : String(err) }
    }
  }

  /**
   * Read the people who have recently BECOME connections.
   *
   * This is how an accepted invite is detected. LinkedIn never tells us "X accepted" in any
   * readable place, and the Sent-invitations page only lists what is still PENDING — an accepted
   * invite simply vanishes from it. So we read the connections list (newest first) and
   * cross-reference it against the invites this tool actually sent.
   *
   * One page read, not one per prospect: checking each pending invite by visiting their profile
   * would be dozens of page loads and exactly the volume this tool exists to avoid.
   */
  async readRecentConnections(
    max = 500,
    opts: { onProgress?: (found: number) => void; signal?: AbortSignal; stopBeforeMs?: number } = {}
  ): Promise<Array<{ name: string; url: string; headline: string; connectedText: string; connectedAt: number | null }>> {
    // Run the whole read under the caller's signal so Stop interrupts the waits inside scrolling,
    // not merely the gap between passes.
    return this.withTaskSignal(opts.signal, async () => {
      const wc = await this.wc()
      await this.goto('https://www.linkedin.com/mynetwork/invite-connect/connections/', { scroll: false })
      await this.assertNoChallenge()
      await this.nap(1600 + Math.random() * 1400)

      type Row = { name: string; url: string; headline: string; connectedText: string; connectedAt: number | null }
      const out = new Map<string, Row>()
      const maxPasses = Math.min(250, Math.max(15, Math.ceil(max / 4)))
      let stagnant = 0
      let reachedOlder = false
      let diagnosed = false

      for (let pass = 0; pass < maxPasses && out.size < max && stagnant < 4 && !reachedOlder; pass++) {
        if (opts.signal?.aborted) {
          this.diag(`Stopped reading connections at ${out.size} — you pressed Stop.`)
          break
        }

        // Finding the CARD is the part that actually decides whether the date is found, so it is
        // done by evidence rather than by class name: walk up from the profile link until the
        // ancestor contains a "Connected …" line, stopping before it grows to include a second
        // person. `closest('li, [componentkey], …')` looked reasonable but returns the NEAREST
        // matching ancestor, which on this page can be a small wrapper around just the name — the
        // date lives outside it, so it was never seen.
        const batch = (await wc.executeJavaScript(
          `
          (() => {
            const rows = [];
            const seen = new Set();
            const linkCount = (el) => el.querySelectorAll('a[href*="/in/"]').length;
            const hasConnected = (el) => /connected\\s+(on|[0-9])/i.test(el.innerText || '');

            for (const a of document.querySelectorAll('a[href*="/in/"]')) {
              const href = (a.getAttribute('href') || '').split('?')[0];
              if (!/\\/in\\//.test(href)) continue;
              const url = href.startsWith('http') ? href : 'https://www.linkedin.com' + href;
              if (seen.has(url)) continue;

              // Climb until this person's card includes their "Connected on …" line. Stop if the
              // ancestor starts covering other people (more than a couple of profile links).
              let card = a.parentElement;
              let best = null;
              for (let hop = 0; hop < 8 && card; hop++) {
                if (linkCount(card) > 3) break;
                if (hasConnected(card)) { best = card; break; }
                best = card;
                card = card.parentElement;
              }
              if (!best) continue;

              // Split on NEWLINES FIRST, then tidy each line. Cleaning before splitting collapses
              // newlines into spaces and mashes name + headline + date into one line.
              const lines = [];
              for (const rawLine of (best.innerText || '').split('\\n')) {
                const l = rawLine.replace(/[\\t ]+/g, ' ').trim();
                if (!l) continue;
                if (lines[lines.length - 1] !== l) lines.push(l);
              }
              const junk = /^(message|connect|follow|view profile|remove connection|more|·|…)$/i;
              const useful = lines.filter((l) => !junk.test(l));
              if (useful.length === 0) continue;

              const name = useful[0];
              if (!name || name.length < 2 || name.length > 60) continue;
              const connectedLine = useful.find((l) => /^connected\\b/i.test(l)) || '';
              const headline = useful.slice(1).find((l) => !/^connected\\b/i.test(l) && l.length > 2) || '';

              seen.add(url);
              rows.push({
                name,
                url,
                headline: headline.slice(0, 200),
                connectedText: connectedLine.slice(0, 80),
                debugLines: rows.length < 2 ? useful.slice(0, 6) : undefined
              });
            }
            return rows;
          })()
          `,
          true
        )) as Array<{ name: string; url: string; headline: string; connectedText: string; debugLines?: string[] }>

        // Show, once per read, exactly what a card parsed into. If dates ever go missing again
        // this says why immediately instead of leaving it to guesswork.
        if (!diagnosed && batch.length > 0) {
          diagnosed = true
          const sample = batch.slice(0, 2).map((r) => `[${(r.debugLines ?? []).join(' / ')}] → date="${r.connectedText || 'NONE'}"`)
          this.diag(`Connections parsing sample: ${sample.join('  ||  ')}`)
        }

        const before = out.size
        for (const r of batch) {
          if (out.size >= max) break
          if (out.has(r.url)) continue
          const connectedAt = parseConnectedDate(r.connectedText)
          out.set(r.url, { name: r.name, url: r.url, headline: r.headline, connectedText: r.connectedText, connectedAt })
          // Newest-first: once we are past the requested window there is nothing older worth loading.
          if (opts.stopBeforeMs !== undefined && connectedAt !== null && connectedAt < opts.stopBeforeMs) {
            reachedOlder = true
          }
        }
        stagnant = out.size === before ? stagnant + 1 : 0
        if (out.size !== before) opts.onProgress?.(out.size)

        if (out.size >= max || reachedOlder) break
        try {
          await this.humanScroll(1200 + Math.random() * 800)
          await this.nap(700 + Math.random() * 600)
        } catch (err) {
          if (err instanceof Error && err.message === 'aborted') {
            this.diag(`Stopped reading connections at ${out.size} — you pressed Stop.`)
            break
          }
          throw err
        }
      }

      const list = [...out.values()].slice(0, max)
      const dated = list.filter((r) => r.connectedAt !== null).length
      this.diag(`Read ${list.length} connection(s); ${dated} had a readable "Connected on" date.`)
      return list
    })
  }

  /**
   * Read a Sales Navigator saved lead list — READ ONLY, from the page the user already has open.
   *
   * The tool never navigates Sales Navigator: doing so revoked this account's session twice (it
   * runs PerimeterX). The user opens their list by hand and this simply looks at it.
   *
   * The trick that makes this work: a list row exposes no public profile link, but it does carry
   * the member id (`urn:li:fs_salesProfile:(ACwAA…,NAME_SEARCH,xxxx)`), and LinkedIn accepts that
   * id directly as a public profile URL — `/in/ACwAA…` redirects to `/in/their-vanity-name`.
   * Verified against a real lead. So the whole roster can be built without opening anyone.
   */
  async readSalesNavList(): Promise<{
    listName: string
    reportedTotal: number | null
    leads: Array<{
      memberId: string
      name: string
      title: string
      company: string
      location: string
      degree: string
      relationship: string
      raw: string
    }>
  }> {
    const pages = BrowserWindow.getAllWindows()
      .filter((w) => !w.isDestroyed())
      .map((w) => w.webContents)
      .filter((c) => /linkedin\.com\/sales\//i.test(c.getURL()))
    const wc = pages.find((c) => /\/sales\/lists\//i.test(c.getURL())) ?? pages[0]
    if (!wc) {
      throw new Error(
        'No Sales Navigator list is open. Open the LinkedIn window, go to Sales Navigator and open your saved list, then try again.'
      )
    }

    return (await wc.executeJavaScript(
      `
      (() => {
        const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
        const seen = new Set();
        const leads = [];

        for (const row of document.querySelectorAll('tr[data-row-id], [data-row-id]')) {
          const rowId = row.getAttribute('data-row-id') || '';
          // Prefer the lead link's href — the attribute is sometimes truncated in the DOM.
          let memberId = '';
          const leadLink = row.querySelector('a[href*="/sales/lead/"]');
          if (leadLink) {
            const m = (leadLink.getAttribute('href') || '').match(/\\/sales\\/lead\\/([^,?/]+)/);
            if (m) memberId = m[1];
          }
          if (!memberId) {
            const m = rowId.match(/fs_salesProfile:\\(([^,)]+)/);
            if (m) memberId = m[1];
          }
          if (!memberId || seen.has(memberId)) continue;
          seen.add(memberId);

          const raw = clean(row.textContent).slice(0, 400);

          // Sales Navigator tags its own fields with data-anonymize (it powers their
          // blur-for-screenshots feature), which is far more reliable than guessing at column
          // positions — the title lives INSIDE the name cell, on a second line, so positional
          // parsing gets it wrong. Fall back to heuristics only if the markers are absent.
          const pick = (sel) => {
            const el = row.querySelector(sel);
            return el ? clean(el.textContent) : '';
          };

          let name = pick('[data-anonymize="person-name"]');
          if (!name) {
            // Fallback: the SHORTEST lead-link text (longer ones are accessibility strings like
            // "X was last active 6 days ago").
            for (const a of row.querySelectorAll('a[href*="/sales/lead/"]')) {
              const t = clean(a.textContent);
              if (!t) continue;
              if (!name || t.length < name.length) name = t;
            }
          }

          let title = pick('[data-anonymize="job-title"]') || pick('[data-anonymize="title"]');
          let company = pick('[data-anonymize="company-name"]');
          const location = pick('[data-anonymize="location"]');

          if (!title || !company) {
            // Heuristic fallback. Strip the name/degree furniture out of each cell and take what
            // is left, skipping the action and badge columns.
            const junk = /^(select|save|saved|remove|add note|list|badge|\\d+ list|no activity|tooltip|invitation|message|connect)/i;
            const cells = [...row.querySelectorAll('td')]
              .map((c) => clean(c.textContent))
              .map((t) => t.replace(name, '').replace(/(First|Second|Third)-degree connection/g, '').replace(/\\b[123](st|nd|rd)\\b/g, '').trim())
              .filter((t) => t.length > 1 && !junk.test(t) && !/^\\d+$/.test(t) && !/^\\d{1,2}\\/\\d{1,2}\\/\\d{2,4}$/.test(t));
            if (!title && cells[0]) title = cells[0].slice(0, 120);
            if (!company && cells[1]) company = cells[1].slice(0, 120);
          }

          // "Wolverine Worldwide(+1)" means they hold another role too — keep the primary name.
          company = company.replace(/\\s*\\(\\+\\d+\\)\\s*$/, '').trim();

          // Degree, straight from the row's own wording.
          let degree = '';
          if (/First-degree connection|·\\s*1st\\b/.test(raw)) degree = '1st';
          else if (/Second-degree connection|·\\s*2nd\\b/.test(raw)) degree = '2nd';
          else if (/Third-degree connection|·\\s*3rd\\b/.test(raw)) degree = '3rd';

          // Relationship history the list volunteers — e.g. "Invitation accepted", "No activity".
          let relationship = '';
          const relMatch = raw.match(/(Invitation accepted|Invitation sent|Pending invitation|Messaged|No activity|is reachable)/i);
          if (relMatch) relationship = relMatch[1];

          leads.push({ memberId, name, title, company, location, degree, relationship, raw });
        }

        // The list header reports the true size, so we can tell the user if lazy-loading means
        // they are only seeing part of it.
        let reportedTotal = null;
        const totalMatch = clean(document.body.innerText).match(/([\\d,]+)\\s+Total results/i);
        if (totalMatch) reportedTotal = Number(totalMatch[1].replace(/,/g, ''));

        let listName = '';
        const h = document.querySelector('h1, [class*="list-name"], [data-anonymize="list-name"]');
        if (h) listName = clean(h.textContent).slice(0, 80);
        if (!listName) listName = clean(document.title).replace(/\\s*\\|.*$/, '').slice(0, 80);

        return { listName, reportedTotal, leads };
      })()
      `,
      true
    )) as {
      listName: string
      reportedTotal: number | null
      leads: Array<{
        memberId: string
        name: string
        title: string
        company: string
        location: string
        degree: string
        relationship: string
        raw: string
      }>
    }
  }

  // --- engagement (likes & comments on a prospect's own posts) ------------------------
  //
  // These drive LinkedIn's activity page. Written defensively on purpose: LinkedIn changes this
  // markup often, so every step uses several selector strategies, verifies the outcome, and
  // reports what it actually saw instead of failing silently. An engagement failure is never
  // fatal — it is a skipped touchpoint, not a stopped campaign.

  async readRecentPosts(url: string, max: number): Promise<ProspectPost[]> {
    const wc = await this.wc()

    // Engagement runs right after the profile visit, so we're usually already here.
    if (!this.isSameProfileUrl(wc.getURL(), url)) {
      await this.goto(url, { scroll: false })
      await this.assertNoChallenge()
      if (!(await this.waitForProfile(wc))) return []
    }
    // The Activity section sits below the fold and loads lazily, so scroll it into view.
    await this.nap(700 + Math.random() * 600)
    await this.humanScroll(1300 + Math.random() * 700, 'down')
    await this.nap(900 + Math.random() * 700)

    // PREFERRED: open their full activity feed the way a person does — click "Show all" in the
    // Activity section — and read there. It shows far more than the profile's 2–6-item preview and
    // separates real posts from reshares. Navigating to /recent-activity/all/ DIRECTLY did not work
    // (the page came back a 15-char virtualised list), so we try a REAL trusted click and PROBE what
    // actually rendered. If it didn't lay out, we fall back to the profile preview and never do
    // worse than before. When it DOES work we stay on the feed, so like/comment act on it directly.
    try {
      const viaActivity = await this.readPostsViaActivityPage(wc, url, max)
      if (viaActivity.length > 0) {
        this.diag(`Found ${viaActivity.length} post(s) on their full activity feed (via "Show all").`)
        return viaActivity
      }
    } catch (err) {
      if (err instanceof ChallengeDetected || err instanceof SessionLost) throw err
      if (err instanceof Error && err.message === 'aborted') throw err
      this.diag(
        `Could not use the "Show all" activity feed (${err instanceof Error ? err.message : 'error'}) — reading the profile preview instead.`
      )
    }

    // FALLBACK: the profile's own Activity preview. Get back onto the profile if the attempt above
    // left us on the activity feed, then read what's there.
    if (!this.isSameProfileUrl(wc.getURL(), url)) {
      try {
        await this.goto(url, { scroll: false })
        await this.assertNoChallenge()
        if (!(await this.waitForProfile(wc))) return []
        await this.humanScroll(1300 + Math.random() * 700, 'down')
        await this.nap(800 + Math.random() * 600)
      } catch {
        return []
      }
    }
    const posts = (await wc.executeJavaScript(this.postReaderEval(max), true)) as Array<ProspectPost & { reactionAria: string }>
    this.diag(
      posts.length > 0
        ? `Found ${posts.length} post(s) in their profile Activity preview.`
        : 'No posts found in their Activity section (they may not post, or it had not loaded).'
    )
    return posts
  }

  /**
   * Open the Activity section's "Show all" link with a TRUSTED click (LinkedIn's router ignores a
   * synthetic one) and read posts from the full activity feed. Returns [] — so the caller falls
   * back to the profile preview — when there's no such link, the click didn't navigate, or the feed
   * didn't render enough to read. On success we deliberately stay on the feed: like/comment now act
   * on the current page, and the message step re-navigates on its own.
   */
  private async readPostsViaActivityPage(wc: Electron.WebContents, url: string, max: number): Promise<ProspectPost[]> {
    const clicked = await this.clickShowAllActivity(wc)
    if (!clicked) {
      this.diag('No "Show all" link in the Activity section — using the profile preview.')
      return []
    }
    await this.nap(1600 + Math.random() * 1200)
    if (!/recent-activity/i.test(wc.getURL())) {
      this.diag('The "Show all" click did not open the activity feed — using the profile preview.')
      return []
    }
    await this.assertNoChallenge()

    // The feed is VIRTUALISED — only a handful of cards are in the DOM at once (its innerText reads
    // as ~15 chars even when posts are visible), so a single read sees just what's on screen and
    // misses everything below. Read in steps: collect the rendered cards, scroll, collect again,
    // deduped by post id, until we have enough or the feed stops yielding anything new.
    const collected = new Map<string, ProspectPost & { reactionAria: string }>()
    let dry = 0
    for (let step = 0; step < 8 && collected.size < max && dry < 2; step++) {
      const batch = (await wc.executeJavaScript(this.postReaderEval(max), true)) as Array<ProspectPost & { reactionAria: string }>
      let added = 0
      for (const p of batch) {
        if (!collected.has(p.id)) {
          collected.set(p.id, p)
          added++
        }
      }
      dry = added === 0 ? dry + 1 : 0
      await this.humanScroll(1100 + Math.random() * 700, 'down')
      await this.nap(800 + Math.random() * 600)
    }
    const posts = Array.from(collected.values()).slice(0, max)
    this.diag(`Read ${posts.length} post(s) from their activity feed (scanned in steps; the feed is virtualised).`)
    return posts
  }

  /** Find and trusted-click the "Show all …" link in the Activity section (prefers the posts link
   * over the comments/reactions ones). Returns false if none is on screen. */
  private async clickShowAllActivity(wc: Electron.WebContents): Promise<boolean> {
    const point = (await wc.executeJavaScript(
      `(() => {
        const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        let best = null;
        for (const a of document.querySelectorAll('a[href]')) {
          const href = a.getAttribute('href') || '';
          if (!/recent-activity/i.test(href)) continue;
          const t = norm(a.textContent);
          if (!/show all/.test(t)) continue;
          const r = a.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) continue;
          if (/post/.test(t)) { best = a; break; }   // prefer "Show all N posts" over comments/reactions
          if (!best) best = a;
        }
        if (!best) return null;
        best.scrollIntoView({ block: 'center' });
        const r = best.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`,
      true
    )) as { x: number; y: number } | null
    if (!point) return false
    await this.nap(400 + Math.random() * 500)
    await this.humanClick(wc, point)
    return true
  }

  /**
   * The post-card reader, shared by the profile preview and the full activity feed. Anchors on the
   * reaction control (its aria-label is "Reaction button state: …", never "Like"), climbs to the
   * card, reads the FULL post text (textContent, not innerText), flags non-original activity from
   * its actor-context line, and returns up to `max` posts.
   */
  private postReaderEval(max: number): string {
    return `
      (() => {
        const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
        // THE reliable anchor: every post card carries a reaction control, and its aria-label is
        // "Reaction button state: no reaction" (or "... : like" once reacted). It is NOT called
        // "Like" anywhere in this markup, which is why matching on "like" found nothing.
        const isReaction = (a) => /reaction button state/i.test(a) || a === 'like' || a === 'react like';
        const out = [];
        const seen = new Set();

        for (const b of document.querySelectorAll('button[aria-label]')) {
          const aria = (b.getAttribute('aria-label') || '').trim();
          if (!isReaction(aria)) continue;

          // Climb to the post card: the smallest ancestor holding real text as well as this button.
          let card = b.parentElement;
          for (let hop = 0; hop < 8 && card; hop++) {
            const t = clean(card.textContent);
            if (t.length > 120) break;
            card = card.parentElement;
          }
          if (!card) continue;

          // textContent, NOT innerText: it returns the FULL post even where LinkedIn visually
          // collapses it behind "…more".
          let text = clean(card.textContent);
          const half = Math.floor(text.length / 2);
          if (text.length > 80 && text.slice(0, half).trim() === text.slice(half).trim()) text = text.slice(0, half).trim();
          if (text.length < 40) continue;

          const key = text.slice(0, 120);
          if (seen.has(key)) continue;
          seen.add(key);

          // Non-original activity begins with an actor-context line: "<Name> reposted this",
          // "<Name> commented on this", "<Name> likes/loves/celebrates/supports/finds this". We
          // engage ONLY the person's own posts, so any of these markers near the start disqualifies
          // the card. The lead is kept verbatim so the skip reason can quote the real wording (and
          // so the log reveals exactly how this account's DOM phrases it, if we need to tune this).
          // Match anywhere in the lead, NOT anchored at ^: the text starts with the person's NAME,
          // and LinkedIn's word is "reposted", not "reshared" — the old anchored /reshared/ never fired.
          const lead = text.slice(0, 120);
          const repost =
            /\\breposted\\b/i.test(lead) ||
            /\\breshared\\b/i.test(lead) ||
            /\\bcommented on this\\b/i.test(lead) ||
            /\\b(likes|loves|celebrates|supports|finds|reacted to|is celebrating) this\\b/i.test(lead);
          const ageMatch = text.match(/\\b(\\d+\\s*(?:mo|min|[smhdwy]))\\b/);
          const alreadyLiked = !/no reaction/i.test(aria);

          // Permalink to the post's OWN page, so we can act on it (and link to it in review) there —
          // far more reliable than finding it again in a virtualised feed. Prefer a real /feed/update/
          // link; otherwise derive the canonical URL from the activity URN, which LinkedIn stamps on
          // the card (data-urn / data-id / a "ReactionFacepileCollection-urn:li:activity:…" testid).
          let permalink = '';
          const link = card.querySelector('a[href*="/feed/update/"], a[href*="/posts/"]');
          if (link) {
            const h = link.getAttribute('href') || '';
            permalink = (h.startsWith('http') ? h : 'https://www.linkedin.com' + h).split('?')[0];
          }
          if (!/urn:li:activity:/.test(permalink)) {
            const host = card.querySelector('[data-urn*="urn:li:activity"], [data-id*="urn:li:activity"], [data-testid*="urn:li:activity"]');
            const hay = host ? (host.getAttribute('data-urn') || host.getAttribute('data-id') || host.getAttribute('data-testid') || '') : card.outerHTML;
            const m = String(hay).match(/urn:li:activity:\\d+/);
            if (m) permalink = 'https://www.linkedin.com/feed/update/' + m[0] + '/';
          }

          out.push({
            id: 'post:' + key.replace(/[^a-z0-9]/gi, '').slice(0, 60).toLowerCase(),
            text: text.slice(0, 1500),
            age: ageMatch ? ageMatch[1] : '',
            repost,
            actorContext: lead,
            alreadyLiked,
            url: permalink,
            reactionAria: aria
          });
          if (out.length >= ${Math.max(1, Math.min(20, max))}) break;
        }
        return out;
      })()
    `
  }

  /**
   * Find the reaction ("Like") control for a post identified by its text key.
   *
   * Anchored on the real aria-label — "Reaction button state: no reaction" — which is what this
   * markup actually uses. Matching on the word "like" found nothing, which is why liking silently
   * never happened.
   */
  private postReactionFinder(postId: string): string {
    return `(() => {
      const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
      const key = ${JSON.stringify(postId.replace(/^post:/, ''))};
      const isReaction = (a) => /reaction button state/i.test(a) || a === 'like' || a === 'react like';
      for (const b of document.querySelectorAll('button[aria-label]')) {
        const aria = (b.getAttribute('aria-label') || '').trim();
        if (!isReaction(aria)) continue;
        let card = b.parentElement;
        for (let hop = 0; hop < 8 && card; hop++) {
          if (clean(card.textContent).length > 120) break;
          card = card.parentElement;
        }
        if (!card) continue;
        const k = clean(card.textContent).slice(0, 120).replace(/[^a-z0-9]/gi, '').slice(0, 60).toLowerCase();
        if (k === key) return b;
      }
      return null;
    })()`
  }

  /** Is this post present on the CURRENT page (its reaction control is findable)? Lets like/comment
   * act wherever the post was read — the full activity page or the profile preview — instead of
   * assuming it's on the profile and navigating away from where we actually found it. */
  private async postIsOnCurrentPage(wc: Electron.WebContents, postId: string): Promise<boolean> {
    return (await wc.executeJavaScript(`(() => !!(${this.postReactionFinder(postId)}))()`, true)) as boolean
  }

  /** The MAIN post's reaction control on a single-post permalink page: the first "Reaction button
   * state" control in the document (the post sits above its comments). Used once we've navigated to
   * the post's own page, where there's a single post and no text key is needed to disambiguate. */
  private firstPostReactionFinder(): string {
    // Matches the like control in BOTH states and across layouts: "Reaction button state: …" (feed)
    // and "React Like" / "React Unlike" (post page — what the live inspection showed).
    return `(() => {
      const isReaction = (a) => /reaction button state/i.test(a) || /^(react\\s+)?(un)?like$/i.test(a);
      for (const b of document.querySelectorAll('button[aria-label]')) {
        const aria = (b.getAttribute('aria-label') || '').trim();
        if (!isReaction(aria)) continue;
        const r = b.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        return b;
      }
      return null;
    })()`
  }

  /** The MAIN post's comment control on a single-post permalink page (first "Comment" button). */
  private firstCommentFinder(): string {
    return `(() => {
      const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
      for (const b of document.querySelectorAll('button[aria-label], button')) {
        const aria = clean(b.getAttribute('aria-label')).toLowerCase();
        const label = clean(b.textContent).toLowerCase();
        if (!/^comment/.test(aria) && label !== 'comment') continue;
        const r = b.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        return b;
      }
      return null;
    })()`
  }

  /** Is the reaction control found by `finderStr` already in a reacted state? */
  private async reactionIsLiked(wc: Electron.WebContents, finderStr: string): Promise<boolean> {
    return (await wc.executeJavaScript(
      `(() => {
        const el = ${finderStr};
        if (!el) return false;
        const a = (el.getAttribute('aria-label') || '').toLowerCase();
        if (el.getAttribute('aria-pressed') === 'true') return true;
        // "React Unlike" / "unreact" / "remove your reaction" = already reacted. "React Like" = not.
        if (/\\breact unlike\\b|\\bunreact\\b|remove your reaction|undo/.test(a)) return true;
        if (/^(react\\s+)?like$/.test(a)) return false;
        return /reaction button state/.test(a) && !/no reaction/.test(a);
      })()`,
      true
    )) as boolean
  }

  /** Navigate to a post's OWN permalink page and confirm it rendered (a reaction control is present).
   * Returns false when the permalink is missing/invalid or the page didn't render — the caller then
   * falls back to acting on whatever page it's already on. This is what makes engagement reliable:
   * the activity feed is virtualised and a post read there often can't be re-found, but its own page
   * always carries working Reaction and Comment controls. */
  private async gotoPostPermalink(wc: Electron.WebContents, permalink: string | undefined): Promise<boolean> {
    const link = (permalink || '').trim()
    if (!/\/feed\/update\/urn:li:activity:\d+/.test(link) && !/\/posts\//.test(link)) {
      this.diag(`No usable post link was captured (${link || 'empty'}) — will act on the current page instead.`)
      return false
    }
    await this.goto(link, { scroll: false })
    await this.assertNoChallenge()
    // Wait for the single post to hydrate. The SPA can take several seconds, and WHICH control lays
    // out first varies — so accept any of: a reaction control, a comment control, or the post's URN
    // marker with a real body. Crucially we return true for a VALID permalink even if it's slow: we
    // are on the post's own page, which is the right place to act — bouncing to the profile (which
    // has no comment box) is strictly worse. The caller waits for its specific control from here.
    for (let i = 0; i < 15; i++) {
      const ready = (await wc.executeJavaScript(
        `(() => {
          const vis = (b) => { const r = b.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
          let reaction = false, comment = false;
          for (const b of document.querySelectorAll('button[aria-label]')) {
            const a = (b.getAttribute('aria-label') || '').trim().toLowerCase();
            if ((/reaction button state/.test(a) || a === 'like' || a === 'react like') && vis(b)) reaction = true;
            if (/^comment/.test(a) && vis(b)) comment = true;
          }
          const urn = !!document.querySelector('[data-testid*="urn:li:activity"], [data-urn*="urn:li:activity"]');
          const body = (document.body.innerText || '').length;
          return reaction || comment || (urn && body > 800);
        })()`,
        true
      )) as boolean
      if (ready) return true
      await this.nap(800 + Math.random() * 500)
    }
    this.diag(`Opened ${link}; its controls were slow to render, but staying on the post's own page to act.`)
    return true
  }

  async likePost(url: string, postId: string, permalink?: string): Promise<SendResult> {
    const wc = await this.wc()

    // BEST: act on the post's OWN page, where the reaction control is unambiguous and reliably there.
    const onPermalink = await this.gotoPostPermalink(wc, permalink)
    const finder = onPermalink ? this.firstPostReactionFinder() : this.postReactionFinder(postId)

    // FALLBACK (no usable permalink): act where the post is; load the profile only if it isn't here.
    if (!onPermalink && !(await this.postIsOnCurrentPage(wc, postId))) {
      await this.goto(url, { scroll: false })
      await this.assertNoChallenge()
      await this.nap(900 + Math.random() * 700)
      await this.humanScroll(1300 + Math.random() * 700, 'down')
      await this.nap(800 + Math.random() * 600)
    }

    if (await this.reactionIsLiked(wc, finder)) {
      return { ok: false, reason: 'Already reacted to that post.' }
    }

    // The control can still be settling right after the page reports ready — retry a few times.
    let point = await this.scrolledCenter(wc, finder)
    for (let i = 0; i < 6 && !point; i++) {
      await this.nap(700 + Math.random() * 500)
      point = await this.scrolledCenter(wc, finder)
    }
    if (!point) {
      this.diag('Could not find the reaction button for that post — skipping the like.')
      return { ok: false, reason: 'Could not find the reaction button on that post.' }
    }
    await this.nap(1500 + Math.random() * 2500) // read it for a beat before reacting
    await this.humanClick(wc, point)
    await this.nap(900 + Math.random() * 900)

    // VERIFY: only a control that actually flipped out of "no reaction" counts as a like.
    if (!(await this.reactionIsLiked(wc, finder))) {
      await this.nap(900 + Math.random() * 700)
      if (!(await this.reactionIsLiked(wc, finder))) {
        this.diag('Clicked the reaction button but it never showed as reacted — not counting it.')
        return { ok: false, reason: 'Clicked Like but it did not register.' }
      }
    }
    return { ok: true }
  }

  async commentOnPost(url: string, postId: string, text: string, permalink?: string): Promise<SendResult> {
    const wc = await this.wc()

    // BEST: comment on the post's OWN page, where the comment control is reliably present (the
    // profile Activity section does not always expose one, which is why commenting used to fail).
    const onPermalink = await this.gotoPostPermalink(wc, permalink)
    if (!onPermalink && !(await this.postIsOnCurrentPage(wc, postId))) {
      await this.goto(url, { scroll: false })
      await this.assertNoChallenge()
      await this.nap(900 + Math.random() * 700)
      await this.humanScroll(1300 + Math.random() * 700, 'down')
      await this.nap(800 + Math.random() * 600)
    }

    // On the post's own page there's a single post → the first comment control. Otherwise anchor the
    // comment control to THIS post's card the same way the reaction control is.
    const key = postId.replace(/^post:/, '')
    const commentFinder = onPermalink
      ? this.firstCommentFinder()
      : `(() => {
      const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
      const key = ${JSON.stringify(key)};
      const cardKey = (el) => clean(el.textContent).slice(0, 120).replace(/[^a-z0-9]/gi, '').slice(0, 60).toLowerCase();
      for (const b of document.querySelectorAll('button[aria-label], button')) {
        const aria = clean(b.getAttribute('aria-label')).toLowerCase();
        const label = clean(b.textContent).toLowerCase();
        if (!/^comment/.test(aria) && label !== 'comment') continue;
        let card = b.parentElement;
        for (let hop = 0; hop < 8 && card; hop++) {
          if (clean(card.textContent).length > 120) break;
          card = card.parentElement;
        }
        if (card && cardKey(card) === key) return b;
      }
      return null;
    })()`

    this.diag(
      onPermalink
        ? "Opened the post's own page to comment on it."
        : 'Commenting from the current page (no usable post link was captured for this one).'
    )

    // The comment composer — a contenteditable box. On a post's OWN page it's usually already
    // present, so look for it directly first; only if it's absent do we click the post's "Comment"
    // control to reveal it. (Guessing at a control on a page that posts PUBLICLY is the wrong risk,
    // so if neither the box nor the control is found, we fail closed and leave the comment queued.)
    const boxFinder = `(() => {
      for (const sel of ['.ql-editor[contenteditable="true"]', 'div[contenteditable="true"]', '[role=textbox][contenteditable="true"]']) {
        for (const el of document.querySelectorAll(sel)) {
          const r = el.getBoundingClientRect();
          if (r.width > 2 && r.height > 2) return el;
        }
      }
      return null;
    })()`

    let box = await this.scrolledCenter(wc, boxFinder)
    if (!box) {
      const commentBtn = await this.scrolledCenter(wc, commentFinder)
      if (!commentBtn) {
        this.diag('Could not find a comment control or box for that post — nothing was posted, the comment stays in the review queue.')
        return { ok: false, reason: 'Could not find a comment box for that post, so nothing was posted.' }
      }
      await this.nap(1800 + Math.random() * 2200) // read the post before writing
      await this.humanClick(wc, commentBtn)
      await this.nap(1200 + Math.random() * 1000)
      box = await this.scrolledCenter(wc, boxFinder)
      for (let i = 0; i < 6 && !box; i++) {
        await this.nap(500 + Math.random() * 400)
        box = await this.scrolledCenter(wc, boxFinder)
      }
    }
    if (!box) {
      this.diag('The comment box never opened — nothing was posted.')
      return { ok: false, reason: 'The comment box did not open, so nothing was posted.' }
    }

    await this.humanClick(wc, box)
    await this.humanType(wc, text)
    await this.nap(900 + Math.random() * 1200)

    // The submit control. CRITICAL: on the post page the SUBMIT button is literally labelled
    // "Comment" (the blue one under the box) — and so is the post's action-bar button that merely
    // OPENS the composer. They're both "Comment", so picking the first one in the DOM clicks the
    // action-bar one and nothing posts. So we anchor to the composer we typed into: take the matching
    // button that sits BELOW the editor (the action-bar one is above it), preferring the primary/blue
    // one, nearest the box. (A mis-click still can't be mistaken for success — that requires the
    // comment to actually appear, checked below.)
    const submitFinder = `(() => {
      const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
      let boxRect = null;
      for (const el of document.querySelectorAll('.ql-editor[contenteditable="true"], div[contenteditable="true"][role="textbox"]')) {
        const r = el.getBoundingClientRect();
        if (r.width > 2 && r.height > 2) { boxRect = r; break; }
      }
      const isSubmit = (b) => {
        if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
        const a = clean(b.getAttribute('aria-label'));
        const t = clean(b.textContent);
        return a === 'submit comment' || /^post comment/.test(a) || /^(post|comment|reply|submit)$/.test(t);
      };
      const cands = [];
      for (const b of document.querySelectorAll('button')) {
        if (!isSubmit(b)) continue;
        const r = b.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        const primary = /artdeco-button--primary|--primary\\b|\\bprimary\\b/.test(String(b.className || ''));
        cands.push({ b, r, primary });
      }
      if (!cands.length) return null;
      cands.sort((x, y) => {
        // 1) below the editor beats above it (the action-bar "Comment" sits above the composer).
        const bx = boxRect ? (x.r.top >= boxRect.top - 4 ? 0 : 1) : 0;
        const by = boxRect ? (y.r.top >= boxRect.top - 4 ? 0 : 1) : 0;
        if (bx !== by) return bx - by;
        // 2) the primary/blue button beats a plain one.
        if (x.primary !== y.primary) return x.primary ? -1 : 1;
        // 3) nearest to just below the box.
        if (!boxRect) return 0;
        return Math.abs(x.r.top - boxRect.bottom) - Math.abs(y.r.top - boxRect.bottom);
      });
      return cands[0].b;
    })()`

    let posted = false
    for (let attempt = 0; attempt < 4 && !posted; attempt++) {
      const submit = await this.scrolledCenter(wc, submitFinder)
      if (submit) await this.humanClick(wc, submit)
      await this.nap(1800 + Math.random() * 1200)
      // TRUE verification: the comment must actually SHOW in the post's comments. An emptied compose
      // box is NOT proof (it empties on lost focus / re-render / the wrong box too — which is exactly
      // how a "posted" comment could be nowhere to be found). We only claim success if our text is
      // now rendered outside any editor.
      posted = await this.commentDidPost(wc, text)
    }

    if (!posted) {
      this.diag('Typed the comment but it is NOT showing in the post’s comments — treating as NOT posted (nothing claimed as sent).')
      return {
        ok: false,
        reason:
          'Typed the comment but could not confirm it actually posted (it is not visible in the post’s comments), so it is left unsent — nothing was posted.'
      }
    }
    return { ok: true }
  }

  /** Did our comment ACTUALLY post? True only if its text is now rendered on the page OUTSIDE any
   * editable box (i.e., as a real, submitted comment) — not merely that the compose box emptied. */
  private async commentDidPost(wc: Electron.WebContents, text: string): Promise<boolean> {
    const needle = text.replace(/\s+/g, ' ').trim().slice(0, 45)
    if (needle.length < 8) return false // too short to verify reliably
    return (await wc.executeJavaScript(
      `(() => {
        const needle = ${JSON.stringify(needle.toLowerCase())};
        const editors = new Set(document.querySelectorAll('[contenteditable="true"], .ql-editor'));
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const t = (node.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          if (t.length < needle.length || !t.includes(needle)) continue;
          let inEditor = false, p = node.parentElement;
          while (p) { if (editors.has(p)) { inEditor = true; break; } p = p.parentElement; }
          if (!inEditor) return true; // our text is rendered as a posted comment
        }
        return false;
      })()`,
      true
    )) as boolean
  }

  // --- noise ------------------------------------------------------------------------

  /**
   * The aimless browsing a real person does between purposeful actions. God rule 4 asks
   * for exactly this — "going to the homepage in between". A session that is nothing but
   * profile → connect → profile → connect is a machine, and reads like one.
   */
  async doNoiseAction(): Promise<void> {
    const action = pickNoiseAction()

    switch (action) {
      case 'feed-scroll':
        await this.goto(URLS.feed, { scroll: false })
        await this.humanScroll(2000 + Math.random() * 3000) // a proper doomscroll
        break
      case 'notifications':
        await this.goto(URLS.notifications)
        break
      case 'my-network':
        await this.goto(URLS.myNetwork)
        break
      case 'own-profile':
        await this.goto(URLS.ownProfile)
        break
    }
    await this.nap(dwellMs())
  }

  // --- withdrawing stale pending invites ------------------------------------------

  /**
   * Read the Sent-invitations manager, find pending invites older than the threshold,
   * and (if commit) withdraw them. Withdrawing keeps a large pending-invite backlog from
   * building up, which is itself a LinkedIn restriction trigger.
   *
   * Fragile by nature (it scrapes and clicks LinkedIn's UI), so it degrades gracefully:
   * anything it can't read or click, it skips rather than guessing.
   */
  async withdrawStalePendingInvites(opts: WithdrawOptions): Promise<WithdrawnInvite[]> {
    const { olderThanDays, max, commit, signal, onProgress } = opts
    await this.goto(URLS.sentInvites, { scroll: false })
    await this.assertNoChallenge()
    await this.nap(1500 + Math.random() * 1500)

    const wc = await this.wc()
    const isStale = (timeText: string): boolean => {
      const d = parseAgeDays(timeText)
      return d !== null && d >= olderThanDays
    }

    // Diagnostic so a "0 found" result is debuggable — reports how many withdraw buttons
    // and what "sent X ago" texts the page actually has.
    onProgress?.(await this.diagnoseSentPage(wc))

    // Dry-run preview: scroll through the whole list collecting stale invites (deduped by
    // name), withdrawing nothing. The old invites sit at the BOTTOM of the Sent list
    // (it's newest-first), so we have to scroll down to reach them.
    if (!commit) {
      const found = new Map<string, { timeText: string; ageDays: number }>()
      let stagnant = 0
      for (let i = 0; i < 40 && found.size < max; i++) {
        if (signal?.aborted) break
        const cards = await this.readSentInviteCards(wc)
        for (const c of cards) {
          const age = parseAgeDays(c.timeText)
          if (age !== null && age >= olderThanDays && !found.has(c.name)) {
            found.set(c.name, { timeText: c.timeText, ageDays: age })
          }
        }
        onProgress?.(`Scanning your sent invitations… ${found.size} older than ${olderThanDays} days so far.`)
        // Scroll, and press "Load more" when scrolling alone no longer loads anything.
        const grew = await this.loadMoreSentInvites(wc, cards.length)
        // Two passes in a row with nothing new — no button, no growth — is the real end.
        if (!grew) {
          if (++stagnant >= 2) break
        } else {
          stagnant = 0
        }
      }
      return [...found.entries()].slice(0, max).map(([name, v]) => ({
        name,
        sentAgo: v.timeText,
        ageDays: v.ageDays,
        withdrawnAt: Date.now(),
        simulated: true
      }))
    }

    // Live: withdraw one at a time, scrolling down to find the old ones, with haphazard
    // human pacing. Each withdrawal removes its card, so we re-read and take the next.
    const withdrawn: WithdrawnInvite[] = []
    const handled = new Set<string>() // withdraw-control aria-labels we've done or skipped
    const pick = (cards: Array<{ name: string; timeText: string; aria: string }>) =>
      cards.find((c) => !handled.has(c.aria) && isStale(c.timeText))

    while (withdrawn.length < max) {
      if (signal?.aborted) break
      await this.assertNoChallenge()

      let cards = await this.readSentInviteCards(wc)
      let target = pick(cards)

      // Nothing stale in view — load older invitations (they're at the bottom). Scrolling used to be
      // enough; LinkedIn now puts a "Load more" button there, which the helper presses.
      let tries = 0
      while (!target && tries < 12) {
        if (signal?.aborted) break
        const before = cards.length
        await this.loadMoreSentInvites(wc, before)
        cards = await this.readSentInviteCards(wc)
        target = pick(cards)
        // Two "no new cards loaded" strikes → we're at the bottom; give up scanning.
        tries += !target && cards.length <= before ? 2 : 1
      }
      if (!target) break

      handled.add(target.aria)
      const ok = await this.withdrawByAria(wc, target.aria)
      if (ok) {
        const age = parseAgeDays(target.timeText) ?? olderThanDays
        withdrawn.push({ name: target.name, sentAgo: target.timeText, ageDays: age, withdrawnAt: Date.now(), simulated: false })
        // Meter it the moment it happens, so a long pass draws down the real budget instead of
        // running unbounded and reporting the total afterwards.
        opts.onWithdrawn?.()
        onProgress?.(`Withdrew the invite to ${target.name} (${target.timeText}) — ${withdrawn.length} so far.`)
      } else {
        onProgress?.(`Skipped ${target.name} — couldn't click withdraw (will retry others).`)
      }
      await this.withdrawalPacing(wc)
    }
    return withdrawn
  }

  /** JS expression resolving the Sent page's list-level "Load more" button, or null. */
  private loadMoreFinder(): string {
    return loadMoreFinderScript()
  }

  /**
   * Reveal the next batch of sent invitations. Returns true when more cards are now loaded.
   *
   * LinkedIn replaced the Sent page's infinite scroll with a "Load more" button. Scrolling alone now
   * reaches that button and stops, and the routine used to read "no new cards" as "end of list" —
   * so it quit after the first page, which is the page of NEWEST invitations, the opposite of the
   * stale ones it exists to withdraw.
   *
   * So: scroll first (it brings the button into view, and still works on an account that has not
   * had the change), and if that loads nothing, press Load more through the verified click and wait
   * for the new cards to render. No button and no growth is the real end of the list.
   */
  private async loadMoreSentInvites(wc: Electron.WebContents, cardsBefore: number): Promise<boolean> {
    await this.humanScroll(1100 + Math.random() * 900)
    await this.nap(700 + Math.random() * 900)
    if ((await this.readSentInviteCards(wc)).length > cardsBefore) return true // infinite scroll still works here

    // Ask whether the button exists BEFORE trying to click it. At the end of the list there is
    // none, and that is normal — it must not be logged as a failed click every time.
    const finder = this.loadMoreFinder()
    const exists = (await wc.executeJavaScript(`!!(${finder})`, true)) as boolean
    if (!exists) return false

    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await this.clickVerified(wc, finder, 'the "Load more" button')
      if (result === 'clicked') {
        // Wait (bounded) for the next page of cards to render.
        for (let i = 0; i < 10; i++) {
          await this.nap(450 + Math.random() * 350)
          const now = (await this.readSentInviteCards(wc)).length
          if (now > cardsBefore) {
            this.diag(`Pressed "Load more" — ${now - cardsBefore} more invitation(s) loaded (${now} on the page).`)
            return true
          }
        }
        this.diag('Pressed "Load more" but no new invitations appeared.')
        return false
      }
      if (result === 'missing') return false
      // Refused: something was in the way. Nudge the page and try once more.
      await this.humanScroll(300 + Math.random() * 300)
      await this.nap(500 + Math.random() * 500)
    }
    return false
  }

  /**
   * The gap between withdrawals — kept short (roughly half a second to a second), with a
   * touch of jitter so it isn't a fixed metronome. Withdrawing is low-risk cleanup, so it
   * doesn't need the long human-pacing pauses the sending flow uses.
   */
  private async withdrawalPacing(wc: Electron.WebContents): Promise<void> {
    void wc
    await this.nap(500 + Math.random() * 500) // 0.5–1.0s between withdrawals
  }

  /**
   * Read the loaded sent-invitation cards. The Withdraw control is an <a> (anchor) whose
   * aria-label is "Withdraw invitation sent to <Name>" — that gives us the name for free
   * and is a stable anchor. We walk up from it to find the "Sent X ago" text.
   */
  private async readSentInviteCards(
    wc: Electron.WebContents
  ): Promise<Array<{ name: string; timeText: string; aria: string }>> {
    const script = `
      (() => {
        const controls = Array.from(document.querySelectorAll('a, button, [role=button]')).filter((el) => {
          const t = ((el.getAttribute('aria-label') || '') + ' ' + (el.textContent || '')).toLowerCase();
          return t.includes('withdraw');
        });
        const rel = /(?:sent\\s+)?(?:\\d+|a|an)\\s*(?:second|minute|hour|day|week|month|year)s?\\s+ago/i;
        const out = [];
        const seenAria = new Set();
        for (const el of controls) {
          const aria = el.getAttribute('aria-label') || '';
          if (!aria || seenAria.has(aria)) continue;
          seenAria.add(aria);
          let name = '';
          const mn = aria.match(/withdraw invitation sent to (.+)$/i);
          if (mn) name = mn[1].trim();
          // Walk up to the card and read the "Sent X ago" text.
          let card = el;
          let timeText = '';
          for (let i = 0; i < 12 && card; i++) {
            const m = (card.textContent || '').match(rel);
            if (m) { timeText = m[0].trim(); break; }
            card = card.parentElement;
          }
          if (!name && card) { const link = card.querySelector('a[href*="/in/"]'); if (link && link.textContent) name = link.textContent.trim(); }
          out.push({ name: name || '(unknown)', timeText, aria });
        }
        return out.filter((c) => c.timeText);
      })()
    `
    return (await wc.executeJavaScript(script, true)) as Array<{ name: string; timeText: string; aria: string }>
  }

  /** Scroll a specific Withdraw control (identified by its aria-label) into view and click
   * it, then confirm the modal if one appears. Returns false if it couldn't be clicked. */
  private async withdrawByAria(wc: Electron.WebContents, aria: string): Promise<boolean> {
    // Scroll it to the middle of the viewport so the click coordinate is valid.
    await wc.executeJavaScript(
      `
      (() => {
        const t = ${JSON.stringify(aria)};
        const el = Array.from(document.querySelectorAll('a, button, [role=button]')).find(e => (e.getAttribute('aria-label')||'') === t);
        if (el) el.scrollIntoView({ block: 'center' });
        return !!el;
      })()
      `,
      true
    )
    await this.nap(300 + Math.random() * 300) // let the scroll settle

    const rect = (await wc.executeJavaScript(
      `
      (() => {
        const t = ${JSON.stringify(aria)};
        const el = Array.from(document.querySelectorAll('a, button, [role=button]')).find(e => (e.getAttribute('aria-label')||'') === t);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2 || r.top < 0 || r.top > window.innerHeight) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()
      `,
      true
    )) as Point | null
    if (!rect) return false

    await this.humanClick(wc, rect)

    // A "Withdraw invitation" confirmation dialog opens with Cancel / Withdraw buttons.
    // The card's control was an <a>; this confirm is a real <button> whose text is exactly
    // "Withdraw" — target that directly (searching the whole document, since the dialog's
    // container class is unpredictable). Poll for it, as the modal animates in.
    const findConfirm = `
      (() => {
        const cands = Array.from(document.querySelectorAll('button, [role=button]'));
        for (const b of cands) {
          const txt = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          const aria = (b.getAttribute('aria-label') || '').trim().toLowerCase();
          if (txt === 'withdraw' || aria === 'withdraw') {
            const r = b.getBoundingClientRect();
            if (r.width > 2 && r.height > 2 && r.top >= 0 && r.top <= window.innerHeight) {
              return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
            }
          }
        }
        return null;
      })()
    `
    let confirmed = false
    for (let i = 0; i < 14 && !confirmed; i++) {
      await this.nap(200 + Math.random() * 150)
      const confirmRect = (await wc.executeJavaScript(findConfirm, true)) as Point | null
      if (confirmRect) {
        await this.humanClick(wc, confirmRect)
        await this.nap(400 + Math.random() * 300) // let the card disappear before the next read
        confirmed = true
      }
    }
    await this.assertNoChallenge()
    return confirmed
  }

  /** Diagnostic snapshot of the sent-invitations page, for debugging. */
  private async diagnoseSentPage(wc: Electron.WebContents): Promise<string> {
    const info = (await wc.executeJavaScript(
      `
      (() => {
        const controls = Array.from(document.querySelectorAll('a, button, [role=button]')).filter((el) => (((el.getAttribute('aria-label')||'')+' '+(el.textContent||'')).toLowerCase()).includes('withdraw'));
        const times = Array.from(document.querySelectorAll('*')).map(e => e.childElementCount === 0 ? (e.textContent||'').trim() : '').filter(t => /ago$/i.test(t)).slice(0, 6);
        const loadMore = !!(${this.loadMoreFinder()});
        return { url: location.href, withdrawControls: controls.length, sampleTimes: times, loadMore };
      })()
      `,
      true
    )) as { url: string; withdrawControls: number; sampleTimes: string[]; loadMore: boolean }
    return `Sent page: ${info.withdrawControls} withdraw control(s); sample times: ${
      info.sampleTimes.length ? info.sampleTimes.map((t) => `"${t}"`).join(', ') : 'none found'
    }; "Load more" button: ${info.loadMore ? 'present' : 'not shown'}`
  }

}

