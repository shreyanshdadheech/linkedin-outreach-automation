// The campaign runner: one pass over the CSV, one prospect at a time, at human pace.
//
// This is the orchestrator, and it deliberately holds no LinkedIn knowledge of its own —
// it asks the governor for permission, tells the driver to act, runs the draft through
// the validators, and records the outcome. Every safety property in soul.md is enforced
// by routing through those pieces rather than by anything clever here.
//
// It is a single pass (the user's choice): check each prospect's state, send one thing,
// mark them done. Replies land in the normal LinkedIn inbox and the human handles them.

import { ENGAGEMENT } from './limits.js'
import { gatePost, isAutoSendSafeComment, validateComment, validateJobPostComment } from './claude/engagement.js'
import { nextActionDelayMs, shouldDoNoiseAction, sleep } from './humanize.js'
import { ChallengeDetected, SessionLost, type Driver, type LinkedInDriver } from './driver/driver.js'
import { wordingSources, validateDraft, summarize } from './claude/validators.js'
import type { AiCli, Draft, DraftTarget } from './claude/cli.js'
import type { Governor } from './governor.js'
import type { Store } from './store.js'
import { contextKindOf, effectiveActionsFor, genericTemplateFor, noteLimitFor, pitchBriefIsUsable } from '../shared/types.js'

/** Why `draftFor` produced no draft at all, rather than a bad one. Each maps to a plain-language
 * skip reason the user sees on the prospect's row. */
type DraftSkip = 'skip-generic-cold' | 'skip-generic-no-message' | 'skip-no-pitch-brief'
import type { AccountTier, ActionType, Campaign, EngagementRecord, Prospect, ProspectPost, ResolvedActions, SenderProfile } from '../shared/types.js'

/** What happened to one prospect this pass — drives the run loop's efficiency decisions. */
type ProcessOutcome = 'processed' | 'invite-capped' | 'message-capped'

/** How many cold prospects we'll visit-and-defer after the invite cap before pausing. */
const COLD_CAPPED_STREAK_LIMIT = 10

/** Shown on a person parked because the day's invites are gone. They stay queued, not skipped. */
const INVITE_HELD_REASON =
  'Connection request held — the daily limit is reached. Still queued: it goes out in the next window.'

/** Cap on stale invites withdrawn in one run, so it never looks like a bulk script. */
const WITHDRAW_MAX_PER_RUN = 25

export interface RunnerDeps {
  store: Store
  governor: Governor
  driver: Driver
  /**
   * The real LinkedIn driver, used only for the stale-invite withdrawal pass. It's
   * separate from `driver` because withdrawal reads the real Sent-invitations page even
   * in a dry run (to preview what would be pulled) — only the withdraw click is gated by
   * the campaign's dry-run flag.
   */
  withdrawDriver: LinkedInDriver
  claude: AiCli
  tier: AccountTier
  /** The name messages are sent FROM — handed to the AI so it signs as this person. */
  sender?: SenderProfile
  /** `opts.segment` marks a "▸ Opened <name>'s profile" divider that starts a new per-profile
   * block in the activity log. */
  log: (level: 'info' | 'warn' | 'error', msg: string, opts?: { segment?: boolean }) => void
  /** Pushed to the renderer so the dashboard updates live. */
  onProspectUpdate: (prospect: Prospect) => void
  onProgress: (info: { done: number; total: number; waitingUntil: number | null; note: string }) => void
  /** A one-off notice for the user (shown as a popup) — e.g. paused because a daily limit
   * was reached and it should be resumed tomorrow. */
  onNotice?: (notice: { title: string; message: string }) => void
  /** Called when the run pauses because the internet dropped, so the app can watch for the
   * connection to return and auto-resume the campaign. */
  onNetworkDown?: () => void
  /** Work that shares the LinkedIn window and is due during a long run (the inbox check, an
   * approved inbox reply). Called between prospects, never mid-prospect; skipped in a dry run. */
  betweenProspects?: () => Promise<void>
  /** Run once as the campaign starts or resumes, before any prospect: brings each waiting person's
   * Trellus details up to date. Must never throw. */
  beforeRun?: (campaign: Campaign) => Promise<void>
  /**
   * Is this runner still the app's CURRENT one?
   *
   * A restart stops the old runner and starts a new one, but the old one only actually exits at its
   * next checkpoint — which can be seconds later, inside a pacing sleep. Its teardown then wrote the
   * campaign's final status, and its "only if still running" guard could not tell "the run I belong
   * to" from "a different run that started after me": the NEW run had just set the status to
   * 'running', so the old runner marked the campaign paused while it was genuinely running. The UI
   * showed Resume, and Resume then reported the (real) new run as "a previous run still finishing".
   */
  isCurrent?: () => boolean
  /**
   * For a pause the app will undo by itself, the sentence that replaces "resume it later" in the
   * pause notice (e.g. "It will resume by itself at 9:00 AM, New York time."). Null or absent = the
   * user resumes it.
   */
  describeAutoResume?: (kind: PauseKind) => string | null
}

/** What a run that ended 'paused' was waiting on. */
export type PauseKind = 'hours' | 'daily-limit' | 'ai-limit' | 'network'

/**
 * Classify the reason a run paused on. One place, so the app's auto-resume and the notice text
 * can never disagree about what kind of pause it was.
 */
export function classifyPause(reason: string | null): PauseKind | null {
  if (!reason) return null
  if (/internet connection was lost/i.test(reason)) return 'network'
  if (/usage or rate limit/i.test(reason)) return 'ai-limit'
  if (isDailyLimitReason(reason) || /being held/i.test(reason)) return 'daily-limit'
  if (/working hours|weekend|lunch/i.test(reason)) return 'hours'
  return null
}

export class CampaignRunner {
  private readonly deps: RunnerDeps
  private abort: AbortController | null = null
  private running = false
  /** Set when the run pauses because a daily limit was reached, so the finally block can
   * tell the user to resume tomorrow rather than leaving them guessing. */
  private limitPauseMsg: string | null = null
  /** Set when someone (the user, a sleep, a quit) asked this run to stop. */
  private stopRequested = false
  /** What the last run paused on, if it paused by itself. */
  private lastPause: PauseKind | null = null

  constructor(deps: RunnerDeps) {
    this.deps = deps
  }

  isRunning(): boolean {
    return this.running
  }

  /** Stop after the current prospect finishes — never mid-send, which could double-send. */
  stop(): void {
    this.stopRequested = true
    this.abort?.abort()
  }

  /**
   * What the finished run paused on by itself, or null. Null whenever the run was asked to stop:
   * then whoever stopped it decides what happens next, so a run the user paused can never be
   * picked back up because of a limit it happened to touch earlier.
   */
  pauseKind(): PauseKind | null {
    return this.stopRequested ? null : this.lastPause
  }

  async run(campaign: Campaign): Promise<void> {
    if (this.running) throw new Error('A campaign is already running.')
    this.running = true
    this.limitPauseMsg = null
    this.stopRequested = false
    this.lastPause = null
    this.abort = new AbortController()
    const signal = this.abort.signal
    const { store, governor, driver, log, onProgress } = this.deps

    // Let the driver interrupt its own waits (browsing, composing) the moment Pause/Stop is
    // hit — otherwise the current prospect's actions keep rolling after you stop.
    driver.setAbortSignal(signal)

    // Governed permission for the incidental likes the driver makes while browsing a profile.
    // The driver has no policy of its own and likes nothing without this: every like must pass
    // the governor's daily cap, land in the ledger, and clear the same sensitive-subject gate the
    // engagement feature uses (never react to a bereavement or a layoff post).
    driver.setEngagementPermission({
      requestLike: () => {
        const d = governor.request('post-like')
        if (!d.allow) log('info', `Not liking a post while browsing — ${d.reason}.`)
        return d.allow
      },
      recordLike: () => governor.record('post-like', campaign.id, null),
      mayEngageText: (text) =>
        gatePost({ id: '', text, age: '', repost: false, alreadyLiked: false }, { alreadyEngaged: false }).canLike
    })

    store.setCampaignStatus(campaign.id, 'running')
    if (this.deps.beforeRun) await this.deps.beforeRun(campaign).catch(() => undefined)
    log('info', `Campaign "${campaign.config.name}" started${campaign.config.dryRun ? ' (DRY RUN — no LinkedIn actions)' : ''}.`)

    // Optional first step: withdraw stale pending invites so the backlog doesn't build up.
    //
    // A DRY RUN SKIPS THIS ENTIRELY. It used to run against the LIVE driver even in a dry run
    // (reading the real Sent-invitations page to "preview" what would be pulled), while the UI
    // said "DRY RUN — no LinkedIn actions". That broke soul.md non-negotiable #6 and, worse, it
    // meant the user's own safe-testing mechanism was quietly navigating the real account —
    // programmatic navigation being the exact behaviour that has already cost this account its
    // session. A dry run now touches nothing.
    if (campaign.config.withdrawStaleInvites && campaign.config.dryRun) {
      log('info', 'Dry run: skipping the pending-invitation review entirely (a dry run takes no LinkedIn actions).')
    } else if (campaign.config.withdrawStaleInvites) {
      try {
        onProgress({ done: 0, total: 0, waitingUntil: null, note: 'Reviewing pending invitations…' })
        // Withdrawals are real, repetitive, mutating actions on the network graph — exactly the
        // shape LinkedIn scores. They must draw on the same budget as everything else rather than
        // reaching the driver unmetered (soul.md non-negotiable #2).
        const gate = governor.request('connection-request')
        if (!gate.allow) {
          if (gate.halted) throw new ChallengeDetected(gate.reason)
          log('info', `Skipping the withdrawal pass — ${gate.reason}.`)
          throw new DeferError(gate.reason)
        }
        const withdrawn = await this.deps.withdrawDriver.withdrawStalePendingInvites({
          olderThanDays: campaign.config.withdrawOlderThanDays,
          max: WITHDRAW_MAX_PER_RUN,
          commit: true,
          signal,
          onProgress: (m) => log('info', m),
          // Each actual withdrawal is metered as it happens, so a long pass cannot blow through
          // the day's budget between checks.
          onWithdrawn: () => governor.record('connection-request', campaign.id, null)
        })
        store.setWithdrawnInvites(campaign.id, withdrawn)
        log('info', `Withdrawal pass: ${withdrawn.length} stale invite(s) withdrawn. Download the list from the dashboard.`)
      } catch (err) {
        if (err instanceof DeferError) {
          // Out of budget for withdrawals — not a failure, just not now. Carry on with the run.
        } else
        // A challenge OR a lost session must halt here too — otherwise the withdrawal pass
        // swallows the one signal that should stop everything and the campaign carries on.
        if (err instanceof ChallengeDetected || err instanceof SessionLost) {
          governor.trip(err.message)
          store.setCampaignStatus(campaign.id, 'halted', err.message)
          log('error', err.message)
          this.running = false
          return
        }
        log('warn', `Could not complete the withdrawal pass: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const total = store.listProspects(campaign.id).length

    // Prospects deferred this run (daily cap / off-hours). Parked so the dynamic re-select
    // below doesn't loop on them forever; a later resume retries them.
    const deferred = new Set<string>()

    // Re-select the next actionable prospect on every pass instead of snapshotting the
    // queue once. This is what lets a draft you APPROVE mid-run — which flips it back to
    // 'pending' — get picked up and sent in the SAME run, rather than being stranded in
    // the review queue until a restart. 'sent'/'skipped'/'failed'/'needs-review' rows are
    // never re-selected, so sends stay idempotent.
    const nextProspect = (): Prospect | undefined => {
      const actionable = store
        .listProspects(campaign.id)
        .filter((p) => (p.status === 'pending' || p.status === 'sending') && !deferred.has(p.id))
      // A draft you just approved jumps the queue: it should send as the NEXT step (once the
      // prospect currently in-flight finishes their whole scroll/check/send flow), not wait
      // behind every other cold prospect still in the list. Everything else stays list order.
      return actionable.find((p) => p.approved) ?? actionable[0]
    }

    let done =
      total -
      store.listProspects(campaign.id).filter((p) => p.status === 'pending' || p.status === 'sending').length

    /**
     * DIVERT ROUND THE INVITE CAP.
     *
     * Hitting the daily connection-request limit used to end the run: with 50 people on the list
     * and 15 invites spent, the remaining 35 were left untouched even when some of them only
     * needed a message, a like, or a comment — none of which the invite cap has anything to do
     * with. So the cap now diverts instead of stopping.
     *
     * Once invites are capped, each remaining person is asked one question: is there anything
     * left this campaign could do for them TODAY? If yes, they are processed normally. If the
     * only thing that would help is an invite, they are parked — still `pending`, so the next
     * window picks them up — and, crucially, parked WITHOUT a profile visit, so parking them
     * costs nothing at all.
     */
    //
    // Probed ONCE up front, not discovered on the first casualty: when a run starts with the day's
    // invites already spent (a resume later the same day — the common case), the very first cold
    // prospect would otherwise still be visited before we learned what we could have known before
    // navigating anywhere.
    const inviteProbe = governor.request('connection-request')
    let inviteCapped = !inviteProbe.allow && !inviteProbe.halted && isDailyLimitReason(inviteProbe.reason)
    if (inviteCapped) {
      log(
        'info',
        'The day\'s connection requests are already spent. Holding new requests for the next window and carrying on with anyone who can still be messaged, liked or commented on.'
      )
    }
    /** How many were parked waiting for the next day's invite budget, for the closing message. */
    let heldForInvite = 0
    /**
     * A prospect we have never visited still costs a profile view to classify, and they may turn
     * out to be someone we can message. Worth a look — but not forever. After a run of them all
     * coming back cold, stop probing the unknowns while staying willing to work anyone whose
     * state we already know. That keeps an all-cold tail from burning the day's read budget.
     */
    let coldCappedStreak = 0
    let probeUnknowns = true

    try {
      for (;;) {
        if (signal.aborted) break
        const prospect = nextProspect()
        if (!prospect) {
          const inReview = store.listProspects(campaign.id).filter((p) => p.status === 'needs-review').length
          if (inReview > 0) {
            log('info', `Nothing left to send right now — ${inReview} draft(s) waiting for your review. Approve one and it will send automatically.`)
          }
          break
        }

        // Nobody who replied, or who is on the do-not-contact list, is contacted again by a campaign.
        // Checked before anything else and across every campaign: a reply belongs to the Inbox.
        const blocked = store.contactBlock(prospect.linkedinUrl)
        if (blocked) {
          store.updateProspect(prospect.id, { status: 'skipped', reviewReason: blocked, approved: false })
          this.emit(prospect.id)
          log('info', `${prospect.name}: skipped. ${blocked}`)
          done = Math.min(done + 1, total)
          onProgress({ done, total, waitingUntil: null, note: '' })
          continue
        }

        // Park-without-spending. Checked BEFORE the schedule gate and before any navigation, so a
        // person who could only receive an invite costs nothing while the cap is on: no profile
        // view, no pacing gap, no LinkedIn traffic at all.
        if (inviteCapped && !this.canProgressWhileInviteCapped(campaign, prospect, probeUnknowns)) {
          store.updateProspect(prospect.id, { status: 'pending', reviewReason: INVITE_HELD_REASON })
          deferred.add(prospect.id)
          this.emit(prospect.id)
          heldForInvite++
          done = Math.min(done + 1, total)
          onProgress({ done, total, waitingUntil: null, note: '' })
          continue
        }

        // Wait until the governor's schedule lets us act, before spending anything.
        const gate = await this.waitForWindow('profile-view', signal, done, total)
        if (gate === 'halted' || gate === 'aborted' || gate === 'capped') break

        try {
          if (this.deps.betweenProspects && !campaign.config.dryRun) await this.deps.betweenProspects()
          if (signal.aborted) break
          const outcome = await this.processOne(campaign, prospect)
          if (outcome === 'invite-capped' || outcome === 'message-capped') {
            deferred.add(prospect.id) // parked for this run so re-select doesn't loop on it
          }
          if (outcome === 'invite-capped') {
            if (!inviteCapped) {
              inviteCapped = true
              log(
                'info',
                'Daily connection-request limit reached. Connection requests are now held for the next window; the campaign keeps going for anyone who can still be messaged, liked or commented on.'
              )
            }
            heldForInvite++
            coldCappedStreak++
            // Every recent visit came back cold. Stop paying to classify people we have never
            // seen; carry on with anyone already known to be connected.
            if (coldCappedStreak >= COLD_CAPPED_STREAK_LIMIT && probeUnknowns) {
              probeUnknowns = false
              log(
                'info',
                `${COLD_CAPPED_STREAK_LIMIT} in a row needed a connection request. Holding the rest of the unvisited people for the next window rather than spending profile views to classify them.`
              )
            }
          } else {
            coldCappedStreak = 0 // a message sent, a review held, etc. — real progress
          }
        } catch (err) {
          if (err instanceof SessionLost) {
            // LinkedIn signed us out mid-run. Treat it exactly like a challenge: trip the
            // PERSISTED breaker so nothing — not a resume, not the reconnect watcher, not an
            // approval — can restart this campaign until a human clears it. Put the prospect
            // back in the queue; nothing was sent to them.
            store.updateProspect(prospect.id, { status: 'pending', reviewReason: null })
            this.emit(prospect.id)
            governor.trip(err.message)
            store.setCampaignStatus(campaign.id, 'halted', err.message)
            log('error', err.message)
            break
          }
          if (err instanceof ChallengeDetected) {
            // A CAPTCHA or restriction banner. Halt the whole campaign — never automate
            // through a challenge (soul.md, non-negotiable #3).
            governor.trip(err.message)
            store.setCampaignStatus(campaign.id, 'halted', err.message)
            log('error', err.message)
            break
          }
          if (err instanceof Error && err.message === 'aborted') {
            // Paused/stopped mid-prospect. Never leave them stranded in 'sending' — put them
            // back in the queue WITH any draft they already have, so (a) a resume picks up
            // exactly here, and (b) while paused, the dashboard lets you edit the drafted text
            // (that's the "pause, fix the wrong company name, resume" flow).
            const current = store.getProspect(prospect.id)
            if (current && (current.status === 'sending' || current.status === 'pending')) {
              const hasDraft = !!(current.connectionNote || current.directMessage)
              store.updateProspect(prospect.id, {
                status: 'pending',
                reviewReason: hasDraft
                  ? 'Paused mid-step — resume to retry. You can edit the drafted text first (it will be sent exactly as you save it).'
                  : 'Paused mid-step — will be retried on resume.'
              })
              this.emit(prospect.id)
            }
            break
          }
          if (isNetworkError(err)) {
            // The internet dropped mid-prospect. Do NOT fail them — put them back to 'pending',
            // pause the campaign, and tell the app to watch for the connection and auto-resume.
            store.updateProspect(prospect.id, { status: 'pending', reviewReason: null })
            this.emit(prospect.id)
            this.limitPauseMsg =
              'The internet connection was lost. The campaign is paused and will resume automatically when the connection is back.'
            log('warn', `${prospect.name}: internet connection lost — pausing until it's back.`)
            this.deps.onNetworkDown?.()
            break
          }
          if (err instanceof DeferError) {
            // Out of read budget or off-hours. The prospect was already put back to
            // 'pending'; pause the campaign so a later resume retries them.
            log('info', `Pausing: ${err.message}`)
            break
          }
          // An unexpected error on one prospect shouldn't sink the campaign; mark them
          // failed and move on.
          store.updateProspect(prospect.id, {
            status: 'failed',
            reviewReason: err instanceof Error ? err.message : 'Unknown error'
          })
          this.deps.onProspectUpdate(store.getProspect(prospect.id)!)
          log('warn', `${prospect.name}: ${err instanceof Error ? err.message : 'error'}`)
        }

        done = Math.min(done + 1, total)
        onProgress({ done, total, waitingUntil: null, note: '' })

        if (signal.aborted) break

        // The human-pace gap between prospects. Interspersed with the aimless browsing a
        // real person does — God rule 4's "doing a bunch of other things in between".
        // A dry run skips the noise browsing entirely; it sends nothing, so there's no
        // human pattern to maintain.
        if (!campaign.config.dryRun && shouldDoNoiseAction() && governor.request('noise').allow) {
          try {
            await driver.doNoiseAction()
            governor.record('noise', campaign.id, null)
          } catch (err) {
            if (err instanceof ChallengeDetected) {
              governor.trip(err.message)
              store.setCampaignStatus(campaign.id, 'halted', err.message)
              break
            }
          }
        }

        const gap = this.pace(campaign, 'action')
        onProgress({
          done,
          total,
          waitingUntil: Date.now() + gap,
          note: campaign.config.dryRun ? 'Next prospect…' : 'Pausing between prospects (human pacing)'
        })
        try {
          await sleep(gap, signal)
        } catch {
          break // aborted during the wait
        }
      }
    } finally {
      this.running = false
      driver.setAbortSignal(null) // stop intercepting waits once the run is over
      driver.setEngagementPermission(null) // and no ungoverned likes outside a run
      this.deps.claude.setUsageContext(null, null) // stop attributing calls to this campaign
      const halt = store.haltState()
      const remaining = store
        .listProspects(campaign.id)
        .some((p) => p.status === 'pending' || p.status === 'sending')
      const finalStatus = halt.halted ? 'halted' : remaining ? 'paused' : 'done'
      // Superseded by a newer run: say nothing and touch nothing. Whatever this runner concluded is
      // about a run the user has already replaced.
      const superseded = this.deps.isCurrent ? !this.deps.isCurrent() : false
      if (superseded) {
        log('info', `Campaign "${campaign.config.name}": an earlier run finished winding down after a restart — leaving the new run alone.`)
        return
      }
      // Say plainly what the invite cap actually did: the campaign worked through everyone it
      // could, and only the connection requests are waiting. Without this it reads as though the
      // whole run stopped 15 people in, which is exactly the impression the divert removes.
      if (!halt.halted && heldForInvite > 0 && (this.limitPauseMsg === null || isDailyLimitReason(this.limitPauseMsg))) {
        this.limitPauseMsg = `The daily connection-request limit is reached, so ${heldForInvite} connection request${
          heldForInvite === 1 ? ' is' : 's are'
        } being held. Everyone this campaign could still message, like or comment on has been worked through. Resume tomorrow and the held requests go out first.`
      }
      if (store.getCampaign(campaign.id)?.status === 'running') {
        store.setCampaignStatus(campaign.id, finalStatus, halt.reason ?? this.limitPauseMsg)
      }
      this.lastPause = finalStatus === 'paused' ? classifyPause(this.limitPauseMsg) : null
      log('info', `Campaign "${campaign.config.name}" ${finalStatus}.`)
      // If we paused on a limit (a daily LinkedIn cap, or a Claude usage/rate limit), tell the
      // user why — the message itself carries the right "resume later / tomorrow" guidance — so
      // they don't just re-hit Resume into the same wall. When the app will resume it by itself,
      // say when instead.
      if (finalStatus === 'paused' && this.limitPauseMsg && !this.stopRequested) {
        const auto = this.lastPause ? (this.deps.describeAutoResume?.(this.lastPause) ?? null) : null
        this.deps.onNotice?.({
          title: 'Campaign paused',
          message: `${this.limitPauseMsg} ${auto ?? 'Resume it later to continue where it left off.'}`
        })
      }
    }
  }

  /**
   * With invites capped, is there anything this campaign can still do for this person today?
   *
   * Answered from what we ALREADY know, because the point is to decide without spending: no
   * profile view, no navigation. The three cases that keep someone in play:
   *  - the campaign likes/comments for them — engagement has nothing to do with the invite cap;
   *  - we already know they are connected, so this is a message, which draws on its own budget;
   *  - we have never visited them and are still willing to look (`probeUnknowns`) — they may
   *    turn out to be connected.
   * Anyone else could only receive a connection request, so they wait for the next window.
   */
  private canProgressWhileInviteCapped(campaign: Campaign, prospect: Prospect, probeUnknowns: boolean): boolean {
    const acts = effectiveActionsFor(campaign.config, prospect.disposition)
    if (acts.likes || acts.comments) return true
    if (!acts.messaging) return false

    // An approved draft for a connection note is exactly what the cap is holding back.
    if (prospect.approved) return prospect.state !== 'not-connected'

    switch (prospect.state) {
      case 'connected-no-thread':
      case 'connected-with-thread':
      case 'connected-unread':
        return true
      case 'unknown':
        return probeUnknowns
      default:
        // not-connected (needs an invite), and the terminal states, which processOne skips anyway.
        return false
    }
  }

  /**
   * The full lifecycle of one prospect: visit, check budget, draft, validate, send.
   *
   * Returns an outcome the run loop uses for efficiency: 'invite-capped' means this cold
   * prospect couldn't be invited because the daily connection-request limit is reached —
   * the loop can keep going to message any connections further down the list, and only
   * gives up on the day after several of these in a row.
   *
   * Crucially, the budget is checked BEFORE the expensive Claude draft — so we never
   * spend a draft on a message we then can't send.
   */
  private async processOne(campaign: Campaign, prospect: Prospect): Promise<ProcessOutcome> {
    const { store, governor, log } = this.deps

    // A divider so the activity log reads as one block per profile — every time we start working
    // a prospect (including when an approved draft brings them back around), it opens with this.
    log('info', `▸ Opened ${prospect.name}'s profile${prospect.approved ? ' (to send the approved message)' : ''}`, {
      segment: true
    })

    store.updateProspect(prospect.id, { status: 'sending' })
    // Attribute every Claude call from here on to THIS prospect, so token cost can be broken
    // down per lead instead of being a single opaque campaign total.
    this.deps.claude.setUsageContext(campaign.id, prospect.id)
    // Draft this campaign's messages/comments with the model it was created with (or the CLI default).
    this.deps.claude.setModel(campaign.config.model ?? null)

    // What THIS prospect gets drives the whole visit: a likes/comments-only prospect never opens a
    // message box, never checks the connection, and never reads the profile for messaging
    // personalization — it just reads their posts. This is per-DISPOSITION: the campaign can map
    // e.g. "not interested → likes only", "interested → message". Falls back to the campaign actions.
    const actions = effectiveActionsFor(campaign.config, prospect.disposition)

    // 1. Learn the state of the relationship. A human-approved draft was already visited,
    //    drafted, and signed off — re-visiting would waste a profile view and give the send
    //    another chance to be lost, so reuse the state from that first visit. Everyone else
    //    gets a fresh visit (which also handles the skip cases). The send methods navigate to
    //    the profile themselves, so no visit is needed here to send.
    const sendable = (s: Prospect['state']): boolean =>
      s === 'not-connected' ||
      s === 'connected-no-thread' ||
      s === 'connected-with-thread' ||
      s === 'connected-unread'
    // THE POST COMES FIRST on a job-post list. The row already tells us the exact post worth
    // engaging with, so there is nothing to go looking for: open it, react to it, then follow the
    // author through to their profile the way a person would after reading something. Doing it in
    // this order also means the profile visit lands second, which is where the connection check
    // and the send belong.
    const jobPostFlow = !!(prospect.signalKind === 'job-post' && prospect.signalPostUrl)
    let engagedJobPost = false
    if (jobPostFlow && !prospect.approved) {
      try {
        engagedJobPost = await this.engageWithJobPost(campaign, prospect, actions)
      } catch (err) {
        if (err instanceof ChallengeDetected || err instanceof SessionLost) throw err
        if (err instanceof Error && err.message === 'aborted') throw err
        if (isNetworkError(err)) throw err
        log('warn', `${prospect.name}: could not engage with their job post (${err instanceof Error ? err.message : 'error'}) — carrying on to their profile.`)
      }
    }

    let state: Prospect['state']
    if (prospect.approved && sendable(prospect.state)) {
      state = prospect.state
    } else {
      const visited = await this.visitAndRecord(campaign, prospect, actions.messaging, {
        // We are standing on their post, so reach the profile by clicking their name on it —
        // what a person does — rather than by typing the URL. Verified against the URL we already
        // have, and it falls back to navigating directly if the click lands anywhere else.
        fromPost: engagedJobPost ? prospect.signalPostUrl : undefined
      })
      if (visited === null) return 'processed' // unreachable / pending / blocked — already handled
      state = visited
    }

    // 1b. ENGAGEMENT. Before any message, spend a moment in their posts like a person would.
    //
    //     This is decided by LOOKING, not by a dice roll: every prospect's posts are read, and
    //     engagement happens only if something there is genuinely worth reacting to — recent,
    //     substantive, not about a company they left, and relevant to why we're contacting them.
    //     Most people won't clear that bar, and for them the tool goes straight to the message.
    //     Liking filler to hit a quota is precisely what makes automation obvious.
    //
    //     The category is therefore an OUTCOME (recorded below), never a precondition. A failure
    //     here never stops the prospect getting their message.
    const engagedBefore = (prospect.engagements ?? []).length
    // A job-post row NEVER goes hunting through their profile for something else to react to. The
    // list already named the post; anything else we found would be less relevant and would spend a
    // second public action on the same person.
    if ((actions.likes || actions.comments) && !jobPostFlow) {
      try {
        await this.engageWithPosts(campaign, prospect)
      } catch (err) {
        // Engagement failures are tolerable; a challenge, a lost session, an abort or a network
        // drop are NOT — those must reach the run loop, which stops the campaign.
        if (err instanceof ChallengeDetected || err instanceof SessionLost) throw err
        if (err instanceof Error && err.message === 'aborted') throw err
        if (isNetworkError(err)) throw err
        log('warn', `${prospect.name}: engagement step failed (${err instanceof Error ? err.message : 'error'}) — carrying on.`)
      }
      // Engagement navigates AWAY from the profile (the activity feed, or a post's own page to
      // like/comment). Come back before anything tries to message or connect — otherwise the send
      // step hunts for the Message button on a post page and skips the person.
      if (actions.messaging) {
        try {
          await this.deps.driver.returnToProfile(prospect.linkedinUrl)
        } catch (err) {
          if (err instanceof ChallengeDetected || err instanceof SessionLost) throw err
          if (err instanceof Error && err.message === 'aborted') throw err
          if (isNetworkError(err)) throw err
        }
      }

      const after = store.getProspect(prospect.id)
      const engagedNow = (after?.engagements ?? []).length > engagedBefore || !!after?.pendingComment
      store.updateProspect(prospect.id, {
        category: engagedNow ? (actions.messaging ? 'dual' : 'commented') : actions.messaging ? 'message' : 'commented'
      })

      // Engagement-only campaign: there is no message to send, so this prospect is finished the
      // moment engagement is done.
      if (!actions.messaging) {
        const done = store.getProspect(prospect.id)!
        const touches = (done.engagements ?? []).length
        store.updateProspect(prospect.id, {
          status: done.pendingComment ? 'needs-review' : engagedNow ? 'sent' : 'skipped',
          sentAt: engagedNow ? Date.now() : null,
          reviewReason: done.pendingComment
            ? 'A comment is drafted and waiting for your approval.'
            : engagedNow
              ? `Engaged with ${touches} post${touches === 1 ? '' : 's'} — this campaign does not send messages.`
              : 'Nothing worth engaging with, and this campaign does not send messages.'
        })
        this.emit(prospect.id)
        return 'processed'
      }
    } else if (!actions.messaging) {
      if (engagedJobPost) {
        // A comments-only campaign that replied to their job post is finished with this person.
        const done = store.getProspect(prospect.id)!
        store.updateProspect(prospect.id, {
          status: done.pendingComment ? 'needs-review' : 'sent',
          sentAt: done.pendingComment ? null : Date.now(),
          reviewReason: done.pendingComment
            ? 'A reply to their job post is drafted and waiting for your approval.'
            : 'Engaged with their job post — this campaign does not send messages.'
        })
        this.emit(prospect.id)
        return 'processed'
      }
      // Nothing selected at all — nothing to do for this person.
      store.updateProspect(prospect.id, { status: 'skipped', reviewReason: 'This campaign has no actions enabled.' })
      this.emit(prospect.id)
      return 'processed'
    }

    const connecting = state === 'not-connected'

    // The action this person's state calls for might not be one this campaign does. Connect and
    // message are separate choices: "invite strangers but leave my existing connections alone" and
    // "message the people I already know, send no new invites" are both legitimate, and each leaves
    // the other group with nothing to send. Decided here rather than before the visit, because
    // until we have looked we do not know which group they are in.
    if (connecting ? !actions.connect : !actions.message) {
      const done = store.getProspect(prospect.id)!
      const touches = (done.engagements ?? []).length
      const why = connecting
        ? 'this campaign does not send connection requests'
        : 'this campaign does not message people you are already connected to'
      store.updateProspect(prospect.id, {
        status: done.pendingComment ? 'needs-review' : touches > 0 ? 'sent' : 'skipped',
        sentAt: touches > 0 ? Date.now() : null,
        reviewReason: done.pendingComment
          ? 'A comment is drafted and waiting for your approval.'
          : touches > 0
            ? `Engaged with ${touches} post${touches === 1 ? '' : 's'} — ${why}.`
            : `Nothing to do for this person: ${why}.`
      })
      this.emit(prospect.id)
      return 'processed'
    }

    const actionType: ActionType = connecting ? 'connection-request' : 'message'

    // 2. Check the budget for the action this state calls for BEFORE drafting. A message
    //    to an existing connection draws from the (generous) message budget, never the
    //    connection-request budget, so a full invite quota never blocks a message.
    const budget = governor.request(actionType)
    if (!budget.allow) {
      if (budget.halted) throw new ChallengeDetected(budget.reason)
      if (isDailyLimitReason(budget.reason)) this.limitPauseMsg = budget.reason ?? 'A daily limit was reached.'
      // Held, not skipped: they stay `pending` so the next window picks them up unchanged.
      const held = connecting && isDailyLimitReason(budget.reason) ? INVITE_HELD_REASON : budget.reason
      store.updateProspect(prospect.id, { status: 'pending', reviewReason: held })
      this.emit(prospect.id)
      log('info', `${prospect.name}: ${held}`)
      return connecting ? 'invite-capped' : 'message-capped'
    }

    // 3. Get the text to send — either a human-approved draft, or a fresh one.
    let outgoing: string
    if (prospect.approved) {
      // Pre-approved after review: send the exact stored text, no re-draft/re-validate.
      const text = connecting ? prospect.connectionNote : prospect.directMessage
      if (!text) {
        store.updateProspect(prospect.id, { status: 'failed', reviewReason: 'Approved draft was empty.' })
        this.emit(prospect.id)
        return 'processed'
      }
      outgoing = text
    } else {
      let draft: Draft | DraftSkip
      try {
        draft = await this.draftFor(campaign, prospect, state)
      } catch (err) {
        if (isNetworkError(err) || isRateLimitError(err)) {
          // Either the internet dropped, or Claude is rate-limited / over its usage cap. Neither
          // is a per-prospect failure — don't burn the prospect. Put it back to 'pending' so a
          // later resume redrafts it, set the pause message, and raise a DeferError so the run
          // loop pauses the whole campaign (resumable) instead of ending it.
          const network = isNetworkError(err)
          store.updateProspect(prospect.id, { status: 'pending', reviewReason: null })
          this.emit(prospect.id)
          this.limitPauseMsg = network
            ? 'The internet connection was lost. The campaign is paused and will resume automatically when the connection is back.'
            : `${this.deps.claude.providerLabel} hit a usage or rate limit while drafting. The campaign is paused — resume it later (these limits usually reset within a few hours).`
          log('warn', `${prospect.name}: ${network ? 'internet connection lost' : this.limitPauseMsg}`)
          if (network) this.deps.onNetworkDown?.()
          throw new DeferError(this.limitPauseMsg)
        }
        throw err // any other drafting error is handled by the run loop (marked failed)
      }
      if (draft === 'skip-generic-cold') {
        store.updateProspect(prospect.id, { status: 'skipped', reviewReason: 'Generic campaign with no connection-request template — cold prospect skipped.' })
        this.emit(prospect.id)
        return 'processed'
      }
      if (draft === 'skip-generic-no-message') {
        // They are already a connection, so there is nothing to introduce and no note to send —
        // this campaign simply has no message written for people at this stage.
        store.updateProspect(prospect.id, {
          status: 'skipped',
          reviewReason: 'Generic campaign with no message template for existing connections — skipped.'
        })
        this.emit(prospect.id)
        return 'processed'
      }
      if (draft === 'skip-no-pitch-brief') {
        // A pitch campaign IS its brief. With nothing to pitch there is no message to write, and
        // guessing one would put invented claims about the product in front of a real person.
        store.updateProspect(prospect.id, {
          status: 'skipped',
          reviewReason: 'Pitch campaign with no offer brief — nothing to pitch, so nothing was sent.'
        })
        this.emit(prospect.id)
        return 'processed'
      }
      outgoing = draft.message

      // Store the one drafted message in the field the review UI reads for this state.
      store.updateProspect(prospect.id, {
        connectionNote: connecting ? draft.message : null,
        directMessage: connecting ? null : draft.message,
        confidence: draft.confidence
      })

      // 4. The deterministic gate — hard checks get the final say over self-reported
      //    confidence. A flagged or blocked draft waits in the review queue, not the wire.
      const validation = validateDraft({
        text: outgoing,
        kind: connecting ? 'connection-note' : 'direct-message',
        confidence: draft.confidence,
        concern: draft.concern,
        transcript: prospect.transcript,
        prospectName: prospect.name,
        // Lets the validator HARD BLOCK any draft that claims we spoke to someone we only
        // researched — the model's confidence score never gets to override that.
        contextKind: contextKindOf(prospect),
        // Ground against the WHOLE campaign setup, not just the goal — the sender's own name and
        // company ("this is Shreyansh from Genetrix") live in the goal / tone brief / template / style
        // guide the user wrote, and those are real, known facts, not inventions. Without this the
        // sender's own company gets flagged as ungrounded on every draft.
        extraGrounding: campaignGrounding(campaign.config, prospect, this.deps.sender?.name),
        // A generic campaign's note is the user's own text, so LinkedIn's real 300 applies rather
        // than the tighter target the model writes to.
        noteMaxChars: noteLimitFor(campaign.config),
        // A hand-written template is the user's own wording, so the AI-writing check skips it.
        authoredBy: draft.fromTemplate ? 'user' : 'ai',
        wording: wordingSources(
          {
            name: prospect.name,
            title: prospect.title,
            company: prospect.company,
            context: prospect.transcript,
            extraInfo: prospect.extraInfo
          },
          { goal: campaign.config.goal, pitch: campaign.config.pitch, senderName: this.deps.sender?.name, senderCompany: this.deps.sender?.company }
        )
      })
      if (!validation.ok || validation.flagged) {
        store.updateProspect(prospect.id, { status: 'needs-review', reviewReason: summarize(validation) })
        this.emit(prospect.id)
        log(validation.ok ? 'info' : 'warn', `${prospect.name}: held for review — ${summarize(validation)}`)
        return 'processed'
      }
    }

    // 5. Send. Everything above was free-ish; this is the irreversible part.
    await this.performSend(campaign, prospect, state, outgoing)
    return 'processed'
  }

  /**
   * Engage with the ONE post the list named: like it, and draft a short public reply to it.
   *
   * This replaces the activity-feed scan entirely for these rows. There is nothing to search for —
   * the row already carries the post, and it is the most relevant thing on their profile by
   * definition, since it is the reason they are on the list at all.
   *
   * Governed exactly like any other engagement (daily like/comment caps, the per-prospect
   * touchpoint ceiling), because that is what it is: public, permanent, under the user's own name.
   * The comment is HELD for review like every comment — the "auto-send safe comments" opt-in is
   * scoped to short congratulations on good news and deliberately does not cover an offer.
   *
   * Returns true if we actually got onto the post, so the caller knows it can reach the profile by
   * clicking through from it.
   */
  private async engageWithJobPost(
    campaign: Campaign,
    prospect: Prospect,
    actions: ResolvedActions
  ): Promise<boolean> {
    const { store, governor, driver, log } = this.deps
    const permalink = prospect.signalPostUrl
    if (!permalink) return false
    if (!actions.likes && !actions.comments) return false

    const postId = postIdFromUrl(permalink) ?? permalink
    const already = prospect.engagements ?? []
    const postText = prospect.transcript || ''
    const post: ProspectPost = { id: postId, text: postText, age: '', repost: false, alreadyLiked: false, url: permalink }

    let touched = false

    // LIKE. Cheap, low-risk, and the natural first thing a person does on a post they are about to
    // reply to. Skipped silently when the campaign does not like, or the day's budget is gone.
    if (actions.likes && !already.some((e) => e.kind === 'like' && e.postId === postId)) {
      const likeDecision = governor.request('post-like')
      if (likeDecision.allow) {
        const res = await driver.likePost(prospect.linkedinUrl, postId, permalink)
        if (res.ok) {
          governor.record('post-like', campaign.id, prospect.id)
          this.recordEngagement(prospect.id, {
            postId,
            kind: 'like',
            at: Date.now(),
            postExcerpt: postText.slice(0, 90),
            url: permalink,
            simulated: campaign.config.dryRun
          })
          log('info', `${prospect.name}: liked their job post${campaign.config.dryRun ? ' (dry run)' : ''}.`)
          touched = true
        } else {
          log('info', `${prospect.name}: could not like their job post — ${res.reason ?? 'no reason given'}`)
        }
      } else {
        log('info', `${prospect.name}: not liking their job post — ${likeDecision.reason}`)
      }
      await sleep(this.pace(campaign, 'like'), this.abort?.signal)
    }

    // COMMENT. Drafted, validated, and held for a human — never posted from here.
    if (actions.comments && !prospect.pendingComment && !already.some((e) => e.kind === 'comment')) {
      const decision = governor.request('post-comment')
      if (!decision.allow) {
        log('info', `${prospect.name}: not replying to their job post — ${decision.reason}`)
        return touched
      }

      this.deps.claude.setUsageContext(campaign.id, prospect.id)
      const draft = await this.deps.claude.draftJobPostComment({
        name: prospect.name,
        postText,
        audience: prospect.audience,
        goal: (campaign.config.commentGoal || '').trim() || campaign.config.goal,
        sender: this.deps.sender,
        senderContext: campaign.config.senderContext,
        revisionNote: prospect.revisionNote
      })

      const check = validateJobPostComment({
        text: draft.message,
        post,
        prospectName: prospect.name,
        senderGrounding: `${this.deps.sender?.name ?? ''} ${this.deps.sender?.company ?? ''} ${campaign.config.senderContext ?? ''}`
      })
      if (!check.ok) {
        log('warn', `${prospect.name}: the reply to their job post was rejected as unsafe to post (${check.problems.join(' ')}) — nothing posted.`)
        return touched
      }

      store.updateProspect(prospect.id, {
        pendingComment: {
          postId,
          postText: postText.slice(0, 1200),
          text: draft.message,
          url: permalink,
          postSummary: draft.postSummary,
          rationale: draft.rationale
        }
      })
      this.emit(prospect.id)
      log('info', `${prospect.name}: a reply to their job post is drafted and waiting for your approval.`)
      touched = true
    }

    return touched
  }

  /**
   * Spend a moment in a prospect's posts: read their recent activity, react to what's worth
   * reacting to, and occasionally leave a short public comment.
   *
   * Three things make this safe rather than spammy:
   *  - every like and comment asks the governor first and is recorded (soul.md #2), so it draws
   *    on real daily caps instead of running free;
   *  - `gatePost` deterministically refuses sensitive subjects (bereavement, layoffs, illness,
   *    politics) for BOTH likes and comments — a model is never trusted with that call;
   *  - a comment is grounded ONLY in the post, validated, and unless it is a short generic
   *    congratulation on unambiguous good news, it waits in the review queue.
   *
   * Never throws for ordinary failures — engagement is a bonus touch, not the point.
   */
  private async engageWithPosts(campaign: Campaign, prospect: Prospect): Promise<void> {
    const { store, governor, driver, claude, log } = this.deps

    const already = new Set((prospect.engagements ?? []).map((e) => e.postId))
    const posts = await driver.readRecentPosts(prospect.linkedinUrl, ENGAGEMENT.maxPostsToScan)
    if (posts.length === 0) {
      const tail = effectiveActionsFor(campaign.config, prospect.disposition).messaging ? ' — going straight to the message' : ''
      log('info', `${prospect.name}: no recent posts${tail}.`)
      return
    }

    // 1) DETERMINISTIC GATE. Nothing sensitive, stale, or empty gets past this, and the model
    //    never gets a vote on it. Includes the "posted about a company they left" case: a job-move
    //    post that never names their current employer is old history, not news.
    const gated = posts.map((post) => ({
      post,
      gate: gatePost(post, { alreadyEngaged: already.has(post.id), currentCompany: prospect.company })
    }))
    // A short, single-line snippet of the post, so every skip/keep decision can be checked against
    // what the tool actually read — a reason like "mentions 'diagnosed with'" is only trustworthy
    // if you can see the sentence it came from.
    const excerpt = (p: (typeof posts)[number]): string => {
      const t = (p.text || '').replace(/\s+/g, ' ').trim()
      return t ? ` — “${t.slice(0, 100)}${t.length > 100 ? '…' : ''}”` : ''
    }
    // Tail wording depends on whether a message follows: an engagement-only campaign has none.
    const willMessage = effectiveActionsFor(campaign.config, prospect.disposition).messaging
    const thenMessage = willMessage ? ' — going straight to the message' : ''

    const eligible = gated.filter((g) => g.gate.canLike)
    for (const g of gated) {
      if (!g.gate.canLike) log('info', `${prospect.name}: skipping a post — ${g.gate.reason}${excerpt(g.post)}`)
    }
    if (eligible.length === 0) {
      log('info', `${prospect.name}: nothing worth engaging with${thenMessage}.`)
      return
    }

    // 2) RELEVANCE. Having survived the gate is not the same as being worth reacting to. Ask
    //    whether any of these posts is genuinely relatable to why we're contacting THIS person —
    //    the answer is usually "none", and that is the correct answer. Liking filler to hit a
    //    quota is what makes automation obvious.
    const verdict = await claude.judgePostRelevance({
      name: prospect.name,
      title: prospect.title,
      company: prospect.company,
      goal: campaign.config.goal,
      // What the user said they want liked / commented on. A narrowing filter only — the gate
      // above has already refused everything that must never be touched.
      likeCriteria: campaign.config.likeCriteria,
      commentCriteria: campaign.config.commentCriteria,
      posts: eligible.map((g) => g.post)
    })
    if (verdict.action === 'none' || !verdict.postId) {
      log('info', `${prospect.name}: no post worth engaging with (${verdict.reason})${thenMessage}.`)
      return
    }
    const target = eligible.find((g) => g.post.id === verdict.postId)
    if (!target) return
    log('info', `${prospect.name}: found a post worth a ${verdict.action} — ${verdict.reason}${excerpt(target.post)}`)
    log('info', `${prospect.name}: post link ${target.post.url || '(none captured — will engage from the current page)'}`)

    // How many touchpoints this person gets, within the hard per-prospect ceilings. A message
    // (if they're getting one) counts as a touchpoint, so an engaged-and-messaged prospect
    // doesn't add up to more contact than an engagement-only one.
    const messagePlanned = (prospect.category ?? 'message') !== 'commented'
    const budget = Math.max(0, ENGAGEMENT.maxTouchpointsPerProspect - (messagePlanned ? 1 : 0))
    if (budget <= 0) return
    let used = 0

    // 3) Like the post we actually chose — never a random one from the list.
    const acts = effectiveActionsFor(campaign.config, prospect.disposition)
    const likeDecision = acts.likes ? governor.request('post-like') : { allow: false as const, reason: 'likes are off for this campaign', retryAt: null, halted: false }
    if (likeDecision.allow) {
      await sleep(this.pace(campaign, 'like'), this.abort?.signal)
      const res = await driver.likePost(prospect.linkedinUrl, target.post.id, target.post.url)
      if (res.ok) {
        governor.record('post-like', campaign.id, prospect.id)
        this.recordEngagement(prospect.id, {
          postId: target.post.id,
          kind: 'like',
          at: Date.now(),
          postExcerpt: target.post.text.slice(0, 90),
          url: target.post.url || prospect.linkedinUrl + 'recent-activity/all/',
          simulated: campaign.config.dryRun
        })
        used++
        log('info', `${prospect.name}: liked the post.`)
      } else {
        log('info', `${prospect.name}: could not like the post — ${res.reason ?? 'skipped'}.`)
      }
    } else {
      log('info', `${prospect.name}: not liking a post — ${likeDecision.reason}.`)
    }

    // 4) Comment ONLY if the campaign allows it, the judgement asked for one, and the post has
    //    the substance for it.
    if (!acts.comments) return
    if (verdict.action !== 'comment') return
    if (!target.gate.canComment) {
      log('info', `${prospect.name}: not commenting — ${target.gate.reason}.`)
      return
    }
    if (used >= budget) return

    const decision = governor.request('post-comment')
    if (!decision.allow) {
      log('info', `${prospect.name}: not commenting — ${decision.reason}.`)
      return
    }

    const draft = await claude.draftComment({
      name: prospect.name,
      post: target.post,
      sender: this.deps.sender,
      senderContext: campaign.config.senderContext,
      // A comment's job differs from a message's, so it gets its own goal when one is set.
      goal: (campaign.config.commentGoal || '').trim() || campaign.config.goal
    })

    // Deterministic gate. A comment is public, so the model's own confidence never decides.
    const check = validateComment({
      text: draft.message,
      post: target.post,
      prospectName: prospect.name,
      senderGrounding: `${this.deps.sender?.name ?? ''} ${this.deps.sender?.company ?? ''} ${campaign.config.senderContext ?? ''}`
    })
    if (!check.ok) {
      log('warn', `${prospect.name}: comment rejected — ${check.problems.join(' ')}`)
      return
    }

    // Auto-sending is OPT-IN and off by default: a comment is public and permanent, so unless the
    // user has explicitly allowed short generic congratulations through, every comment waits.
    const autoSafe =
      campaign.config.autoSendSafeComments === true &&
      isAutoSendSafeComment(draft.message, target.gate) &&
      draft.confidence >= 0.75
    if (!autoSafe) {
      // Public and not provably safe → a human reads it first.
      store.updateProspect(prospect.id, {
        pendingComment: {
          postId: target.post.id,
          postText: target.post.text.slice(0, 1200),
          text: draft.message,
          url: target.post.url,
          postSummary: draft.postSummary,
          rationale: draft.rationale
        }
      })
      this.emit(prospect.id)
      log('info', `${prospect.name}: comment drafted and held for your approval.`)
      return
    }

    await sleep(this.pace(campaign, 'comment'), this.abort?.signal)
    const res = await driver.commentOnPost(prospect.linkedinUrl, target.post.id, draft.message, target.post.url)
    if (res.ok) {
      governor.record('post-comment', campaign.id, prospect.id)
      this.recordEngagement(prospect.id, {
        postId: target.post.id,
        kind: 'comment',
        at: Date.now(),
        text: draft.message,
        postExcerpt: target.post.text.slice(0, 90),
        url: target.post.url || prospect.linkedinUrl + 'recent-activity/all/',
        simulated: campaign.config.dryRun
      })
      log('info', `${prospect.name}: commented "${draft.message}"`)
    } else {
      log('info', `${prospect.name}: could not comment — ${res.reason ?? 'skipped'}.`)
    }
  }

  /** Append to the prospect's engagement ledger — also the dedupe record, so a post is never
   * engaged twice even across runs. */
  private recordEngagement(prospectId: string, record: EngagementRecord): void {
    const p = this.deps.store.getProspect(prospectId)
    if (!p) return
    this.deps.store.updateProspect(prospectId, { engagements: [...(p.engagements ?? []), record] })
    this.emit(prospectId)
  }

  /**
   * Visit the profile (a governed read) and resolve the relationship state. Returns null
   * — after marking the prospect terminally — when there is nothing left to do for them
   * (unreachable, invite already pending) or when the read was blocked.
   */
  private async visitAndRecord(
    campaign: Campaign,
    prospect: Prospect,
    forMessaging: boolean,
    opts: { fromPost?: string } = {}
  ): Promise<Prospect['state'] | null> {
    const { store, governor, driver, log } = this.deps

    const decision = governor.request('profile-view')
    if (!decision.allow) {
      store.updateProspect(prospect.id, { status: 'pending' })
      throw decision.halted ? new ChallengeDetected(decision.reason) : new DeferError(decision.reason)
    }

    const state = await driver.getProspectState(prospect.linkedinUrl, { forMessaging, fromPost: opts.fromPost })
    governor.record('profile-view', campaign.id, prospect.id)
    store.updateProspect(prospect.id, { state })
    // connected now: any invite we sent them was accepted, so it stops counting as pending
    if (state.startsWith('connected')) store.markInviteAccepted(prospect.id)
    log('info', `${prospect.name}: ${state}`)

    // PERSONALIZATION FROM THE PROFILE ITSELF. Prospects from a Sales Navigator list (or any row
    // with no transcript and no pointers) arrive with nothing to say about them, and a message
    // built only from the campaign goal reads like a template. We are already standing on their
    // profile, so read what it says — headline, About, current role — and use that as their
    // pointers. Free: no extra page load, no extra governed action.
    //
    // Only ever fills an EMPTY context. A real call transcript is never touched or diluted. And
    // only when a message is actually going out — an engagement-only campaign writes nothing, so
    // reading the profile "for personalization" would be work with no purpose.
    if (forMessaging && !prospect.transcript.trim() && contextKindOf(prospect) === 'pointers') {
      try {
        const highlights = await driver.readProfileHighlights()
        if (highlights.trim()) {
          store.updateProspect(prospect.id, { transcript: highlights, contextKind: 'pointers' })
          prospect.transcript = highlights // so this pass drafts with it, not on the next run
          log('info', `${prospect.name}: picked up personalization from their profile (${highlights.length} chars).`)
        } else {
          log('info', `${prospect.name}: nothing usable on the profile to personalize with.`)
        }
      } catch (err) {
        if (err instanceof ChallengeDetected || err instanceof SessionLost) throw err
        if (err instanceof Error && err.message === 'aborted') throw err
        log('info', `${prospect.name}: could not read profile details for personalization — carrying on.`)
      }
    }

    if (state === 'unreachable') {
      store.updateProspect(prospect.id, {
        status: 'skipped',
        reviewReason: 'Profile is unreachable (out of network, or the URL is wrong).'
      })
      this.emit(prospect.id)
      return null
    }
    if (state === 'invite-pending') {
      store.updateProspect(prospect.id, {
        status: 'skipped',
        reviewReason: 'Connection request already sent — awaiting acceptance.'
      })
      this.emit(prospect.id)
      return null
    }
    if (state === 'not-connectable') {
      store.updateProspect(prospect.id, {
        status: 'skipped',
        reviewReason: 'No Connect option, and messaging would only open an InMail (not a connection) — nothing to send.'
      })
      this.emit(prospect.id)
      return null
    }
    if (state === 'unreadable') {
      // We could not read the page — that is OUR failure, not a fact about this person, so it
      // must NOT be a terminal skip. 'failed' is the retryable bucket: Restart re-queues these
      // automatically, and the row shows a Re-queue button.
      store.updateProspect(prospect.id, {
        status: 'failed',
        reviewReason:
          "Couldn't read this profile (the page didn't load its buttons) — nothing was sent. It will be retried; use Re-queue to try again now."
      })
      this.emit(prospect.id)
      log('warn', `${prospect.name}: profile page could not be read — will retry (not skipped).`)
      return null
    }
    // Connected WITH an existing conversation: we don't skip. The thread is read and handed
    // to Claude ("here's what's already been said") together with the call transcript, so the
    // next message is a natural continuation of the real conversation. (Handled in draftFor.)
    return state
  }

  /**
   * Decide which single message to draft, given the connection state, and produce it —
   * or report that there's nothing to draft. A prospect who isn't connected gets a
   * connection note; one who is connected gets a direct message. Claude is never asked
   * for both.
   */
  private async draftFor(
    campaign: Campaign,
    prospect: Prospect,
    state: Prospect['state']
  ): Promise<Draft | DraftSkip> {
    const { claude } = this.deps
    const cfg = campaign.config
    const connecting = state === 'not-connected'
    const target: DraftTarget = connecting ? 'connection-note' : 'direct-message'

    const thread =
      state === 'connected-with-thread' ? await this.readThreadGated(campaign, prospect) : undefined
    // How many days ago WE last messaged them on LinkedIn (the most recent outgoing message's
    // date). Drives the "recently messaged → light nudge / hold off" logic alongside the call date.
    const daysSinceLastMessage = lastOutgoingDaysAgo(thread)

    if (cfg.type === 'pitch') {
      // Offer-led campaign: the campaign's own brief is the substance, and whatever we happen to
      // know about this person (transcript, pointers, or nothing at all) is the angle into it.
      // `contextKind` still governs whether a prior conversation may be referenced — a pitch list
      // is usually people we have never called, and that rule does not relax because we are selling.
      if (!pitchBriefIsUsable(cfg.pitch)) return 'skip-no-pitch-brief'
      const contextKind = contextKindOf(prospect)
      const daysSinceCall =
        contextKind === 'call' && prospect.callDate !== undefined
          ? Math.max(0, Math.floor((Date.now() - prospect.callDate) / 86_400_000))
          : undefined
      const draft = await claude.draftFromPitch({
        name: prospect.name,
        title: prospect.title,
        company: prospect.company,
        config: cfg,
        target,
        context: prospect.transcript,
        contextKind,
        thread,
        extraInfo: prospect.extraInfo,
        sender: this.deps.sender,
        revisionNote: prospect.revisionNote,
        disposition: prospect.disposition,
        daysSinceCall
      })
      return this.guardThreadDraft(draft, state, thread, daysSinceLastMessage)
    }

    if (cfg.type === 'transcript') {
      // Personalized campaign: Claude drafts the one message this state calls for from this
      // person's own context — a call transcript if we actually spoke, or research pointers if
      // we did not. `contextKind` decides that, and it is taken from the CSV column the text came
      // from, never inferred from the text: a pointers prospect must never be told "we spoke".
      const contextKind = contextKindOf(prospect)
      // How long ago the call was, so the message can match the memory: a couple of days
      // ago → "sorry I caught you at a bad time"; weeks/months ago → "we spoke a while back".
      // Meaningless (and dangerous) for someone we never called.
      const daysSinceCall =
        contextKind === 'call' && prospect.callDate !== undefined
          ? Math.max(0, Math.floor((Date.now() - prospect.callDate) / 86_400_000))
          : undefined

      const draft = await claude.draftFromTranscript({
        name: prospect.name,
        title: prospect.title,
        company: prospect.company,
        transcript: prospect.transcript,
        config: cfg,
        target,
        contextKind,
        thread,
        daysSinceCall,
        daysSinceLastMessage,
        extraInfo: prospect.extraInfo,
        sender: this.deps.sender,
        // Whatever the user told Claude to fix about an earlier draft for THIS person still
        // applies — they should never have to make the same complaint twice.
        revisionNote: prospect.revisionNote,
        // The disposition "emotion card" shapes the framing (warm follow-up / patient re-touch / …).
        disposition: prospect.disposition,
        // What their context IS — a job post is used differently from a loose profile note.
        signalKind: prospect.signalKind,
        // And WHO posted it: an agency and an end company want opposite things offered to them.
        audience: prospect.audience
      })
      return this.guardThreadDraft(draft, state, thread, daysSinceLastMessage)
    }

    // Generic campaign. Claude is called ONLY when a conversation is already going
    // (exactly as specified). Everyone else gets the template with merge fields — no
    // model call at all.
    if (state === 'connected-with-thread' && thread && thread.length > 0) {
      const draft = await claude.draftThreadReply({
        name: prospect.name,
        thread,
        config: cfg,
        sender: this.deps.sender
      })
      return this.guardThreadDraft(draft, state, thread, daysSinceLastMessage)
    }

    // Which hand-written template applies depends on who is receiving it: a stranger gets the
    // connection-request note, someone we are already connected to gets the message template. They
    // are separate fields because they are separate messages — a 300-character introduction is the
    // wrong thing to send to an existing connection. A campaign that only filled in one of them
    // falls back to it for both, so nothing created before the split changes behaviour.
    const template = genericTemplateFor(cfg, target)
    if (!template.trim()) return connecting ? 'skip-generic-cold' : 'skip-generic-no-message'

    // A hand-written template still gets a confidence of 1 and full validation, so the placeholder
    // and length checks still apply to it.
    //
    // It is NEVER cut. This used to `.slice(0, 200)` a connection note, which chopped the user's
    // own template mid-sentence and sent the stump — and 200 was only ever the AI's writing target
    // anyway; LinkedIn's real ceiling is 300. Now it goes out exactly as written, and if it somehow
    // exceeds LinkedIn's limit the validator holds it for review so a person shortens it.
    const filled = fillTemplate(template, prospect)
    return this.guardThreadDraft({ message: filled, confidence: 1, concern: '', fromTemplate: true }, state, thread, daysSinceLastMessage)
  }

  /**
   * The deterministic safety net for messaging someone we already have history with. Self-
   * reported confidence alone isn't enough to prevent the two mistakes the user flagged:
   *  - We already sent the last message and they haven't replied → sending again double-messages
   *    them. Never auto-send; hold for review.
   *  - They replied (possibly an unread message), or we couldn't even open the chat → the human
   *    must read what they said before anything goes out.
   * In every one of these cases we cap confidence below the review floor so the draft is HELD,
   * with a plain-language reason, rather than trusting the model to have flagged it. A first
   * contact with no history (connected-no-thread / not-connected) is unaffected and still sends
   * on high confidence, exactly as before.
   */
  private guardThreadDraft(
    draft: Draft,
    state: Prospect['state'],
    thread?: Awaited<ReturnType<CampaignRunner['readThreadGated']>>,
    daysSinceLastMessage?: number
  ): Draft {
    if (state === 'connected-unread') {
      return {
        ...draft,
        confidence: Math.min(draft.confidence, 0.4),
        concern:
          'They may have an unread reply, or the conversation could not be opened to read. Open it on LinkedIn, check their latest message, then approve to send.'
      }
    }
    if (thread && thread.length > 0) {
      const lastFromThem = thread[thread.length - 1]?.fromThem ?? false
      if (lastFromThem) {
        // They replied — a human should read what they said before any reply goes out.
        const note = 'They replied in this thread. Read their message on LinkedIn and approve before this reply is sent.'
        return { ...draft, confidence: Math.min(draft.confidence, 0.5), concern: draft.concern ? `${note} ${draft.concern}` : note }
      }
      // We sent the last message. If it was RECENT (≤3 days) or the date is unknown, hold for
      // review — another nudge so soon is pushy / risks double-messaging. If it's been longer, a
      // light nudge is legitimate, so let the model's own confidence stand (the send-time
      // duplicate guard still blocks any near-verbatim repeat).
      const recent = daysSinceLastMessage === undefined || daysSinceLastMessage <= 3
      if (recent) {
        const note =
          daysSinceLastMessage === undefined
            ? 'You already messaged them in this thread and they have not replied. Review before sending again so it is not a duplicate.'
            : `You last messaged them ${daysSinceLastMessage === 0 ? 'today' : daysSinceLastMessage === 1 ? 'yesterday' : `${daysSinceLastMessage} days ago`} and they have not replied. That is recent — review before nudging again.`
        return { ...draft, confidence: Math.min(draft.confidence, 0.5), concern: draft.concern ? `${note} ${draft.concern}` : note }
      }
    }
    return draft
  }

  private async readThreadGated(campaign: Campaign, prospect: Prospect) {
    const { governor, driver } = this.deps
    const decision = governor.request('thread-read')
    if (!decision.allow) return undefined
    const thread = await driver.readThread(prospect.linkedinUrl)
    governor.record('thread-read', campaign.id, prospect.id)
    return thread
  }

  private async performSend(
    campaign: Campaign,
    prospect: Prospect,
    state: Prospect['state'],
    outgoing: string
  ): Promise<void> {
    const { store, governor, driver, log } = this.deps
    const connecting = state === 'not-connected'
    const actionType: ActionType = connecting ? 'connection-request' : 'message'

    // Always attempt the personalized note. Whether a note can actually be added is a property of
    // the OPEN INVITE DIALOG, not of a tier badge we tried to read from the nav — free accounts CAN
    // add notes (they're just capped to a handful a month), and premium/business accounts always
    // can. So we let the driver decide from the real dialog: it adds the note when the box is there,
    // and falls back to a note-less invite only when LinkedIn actually shows the monthly-limit wall.
    // (This is why a mis-detected "free" tier no longer wrongly strips the note.)
    const note: string | null = connecting ? outgoing : null

    const decision = governor.request(actionType)
    if (!decision.allow) {
      // Out of budget for now. Put them back in the queue so a resume retries them; if
      // the governor halted (e.g. acceptance rate), the run loop will catch that.
      store.updateProspect(prospect.id, { status: 'pending', reviewReason: decision.reason })
      this.emit(prospect.id)
      log('info', `${prospect.name}: deferred — ${decision.reason}`)
      throw decision.halted ? new ChallengeDetected(decision.reason) : new DeferError(decision.reason)
    }

    // Scale the pre-send "reading & composing" pause to the transcript length.
    driver.setComposeContext(prospect.transcript.length)

    const gap = this.pace(campaign, connecting ? 'invite' : 'message')
    this.deps.onProgress({ done: 0, total: 0, waitingUntil: Date.now() + gap, note: `Composing for ${prospect.name}` })
    await sleep(gap, this.abort?.signal) // the highest-risk actions get the longest pre-action pause; Pause ends it at once

    const result = connecting
      ? await driver.sendConnectionRequest(prospect.linkedinUrl, note)
      : await driver.sendMessage(prospect.linkedinUrl, outgoing, prospect.name)

    if (result.ok) {
      governor.record(actionType, campaign.id, prospect.id)
      // Count the invite ONLY now that it actually went out — recording per-attempt (the old
      // behavior) inflated the pending-invite tally with every failed/aborted send (e.g. a dialog
      // that never opened), which is how 20 "invites" piled up from just 2 real ones. Duplicate
      // protection does not depend on this: the prospect's 'sent' status (set just below) and the
      // CHECK phase's pending-detection are what prevent a second send.
      if (actionType === 'connection-request') store.recordInviteSent(prospect.id)
      store.updateProspect(prospect.id, { status: 'sent', sentAt: Date.now(), reviewReason: null })
      log('info', `${prospect.name}: ${connecting ? 'connection request sent' : 'message sent'}${campaign.config.dryRun ? ' (dry run)' : ''}.`)
    } else if (result.blockedRecentlyWithdrawn) {
      // Nothing was sent and nothing is wrong — LinkedIn is enforcing its per-person resend
      // cooldown. Park the prospect (don't count usage, don't halt, don't retry).
      store.updateProspect(prospect.id, {
        status: 'blocked',
        reviewReason: result.reason ?? 'Invite blocked — the invitation was recently cancelled.'
      })
      log('info', `${prospect.name}: ${result.reason ?? 'invite blocked (recently cancelled)'}`)
    } else if (result.requiresEmail) {
      // LinkedIn wants the person's email before it will send the invite. Nothing was attempted,
      // nothing is wrong with the prospect — it just needs a human with their address. Skipped so
      // it leaves the queue, with a reason that says exactly what to do.
      store.updateProspect(prospect.id, {
        status: 'skipped',
        reviewReason: result.reason ?? 'Requires their email address to send a connection request — send this one manually.'
      })
      log('warn', `${prospect.name}: requires their email address to connect — skipped, send this one by hand.`)
    } else if (result.notConnectable) {
      // Message would only open an InMail (we're not connected). Skip — don't send.
      store.updateProspect(prospect.id, {
        status: 'skipped',
        reviewReason: result.reason ?? 'Not a connection — messaging would be an InMail, so it was skipped.'
      })
      log('info', `${prospect.name}: ${result.reason ?? 'skipped — would be an InMail'}`)
    } else if (result.domMismatch) {
      // The page wasn't what we expected. Treat it as LinkedIn changing under us: halt
      // and show the human, rather than retrying blindly into an unknown page.
      throw new ChallengeDetected(result.reason ?? 'the page layout was not what we expected')
    } else {
      store.updateProspect(prospect.id, { status: 'failed', reviewReason: result.reason ?? 'Send failed.' })
      log('warn', `${prospect.name}: ${result.reason ?? 'send failed'}`)
    }
    this.emit(prospect.id)
  }

  /**
   * How long to pause before an action. Live runs use the full bursty human-pacing
   * delays (45s–15min) that keep the account safe. A dry run sends nothing, so it uses a
   * tiny fixed delay — just enough for the UI to update visibly — and finishes in
   * seconds instead of a real campaign's hours.
   */
  private pace(campaign: Campaign, kind: 'action' | 'invite' | 'message' | 'like' | 'comment'): number {
    if (campaign.config.dryRun) return 300
    return nextActionDelayMs(kind)
  }

  /** Block until the governor's schedule allows action, polling gently — UNLESS the block
   * is a daily limit (or any wait that won't clear for a while), in which case we return
   * 'capped' so the run pauses and the user is told to resume later, rather than polling
   * uselessly all night. */
  private async waitForWindow(
    probe: ActionType,
    signal: AbortSignal,
    done: number,
    total: number
  ): Promise<'ok' | 'halted' | 'aborted' | 'capped'> {
    for (;;) {
      if (signal.aborted) return 'aborted'
      const decision = this.deps.governor.request(probe)
      if (decision.allow) return 'ok'
      if (decision.halted) return 'halted'
      if (decision.retryAt === null) return 'ok' // a cap with no time-based reset (e.g. weekly) — let processOne handle it per-prospect

      // A daily cap, or any block more than ~20 min out, means "come back later" — pause the
      // campaign instead of sitting here polling until it resets.
      // retryAt is on the governor's clock, so the wait is measured on it too
      const until = decision.retryAt - this.deps.governor.now()
      if (isDailyLimitReason(decision.reason) || until > 20 * 60 * 1000) {
        this.limitPauseMsg = decision.reason ?? 'A daily limit was reached.'
        return 'capped'
      }

      const wait = Math.min(until, 5 * 60 * 1000)
      this.deps.onProgress({
        done,
        total,
        waitingUntil: decision.retryAt,
        note: decision.reason
      })
      try {
        await sleep(Math.max(1000, wait), signal)
      } catch {
        return 'aborted'
      }
    }
  }

  private emit(prospectId: string): void {
    const p = this.deps.store.getProspect(prospectId)
    if (p) this.deps.onProspectUpdate(p)
  }
}

/** A non-halting deferral (out of daily budget, say). Distinct from a challenge. */
class DeferError extends Error {}

/** True when a governor block is a daily limit that resets overnight (invites/messages/
 * profile-views/pending ceiling) — as opposed to human pacing or a schedule window. */
function isDailyLimitReason(reason?: string): boolean {
  return !!reason && /(cap|ceiling|limit) reached|too many pending|daily/i.test(reason)
}

/** True when an error is a lost/again-flaky INTERNET connection (Chromium net errors or Node
 * DNS/socket errors) rather than something wrong with the prospect. These pause the campaign and
 * auto-resume when the connection returns — never fail the prospect. */
function isNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED|ERR_CONNECTION_(?:RESET|REFUSED|CLOSED|TIMED_OUT|ABORTED|FAILED)|ERR_ADDRESS_UNREACHABLE|ERR_PROXY_CONNECTION_FAILED|ERR_TIMED_OUT|ERR_NETWORK_IO_SUSPENDED|net::ERR_|getaddrinfo|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|ENETDOWN/i.test(
    msg
  )
}

/** True when a drafting-CLI error is a transient rate limit / usage cap rather than a real
 * problem with the draft. These should PAUSE the campaign (resumable), not fail the prospect. */
function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /rate.?limit|usage limit|usage cap|too many requests|\b429\b|overloaded|over capacity|quota|resource[_ ]?exhausted|reached your|usage limit reached|try again later|insufficient (?:quota|credits?)|billing/i.test(
    msg
  )
}

/** Everything legitimately-known about who is sending and why, for the grounding check: the
 * campaign's goal, tone brief, template, and distilled style guide (where the sender's own name
 * and company appear), plus the prospect's own CSV facts. A name that shows up here is real. */
function campaignGrounding(config: Campaign['config'], prospect: Prospect, senderName?: string | null): string {
  const style = config.styleGuide
    ? [
        config.styleGuide.tone,
        config.styleGuide.structure,
        config.styleGuide.greeting,
        config.styleGuide.signoff,
        config.styleGuide.vocabulary
      ].join(' ')
    : ''
  return [
    // The SENDER'S OWN NAME is a known fact, not an invention. Without it here, every draft that
    // signs off correctly ("Panshu, this is Shreyansh…") gets flagged as naming someone who "is not in
    // the transcript" — which sent perfectly good drafts to the review queue for no reason.
    senderName ?? '',
    config.goal,
    config.toneBrief,
    config.genericTemplate,
    config.genericMessageTemplate ?? '',
    // A pitch campaign's product names, customers, and figures are things the USER wrote down,
    // so they are grounded by definition. Without this every pitch draft would be flagged for
    // "naming something not in the transcript" — i.e. for doing exactly its job.
    config.pitch?.brief ?? '',
    config.pitch?.proof ?? '',
    config.pitch?.ask ?? '',
    style,
    prospect.title,
    prospect.company,
    prospect.extraInfo ?? ''
  ]
    .filter(Boolean)
    .join(' ')
}

/** How many days ago WE last messaged this person — the most recent OUTGOING message's parsed
 * date. undefined when there's no thread or the date couldn't be read. */
function lastOutgoingDaysAgo(
  thread: Awaited<ReturnType<CampaignRunner['readThreadGated']>>
): number | undefined {
  if (!thread || thread.length === 0) return undefined
  for (let i = thread.length - 1; i >= 0; i--) {
    const m = thread[i]
    if (m && !m.fromThem) {
      return typeof m.daysAgo === 'number' ? m.daysAgo : undefined
    }
  }
  return undefined
}

/** The activity id inside a LinkedIn post URL, which is what the comment box is matched against. */
export function postIdFromUrl(url: string): string | null {
  return url.match(/urn:li:(?:activity|share|ugcPost):\d+/i)?.[0] ?? null
}

/** Fill {{name}} / {{firstName}} in a generic template. */
function fillTemplate(template: string, prospect: Prospect): string {
  const first = prospect.name.split(/\s+/)[0] ?? prospect.name
  return template
    .replace(/\{\{\s*firstName\s*\}\}/gi, first)
    .replace(/\{\{\s*name\s*\}\}/gi, prospect.name)
}
