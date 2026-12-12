// Types shared between the main process, the preload bridge, and the renderer.
// Nothing in here may import from electron or node — the renderer bundles it too.

import type { ColumnMapping, MappableField } from './column-map.js'

export type AccountTier = 'free' | 'premium' | 'sales-navigator' | 'unknown'

// Only Chromium-based browsers: the tool renders in Electron (itself Chromium), so a Chrome/Brave
// User-Agent is consistent with the actual engine. A Firefox/Safari UA would claim an engine the
// tool isn't running — a fingerprint mismatch — so those are deliberately not offered.
export type BrowserProfile = 'chrome' | 'brave'

/**
 * Which command-line assistant drafts the messages. Both run on the user's OWN subscription via a
 * CLI they are already logged into — no API key either way. The choice changes nothing about what
 * the tool does or what it is allowed to send: every prompt, validator, and safety limit is shared.
 */
export type AiProvider = 'claude' | 'codex'

export const AI_PROVIDER_LABELS: Record<AiProvider, string> = {
  claude: 'Claude Code',
  codex: 'ChatGPT (Codex CLI)'
}

// 'transcript' is the PERSONALIZED type (the UI calls it that). The stored value is kept as
// 'transcript' so existing campaigns keep working; what varies is now per-prospect, below.
// 'pitch' is the OFFER-LED type: you describe what you're selling and how you want it explained,
// and Claude writes a bespoke message per person from that brief (see `PitchBrief`).
export type CampaignType = 'transcript' | 'generic' | 'pitch'

/**
 * The brief for a 'pitch' campaign — what we are offering, in the user's own words.
 *
 * This is the campaign's ENTIRE substance, so it is treated as authoritative: everything the
 * drafter may claim about the product has to come from here (plus whatever the CSV says about the
 * person). The fields are split not for tidiness but because each one does a different job in the
 * prompt, and because `proof` doubles as the grounding whitelist — a number or product name that
 * appears in the brief is a stated fact, not an invention, and must not be flagged as one.
 */
export interface PitchBrief {
  /** The long description: what the product is, who it's for, the problem it solves, how we want
   * it explained, what kind of things to say. The more the user writes, the better the drafts. */
  brief: string
  /** Specific claims the drafter is ALLOWED to make — numbers, names, customers, results.
   * Optional. Anything not in here (or in the brief) is off limits. */
  proof?: string
  /** Claims, phrasings, or angles that must never appear. Optional but load-bearing: it is the
   * only way to keep an eager drafter off a promise the business cannot keep. */
  avoid?: string
  /** The ask we actually want at the end. Optional — left empty, the drafter picks one. */
  ask?: string
}

/** True when a pitch campaign has enough to draft from. The other three fields are optional. */
export function pitchBriefIsUsable(p: PitchBrief | undefined | null): boolean {
  return Boolean(p?.brief?.trim())
}

/**
 * Where a prospect's personalization comes from — and, critically, **whether we actually spoke
 * to them**. This is the single most consequential fact in a draft: a 'call' message may
 * reference the conversation; a 'pointers' message must NEVER imply one happened, because it
 * didn't. It is taken from which CSV column held the text, never guessed from the text itself.
 */
export type ContextKind = 'call' | 'pointers'

/**
 * What the research about a prospect actually IS, when we know.
 *
 * Deliberately separate from `ContextKind`, which answers the one safety-critical question — did we
 * speak to this person — and must stay a two-way flag. This one only shapes HOW the message is
 * written: a job someone is hiring for is used differently from a loose profile note, but neither
 * is a conversation and neither may ever imply one.
 */
export type SignalKind = 'job-post'

/**
 * WHO posted the job, which decides what the message can usefully offer.
 *
 *  - 'direct'  — the company that actually needs the capability. They are hiring because the work
 *                is waiting on a person.
 *  - 'agency'  — a consultancy, staffing firm or recruiter hiring to service THEIR clients or to
 *                build bench. Two things can help them: taking delivery off their hands, or putting
 *                people into their team.
 *
 * Read from the list's own "Type" column and classified conservatively: anything that does not
 * clearly say one or the other stays null, and the message keeps the neutral angle. Guessing this
 * wrong is worse than not knowing it — pitching staff augmentation to an end client, or offering to
 * "help with your project" to an agency that thinks you mean their client's project, both land badly.
 */
export type LeadAudience = 'agency' | 'direct'

/**
 * Legacy rows (imported before the pointers split existed) have no `contextKind`. They were all
 * call transcripts, so they resolve to 'call'. Everything written from now on sets it explicitly.
 */
export function contextKindOf(p: { contextKind?: ContextKind; signalKind?: SignalKind }): ContextKind {
  // A signal row is something we OBSERVED in public, so it can never be a call — whatever the
  // stored contextKind says, or fails to say. Belt and braces: the legacy default below is 'call',
  // and a signal row that somehow lost its contextKind would otherwise inherit it and be allowed to
  // write "as promised" to a stranger.
  if (p.signalKind) return 'pointers'
  return p.contextKind ?? 'call'
}

/** Where a prospect is, relative to the logged-in account. Determined at send time. */
export type ProspectState =
  | 'unknown'
  | 'not-connected'
  | 'invite-pending'
  | 'connected-no-thread'
  | 'connected-with-thread'
  | 'connected-unread' // connected, but they may have an unread reply / the chat wouldn't open — never auto-send; hold for a manual check
  | 'not-connectable' // no Connect button and Message only opens InMail — nothing we can send
  | 'unreadable' // the page yielded NO signals at all (didn't hydrate / not the page we expected).
  // Distinct from 'not-connectable', which is a real finding about the person. This one is about
  // US failing to read the page, so it must be retryable — never a silent skip.
  | 'unreachable'

export type ProspectStatus =
  | 'pending' // drafted (or awaiting draft), queued to send
  | 'needs-review' // a validator failed, or Claude flagged low confidence
  | 'sending' // attempt recorded, outcome not yet known
  | 'sent'
  | 'skipped'
  | 'failed'
  | 'blocked' // LinkedIn won't let us re-invite — a prior invite was recently withdrawn

export type ActionType =
  | 'profile-view'
  | 'connection-request'
  | 'message'
  | 'thread-read'
  | 'post-like'
  | 'post-comment'
  | 'noise'

/**
 * How a prospect is being worked in this campaign, decided up front so a run is a planned mix
 * rather than 30 identical actions in a row.
 *  - 'message'   — messaged only (no engagement)
 *  - 'dual'      — engaged with (likes/comment) AND messaged
 *  - 'commented' — engagement only; not messaged in this campaign
 */
export type EngagementCategory = 'message' | 'dual' | 'commented'

/** A post on a prospect's activity page that we might like or comment on. */
export interface ProspectPost {
  /** LinkedIn's stable activity URN. The dedupe key — we never engage the same post twice. */
  id: string
  /** The post's visible text. For a comment this is the ONLY permitted grounding. */
  text: string
  /** LinkedIn's own age label ("2w", "3d"), kept verbatim. */
  age: string
  /** The prospect reshared someone else's post (or commented on / reacted to it) rather than
   * writing it themselves. When true we skip it entirely — we only engage their own posts. */
  repost: boolean
  /** The card's leading "actor context" line as LinkedIn renders it — e.g. "Jane reposted this",
   * "Jane commented on this", "Jane posted this". Captured verbatim so the reason we skip a repost
   * quotes the real wording (and so the activity log shows us how this account's DOM phrases it). */
  actorContext?: string
  /** We have already reacted to it (its Like button is pressed). */
  alreadyLiked: boolean
  /** Best-effort permalink to the post, when the card exposes one. Recorded so the dashboard can
   * link to whatever we liked/commented on. */
  url?: string
}

/** One engagement that actually happened, for dedupe and for showing in the UI. */
export interface EngagementRecord {
  postId: string
  kind: 'like' | 'comment'
  at: number
  /** The comment text, when kind is 'comment'. */
  text?: string
  /** A short label for the post (its opening words) so the row is legible without opening it. */
  postExcerpt?: string
  /** Link to the post that was liked/commented on, when known. */
  url?: string
  /** True in a dry run — recorded for the preview, never actually posted. */
  simulated?: boolean
}

export interface Prospect {
  id: string
  campaignId: string
  name: string
  /** Prospect's job title, from the CSV. Empty string if the column is absent. */
  title: string
  /** Prospect's company, from the CSV. Empty string if the column is absent. */
  company: string
  /** Normalized to https://www.linkedin.com/in/<slug> — mandatory (God rule 4). */
  linkedinUrl: string
  /** The personalization context for this person. A call transcript when `contextKind` is
   * 'call', or research/talking points when it's 'pointers'. */
  transcript: string
  /** Whether `transcript` is a real call, or research pointers for someone we have NOT spoken
   * to. Absent on rows imported before this existed → treated as 'call' (see `contextKindOf`). */
  contextKind?: ContextKind
  /** When the call happened (ms epoch), if known — lets messaging reflect how long ago.
   * Only meaningful for `contextKind: 'call'`. */
  callDate?: number
  /** The outcome tag from the last contact ("bad time short", "interested", "not interested",
   * "wrong number removed", …), from the CSV. Used as an "emotion card": it shapes the tone and the
   * ask of the message alongside the transcript. See `shared/dispositions.ts`. */
  disposition?: string
  /** Phone number(s) from the CSV, for quick reference/copy in the dashboard. Never used to contact —
   * this tool only acts on LinkedIn. */
  phones?: string[]
  /** Email address(es) from the CSV, for quick reference/copy in the dashboard. */
  emails?: string[]
  /** Free-text notes the user added for this prospect, fed to the AI as extra context. */
  extraInfo?: string
  /** What the user told Claude to FIX about a draft ("too generic, sounds scraped"). Applied on
   * every redraft for this person, so the same complaint never has to be made twice. */
  revisionNote?: string
  state: ProspectState
  status: ProspectStatus
  /**
   * A GLOBAL writing instruction was saved after this person's draft was written, so what is sitting
   * here predates it. The review card offers to redraft with the new instructions rather than
   * silently doing it — a draft you already read should not change under you.
   */
  instructionsStale?: boolean
  /** What kind of research this person's context is — see `SignalKind`. */
  signalKind?: SignalKind
  /** Agency vs end company — see `LeadAudience`. */
  audience?: LeadAudience
  /** The job post's own permalink, from the list. */
  signalPostUrl?: string
  /** The persona from the campaign plan this person was found for, when the list came from the
   * campaign chat. Lets campaign outcomes be counted per persona. */
  persona?: string
  /** <= CONNECTION_NOTE_MAX_CHARS. Sent if they are not yet connected. */
  connectionNote: string | null
  /** The full message. Sent if they are already connected. */
  directMessage: string | null
  confidence: number | null
  /**
   * Set when a human approved a held-back draft. The runner then sends the stored text
   * verbatim and does NOT re-draft or re-validate — the human already signed off.
   */
  approved: boolean
  /** Why a draft was held back, or why a send failed. Shown verbatim in the UI. */
  reviewReason: string | null
  sentAt: number | null
  updatedAt: number
  /** How this prospect is being worked (engagement vs message). Assigned when the run plans
   * them; absent on prospects from before engagement existed → treated as 'message'. */
  category?: EngagementCategory
  /** Every like/comment actually made on this person's posts. Also the dedupe ledger: a post
   * whose id appears here is never engaged again. */
  engagements?: EngagementRecord[]
  /** A comment drafted and held for review (public, so it waits unless it's provably safe).
   * Cleared once posted or skipped. `postSummary` (what the post says) and `rationale` (what the
   * comment is trying to do) are shown on the review card for a fast decision. */
  pendingComment?: {
    postId: string
    postText: string
    text: string
    url?: string
    postSummary?: string
    rationale?: string
  } | null
}

export interface StyleGuide {
  tone: string
  structure: string
  sentenceLength: string
  greeting: string
  signoff: string
  vocabulary: string
  avoid: string
}

/**
 * What a campaign is allowed to DO. Chosen per campaign rather than being an all-or-nothing mode,
 * so a warm-up campaign can be likes-and-comments only while an outreach campaign writes.
 *
 * CONNECT and MESSAGE are separate choices. They used to be one flag (`messaging`) on the reasoning
 * that "which one a prospect gets is decided by whether you are already connected". True, but it is
 * not the same DECISION: "invite strangers but leave my existing connections alone" and "message
 * the people I already know but send no new invites" are both things a campaign should be able to
 * say, and one flag could say neither.
 *
 * The stored shape keeps `messaging` for campaigns created before the split — see
 * `campaignActionsOf`, which normalises either shape into `ResolvedActions`.
 */
export interface CampaignActions {
  /** Send a connection request (with a note) to someone we are NOT connected to. */
  connect?: boolean
  /** Send a direct message to someone we ARE already connected to. */
  message?: boolean
  likes: boolean
  comments: boolean
  /** Legacy single flag meaning "connect AND message". Only read, never written. */
  messaging?: boolean
}

/** Actions with every flag resolved — what the runner and the UI actually work with. */
export interface ResolvedActions {
  connect: boolean
  message: boolean
  likes: boolean
  comments: boolean
  /**
   * True when the campaign writes to anyone at all (connect OR message). Kept because most code
   * only needs to ask "does this campaign contact people?" — the visit depth, the engagement-only
   * ending, the goal requirement. Only the routing itself cares which of the two it is.
   */
  messaging: boolean
}

/** Normalise any stored shape — new, legacy, or missing — into fully-resolved actions. */
export function resolveActions(actions: CampaignActions | undefined): ResolvedActions {
  // Absent entirely: campaigns created before actions existed did outreach only.
  if (!actions) return { connect: true, message: true, likes: false, comments: false, messaging: true }
  // Legacy shape: one flag covered both, so it expands to both.
  const connect = actions.connect ?? actions.messaging ?? false
  const message = actions.message ?? actions.messaging ?? false
  return { connect, message, likes: actions.likes, comments: actions.comments, messaging: connect || message }
}

export function campaignActionsOf(config: { actions?: CampaignActions }): ResolvedActions {
  return resolveActions(config.actions)
}

/** Normalise a disposition string to a stable key for per-disposition action lookup. */
export function dispositionKey(disposition: string | undefined | null): string {
  return (disposition ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * The actions a SPECIFIC prospect gets: their disposition's override if the campaign set one for it,
 * otherwise the campaign-wide actions. Lets "not interested → likes only", "interested → message",
 * etc. be configured per disposition.
 */
export function effectiveActionsFor(
  config: { actions?: CampaignActions; dispositionActions?: Record<string, CampaignActions> },
  disposition: string | undefined | null
): ResolvedActions {
  const key = dispositionKey(disposition)
  const override = key ? config.dispositionActions?.[key] : undefined
  return override ? resolveActions(override) : campaignActionsOf(config)
}

/**
 * How long a connection-request note may be.
 *
 * LinkedIn's own ceiling is 300 characters. The AI is asked to stay under 270 — a real margin under
 * the platform limit, without the constant length-blocking that a tighter target caused. That is a
 * WRITING target, not a platform one.
 *
 * A hand-written generic template is different: the user wrote it deliberately, so the only limit
 * that applies is LinkedIn's real one. It is never rewritten and never cut; if it somehow exceeds
 * 300 it is held for review so a human shortens it, because silently chopping someone's own words
 * mid-sentence is worse than not sending.
 */
export const CONNECTION_NOTE_LIMIT_AI = 270
export const CONNECTION_NOTE_LIMIT_LINKEDIN_MAX = 300

/** The note limit that applies to a campaign: LinkedIn's real 300 for a hand-written generic
 * template, the tighter AI writing target for everything the model drafts. */
export function noteLimitFor(config: { type: CampaignType }): number {
  return config.type === 'generic' ? CONNECTION_NOTE_LIMIT_LINKEDIN_MAX : CONNECTION_NOTE_LIMIT_AI
}

/**
 * Which hand-written template a generic campaign sends, given who is receiving it.
 *
 * The two are deliberately different things — see `genericMessageTemplate`. The fallback is what
 * makes this safe to add to an existing install: a campaign that only ever had one template keeps
 * sending it to both audiences, exactly as it did before the split.
 */
export function genericTemplateFor(
  config: { genericTemplate: string; genericMessageTemplate?: string },
  target: 'connection-note' | 'direct-message'
): string {
  if (target === 'connection-note') return config.genericTemplate ?? ''
  return (config.genericMessageTemplate ?? '').trim() || (config.genericTemplate ?? '')
}

export interface CampaignConfig {
  name: string
  type: CampaignType
  /** The campaign-intelligence record this campaign was planned in (campaign chat only). */
  intelligenceId?: string
  /**
   * The campaign context exactly as the user pasted it — one box, usually an assistant's answer to
   * the prompt the builder generates. `goal`, `toneBrief`, `pitch`, `likeCriteria`,
   * `commentCriteria` and `commentGoal` are all DERIVED from this by `contextToConfig`, and are
   * what the drafting prompts actually read. Kept verbatim so the editor can show the user their
   * own words rather than a reconstruction. Absent on campaigns created before the box.
   */
  contextText?: string
  /** What this campaign is trying to achieve — the MESSAGE goal, injected into every message draft. */
  goal: string
  /** A separate goal for public comments (a comment's job differs from a message's). Falls back to
   * `goal` when empty. */
  commentGoal?: string
  /** Either a written tone brief, or a style guide distilled from example messages. */
  toneBrief: string
  styleGuide: StyleGuide | null
  /** Generic campaigns only: the CONNECTION-REQUEST note sent to people we are not connected to
   * yet, with {{name}} / {{firstName}} merge fields. Capped by LinkedIn at 300 characters. */
  genericTemplate: string
  /**
   * Generic campaigns only: the message sent to people we are ALREADY connected to and have no
   * conversation with.
   *
   * Separate from `genericTemplate` because they are not the same message and never were. A
   * connection note introduces a stranger in under 300 characters; a message to an existing
   * connection has no such limit and should not open by explaining who you are. Writing one
   * template that has to do both jobs produces something that does neither well.
   *
   * Empty or absent → falls back to `genericTemplate`, so every campaign created before this
   * existed behaves exactly as it did.
   */
  genericMessageTemplate?: string
  /**
   * What kind of posts this campaign should LIKE, in the user's own words.
   *
   * A filter that NARROWS what qualifies — it is handed to the relevance judgement alongside the
   * campaign goal, and it can never widen anything: the deterministic gate (bereavement, layoffs,
   * politics, engagement bait, stale employers) runs first and is not negotiable, whatever this
   * says. Empty → relevance is judged against the goal alone, as before.
   */
  likeCriteria?: string
  /** What kind of posts are worth a public COMMENT, in the user's own words. Same rules as
   * `likeCriteria`: it narrows, it never widens, and the safety gate still runs first. */
  commentCriteria?: string
  /** Pitch campaigns only: what we're selling and how we want it explained. Absent on every
   * other campaign type. */
  pitch?: PitchBrief
  /** No LinkedIn actions are taken. Every other code path runs for real. */
  dryRun: boolean
  /** Before sending, withdraw pending invites older than the threshold below. */
  withdrawStaleInvites: boolean
  /** Age in days past which a pending invite is considered stale and withdrawn. */
  withdrawOlderThanDays: number
  /** What this campaign may do. Absent on older campaigns → messaging only. */
  actions?: CampaignActions
  /**
   * Allow SHORT, generic congratulations on unambiguous good news to post without review.
   * Off by default: a comment is public and permanent, so the safe default is that a human sees
   * every one of them first.
   */
  autoSendSafeComments?: boolean
  /** One short line about what you do, so a comment can occasionally make a very mild nod to it.
   * Optional — leave empty and comments stay purely about the post. */
  senderContext?: string
  /** Which Claude CLI model drafts this campaign's messages/comments — a CLI alias ('opus',
   * 'sonnet', 'haiku') or a full model id. Absent/empty → the CLI's own configured default. */
  model?: string
  /** When true, the AI infers what the campaign is ABOUT from its name (in addition to any goal). */
  deriveGoalFromName?: boolean
  /** Per-disposition action overrides, keyed by `dispositionKey(disposition)`. A prospect whose
   * disposition matches a key gets those actions instead of the campaign-wide `actions`. */
  dispositionActions?: Record<string, CampaignActions>
}

/** What a single Claude call was for — so cost can be attributed to the work, not just totalled. */
export type AiCallKind =
  | 'draft-note' // a connection-request note
  | 'draft-message' // a direct message
  | 'draft-reply' // a reply into an existing thread
  | 'judge-posts' // deciding whether any post is worth engaging with
  | 'draft-comment' // a public comment
  | 'reply-plan' // classifying a prospect's reply and drafting the answer
  | 'plan' // campaign planning: questions, personas, context, website summary
  | 'draft-post' // a LinkedIn post of the user's own
  | 'match-posts' // picking feed posts that fit a research brief
  | 'other'

/**
 * One Claude call's token usage, attributed to the campaign and prospect it was made for.
 *
 * Read straight from the `claude` CLI's own JSON envelope — the tool does not estimate. Cache
 * reads are broken out because they are the bulk of the tokens on repeated drafting and are
 * charged very differently from fresh input.
 */
export interface AiUsageRecord {
  at: number
  campaignId: string | null
  prospectId: string | null
  kind: AiCallKind
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  /** Wall-clock time the call took, for spotting slow prompts. */
  durationMs: number
}

/** The live cost readout in the rail: this app session, plus whichever campaign is running. */
export interface AiUsageLive {
  session: { calls: number; tokens: number }
  campaign: { id: string; name: string; calls: number; tokens: number } | null
}

/** Rolled-up AI usage — per campaign, and per prospect within it. */
export interface AiUsageSummary {
  totalCalls: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  byKind: Array<{ kind: AiCallKind; calls: number; inputTokens: number; outputTokens: number }>
  byProspect: Array<{
    prospectId: string
    name: string
    calls: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
  }>
}

/** One person from your LinkedIn connections list. */
export interface Connection {
  name: string
  url: string
  /** The line under their name on the connections list (their headline). */
  headline: string
  /** LinkedIn's own wording, kept verbatim — e.g. "Connected 3 months ago". */
  connectedText: string
  /** That wording resolved to a timestamp, or null when it could not be parsed. Relative
   * labels are approximate, so a date filter built on this is fuzzy at the edges. */
  connectedAt: number | null
}

/**
 * One place a keyword was found on someone's profile, with enough context to judge it.
 *
 * The snippet matters as much as the boolean: "Salesforce" in their current job title means
 * something quite different from "Salesforce" in a certification they took in 2016, and a list
 * that only says "matched" cannot tell you which you are looking at.
 */
export interface KeywordHit {
  /** The keyword that matched, as the user typed it. */
  keyword: string
  /** Which part of the profile it was found in — "Headline", "About", "Experience", "Skills", … */
  section: string
  /** A short window of the surrounding text, with the match in its original wording. */
  snippet: string
}

/** A connection after their profile has been opened and swept for keywords. */
export interface ScannedConnection extends Connection {
  /** Every keyword occurrence found, across all sections. Empty when nothing matched. */
  hits: KeywordHit[]
  /** The profile could not be read at all (page did not load, LinkedIn interstitial, aborted).
   * Kept distinct from "read it and found nothing" — one is a gap in the sweep, the other is a
   * real answer, and silently merging them would quietly shrink the list. */
  unread?: boolean
  /** Why it could not be read, when `unread`. */
  unreadReason?: string
}

/** A pending connection request that was withdrawn for being too old. */
export interface WithdrawnInvite {
  name: string
  /** LinkedIn's own "Sent X ago" text, kept verbatim. */
  sentAgo: string
  ageDays: number
  withdrawnAt: number
  /** In a dry run, we identify but don't actually withdraw. */
  simulated: boolean
}

/**
 * The New Campaign form's fields, auto-saved as the user types and restored next time.
 * Deliberately excludes the uploaded CSV/prospect list — that always starts fresh so an
 * old list is never silently reused for a new campaign.
 */
export interface CampaignDraft {
  name: string
  type: CampaignType
  /** The single campaign-context box. See `CampaignConfig.contextText`. */
  contextText?: string
  goal: string
  commentGoal?: string
  toneMode: 'brief' | 'examples'
  toneBrief: string
  examples: string
  styleGuide: StyleGuide | null
  genericTemplate: string
  genericMessageTemplate?: string
  likeCriteria?: string
  commentCriteria?: string
  pitch?: PitchBrief
  dryRun: boolean
  withdrawStaleInvites: boolean
  withdrawOlderThanDays: number
  actions?: CampaignActions
  autoSendSafeComments?: boolean
  senderContext?: string
  model?: string
  deriveGoalFromName?: boolean
  /**
   * Manual column overrides for the prospect list.
   *
   * The prospect LIST is deliberately never saved with a setup, but the SHAPE of the file is a
   * different thing: the same export lands every month with the same awkward column names, and
   * re-mapping it by hand each time is exactly the chore this is meant to remove. A mapping naming
   * a column the next file does not have is dropped on load and reported, so a stale one degrades
   * to auto-detection rather than to silence.
   */
  columnMapping?: ColumnMapping
}

/**
 * A campaign setup saved BY NAME, so a configuration can be put down and picked up later without
 * creating a campaign.
 *
 * Distinct from the single auto-saved `campaignDraft`, which is just "what you had typed last
 * time" and gets overwritten as you type. These are deliberate, named, and only replaced when you
 * save over the same name.
 *
 * The prospect list is NOT part of it — same rule as the auto-save. A saved setup is the WAY you
 * run a campaign; silently pairing it with a months-old CSV is how the wrong people get messaged.
 */
export interface SavedCampaignSetup {
  id: string
  name: string
  savedAt: number
  draft: CampaignDraft
}

export type CampaignStatus = 'draft' | 'running' | 'paused' | 'halted' | 'done' | 'stopped'

/**
 * When the tool may act, and in which time zone. The zone is the user's working zone, which need
 * not be the laptop's: someone in India working US Eastern hours picks America/New_York.
 */
export interface ScheduleSettings {
  /** IANA zone name, e.g. "America/New_York". */
  timeZone: string
  /** First hour the tool may act (0–23), in `timeZone`. */
  startHour: number
  /** Hour it stops (1–24, exclusive), in `timeZone`. 24 = midnight at the end of the day. A value
   * below `startHour` is an overnight window. */
  endHour: number
}

/** Why the TOOL paused a campaign it will pick back up by itself. A pause the user made is never
 * one of these, and neither is a safety stop. */
export type AutoResumeWhy = 'sleep' | 'quit' | 'hours' | 'daily-limit' | 'ai-limit'

export interface AutoResume {
  /** Epoch ms at or after which the campaign resumes. */
  at: number
  why: AutoResumeWhy
  /** Consecutive automatic retries into the same AI usage limit, so they back off and then stop. */
  attempts: number
}

export interface Campaign {
  id: string
  config: CampaignConfig
  status: CampaignStatus
  /** Set when a circuit breaker trips. Requires a human to clear. */
  haltReason: string | null
  createdAt: number
  /** Set while a tool-made pause is waiting to resume by itself. Cleared by any user action on the
   * campaign (start, pause, stop, restart) and whenever it halts, stops or finishes. */
  autoResume?: AutoResume | null
}

export interface ActionRecord {
  id: string
  type: ActionType
  at: number
  campaignId: string | null
  prospectId: string | null
}

/** Outcome of asking the governor for permission to act. */
export type GovernorDecision =
  | { allow: true; waitMs: number }
  | { allow: false; reason: string; retryAt: number | null; halted: boolean }

export interface LimitUsage {
  invitesToday: number
  invitesThisWeek: number
  messagesToday: number
  profileViewsToday: number
  totalActionsToday: number
  /** Today's cap after jitter and the warm-up ramp are applied. */
  inviteCapToday: number
  weeklyInviteCap: number
  messageCapToday: number
  profileViewCapToday: number
  acceptanceRate: number | null
  withinWorkingHours: boolean
  halted: boolean
  haltReason: string | null
}

export interface AuthState {
  loggedIn: boolean
  tier: AccountTier
  memberName: string | null
  browserProfile: BrowserProfile
  /** Account age drives the warm-up ramp. Asked once at login. */
  accountAgeDays: number | null
  /** The name messages are sent FROM (the sending profile's owner). Given to the AI so it signs
   * as this person and never invents a sender name. */
  senderName: string | null
  /** The sender's ROLE at their company ("SDR", "Founder", "Partnerships Lead"). Without this the
   * AI guesses — and guessing "you run the company" puts a false claim in a stranger's inbox. */
  senderRole: string | null
  /** The sender's own company name. */
  senderCompany: string | null
  /** One line on what that company actually does, so the message can be concrete without inventing. */
  senderAbout: string | null
  /** Which CLI drafts the messages. Absent on older installs → Claude, which is what they used. */
  aiProvider?: AiProvider
}

/**
 * Who the messages come FROM. Every field is optional, and the drafter is told to use ONLY what is
 * present here — it must never infer a role or an ownership claim it was not given.
 */
export interface SenderProfile {
  name?: string
  role?: string
  company?: string
  about?: string
}

export interface LogEntry {
  at: number
  level: 'info' | 'warn' | 'error'
  message: string
  /** Which campaign this line belongs to. Undefined = a global/system line (login, CLI check). */
  campaignId?: string
  /** True for a "▸ Opened <name>'s profile" divider that starts a new per-profile segment. */
  segment?: boolean
}

/** A row that failed CSV validation, with the reason stated plainly. */
export interface CsvRejection {
  row: number
  reason: string
  raw: Record<string, string>
}

export interface CsvParseResult {
  accepted: Array<{
    name: string
    title: string
    company: string
    linkedinUrl: string
    transcript: string
    /** Set from WHICH column held the context: a transcript column → 'call'; a pointers/
     * research/context column → 'pointers' (we have not spoken to this person). */
    contextKind: ContextKind
    /** What KIND of thing the research is, when it is more than loose notes. 'job-post' means the
     * context is something they published — used to shape the message, never to imply contact. */
    signalKind?: SignalKind
    /** Agency vs the end company, when the list says so. Shapes what the message offers. */
    audience?: LeadAudience
    /** The job post's own LinkedIn permalink, when the list carries one. Lets the campaign reply
     * ON the post as well as messaging the person. */
    signalPostUrl?: string
    /** The campaign-plan persona this person was found for (campaign chat lists only). */
    persona?: string
    /** When the call happened (ms epoch), if the CSV had a call-date column. */
    callDate?: number
    /** The disposition/outcome tag from the CSV, if present. */
    disposition?: string
    /** Phone number(s) and email(s) from the CSV, for reference/copy in the dashboard. */
    phones?: string[]
    emails?: string[]
  }>
  /** How the accepted rows split by context kind — shown in the upload preview so the user can
   * verify before running that nobody will be messaged as if a call happened. */
  withTranscript?: number
  withPointers?: number
  /** Which CSV columns were recognised (null = not found). Surfaced in the upload preview so a
   * missing Transcript/Disposition column is visible immediately rather than silently degrading. */
  columns?: {
    name: string | null
    title: string | null
    company: string | null
    linkedin: string | null
    transcript: string | null
    pointers: string | null
    disposition: string | null
    callDate: string | null
    phones: string[]
    emails: string[]
    /** The columns a SIGNAL list is built from (a job-post export and the like). Null when the
     * file has no post column, which is every transcript/pointer list. */
    signal: {
      postText: string
      leadReason: string | null
      postUrl: string | null
      postedDate: string | null
      location: string | null
      /** The column that says agency vs direct, when one was found. */
      audience: string | null
    } | null
  }
  /** Every column header in the file, in file order. Drives the manual column-mapping dropdowns. */
  headers?: string[]
  /** Fields whose saved mapping named a column this file does not have, so they fell back to
   * auto-detection. Reported rather than silently applied — a stale mapping otherwise looks
   * exactly like missing data. */
  mappingDropped?: MappableField[]
  rejected: CsvRejection[]
  duplicatesRemoved: number
  /** Rows whose LinkedIn URL is behind a Google Sheet link, but Google isn't connected yet. */
  needsGoogle?: boolean
  /** How many rows reference a Google Sheet and are awaiting resolution. */
  pendingCount?: number
  /** How many rows had their LinkedIn URL resolved from a linked Google Sheet. */
  resolvedFromSheets?: number
}

export interface GoogleStatus {
  connected: boolean
}

// --- Campaign brain: inbox, reply planner, memory, campaign chat ---------------------

/** What a prospect's reply means, decided by the reply planner. */
export type ReplyCategory = 'interested' | 'not-now' | 'not-interested' | 'out-of-office' | 'wrong-person'

/**
 * Where an inbox item stands.
 *  - review: waiting for you (a drafted answer, or a flag like "wrong person")
 *  - scheduled: you approved the answer; it goes out at `sendAfter`
 *  - waiting: no reply now; it comes back for a follow-up at `followUpAt`
 *  - sent / closed / failed: finished
 */
export type InboxStatus = 'review' | 'scheduled' | 'waiting' | 'sent' | 'closed' | 'failed'

/** One unanswered reply from a campaign prospect, found by the inbox scanner. */
export interface InboxItem {
  id: string
  prospectId: string
  campaignId: string
  name: string
  linkedinUrl: string
  /** Everything they wrote after our last message, oldest first. */
  messages: string[]
  /** Hash of `messages`, so a re-scan of the same reply never adds it twice. */
  key: string
  detectedAt: number
  status: InboxStatus
  category: ReplyCategory | null
  /** One line from the planner: why it classified the reply this way. */
  reason: string
  /** The answer to send, when one is warranted. Editable before approval. */
  draft: string
  /** Validator findings on the draft, shown on the card. */
  warnings: string[]
  sendAfter?: number
  followUpAt?: number
  sentAt?: number
  /** Why a send failed, or a note on what happened. */
  note?: string
}

/** Never contact this person again, from any campaign. */
export interface DoNotContactEntry {
  linkedinUrl: string
  name: string
  reason: string
  at: number
}

/** The user's company, as every planning call sees it. */
export interface CompanyProfile {
  website: string
  /** What Claude read from the website, editable. */
  websiteSummary: string
  /** The user's own notes: what we sell, to whom, proof points, who we never approach. */
  notes: string
  updatedAt: number
}

/** A persona from a campaign plan, reusable from the persona library. */
export interface Persona {
  id: string
  name: string
  /** Title cluster, seniority, company type and size, region. */
  who: string
  whyTheyCare: string
  angle: string
  createdAt: number
}

/** One question in the planning round, with Claude's suggested answer. */
export interface PlanQuestion {
  id: string
  question: string
  suggested: string
}

/** Everything one campaign plan decided, kept so the next plan can learn from it. */
export interface CampaignIntelligence {
  id: string
  createdAt: number
  source: 'csv' | 'linkedin' | 'trellus' | 'sales-nav' | 'connections'
  request: string
  questions: Array<PlanQuestion & { answer: string }>
  personas: Persona[]
  /** Set once a campaign is created from this plan. */
  campaignId?: string
  campaignName?: string
}

/** What the campaign chat hands to the campaign builder. */
export interface ChatHandoff {
  draft: Partial<CampaignDraft>
  prospects: CsvParseResult['accepted']
  intelligenceId?: string
}

/** Outcomes for one persona across campaigns, for the memory screen and planning. */
export interface PersonaOutcome {
  persona: string
  sent: number
  accepted: number
  replied: number
  interested: number
  notInterested: number
  /** Under ~20 sends a result is "too early to tell", not a finding. */
  tooEarly: boolean
}

/** A lead request as Trellus's connector sends it (fields fixed by that API). */
export interface TrellusLeadRequest {
  id: string
  createdAt: number
  companies: Array<{ name: string; website: string; linkedin: string }>
  /** Job titles or keywords, comma-separated, as typed or as the AI suggested. */
  keywords: string
  /** The user's own words: who counts, who to skip, how to approach them. */
  instructions: string
  /** People Apollo already found at these companies, when it was searched. */
  people: Array<{ name: string; title: string; company: string; linkedin: string }>
}


/** A post kept in the Posts library: read from your feed, opened from a link, or pasted. */
export interface SavedPost {
  /** urn-based when known ("urn:li:activity:…"), otherwise a hash of the text — the dedupe key */
  id: string
  /** The post's own page, '' for a pasted snippet with no link */
  url: string
  authorName: string
  /** The author's profile (/in/…) or company page (/company/…), '' when unknown */
  authorUrl: string
  authorHeadline: string
  text: string
  /** null = LinkedIn didn't show a number (never guessed as 0) */
  likes: number | null
  comments: number | null
  reposts: number | null
  /** The comments LinkedIn showed under it, as read */
  visibleComments: Array<{ author: string; text: string }>
  /** LinkedIn's own age label when read ("3d"), '' otherwise */
  age: string
  source: 'feed' | 'link' | 'pasted'
  /** For feed finds: why it matched the research instructions */
  why: string
  /** The research instructions it was found under, '' when added by hand */
  research: string
  savedAt: number
}

/** A post the writer drafted, kept so the last few can be reopened. */
export interface WrittenPost {
  id: string
  instructions: string
  text: string
  usedAboutMe: boolean
  usedSaved: boolean
  at: number
}
