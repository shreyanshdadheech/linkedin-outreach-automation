import type { TrellusLeadRequest } from '../shared/types.js'
// The Campaign brain, main-process side: the inbox scanner, the reply planner, tool memory and the
// campaign chat's Apollo and planning steps.
//
// The principle from OVERVIEW §15a: CLAUDE PLANS, THE TOOL EXECUTES. Claude classifies replies,
// drafts answers and proposes plans. Nothing it produces reaches LinkedIn except through the
// governor and the driver's guarded send, it never changes limits or pacing, and two human
// checkpoints stay: answers wait for approval, and a planned campaign opens in the normal builder
// where the user presses Start.

import type { Store } from './store.js'
import type { Governor } from './governor.js'
import type { AiCli } from './claude/cli.js'
import type { ThreadMessage } from './driver/driver.js'
import type { ConversationRow } from './driver/inbox-list.js'
import { TrellusClient, mergeTrellus, trellusPatch, type TrellusConnection } from './trellus.js'
import { applyBriefUpdate, BRIEF_FIELDS, type BriefKey, type BriefPhase, type BriefSource, type CampaignBrief } from '../shared/brief.js'
import { validateDraft } from './claude/validators.js'
import { normalizeProfileUrl, profileKey } from './driver/selectors.js'
import { matchUnreadConversations, newMessagesFromThem, nextInboxScan, replyRule, replySendTime } from '../shared/inbox.js'
import { memorySummary, personaOutcomes } from '../shared/memory.js'
import type { CampaignIntelligence, CsvParseResult, InboxItem, Persona, ReplyCategory, SenderProfile } from '../shared/types.js'

/** The slice of the LinkedIn driver the brain uses. */
export interface BrainDriver {
  readInboxList(): Promise<{ rows: ConversationRow[]; diagnostic?: string }>
  readThreadFresh(url: string): Promise<ThreadMessage[] | null>
  sendMessage(url: string, text: string, expectedName?: string): Promise<{ ok: boolean; reason?: string }>
}

export interface BrainDeps {
  store: Store
  driver: BrainDriver
  claude: Pick<AiCli, 'planReply' | 'briefTurn' | 'summarizeWebsite' | 'setUsageContext'>
  /** A live (never dry-run) governor. */
  governor: () => Governor
  /** The Trellus connection from Setup, or null when not connected. */
  trellus: () => TrellusConnection | null
  inboxScanEnabled: () => boolean
  /** True when nothing else holds the LinkedIn window. Checked right before the brain uses it,
   * because a campaign can be started while the brain is busy with AI-only work. */
  linkedinFree: () => boolean
  sender: () => SenderProfile
  log: (level: 'info' | 'warn' | 'error', msg: string) => void
  /** A desktop notification, so replies waiting are seen while away from the screen. */
  notify: (title: string, body: string) => void
  /** Tell the renderer the inbox changed. */
  changed: () => void
  sleep: (ms: number) => Promise<void>
  now?: () => number
  fetchImpl?: typeof fetch
}

/** Most threads opened in one inbox check, so one check never turns into a crawl. */
const MAX_THREADS_PER_SCAN = 8

export type AcceptedRow = CsvParseResult['accepted'][number]

export class CampaignBrain {
  private scans = 0
  private busy = false

  constructor(private readonly d: BrainDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)()
  }

  /** True while the brain itself is using the LinkedIn window. */
  isBusy(): boolean {
    return this.busy
  }

  // --- inbox scanner -------------------------------------------------------------

  /**
   * Check the inbox for replies from campaign prospects. One /messaging/ page view reads the list;
   * only unread conversations with people a campaign contacted are opened, so everyone else's
   * messages stay unread. Each new reply is classified and, where it deserves one, answered in a
   * draft that waits for approval.
   */
  async scanInbox(trigger: 'scheduled' | 'manual' | 'between'): Promise<{ ok: boolean; reason?: string; newReplies?: number }> {
    if (this.busy) return { ok: false, reason: 'The inbox is already being checked.' }
    const gov = this.d.governor()
    const { store, driver, log } = this.d
    const gate = gov.request('profile-view')
    if (!gate.allow) {
      // Off-hours: try again when the working window opens rather than in a minute.
      if (trigger !== 'manual') store.setInboxMeta({ nextScanAt: gate.retryAt ?? nextInboxScan(this.now()) })
      return { ok: false, reason: gate.reason }
    }
    this.busy = true
    const run = ++this.scans
    let opened = 0
    let added = 0
    try {
      const { rows, diagnostic } = await driver.readInboxList()
      gov.record('profile-view', null, null)
      if (rows.length === 0) {
        log('warn', `Inbox check ${run}: could not read the conversation list. What the page showed: ${(diagnostic ?? '').slice(0, 600)}`)
        return { ok: false, reason: 'Could not read the LinkedIn inbox. The activity log has a description of the page.' }
      }
      const matches = matchUnreadConversations(rows, store.allProspects()).slice(0, MAX_THREADS_PER_SCAN)
      log('info', `Inbox check ${run}: ${rows.length} conversations listed, ${matches.length} unread from campaign prospects.`)

      for (const { prospect } of matches) {
        const view = gov.request('profile-view')
        const read = gov.request('thread-read')
        const refused = !view.allow ? view : !read.allow ? read : null
        if (refused && !refused.allow) {
          log('info', `Inbox check ${run}: stopping early — ${refused.reason}`)
          break
        }
        if (opened > 0) await this.d.sleep(8_000 + Math.round(Math.random() * 12_000))
        const thread = await driver.readThreadFresh(prospect.linkedinUrl)
        gov.record('profile-view', prospect.campaignId, prospect.id)
        gov.record('thread-read', prospect.campaignId, prospect.id)
        opened++
        if (!thread) {
          log('warn', `${prospect.name}: could not open the conversation to read their reply.`)
          continue
        }
        const messages = newMessagesFromThem(thread)
        if (messages.length === 0) continue
        const item = store.addInboxItem({
          prospectId: prospect.id,
          campaignId: prospect.campaignId,
          name: prospect.name,
          linkedinUrl: prospect.linkedinUrl,
          messages,
          detectedAt: this.now(),
          status: 'review',
          category: null,
          reason: '',
          draft: '',
          warnings: []
        })
        if (!item) continue
        added++
        // A newer reply supersedes anything still lined up for this person.
        for (const old of store.listInbox()) {
          if (old.id !== item.id && old.prospectId === prospect.id && (old.status === 'waiting' || old.status === 'scheduled')) {
            store.updateInboxItem(old.id, { status: 'closed', note: 'They replied again; see the newer reply.' })
          }
        }
        await this.planItem(item, thread)
      }
      log('info', `Inbox check ${run}: ${opened} conversation(s) opened, ${added} new repl${added === 1 ? 'y' : 'ies'}.`)
      if (added > 0) {
        const waiting = store.listInbox().filter((i) => i.status === 'review').length
        this.d.notify('Replies waiting', `${added} new repl${added === 1 ? 'y' : 'ies'} from campaign prospects. ${waiting} waiting for you in the Inbox.`)
      }
      return { ok: true, newReplies: added }
    } finally {
      this.busy = false
      store.setInboxMeta({ lastScanAt: this.now(), nextScanAt: nextInboxScan(this.now()) })
      this.d.changed()
    }
  }

  /** Classify one reply, apply the fixed rule for its category, and check any draft. */
  private async planItem(item: InboxItem, thread: ThreadMessage[], followUp = false): Promise<void> {
    const { store, claude, log } = this.d
    const prospect = store.getProspect(item.prospectId)
    const campaign = prospect ? store.getCampaign(prospect.campaignId) : undefined
    if (!prospect || !campaign) return
    claude.setUsageContext(campaign.id, prospect.id)
    try {
      const plan = await claude.planReply({
        name: prospect.name,
        config: campaign.config,
        thread,
        newMessages: item.messages,
        sender: this.d.sender(),
        followUp
      })
      const category: ReplyCategory = followUp ? (item.category ?? plan.category) : plan.category
      const rule = followUp ? { status: 'review' as const, doNotContact: false, keepDraft: true } : replyRule(category, this.now(), plan.followUpInDays)
      const draft = rule.keepDraft ? plan.reply : ''
      store.updateInboxItem(item.id, {
        category,
        reason: plan.reason,
        status: rule.status,
        followUpAt: rule.followUpAt,
        draft,
        warnings: draft ? this.checkDraft(draft, prospect, campaign.config, thread) : [],
        note: followUp ? 'Follow-up due. A draft is ready for you to check.' : undefined
      })
      if (rule.doNotContact) {
        store.addDoNotContact({ linkedinUrl: prospect.linkedinUrl, name: prospect.name, reason: 'said they were not interested' })
        log('info', `${prospect.name} said they are not interested. Added to your do-not-contact list; no campaign will contact them again.`)
      }
    } catch (err) {
      store.updateInboxItem(item.id, {
        reason: `Could not classify this reply: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300)
      })
    }
  }

  /** Same deterministic gate as every campaign draft. Findings are shown on the card. */
  private checkDraft(text: string, prospect: { name: string; title: string; company: string; transcript: string }, config: Parameters<AiCli['planReply']>[0]['config'], thread: ThreadMessage[]): string[] {
    const sender = this.d.sender()
    const r = validateDraft({
      text,
      kind: 'direct-message',
      // The model's own confidence is not part of this check; the person reviewing it is.
      confidence: 1,
      concern: '',
      transcript: `${thread.map((m) => m.text).join('\n')}\n${prospect.transcript}`,
      prospectName: prospect.name,
      contextKind: 'call',
      extraGrounding: [sender.name, sender.company, config.goal, config.toneBrief, config.pitch?.brief, config.pitch?.proof, config.pitch?.ask, prospect.title, prospect.company]
        .filter(Boolean)
        .join(' ')
    })
    return r.findings.map((f) => f.message)
  }

  /** "Not now" and out-of-office replies come back with a drafted follow-up when their date arrives. */
  async prepareDueFollowUps(): Promise<number> {
    let n = 0
    for (const item of this.d.store.listInbox()) {
      if (item.status !== 'waiting' || !item.followUpAt || item.followUpAt > this.now()) continue
      if (this.d.store.listDoNotContact().some((x) => x.linkedinUrl === item.linkedinUrl)) {
        this.d.store.updateInboxItem(item.id, { status: 'closed', note: 'On the do-not-contact list.' })
        continue
      }
      await this.planItem(item, item.messages.map((text) => ({ fromThem: true, text })), true)
      n++
    }
    if (n > 0) {
      this.d.notify('Follow-ups ready', `${n} follow-up draft${n === 1 ? '' : 's'} waiting for you in the Inbox.`)
      this.d.changed()
    }
    return n
  }

  // --- approved answers ----------------------------------------------------------

  approve(id: string, text: string): { ok: boolean; reason?: string; sendAfter?: number } {
    const { store } = this.d
    const item = store.getInboxItem(id)
    if (!item) return { ok: false, reason: 'That reply is no longer in the inbox.' }
    if (!text.trim()) return { ok: false, reason: 'The answer is empty.' }
    const sendAfter = replySendTime(this.now(), item.detectedAt, store.inboxMeta().lastReplySentAt)
    store.updateInboxItem(id, { draft: text.trim(), status: 'scheduled', sendAfter, note: undefined })
    this.d.changed()
    return { ok: true, sendAfter }
  }

  /**
   * Send the one approved answer that is due, if any. Within working hours, through the governor's
   * message budget and the driver's guarded send. Returns true if it sent.
   */
  async sendDueReply(): Promise<boolean> {
    const { store, driver, log } = this.d
    if (this.busy) return false
    const due = store
      .listInbox()
      .filter((i) => i.status === 'scheduled' && (i.sendAfter ?? 0) <= this.now())
      .sort((a, b) => (a.sendAfter ?? 0) - (b.sendAfter ?? 0))[0]
    if (!due) return false
    if (store.listDoNotContact().some((x) => x.linkedinUrl === due.linkedinUrl)) {
      store.updateInboxItem(due.id, { status: 'closed', note: 'Not sent: they are on the do-not-contact list.' })
      this.d.changed()
      return false
    }
    const gov = this.d.governor()
    const gate = gov.request('message')
    if (!gate.allow) return false
    this.busy = true
    try {
      const res = await driver.sendMessage(due.linkedinUrl, due.draft, due.name)
      if (res.ok) {
        gov.record('message', due.campaignId, due.prospectId)
        store.updateInboxItem(due.id, { status: 'sent', sentAt: this.now() })
        store.setInboxMeta({ lastReplySentAt: this.now() })
        log('info', `${due.name}: your approved answer was sent.`)
      } else {
        store.updateInboxItem(due.id, { status: 'failed', note: res.reason ?? 'The message could not be sent.' })
        log('warn', `${due.name}: the approved answer could not be sent — ${res.reason ?? 'no reason given'}.`)
      }
      return res.ok
    } finally {
      this.busy = false
      this.d.changed()
    }
  }

  /** Everything due that is the brain's to do. Called once a minute when nothing else is running,
   * and between prospects during a run. */
  async tick(opts: { insideRun?: boolean } = {}): Promise<void> {
    // Inside a run the runner itself is calling, between prospects, so the window is ours.
    const free = (): boolean => !!opts.insideRun || this.d.linkedinFree()
    await this.prepareDueFollowUps()
    if (!free()) return
    if (await this.sendDueReply()) return
    const meta = this.d.store.inboxMeta()
    if (!this.d.inboxScanEnabled() || !free()) return
    // First tick after launch: line the first check up a little later, not straight away.
    if (meta.nextScanAt === null) {
      this.d.store.setInboxMeta({ nextScanAt: this.now() + (10 + Math.random() * 20) * 60_000 })
      return
    }
    if (meta.nextScanAt <= this.now()) await this.scanInbox('scheduled')
  }

  setCategory(id: string, category: ReplyCategory): void {
    const { store } = this.d
    const item = store.getInboxItem(id)
    if (!item) return
    const rule = replyRule(category, this.now())
    store.updateInboxItem(id, { category, status: rule.status, followUpAt: rule.followUpAt })
    if (rule.doNotContact) store.addDoNotContact({ linkedinUrl: item.linkedinUrl, name: item.name, reason: 'marked not interested' })
    this.d.changed()
  }

  // --- tool memory ---------------------------------------------------------------

  memory(): ReturnType<CampaignBrain['memoryParts']> & { outcomes: ReturnType<typeof personaOutcomes> } {
    const parts = this.memoryParts()
    return { ...parts, outcomes: personaOutcomes(this.d.store.allProspects(), this.d.store.listInbox(), this.d.store.inviteOutcomes()) }
  }

  private memoryParts(): {
    company: ReturnType<Store['companyProfile']>
    personas: Persona[]
    intelligence: CampaignIntelligence[]
  } {
    return {
      company: this.d.store.companyProfile(),
      personas: this.d.store.listPersonas(),
      intelligence: this.d.store.listIntelligence()
    }
  }

  /** What the tool remembers that bears on `request`: the company, relevant past plans, personas. */
  memoryFor(request: string): string {
    return memorySummary(this.memory(), request)
  }

  async readWebsite(url: string): Promise<{ ok: boolean; reason?: string; summary?: string }> {
    let u: URL
    try {
      u = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`)
    } catch {
      return { ok: false, reason: 'That is not a web address.' }
    }
    try {
      const res = await (this.d.fetchImpl ?? fetch)(u.toString(), { headers: { 'User-Agent': 'Mozilla/5.0' } })
      if (!res.ok) return { ok: false, reason: `The site answered ${res.status}.` }
      const text = htmlToText(await res.text())
      if (text.length < 80) return { ok: false, reason: 'The page had almost no readable text.' }
      return { ok: true, summary: await this.d.claude.summarizeWebsite({ url: u.toString(), text }) }
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) }
    }
  }

  // --- the campaign brief conversation ------------------------------------------------

  private trellus(): TrellusClient | null {
    const conn = this.d.trellus()
    return conn ? new TrellusClient(conn, this.d.fetchImpl) : null
  }

  /**
   * One turn of the brief chat. If, while collecting, the user asks Claude to plan the rest, the
   * plan runs straight away in the same turn, so they never have to ask twice.
   */
  async briefTurn(input: {
    messages: Array<{ role: 'user' | 'assistant'; text: string }>
    brief: CampaignBrief
    sources: Partial<Record<BriefKey, BriefSource>>
    phase: BriefPhase
    people: AcceptedRow[]
  }): Promise<{ reply: string; brief: CampaignBrief; sources: Partial<Record<BriefKey, BriefSource>>; phase: BriefPhase; changed: BriefKey[] }> {
    const request = input.messages.find((m) => m.role === 'user')?.text ?? ''
    const memory = memorySummary(this.memory(), `${request} ${input.brief.audience} ${input.brief.goal}`)
    const people = peopleSummary(input.people)
    const run = async (phase: BriefPhase, brief: CampaignBrief, sources: Partial<Record<BriefKey, BriefSource>>) => {
      const out = await this.d.claude.briefTurn({ messages: input.messages, brief, sources, phase, people, memory, sender: this.d.sender() })
      return { out, ...applyBriefUpdate(brief, sources, out.updates, phase) }
    }
    let phase = input.phase
    let r = await run(phase, input.brief, input.sources)
    if (r.out.wantsPlan && phase !== 'plan') {
      phase = 'plan'
      r = await run('plan', r.brief, r.sources)
    }
    // After a plan, every later message refines it.
    return { reply: r.out.reply, brief: r.brief, sources: r.sources, phase: phase === 'collect' ? 'collect' : 'refine', changed: r.changed }
  }

  /**
   * Make a loaded list ready for a campaign: drop anyone already in a campaign or on the
   * do-not-contact list, then fold in what Trellus knows about each person (when connected).
   */
  async preparePeople(rows: AcceptedRow[], opts: { skipTrellus?: boolean } = {}): Promise<{ accepted: AcceptedRow[]; duplicates: number; trellus?: { matched: number; withCalls: number; error?: string } }> {
    const { accepted, duplicates } = this.newProspectsOnly(rows)
    // People who came FROM Trellus already carry their history.
    const client = opts.skipTrellus ? null : this.trellus()
    if (!client || accepted.length === 0) return { accepted, duplicates }
    try {
      const found = await client.lookup(accepted.map((r) => ({ linkedin: r.linkedinUrl, name: r.name, company: r.company })))
      const merged = mergeTrellus(accepted, found)
      return { accepted: merged.rows, duplicates, trellus: { matched: merged.matched, withCalls: merged.withCalls } }
    } catch (err) {
      return { accepted, duplicates, trellus: { matched: 0, withCalls: 0, error: err instanceof Error ? err.message : String(err) } }
    }
  }

  /**
   * Bring every prospect still waiting to be contacted up to date with Trellus, right before a run.
   * One batch lookup; each person's Trellus details are replaced with the current ones, so a call
   * logged since the campaign was built is in their next message. Never fails the run: if Trellus
   * can't be reached, the campaign carries on with what it already had.
   */
  async refreshTrellus(campaignId: string): Promise<{ refreshed: number; withCalls: number } | null> {
    const client = this.trellus()
    if (!client) return null
    const waiting = this.d.store.listProspects(campaignId).filter((p) => p.status === 'pending')
    if (waiting.length === 0) return { refreshed: 0, withCalls: 0 }
    try {
      const found = await client.lookup(waiting.map((p) => ({ linkedin: p.linkedinUrl, name: p.name, company: p.company })))
      let refreshed = 0
      let withCalls = 0
      waiting.forEach((p, i) => {
        const person = found[i]
        if (!person) return
        const { patch, called } = trellusPatch(p, person)
        this.d.store.updateProspect(p.id, patch)
        refreshed++
        if (called) withCalls++
      })
      this.d.log('info', `Trellus: brought ${refreshed} of ${waiting.length} waiting people up to date (${withCalls} with a call on record).`)
      return { refreshed, withCalls }
    } catch (err) {
      this.d.log('warn', `Trellus could not be read, so this run uses the details from when the campaign was built: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  }

  /** People straight from Trellus (those with a LinkedIn profile), with their history folded in. */
  async trellusPeople(filters: Parameters<TrellusClient['list']>[0]): Promise<{ rows: AcceptedRow[]; total: number }> {
    const client = this.trellus()
    if (!client) throw new Error('Connect Trellus in Setup first.')
    const { people, total } = await client.list({ ...filters, linkedinOnly: true })
    const rows: AcceptedRow[] = people
      .filter((p) => p.linkedin)
      .map((p) => ({ name: p.name, title: p.title, company: p.company, linkedinUrl: p.linkedin, transcript: '', contextKind: 'pointers' as const }))
    return { rows: mergeTrellus(rows, people.filter((p) => p.linkedin)).rows, total }
  }

  /** "Find more people" requests waiting in Trellus. */
  async leadRequests(): Promise<TrellusLeadRequest[]> {
    const client = this.trellus()
    if (!client) throw new Error('Connect Trellus in Setup first.')
    return client.leadRequests()
  }

  async takeLeadRequest(id: string): Promise<void> {
    await this.trellus()?.takeLeadRequest(id)
  }

  /** Which of these LinkedIn profiles Trellus already has (matched on the profile only). */
  async knownToTrellus(urls: string[]): Promise<Set<string>> {
    const client = this.trellus()
    if (!client || !urls.length) return new Set()
    const found = await client.lookup(urls.map((linkedin) => ({ linkedin })))
    return new Set(urls.filter((_, i) => found[i]))
  }

  async trellusStatus(): Promise<{ connected: boolean; ok?: boolean; reason?: string; people?: number; withLinkedin?: number; updatedAt?: number; dispositions?: Array<{ name: string; count: number }> }> {
    const client = this.trellus()
    if (!client) return { connected: false }
    try {
      const w = await client.whoami()
      return { connected: true, ok: true, people: w.people, withLinkedin: w.withLinkedin, updatedAt: w.updatedAt, dispositions: await client.dispositions().catch(() => []) }
    } catch (err) {
      return { connected: true, ok: false, reason: err instanceof Error ? err.message : String(err) }
    }
  }

  /** Normalise, then drop anyone already in a campaign or on the do-not-contact list. */
  newProspectsOnly(rows: AcceptedRow[]): { accepted: AcceptedRow[]; duplicates: number } {
    const taken = new Set([...this.d.store.allProspects().map((p) => p.linkedinUrl), ...this.d.store.listDoNotContact().map((d) => d.linkedinUrl)].map(profileKey))
    const accepted: AcceptedRow[] = []
    let duplicates = 0
    for (const r of rows) {
      const url = normalizeProfileUrl(r.linkedinUrl)
      if (!url) continue
      if (taken.has(profileKey(url))) {
        duplicates++
        continue
      }
      taken.add(profileKey(url))
      accepted.push({ ...r, linkedinUrl: url })
    }
    return { accepted, duplicates }
  }

  /**
   * Remember a finished brief before its campaign is created: the persona it targets (saved to the
   * library) and the plan itself, so the next campaign can learn from both. Returns the plan's id
   * and the persona name to tag each prospect with, so outcomes can be counted per persona.
   */
  rememberBrief(brief: CampaignBrief, source: CampaignIntelligence['source'], request: string): { intelligenceId: string; persona: string } {
    const { store } = this.d
    const persona = store.savePersona({ name: brief.name, who: brief.audience, whyTheyCare: brief.goal, angle: brief.offer || brief.ask })
    const questions = (Object.keys(BRIEF_FIELDS) as BriefKey[])
      .filter((k) => typeof brief[k] === 'string' && (brief[k] as string).trim())
      .map((k) => ({ id: k, question: BRIEF_FIELDS[k].label, suggested: '', answer: String(brief[k]) }))
    const intel = store.addIntelligence({ source, request, questions, personas: [persona] })
    return { intelligenceId: intel.id, persona: persona.name }
  }
}

/** The list, as a planning call sees it: size, a sample, and what Trellus says about it. */
export function peopleSummary(rows: AcceptedRow[]): string {
  if (rows.length === 0) return ''
  const called = rows.filter((r) => r.contextKind === 'call').length
  const dispo = new Map<string, number>()
  for (const r of rows) if (r.disposition) dispo.set(r.disposition, (dispo.get(r.disposition) ?? 0) + 1)
  const top = [...dispo.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([d, n]) => `${d} ${n}`).join(', ')
  const sample = rows
    .slice(0, 15)
    .map((r) => `- ${r.name}${r.title ? `, ${r.title}` : ''}${r.company ? ` at ${r.company}` : ''}${r.callDate ? ` (last call ${new Date(r.callDate).toISOString().slice(0, 10)}${r.disposition ? `, ${r.disposition}` : ''})` : ''}`)
    .join('\n')
  return `${rows.length} people. ${called} have a recorded call${top ? `; last dispositions: ${top}` : ''}.\n${sample}`
}

/** Readable text from a web page: scripts, styles and tags removed, whitespace collapsed. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
}
