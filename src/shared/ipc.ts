// The contract between the renderer and the main process. Both sides import this, so a
// change to a channel name or payload shape is a compile error on whichever side didn't
// keep up — which is the whole point of sharing it.

import type { ColumnMapping } from './column-map.js'
import type {
  TrellusLeadRequest,
  SavedPost,
  WrittenPost,
  AiProvider,
  SavedCampaignSetup,
  AccountTier,
  Connection,
  ScannedConnection,
  AiUsageLive,
  AiUsageSummary,
  AuthState,
  Campaign,
  CampaignConfig,
  CampaignDraft,
  CsvParseResult,
  LimitUsage,
  LogEntry,
  Prospect,
  ScheduleSettings,
  SenderProfile,
  WithdrawnInvite,
  CampaignIntelligence,
  ChatHandoff,
  CompanyProfile,
  DoNotContactEntry,
  InboxItem,
  Persona,
  PersonaOutcome,
  ReplyCategory
} from './types.js'
import type { BriefKey, BriefPhase, BriefSource, CampaignBrief } from './brief.js'

type Accepted = CsvParseResult['accepted']
type Fail = { ok: false; reason: string }

/** Renderer → main. Every call is async and returns a typed result. */
export interface Api {
  // setup
  getAppState(): Promise<AppState>
  /** Verify the SELECTED drafting CLI is installed and logged in (drafting runs through it). */
  checkClaudeCli(): Promise<{ ok: boolean; reason?: string; version?: string }>
  /** Choose which command-line assistant drafts the messages. Returns a fresh check of the new
   * one, so the UI can report immediately whether it is actually usable. */
  setAiProvider(provider: AiProvider): Promise<{ ok: boolean; reason?: string; version?: string }>
  /**
   * Is each drafting CLI installed and runnable? Probes BOTH, so the campaign builder can show one
   * as ready and the other as unavailable rather than only knowing about the selected one.
   *
   * A version probe, not a full round-trip: this runs on page load and has to be quick. It answers
   * "is this CLI here", which is what decides whether the button can be pressed. Whether it then
   * drafts correctly is what `setAiProvider` reports when you actually pick it.
   */
  aiProviderStatus(): Promise<Record<AiProvider, { available: boolean; version: string | null; hint?: string }>>
  /** Named campaign setups: save the form as it stands, list them, load one back, delete one. The
   * prospect list is deliberately NOT part of a setup. */
  listCampaignSetups(): Promise<SavedCampaignSetup[]>
  saveCampaignSetup(name: string, draft: CampaignDraft): Promise<SavedCampaignSetup[]>
  deleteCampaignSetup(id: string): Promise<SavedCampaignSetup[]>
  setBrowserProfile(profile: AuthState['browserProfile']): Promise<void>
  setAccountAge(days: number): Promise<void>
  /** Manually set the LinkedIn plan (overrides auto-detection, which reads a fragile nav badge).
   * 'auto' restores detection. Affects the displayed tier and profile-view throughput only —
   * invite caps are identical across plans, and note-sending is decided from the live invite dialog. */
  setAccountTier(tier: AccountTier | 'auto'): Promise<void>
  /** Working hours and the time zone they are in. The governor acts only inside them, and daily
   * caps reset at midnight in that zone. */
  setSchedule(schedule: ScheduleSettings): Promise<{ ok: boolean; reason?: string }>
  /** Let campaigns the TOOL paused (laptop sleep, app quit, end of working hours, a daily limit)
   * resume by themselves. A pause or stop the user made, and any safety stop, always wait. */
  setAutoResumeEnabled(on: boolean): Promise<void>
  /** Open the installed app when you log in to the Mac. */
  setOpenAtLogin(on: boolean): Promise<{ ok: boolean; reason?: string }>
  /** The name messages are sent FROM, so the AI signs as this person and never invents a name. */
  setSenderName(name: string): Promise<void>
  /** Who the messages come FROM — name, role, company, and what that company does. Given to the AI
   * so it never guesses the sender's role or claims they own the company. */
  setSenderProfile(profile: SenderProfile): Promise<void>
  /** Read the SENDER's own LinkedIn profile and distil it into name/role/company/what-it-does.
   * Returned for review — never saved until the user confirms it. */
  readSenderProfile(): Promise<{ ok: boolean; reason?: string; profile?: SenderProfile }>
  /** Standing writing corrections learned from the user's own rewrites, applied to every draft. */
  getWritingLessons(): Promise<string[]>
  /** Forget one learned correction. */
  removeWritingLesson(note: string): Promise<void>

  /** Open a URL in the user's default browser (e.g. a prospect's profile, to check the chat). */
  openExternal(url: string): Promise<void>

  /** Reveal a debug log in the OS file manager (for sending backend detail when something goes
   * wrong). With a campaignId, writes and reveals a log for just that campaign; without one,
   * reveals the complete cross-campaign log. Returns the file's path. */
  revealLogs(campaignId?: string): Promise<string>

  // auth (God rule 2 — both paths)
  openLoginWindow(): Promise<void>
  /** Bring the LinkedIn window to the front (e.g. to solve a CAPTCHA that halted a run). */
  showLinkedInWindow(): Promise<void>
  /** Show the LinkedIn window if hidden/closed, hide it if visible. Returns the new visibility. */
  toggleLinkedInWindow(): Promise<boolean>
  loginWithPassword(email: string, password: string): Promise<{ ok: boolean; reason?: string }>
  importCookies(json: string): Promise<{ ok: boolean; reason?: string }>
  confirmManualLogin(): Promise<{ ok: boolean; reason?: string }>
  logout(): Promise<void>

  // csv (God rule 4 — validated, LinkedIn URL mandatory)
  /** Parse a prospect list. `mapping` is the user's manual column overrides; anything it does not
   * mention stays auto-detected. */
  parseCsv(content: string, mapping?: ColumnMapping): Promise<CsvParseResult & { error?: string }>
  /** Resolve Google-Sheet-link rows against a dial-sheet CSV the user downloaded (no login). */
  parseCsvWithReference(content: string, referenceCsv: string, mapping?: ColumnMapping): Promise<CsvParseResult & { error?: string }>

  // google (optional fallback for reading dial sheets — often blocked by Google)
  connectGoogle(): Promise<void>
  resolveWithGoogle(content: string, mapping?: ColumnMapping): Promise<CsvParseResult & { error?: string }>

  // campaign draft (auto-saved form settings; CSV is never part of it)
  getCampaignDraft(): Promise<CampaignDraft | null>
  saveCampaignDraft(draft: CampaignDraft): Promise<void>

  // campaigns
  createCampaign(config: CampaignConfig, prospects: CsvParseResult['accepted']): Promise<Campaign>
  listCampaigns(): Promise<Campaign[]>
  getProspects(campaignId: string): Promise<Prospect[]>
  getWithdrawnInvites(campaignId: string): Promise<WithdrawnInvite[]>
  startCampaign(campaignId: string): Promise<{ ok: boolean; reason?: string }>
  /** Pause a campaign: abort the runner and mark it 'paused'. Resumable via startCampaign. */
  pauseCampaign(campaignId: string): Promise<void>
  /** Stop a campaign for good: abort the runner, mark it 'stopped', and clear any safety
   * stop. Terminal — distinct from pause. */
  stopCampaignFully(campaignId: string): Promise<void>
  /** Restart a STOPPED (or done) campaign: put everything back in place, give previously-failed
   * prospects another try, and run again from where it left off. Sent/skipped prospects are left
   * as they are, so nobody is messaged twice. */
  restartCampaign(campaignId: string): Promise<{ ok: boolean; reason?: string }>
  /** Permanently delete a campaign and all its prospects. */
  deleteCampaign(campaignId: string): Promise<void>

  // review queue
  approveProspect(prospectId: string, editedText: string): Promise<void>
  skipProspect(prospectId: string): Promise<void>
  /** Post a comment that was held for review (optionally edited first). */
  approveComment(prospectId: string, editedText: string): Promise<{ ok: boolean; reason?: string }>
  /** Discard a held comment without posting it. */
  skipComment(prospectId: string): Promise<void>
  /** Regenerate a held comment with the reviewer's guidance ("mention X", "make it longer"). Passes
   * the same public-comment validator; returns the new text on success. `scope: 'global'` also saves the note as a standing instruction for every future draft AND
   * flags every other waiting draft as out of date; `'one'` changes only this comment. */
  redraftComment(
    prospectId: string,
    note: string,
    scope?: 'global' | 'one'
  ): Promise<{ ok: boolean; reason?: string; text?: string; rationale?: string }>
  /** Tell Claude what was wrong with a held draft and rewrite it. The note is remembered for
   * this person, so the same complaint never has to be made twice. */
  redraftProspect(prospectId: string, note: string, scope?: 'global' | 'one'): Promise<{ ok: boolean; reason?: string; text?: string }>
  /** Redraft a waiting item with the CURRENT global instructions — no new note. What the
   * "Update with new instructions" button on an out-of-date draft calls. */
  applyNewInstructions(prospectId: string): Promise<{ ok: boolean; reason?: string; text?: string }>
  /** Put a skipped/failed/blocked prospect back in the queue to be re-processed from scratch. */
  requeueProspect(prospectId: string): Promise<void>

  // queue management (before/while a campaign is idle)
  /** Save an edited draft for a queued prospect (typically while paused): the exact text will be
   * sent on resume — no re-draft, no re-validation. Unlike approveProspect, this does NOT
   * auto-resume the campaign, so several drafts can be edited before resuming. */
  editProspectDraft(prospectId: string, editedText: string): Promise<void>

  /**
   * Change a campaign's settings after it has started — goal, tone, templates, which actions it
   * takes, which model writes it.
   *
   * Refused while the campaign is RUNNING: the runner reads the config per prospect, so editing
   * underneath it would mean some people in one run were written to one brief and the rest to
   * another, with no record of which. Pause first, edit, resume.
   *
   * `name`, `type` and the per-disposition action map are not patchable — those describe the list
   * that was imported and what it was drafted against.
   *
   * Drafts already waiting are flagged STALE rather than silently rewritten, reusing the same
   * mechanism as a global rewrite instruction: a draft you have already read must not change under
   * you. `staleDrafts` says how many now offer to be redrafted.
   */
  updateCampaignConfig(
    campaignId: string,
    patch: Partial<CampaignConfig>
  ): Promise<{ ok: boolean; reason?: string; campaign?: Campaign; staleDrafts?: number }>
  /** Remove a prospect from the campaign entirely. */
  removeProspect(prospectId: string): Promise<void>
  /** Move a prospect earlier or later in the send order. */
  moveProspect(prospectId: string, direction: 'up' | 'down'): Promise<void>
  /** Attach free-text notes to a prospect for the AI to use when drafting. */
  setProspectExtraInfo(prospectId: string, text: string): Promise<void>

  // invite cleanup (standalone — withdraw stale pending invites, no campaign needed)
  /** Read the last N people in your LinkedIn connections list (newest first) and return their
   * name and profile link. One page, scrolled — it visits nobody's profile. */
  readConnections(opts: {
    max: number
    /** Optional window on WHEN you connected (ms epoch). Newest-first means a `fromMs` also lets
     * the scroll stop early instead of always grinding to `max`. */
    fromMs?: number
    toMs?: number
  }): Promise<{ ok: boolean; reason?: string; connections?: Connection[]; undated?: number }>
  /** Stop a connections read that is still scrolling. */
  stopReadConnections(): Promise<void>

  /**
   * Open each of these profiles and sweep it for keywords, returning who mentioned what and where.
   *
   * Unlike `readConnections` — one list page, nobody's profile visited — this is one real page
   * visit per person, so every visit is asked of the governor and counted against the daily
   * profile-view cap. It stops cleanly when the cap runs out and reports how far it got rather
   * than pushing through, because pushing through is the behaviour that gets an account limited.
   */
  scanConnectionsForKeywords(opts: {
    connections: Connection[]
    /** Raw keyword box text — commas and newlines separate, spaces do not (so a phrase stays one). */
    keywords: string
    /** Hard ceiling on profiles opened in this run, on top of whatever the governor allows. */
    max: number
  }): Promise<{
    ok: boolean
    reason?: string
    results?: ScannedConnection[]
    /** How many profiles were actually opened. */
    visited?: number
    /** Set when the sweep ended early, naming why (daily cap, stopped, safety halt). */
    stoppedEarly?: string
  }>
  /** Stop a keyword sweep that is part-way through. Whatever it has already read is kept. */
  stopScanConnections(): Promise<void>

  previewStaleInvites(olderThanDays: number): Promise<{ ok: boolean; count?: number; reason?: string }>
  startWithdrawInvites(olderThanDays: number): Promise<{ ok: boolean; reason?: string }>
  stopWithdrawInvites(): Promise<void>
  getStandaloneWithdrawn(): Promise<WithdrawnInvite[]>

  /** READ-ONLY: show exactly what personalization the tool would take from the LinkedIn profile
   * currently open in the LinkedIn window. Reads the page you are already on; navigates nothing. */
  previewPersonalization(): Promise<{ ok: boolean; url?: string; text?: string; reason?: string }>

  /** READ-ONLY: read the Sales Navigator saved list the user currently has open, and return it
   * as importable prospects. The tool never navigates Sales Navigator itself — see
   * OVERVIEW.md; programmatic navigation there revokes the session. */
  readSalesNavList(): Promise<{
    ok: boolean
    reason?: string
    listName?: string
    reportedTotal?: number | null
    found?: number
    accepted?: CsvParseResult['accepted']
  }>

  /** READ-ONLY: describe whatever page is currently open in the LinkedIn window, for learning
   * an unfamiliar surface's markup without the tool navigating there itself. Clicks nothing. */
  inspectCurrentPage(campaignId?: string): Promise<string>

  /** Token usage for one campaign, broken down by call type and by prospect. */
  getAiUsage(campaignId: string): Promise<AiUsageSummary>
  /** The live cost readout: this session's spend plus the running campaign's. */
  getAiUsageLive(): Promise<AiUsageLive>

  // inbox: replies from campaign prospects (Campaign brain, steps 1–2)
  getInbox(): Promise<InboxView>
  /** Check the inbox now. Refused while a campaign is running: it checks between prospects then. */
  scanInboxNow(): Promise<{ ok: boolean; reason?: string; newReplies?: number }>
  /** Approve an answer (optionally edited). It is sent hours later, never straight away. */
  approveInboxReply(id: string, text: string): Promise<{ ok: boolean; reason?: string; sendAfter?: number }>
  dismissInboxItem(id: string): Promise<void>
  /** Correct the planner's reading of a reply; the rule for the new category is applied. */
  setInboxCategory(id: string, category: ReplyCategory): Promise<void>
  setInboxScanEnabled(on: boolean): Promise<void>
  removeDoNotContact(linkedinUrl: string): Promise<void>

  // tool memory (Campaign brain, step 4)
  getMemory(): Promise<MemoryView>
  saveCompanyProfile(profile: Omit<CompanyProfile, 'updatedAt'>): Promise<CompanyProfile>
  /** Read the company website and summarise it. Returned for review, not saved. */
  readCompanyWebsite(url: string): Promise<{ ok: boolean; reason?: string; summary?: string }>
  deletePersona(id: string): Promise<Persona[]>
  deleteIntelligence(id: string): Promise<void>

  // the campaign brief chat (New campaign)
  /** One turn of the brief conversation. Stateless: the screen holds the conversation and brief. */
  briefTurn(input: {
    messages: Array<{ role: 'user' | 'assistant'; text: string }>
    brief: CampaignBrief
    sources: Partial<Record<BriefKey, BriefSource>>
    phase: BriefPhase
    people: Accepted
  }): Promise<{ ok: true; reply: string; brief: CampaignBrief; sources: Partial<Record<BriefKey, BriefSource>>; phase: BriefPhase; changed: BriefKey[] } | Fail>
  /** Drop people already in a campaign or on do-not-contact, and fold in Trellus when connected. */
  preparePeople(rows: Accepted, opts?: { skipTrellus?: boolean }): Promise<{ accepted: Accepted; duplicates: number; trellus?: { matched: number; withCalls: number; error?: string } }>
  /** People from a LinkedIn people search: one governed page view per results page. */
  searchLinkedInPeople(opts: { keywords: string; pages: number; network?: Array<'F' | 'S' | 'O'> }): Promise<{ ok: true; rows: Accepted; pagesRead: number; stoppedEarly?: string } | Fail>
  /** "Find more people at these companies" requests sent from Trellus, not yet picked up. */
  trellusLeadRequests(): Promise<{ ok: true; requests: TrellusLeadRequest[] } | Fail>
  /** Search LinkedIn at each company in a request (governed like any search), keep people whose
   *  headline names the company, drop anyone Trellus already has, and hand back the instructions. */
  runTrellusLeadRequest(opts: { id: string; pagesPerCompany: number }): Promise<{ ok: true; rows: Accepted; instructions: string; companiesSearched: number; companies: number; offTarget: number; known: number; stoppedEarly?: string } | Fail>
  // Posts: the writer and its library
  /** Write a LinkedIn post (copy only, nothing is published). A redraft passes the previous text. */
  writePost(opts: { instructions: string; useAboutMe: boolean; useSaved: boolean; previous?: string; revisionNote?: string }): Promise<{ ok: true; post: WrittenPost } | Fail>
  writtenPosts(): Promise<WrittenPost[]>
  listSavedPosts(): Promise<SavedPost[]>
  removeSavedPost(id: string): Promise<void>
  /** Read the home feed (one governed page view), keep the posts that fit the instructions. Stop with stopScanConnections. */
  researchFeed(opts: { instructions: string; max: number }): Promise<{ ok: true; read: number; matched: number; saved: number; stopped: boolean } | Fail>
  /** Pasted post links (each opened and read, governed) and copied post text (saved as is). */
  addPosts(input: string): Promise<{ ok: true; saved: number; links: number; alreadySaved: number; failed: string[]; stoppedEarly?: string } | Fail>
  /** People from Trellus who have a LinkedIn profile, with their call history. */
  trellusPeople(filters: { dispositions?: string[]; calledFrom?: number; calledTo?: number; text?: string; limit?: number }): Promise<{ ok: true; rows: Accepted; total: number } | Fail>
  /** Create the campaign from a finished brief, and remember the brief for next time. */
  buildCampaignFromBrief(input: { config: CampaignConfig; prospects: Accepted; brief: CampaignBrief; source: CampaignIntelligence['source']; request: string }): Promise<Campaign>
  /** Open the brief in the detailed form instead (column mapping, per-disposition actions…). */
  openBriefInForm(input: { draft: Partial<CampaignDraft>; prospects: Accepted }): Promise<void>
  /** The campaign builder picks up what the chat handed over, once. */
  takeChatHandoff(): Promise<ChatHandoff | null>

  // Trellus connector
  /** Save a connection code from Trellus → Share → LinkedIn tool, and test it. Empty disconnects. */
  setTrellusConnection(code: string): Promise<{ ok: boolean; reason?: string }>
  trellusStatus(): Promise<{ connected: boolean; ok?: boolean; reason?: string; people?: number; withLinkedin?: number; updatedAt?: number; dispositions?: Array<{ name: string; count: number }> }>

  // safety
  getUsage(): Promise<LimitUsage>
  clearHalt(): Promise<void>
  getLogs(): Promise<LogEntry[]>
}

/** A snapshot of everything the UI needs to render the current screen on load. */
export interface AppState {
  /** The app's own version, so you can confirm which build is installed. */
  appVersion: string
  /** True if the SELECTED drafting CLI is installed and runnable (drafting depends on it). */
  claudeCliAvailable: boolean
  claudeCliVersion: string | null
  /** Which CLI is drafting, its display name, and whether it reports token usage (Codex does not,
   * so the usage card says "not reported" rather than showing a zero as if it were measured). */
  aiProvider: AiProvider
  aiProviderLabel: string
  aiReportsUsage: boolean
  /** The Claude account the CLI is signed in as (so you can confirm WHOSE plan is drafting). Null
   * if it can't be read. */
  claudeAccount: ClaudeAccount | null
  /** The user's manual plan override ('auto' = use detection). Shown selected in Setup. */
  accountTierOverride: AccountTier | 'auto'
  encryptionAvailable: boolean
  auth: AuthState
  /** The working hours in force, plus the laptop's own zone for the picker's default. */
  schedule: ScheduleSettings & { systemTimeZone: string }
  autoResumeEnabled: boolean
  openAtLogin: boolean
  /** False in development, where a login item would register the bare Electron binary. */
  canOpenAtLogin: boolean
  /** A Trellus connection code is saved (the key itself never reaches the screen). */
  trellusConnected: boolean
  inboxScanEnabled: boolean
}

export interface InboxView {
  items: InboxItem[]
  doNotContact: DoNotContactEntry[]
  lastScanAt: number | null
  nextScanAt: number | null
  scanEnabled: boolean
}

export interface MemoryView {
  company: CompanyProfile | null
  personas: Persona[]
  intelligence: CampaignIntelligence[]
  outcomes: PersonaOutcome[]
}

/** The signed-in Claude account, read from the CLI's own config. */
export interface ClaudeAccount {
  email: string | null
  displayName: string | null
  organization: string | null
  /** e.g. "Claude Max", "Claude Pro". */
  plan: string | null
}

/** main → renderer, pushed events (not request/response). */
export interface Events {
  'prospect:update': Prospect
  'campaign:progress': { done: number; total: number; waitingUntil: number | null; note: string }
  'usage:update': LimitUsage
  /** Live AI spend — pushed whenever a Claude call completes, for the rail's cost counter. */
  'ai:usage': AiUsageLive
  'log': LogEntry
  'auth:update': AuthState
  /** Live progress of the standalone invite-cleanup action. */
  'withdraw:progress': { message: string; running: boolean; total: number }
  /** Live count while the connections list is being scrolled. */
  'connections:progress': { found: number; target: number }
  /** One profile finished in a keyword sweep: who, how far through, and whether they matched. */
  'connections:scan': {
    done: number
    total: number
    name: string
    matched: boolean
    /** Where the keywords were found, for the live line — empty when nothing matched. */
    where: string
  }
  /** A one-off popup for the user — e.g. the campaign paused because a daily limit was hit. */
  'campaign:notice': { title: string; message: string }
  /** Live line while posts are read from the feed or from links. */
  'posts:progress': { message: string; found: number; target: number }
  /** The inbox changed; `waiting` is how many replies need you. */
  'inbox:update': { waiting: number }
}

export const CHANNELS = {
  invoke: 'api:invoke',
  event: 'api:event'
} as const
