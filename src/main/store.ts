// Durable state: campaigns, prospects, and the action ledger the governor reasons over.
//
// Backed by JSON files with atomic writes (write temp, then rename), held in memory and
// flushed on change. This is deliberate: a native SQLite binding needs an ABI rebuild
// against Electron and is the most common reason an Electron app won't start. At this
// volume (hundreds to low thousands of rows) an in-memory index is fine, and everything
// goes through the Store interface, so SQLite can replace it later without touching a
// single caller.

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { SavedCampaignSetup,
  CampaignIntelligence,
  ChatHandoff,
  CompanyProfile,
  DoNotContactEntry,
  InboxItem,
  Persona,
  AutoResume,
  AiUsageRecord,
  AiUsageSummary,
  ActionRecord,
  ActionType,
  Campaign,
  CampaignConfig,
  CampaignDraft,
  CampaignStatus,
  LogEntry,
  Prospect,
  SavedPost,
  WithdrawnInvite,
  WrittenPost
} from '../shared/types.js'
import { postKey } from '../shared/posts.js'
import { profileKey } from './driver/selectors.js'

interface Db {
  campaigns: Campaign[]
  prospects: Prospect[]
  actions: ActionRecord[]
  /** Invite outcomes, for the acceptance-rate circuit breaker. */
  invites: Array<{ prospectId: string; sentAt: number; accepted: boolean; acceptedAt?: number }>
  logs: LogEntry[]
  halt: { halted: boolean; reason: string | null }
  /** The last-used New Campaign form settings, auto-saved as the user types. */
  campaignDraft: CampaignDraft | null
  /** Named campaign setups the user saved deliberately, newest first. */
  savedSetups: SavedCampaignSetup[]
  /** Stale pending invites withdrawn during each campaign, for the download list. */
  withdrawnByCampaign: Record<string, WithdrawnInvite[]>
  /** Result of the standalone "clean up invites now" action, for its download. */
  standaloneWithdrawn: WithdrawnInvite[]
  /** Every Claude call's token usage, attributed to a campaign and prospect. */
  aiUsage: AiUsageRecord[]
  /**
   * Writing lessons learned from the user's own rewrites. Every time they tell the AI what to fix
   * about a draft, that instruction is kept here and applied to EVERY later draft — so the same
   * correction never has to be made twice. Newest first.
   */
  writingLessons: Array<{ note: string; at: number }>
  /** Unanswered replies from campaign prospects, found by the inbox scanner. Newest first. */
  inbox: InboxItem[]
  /** People never to contact again, from any campaign. */
  doNotContact: DoNotContactEntry[]
  /** When the inbox was last checked and is next due, and when an inbox reply last went out. */
  inboxMeta: { lastScanAt: number | null; nextScanAt: number | null; lastReplySentAt: number | null }
  /** Tool memory: the company, reusable personas, and what each campaign plan decided. */
  companyProfile: CompanyProfile | null
  personas: Persona[]
  intelligence: CampaignIntelligence[]
  /** A campaign the chat finished planning, waiting for the campaign builder to pick it up. */
  chatHandoff: ChatHandoff | null
  /** The Posts library: posts found in the feed or added by hand, as examples for the writer. */
  savedPosts: SavedPost[]
  /** Posts the writer drafted, newest first, the last 20. */
  writtenPosts: WrittenPost[]
}

/** Stable key for a set of reply messages, so re-scanning the same reply never adds it twice. */
function replyKey(messages: string[]): string {
  return createHash('sha1').update(messages.map((m) => m.replace(/\s+/g, ' ').trim()).join('\n')).digest('hex')
}

const EMPTY: Db = {
  campaigns: [],
  prospects: [],
  actions: [],
  invites: [],
  logs: [],
  halt: { halted: false, reason: null },
  campaignDraft: null,
  savedSetups: [],
  withdrawnByCampaign: {},
  standaloneWithdrawn: [],
  aiUsage: [],
  writingLessons: [],
  inbox: [],
  doNotContact: [],
  inboxMeta: { lastScanAt: null, nextScanAt: null, lastReplySentAt: null },
  companyProfile: null,
  personas: [],
  intelligence: [],
  chatHandoff: null,
  savedPosts: [],
  writtenPosts: []
}

/** Add up the token columns for a set of calls, so cost can be derived from them. */
function sumTokens(rows: AiUsageRecord[]): {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
} {
  return {
    inputTokens: rows.reduce((n, r) => n + r.inputTokens, 0),
    outputTokens: rows.reduce((n, r) => n + r.outputTokens, 0),
    cacheReadTokens: rows.reduce((n, r) => n + r.cacheReadTokens, 0),
    cacheCreationTokens: rows.reduce((n, r) => n + r.cacheCreationTokens, 0)
  }
}

export class Store {
  private db: Db = structuredClone(EMPTY)
  private readonly file: string
  private flushTimer: NodeJS.Timeout | null = null
  /** Injected so tests can control action timestamps (e.g. to age invites out of the window). */
  private readonly now: () => number

  /** `dir` and `now` are injected rather than read from Electron so this is unit-testable. */
  constructor(dir: string, now: () => number = Date.now) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    this.file = join(dir, 'store.json')
    this.now = now
    this.load()
  }

  private load(): void {
    if (!existsSync(this.file)) return
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Db>
      this.db = { ...structuredClone(EMPTY), ...parsed }
    } catch {
      // A corrupt store must not brick the app. Start clean; the old file stays on disk.
      renameSync(this.file, `${this.file}.corrupt-${Date.now()}`)
      this.db = structuredClone(EMPTY)
    }
  }

  /** Debounced so a burst of writes during a send doesn't hammer the disk. */
  private flush(): void {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.flushNow()
    }, 200)
  }

  flushNow(): void {
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(this.db), 'utf8')
    renameSync(tmp, this.file) // atomic: a crash mid-write can't truncate the real file
  }

  // --- campaigns ---------------------------------------------------------------

  createCampaign(campaign: Omit<Campaign, 'id' | 'createdAt'>): Campaign {
    const created: Campaign = { ...campaign, id: randomUUID(), createdAt: Date.now() }
    this.db.campaigns.push(created)
    this.flush()
    return created
  }

  listCampaigns(): Campaign[] {
    return [...this.db.campaigns].sort((a, b) => b.createdAt - a.createdAt)
  }

  getCampaign(id: string): Campaign | undefined {
    return this.db.campaigns.find((c) => c.id === id)
  }

  setCampaignStatus(id: string, status: CampaignStatus, haltReason: string | null = null): void {
    const c = this.getCampaign(id)
    if (!c) return
    c.status = status
    c.haltReason = haltReason
    // Only a paused campaign can be waiting to resume by itself. A safety stop in particular must
    // never carry a pending auto-resume through to after a human clears it.
    if (status === 'halted' || status === 'stopped' || status === 'done') c.autoResume = null
    this.flush()
  }

  /** Schedule (or with null, cancel) a tool-made pause picking itself back up. */
  setCampaignAutoResume(id: string, autoResume: AutoResume | null): void {
    const c = this.getCampaign(id)
    if (!c) return
    c.autoResume = autoResume
    this.flush()
  }

  /**
   * Change a running campaign's settings without rebuilding it.
   *
   * Merges a partial config over the stored one. The campaign's identity is deliberately NOT
   * patchable here — `name` and `type` are what the prospects were imported and drafted against,
   * and `dispositionActions` was computed from the list that was uploaded. Changing those after
   * the fact would leave a campaign whose people no longer match what it says it is.
   *
   * Returns the updated campaign, or undefined when there is no such campaign.
   */
  updateCampaignConfig(id: string, patch: Partial<CampaignConfig>): Campaign | undefined {
    const c = this.getCampaign(id)
    if (!c) return undefined
    const { name: _name, type: _type, dispositionActions: _dispo, ...allowed } = patch
    c.config = { ...c.config, ...allowed }
    this.flush()
    return c
  }

  /** Permanently remove a campaign and everything tied to it: its prospects, their invite
   * ledger rows, and its withdrawn-invite list. */
  deleteCampaign(id: string): void {
    const prospectIds = new Set(this.db.prospects.filter((p) => p.campaignId === id).map((p) => p.id))
    this.db.campaigns = this.db.campaigns.filter((c) => c.id !== id)
    this.db.prospects = this.db.prospects.filter((p) => p.campaignId !== id)
    this.db.invites = this.db.invites.filter((i) => !prospectIds.has(i.prospectId))
    delete this.db.withdrawnByCampaign[id]
    this.flush()
  }

  // --- prospects ---------------------------------------------------------------

  addProspects(rows: Array<Omit<Prospect, 'id' | 'updatedAt'>>): Prospect[] {
    const created = rows.map((r) => ({ ...r, id: randomUUID(), updatedAt: Date.now() }))
    this.db.prospects.push(...created)
    this.flush()
    return created
  }

  listProspects(campaignId: string): Prospect[] {
    return this.db.prospects.filter((p) => p.campaignId === campaignId)
  }

  getProspect(id: string): Prospect | undefined {
    return this.db.prospects.find((p) => p.id === id)
  }

  updateProspect(id: string, patch: Partial<Prospect>): void {
    const p = this.getProspect(id)
    if (!p) return
    Object.assign(p, patch, { updatedAt: Date.now() })
    this.flush()
  }

  /** Remove a single prospect (and its invite-ledger rows) — for pruning the queue. */
  removeProspect(id: string): void {
    this.db.prospects = this.db.prospects.filter((p) => p.id !== id)
    this.db.invites = this.db.invites.filter((i) => i.prospectId !== id)
    this.flush()
  }

  /** Move a prospect one slot earlier ('up') or later ('down') within its campaign. The
   * runner processes prospects in array order, so this reorders the send queue. A QUEUED
   * prospect swaps with its nearest QUEUED neighbour — skipping over sent/skipped/failed rows —
   * so one click always visibly reorders the queue (the dashboard groups those other rows away
   * from the queue, and a swap with, say, an already-sent row would change nothing the runner
   * or the user can see). */
  moveProspect(id: string, direction: 'up' | 'down'): void {
    const idx = this.db.prospects.findIndex((p) => p.id === id)
    if (idx === -1) return
    const self = this.db.prospects[idx]!
    const campaignId = self.campaignId
    const queued = (p: Prospect): boolean => p.status === 'pending' || p.status === 'sending'
    // Find the nearest matching neighbour in the SAME campaign in the requested direction.
    const step = direction === 'up' ? -1 : 1
    let j = idx + step
    while (
      j >= 0 &&
      j < this.db.prospects.length &&
      (this.db.prospects[j]!.campaignId !== campaignId || (queued(self) && !queued(this.db.prospects[j]!)))
    ) {
      j += step
    }
    if (j < 0 || j >= this.db.prospects.length) return // already at the edge
    const arr = this.db.prospects
    ;[arr[idx], arr[j]] = [arr[j]!, arr[idx]!]
    this.flush()
  }

  // --- action ledger -----------------------------------------------------------
  // This is what makes rule 5 enforceable across restarts: the governor reads its
  // limits from here, not from process memory.

  recordAction(type: ActionType, campaignId: string | null, prospectId: string | null): void {
    this.db.actions.push({ id: randomUUID(), type, at: this.now(), campaignId, prospectId })
    this.flush()
  }

  countActionsSince(type: ActionType, since: number): number {
    return this.db.actions.filter((a) => a.type === type && a.at >= since).length
  }

  countAllActionsSince(since: number): number {
    return this.db.actions.filter((a) => a.at >= since && a.type !== 'noise').length
  }

  // --- invite outcomes (acceptance-rate breaker) --------------------------------

  recordInviteSent(prospectId: string): void {
    this.db.invites.push({ prospectId, sentAt: this.now(), accepted: false })
    this.flush()
  }

  /** Returns true only if this flipped a PENDING invite to accepted (so callers can count the
   * newly-detected ones rather than re-reporting everything every scan). */
  markInviteAccepted(prospectId: string): boolean {
    const invite = this.db.invites.find((i) => i.prospectId === prospectId)
    if (!invite || invite.accepted) return false
    invite.accepted = true
    invite.acceptedAt = this.now()
    this.flush()
    return true
  }

  /** Invites still waiting. LinkedIn expires an unanswered invite after about six months, so older
   *  ones stop counting even when the tool never saw how they ended. */
  pendingInviteCount(): number {
    const since = this.now() - 183 * 24 * 60 * 60 * 1000
    return this.db.invites.filter((i) => !i.accepted && i.sentAt >= since).length
  }

  // --- AI token accounting -------------------------------------------------------
  // Recorded straight from the `claude` CLI's own envelope — never estimated — so the numbers
  // shown are what actually happened.

  recordAiUsage(record: AiUsageRecord): void {
    this.db.aiUsage.push(record)
    // Bounded like the logs: keep the most recent slice so the file can't grow without limit on a
    // machine that runs campaigns for months.
    if (this.db.aiUsage.length > 20_000) this.db.aiUsage = this.db.aiUsage.slice(-15_000)
    this.flush()
  }

  /** Totals for every AI call since a moment in time — used for the live session counter. */
  aiUsageSince(since: number): { calls: number; tokens: number } {
    const rows = this.db.aiUsage.filter((r) => r.at >= since)
    return {
      calls: rows.length,
      tokens: rows.reduce((n, r) => n + r.inputTokens + r.outputTokens, 0)
    }
  }

  /** Everything spent on one campaign, broken down by what it was spent on and on whom. */
  aiUsageForCampaign(campaignId: string): AiUsageSummary {
    const rows = this.db.aiUsage.filter((r) => r.campaignId === campaignId)
    const names = new Map(this.listProspects(campaignId).map((p) => [p.id, p.name]))

    const sum = (list: AiUsageRecord[]): Omit<AiUsageSummary, 'byKind' | 'byProspect'> => {
      return { totalCalls: list.length, ...sumTokens(list) }
    }

    const kinds = [...new Set(rows.map((r) => r.kind))]
    const byKind = kinds
      .map((kind) => {
        const list = rows.filter((r) => r.kind === kind)
        const s = sum(list)
        return { kind, calls: s.totalCalls, inputTokens: s.inputTokens, outputTokens: s.outputTokens }
      })
      .sort((a, b) => b.calls - a.calls)

    const prospectIds = [...new Set(rows.map((r) => r.prospectId).filter((id): id is string => !!id))]
    const byProspect = prospectIds
      .map((prospectId) => {
        const list = rows.filter((r) => r.prospectId === prospectId)
        const s = sum(list)
        return {
          prospectId,
          name: names.get(prospectId) ?? '(removed prospect)',
          calls: s.totalCalls,
          inputTokens: s.inputTokens,
          outputTokens: s.outputTokens,
          cacheReadTokens: s.cacheReadTokens
        }
      })
      .sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens))

    return { ...sum(rows), byKind, byProspect }
  }

  // --- global halt (circuit breaker) --------------------------------------------
  // Deliberately global and persisted: a tripped breaker survives a restart, because
  // "restart the app" must never be a way to bypass a safety stop.

  halt(reason: string): void {
    this.db.halt = { halted: true, reason }
    this.log('error', `HALTED: ${reason}`)
    this.flushNow()
  }

  clearHalt(): void {
    this.db.halt = { halted: false, reason: null }
    this.log('info', 'Halt cleared by user')
    this.flush()
  }

  haltState(): { halted: boolean; reason: string | null } {
    return { ...this.db.halt }
  }

  // --- logs ---------------------------------------------------------------------

  log(level: LogEntry['level'], message: string, opts?: { campaignId?: string; segment?: boolean }): void {
    const entry: LogEntry = { at: Date.now(), level, message }
    if (opts?.campaignId) entry.campaignId = opts.campaignId
    if (opts?.segment) entry.segment = true
    this.db.logs.push(entry)
    if (this.db.logs.length > 2000) this.db.logs = this.db.logs.slice(-1000)
    this.flush()
  }

  recentLogs(n = 200): LogEntry[] {
    return this.db.logs.slice(-n)
  }

  // --- campaign draft (auto-saved New Campaign form) ----------------------------

  /** Writing lessons the user has taught the tool by rewriting drafts. Newest first. */
  writingLessons(): string[] {
    return (this.db.writingLessons ?? []).map((l) => l.note)
  }

  /**
   * Remember a correction the user made. Deduped case-insensitively (re-teaching the same lesson
   * just refreshes it) and capped, so the guidance stays a short, sharp list rather than an
   * ever-growing wall that dilutes the prompt.
   */
  addWritingLesson(note: string): void {
    const clean = note.trim()
    if (clean.length < 3) return
    const key = clean.toLowerCase()
    const rest = (this.db.writingLessons ?? []).filter((l) => l.note.trim().toLowerCase() !== key)
    this.db.writingLessons = [{ note: clean, at: this.now() }, ...rest].slice(0, 20)
    this.flush()
  }

  /** Forget one lesson (the user disagreed with it, or it no longer applies). */
  removeWritingLesson(note: string): void {
    const key = note.trim().toLowerCase()
    this.db.writingLessons = (this.db.writingLessons ?? []).filter((l) => l.note.trim().toLowerCase() !== key)
    this.flush()
  }

  getCampaignDraft(): CampaignDraft | null {
    return this.db.campaignDraft
  }

  setCampaignDraft(draft: CampaignDraft): void {
    this.db.campaignDraft = draft
    this.flush()
  }

  // --- named campaign setups ------------------------------------------------------

  savedSetups(): SavedCampaignSetup[] {
    return [...(this.db.savedSetups ?? [])].sort((a, b) => b.savedAt - a.savedAt)
  }

  /** Save (or replace) a setup under `name`. Saving over the same name updates it in place rather
   * than growing a pile of near-identical entries. */
  saveSetup(name: string, draft: CampaignDraft): SavedCampaignSetup {
    const clean = name.trim() || 'Untitled setup'
    const list = this.db.savedSetups ?? (this.db.savedSetups = [])
    const existing = list.find((s) => s.name.toLowerCase() === clean.toLowerCase())
    const entry: SavedCampaignSetup = {
      id: existing?.id ?? randomUUID(),
      name: clean,
      savedAt: this.now(),
      draft
    }
    if (existing) list[list.indexOf(existing)] = entry
    else list.unshift(entry)
    this.flush()
    return entry
  }

  /**
   * Flag every OTHER waiting draft in a campaign as predating a new global instruction.
   *
   * Only drafts that still exist and are still yours to decide on: sent and skipped rows are
   * history, and a queued row with no draft yet will simply be written with the new instructions
   * when its turn comes.
   */
  markDraftsStale(campaignId: string, exceptProspectId: string): number {
    let marked = 0
    for (const p of this.db.prospects) {
      if (p.campaignId !== campaignId || p.id === exceptProspectId) continue
      const hasDraft = !!(p.connectionNote || p.directMessage || p.pendingComment)
      const decidable = p.status === 'needs-review' || p.status === 'pending'
      if (!hasDraft || !decidable) continue
      p.instructionsStale = true
      p.updatedAt = Date.now()
      marked++
    }
    if (marked > 0) this.flush()
    return marked
  }

  deleteSetup(id: string): void {
    this.db.savedSetups = (this.db.savedSetups ?? []).filter((s) => s.id !== id)
    this.flush()
  }

  // --- withdrawn invites (per campaign) -----------------------------------------

  setWithdrawnInvites(campaignId: string, invites: WithdrawnInvite[]): void {
    this.db.withdrawnByCampaign[campaignId] = invites
    this.forgetWithdrawn(invites)
    this.flush()
  }

  /** A real withdrawal ends the invite, so it no longer counts as pending. Matched by name: the
   *  Sent page shows names, not profile links. */
  private forgetWithdrawn(invites: WithdrawnInvite[]): void {
    const names = new Set(invites.filter((w) => !w.simulated).map((w) => w.name.trim().toLowerCase()))
    if (!names.size) return
    this.db.invites = this.db.invites.filter((i) => i.accepted || !names.has((this.getProspect(i.prospectId)?.name ?? '').trim().toLowerCase()))
  }

  getWithdrawnInvites(campaignId: string): WithdrawnInvite[] {
    return this.db.withdrawnByCampaign[campaignId] ?? []
  }

  setStandaloneWithdrawn(invites: WithdrawnInvite[]): void {
    this.db.standaloneWithdrawn = invites
    this.forgetWithdrawn(invites)
    this.flush()
  }

  getStandaloneWithdrawn(): WithdrawnInvite[] {
    return this.db.standaloneWithdrawn
  }

  // --- inbox ---------------------------------------------------------------------

  /** Every prospect in every campaign — the inbox scanner matches replies against all of them. */
  allProspects(): Prospect[] {
    return [...this.db.prospects]
  }

  /** Add a reply to the inbox, unless this exact reply from this person is already there. */
  addInboxItem(item: Omit<InboxItem, 'id' | 'key'>): InboxItem | null {
    const key = replyKey(item.messages)
    if (this.db.inbox.some((i) => i.prospectId === item.prospectId && i.key === key)) return null
    const created: InboxItem = { ...item, id: randomUUID(), key }
    this.db.inbox.unshift(created)
    this.flush()
    return created
  }

  listInbox(): InboxItem[] {
    return [...this.db.inbox]
  }

  getInboxItem(id: string): InboxItem | undefined {
    return this.db.inbox.find((i) => i.id === id)
  }

  updateInboxItem(id: string, patch: Partial<InboxItem>): InboxItem | undefined {
    const item = this.db.inbox.find((i) => i.id === id)
    if (!item) return undefined
    Object.assign(item, patch)
    this.flush()
    return item
  }

  inboxMeta(): Db['inboxMeta'] {
    return { ...this.db.inboxMeta }
  }

  setInboxMeta(patch: Partial<Db['inboxMeta']>): void {
    this.db.inboxMeta = { ...this.db.inboxMeta, ...patch }
    this.flush()
  }

  // --- do not contact --------------------------------------------------------------

  listDoNotContact(): DoNotContactEntry[] {
    return [...this.db.doNotContact]
  }

  addDoNotContact(entry: Omit<DoNotContactEntry, 'at'>): void {
    if (this.db.doNotContact.some((d) => d.linkedinUrl === entry.linkedinUrl)) return
    this.db.doNotContact.unshift({ ...entry, at: this.now() })
    this.flush()
  }

  removeDoNotContact(linkedinUrl: string): void {
    this.db.doNotContact = this.db.doNotContact.filter((d) => d.linkedinUrl !== linkedinUrl)
    this.flush()
  }

  /**
   * Why this person must not be contacted by a campaign right now, or null. Two reasons, both
   * across every campaign: they are on the do-not-contact list, or they have replied and the
   * conversation now belongs to the Inbox. Any reply stops every queued message to that person.
   */
  contactBlock(linkedinUrl: string): string | null {
    const key = profileKey(linkedinUrl)
    const dnc = this.db.doNotContact.find((d) => profileKey(d.linkedinUrl) === key)
    if (dnc) return `On your do-not-contact list (${dnc.reason}). Nothing was sent.`
    if (this.db.inbox.some((i) => profileKey(i.linkedinUrl) === key)) {
      return 'They have replied to you, so this conversation is handled in the Inbox. Nothing was sent.'
    }
    return null
  }

  // --- tool memory -----------------------------------------------------------------

  companyProfile(): CompanyProfile | null {
    return this.db.companyProfile ? { ...this.db.companyProfile } : null
  }

  setCompanyProfile(profile: Omit<CompanyProfile, 'updatedAt'>): CompanyProfile {
    this.db.companyProfile = { ...profile, updatedAt: this.now() }
    this.flush()
    return { ...this.db.companyProfile }
  }

  listPersonas(): Persona[] {
    return [...this.db.personas]
  }

  /** Save a persona to the library. Same name replaces, so re-approving a plan never duplicates. */
  savePersona(persona: Omit<Persona, 'id' | 'createdAt'> & { id?: string }): Persona {
    const existing = this.db.personas.find(
      (p) => p.id === persona.id || p.name.trim().toLowerCase() === persona.name.trim().toLowerCase()
    )
    if (existing) {
      Object.assign(existing, { ...persona, id: existing.id })
      this.flush()
      return { ...existing }
    }
    const created: Persona = { ...persona, id: randomUUID(), createdAt: this.now() }
    this.db.personas.unshift(created)
    this.flush()
    return created
  }

  deletePersona(id: string): void {
    this.db.personas = this.db.personas.filter((p) => p.id !== id)
    this.flush()
  }

  listIntelligence(): CampaignIntelligence[] {
    return [...this.db.intelligence]
  }

  addIntelligence(entry: Omit<CampaignIntelligence, 'id' | 'createdAt'>): CampaignIntelligence {
    const created: CampaignIntelligence = { ...entry, id: randomUUID(), createdAt: this.now() }
    this.db.intelligence.unshift(created)
    this.flush()
    return created
  }

  updateIntelligence(id: string, patch: Partial<CampaignIntelligence>): void {
    const entry = this.db.intelligence.find((i) => i.id === id)
    if (!entry) return
    Object.assign(entry, patch)
    this.flush()
  }

  deleteIntelligence(id: string): void {
    this.db.intelligence = this.db.intelligence.filter((i) => i.id !== id)
    this.flush()
  }

  /** Invite outcomes, for counting acceptances per persona. */
  inviteOutcomes(): Db['invites'] {
    return [...this.db.invites]
  }

  setChatHandoff(handoff: ChatHandoff | null): void {
    this.db.chatHandoff = handoff
    this.flush()
  }

  /** Hand the planned campaign to the builder once; it is cleared as it is taken. */
  takeChatHandoff(): ChatHandoff | null {
    const h = this.db.chatHandoff
    if (h) {
      this.db.chatHandoff = null
      this.flush()
    }
    return h
  }

  // --- posts library -------------------------------------------------------------

  listSavedPosts(): SavedPost[] {
    return [...this.db.savedPosts].sort((a, b) => b.savedAt - a.savedAt)
  }

  /** Save posts, skipping any already in the library. Returns the ones actually added. */
  addSavedPosts(posts: Array<Omit<SavedPost, 'id' | 'savedAt'>>): SavedPost[] {
    const have = new Set(this.db.savedPosts.map((p) => p.id))
    const added: SavedPost[] = []
    for (const p of posts) {
      const id = postKey(p)
      if (have.has(id)) continue
      have.add(id)
      added.push({ ...p, id, savedAt: this.now() })
    }
    if (added.length) {
      this.db.savedPosts.push(...added)
      this.flush()
    }
    return added
  }

  removeSavedPost(id: string): void {
    this.db.savedPosts = this.db.savedPosts.filter((p) => p.id !== id)
    this.flush()
  }

  writtenPosts(): WrittenPost[] {
    return [...this.db.writtenPosts]
  }

  addWrittenPost(post: Omit<WrittenPost, 'id' | 'at'>): WrittenPost {
    const made: WrittenPost = { ...post, id: randomUUID(), at: this.now() }
    this.db.writtenPosts = [made, ...this.db.writtenPosts].slice(0, 20)
    this.flush()
    return made
  }
}
