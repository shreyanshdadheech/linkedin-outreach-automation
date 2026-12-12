// The Trellus connector: what Trellus Call Analyzer knows about a person (their calls, dispositions
// and latest notes), read with a revocable connection code the user creates in Trellus and pastes
// into Setup. Plug and play: no API keys to find, nothing to configure beyond that one code.
//
// Trellus only knows people its owner has published to a shared workspace, and calls carry no
// LinkedIn URL there, so a lookup tries the LinkedIn URL first and falls back to name + company.

import type { CsvParseResult, TrellusLeadRequest } from '../shared/types.js'
import type { SearchResultRow } from './driver/people-search.js'

/** A person as Trellus's connector API returns them. Field names are fixed by that API. */
export interface TrellusPerson {
  name: string
  title: string
  company: string
  linkedin: string
  liKey: string
  email: string
  phones: string[]
  city: string
  country: string
  totalCalls: number
  firstCallDate: number | null
  lastCallDate: number | null
  lastDisposition: string
  keyOutcome: string
  latestNotes: string
  leadType: string
  calls: Array<{ date: number; disposition: string; durationSec: number; rep: string; notes: string; transcriptLink: string }>
}

export interface TrellusConnection {
  url: string
  key: string
}

const PREFIX = 'trellus-connect:'

/** Read the code Trellus shows under Share → LinkedIn tool. Null when it isn't one. */
export function parseConnectionCode(code: string): TrellusConnection | null {
  const raw = code.trim()
  if (!raw.startsWith(PREFIX)) return null
  try {
    const json = JSON.parse(Buffer.from(raw.slice(PREFIX.length), 'base64url').toString('utf8')) as Partial<TrellusConnection>
    const url = new URL(String(json.url ?? ''))
    if (url.protocol !== 'https:' && url.hostname !== 'localhost') return null
    if (typeof json.key !== 'string' || json.key.length < 16) return null
    return { url: url.origin, key: json.key }
  } catch {
    return null
  }
}

export class TrellusError extends Error {}

type Fetch = typeof fetch

export class TrellusClient {
  constructor(
    private readonly conn: TrellusConnection,
    private readonly fetchImpl: Fetch = fetch
  ) {}

  private async call<T>(query: string, body?: unknown): Promise<T> {
    let res: Response
    try {
      res = await this.fetchImpl(`${this.conn.url}/api/connector?${query}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${this.conn.key}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
      })
    } catch (err) {
      throw new TrellusError(`Could not reach Trellus: ${err instanceof Error ? err.message : String(err)}`)
    }
    const json = (await res.json().catch(() => null)) as ({ ok?: boolean; error?: string } & T) | null
    if (res.status === 401) throw new TrellusError('Trellus refused the connection code. It may have been revoked: create a new one in Trellus → Share → LinkedIn tool.')
    if (!res.ok || !json || json.ok === false) throw new TrellusError(json?.error ?? `Trellus answered ${res.status}.`)
    return json
  }

  whoami(): Promise<{ workspaceId: string; version: number; updatedAt: number; people: number; withLinkedin: number }> {
    return this.call('whoami=1')
  }

  /** Look people up in batches of 1000. Results line up with the input; null = not in Trellus. */
  async lookup(people: Array<{ linkedin?: string; name?: string; company?: string }>): Promise<Array<TrellusPerson | null>> {
    const out: Array<TrellusPerson | null> = []
    for (let i = 0; i < people.length; i += 1000) {
      const r = await this.call<{ results: Array<TrellusPerson | null> }>('lookup=1', { people: people.slice(i, i + 1000) })
      out.push(...people.slice(i, i + 1000).map((_, j) => r.results[j] ?? null))
    }
    return out
  }

  async list(f: { linkedinOnly?: boolean; dispositions?: string[]; calledFrom?: number; calledTo?: number; text?: string; limit?: number }): Promise<{ total: number; people: TrellusPerson[] }> {
    const q = new URLSearchParams({ list: '1' })
    if (f.linkedinOnly !== false) q.set('linkedinOnly', '1')
    if (f.dispositions?.length) q.set('dispositions', f.dispositions.join(','))
    if (f.calledFrom) q.set('calledFrom', String(f.calledFrom))
    if (f.calledTo) q.set('calledTo', String(f.calledTo))
    if (f.text?.trim()) q.set('text', f.text.trim())
    q.set('limit', String(Math.min(1000, Math.max(1, f.limit ?? 500))))
    return this.call(q.toString())
  }

  async dispositions(): Promise<Array<{ name: string; count: number }>> {
    return (await this.call<{ dispositions: Array<{ name: string; count: number }> }>('dispositions=1')).dispositions
  }

  /** "Find more people at these companies" requests made in Trellus and not yet picked up. */
  async leadRequests(): Promise<TrellusLeadRequest[]> {
    return (await this.call<{ requests: TrellusLeadRequest[] }>('requests=1')).requests
  }

  /** Mark a request picked up, so Trellus shows it as taken and it isn't offered again. */
  async takeLeadRequest(id: string): Promise<void> {
    await this.call(`requests=1&taken=${encodeURIComponent(id)}`, {})
  }
}

/**
 * The LinkedIn people-search keywords for one company: the company name and the
 * titles OR'd together — LinkedIn search reads quotes and OR.
 * ("Acme", "Head of Delivery, CTO") → 'Acme ("Head of Delivery" OR "CTO")'.
 */
export function leadSearchQuery(company: string, keywords: string): string {
  const titles = keywords.split(/[,;\n]/).map((t) => t.trim().replace(/"/g, '')).filter(Boolean).slice(0, 8)
  const name = company.trim().replace(/"/g, '')
  if (!titles.length) return name
  return `${name} (${titles.map((t) => `"${t}"`).join(' OR ')})`
}

const companyWords = (s: string): string =>
  s.toLowerCase().replace(/\b(inc|llc|ltd|limited|pty|plc|gmbh|corp|corporation|co|company|group|the)\b\.?/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim()

/**
 * Does a search result's headline name the company? Keyword search also matches
 * past jobs and posts, so only someone whose headline names the company (now)
 * counts as working there. Compared without legal suffixes or punctuation.
 */
export function headlineNamesCompany(headline: string, company: string): boolean {
  const c = companyWords(company)
  if (!c) return false
  if (` ${companyWords(headline)} `.includes(` ${c} `)) return true
  // "AlphaLeo" vs "Alpha Leo": compare without spaces, but only for names long enough not to hide inside a word
  const squashed = c.replace(/ /g, '')
  return squashed.length >= 4 && companyWords(headline).replace(/ /g, '').includes(squashed)
}

const day = (ms: number | null): string => (ms ? new Date(ms).toISOString().slice(0, 10) : 'unknown date')

/**
 * What Trellus knows about one person, as plain text the drafter can use. Dates are kept, because
 * how long ago someone was called changes what a good message says.
 */
export function trellusContext(p: TrellusPerson): string {
  const lines: string[] = []
  if (p.totalCalls > 0) {
    lines.push(`Trellus: called ${p.totalCalls} time${p.totalCalls === 1 ? '' : 's'}, last on ${day(p.lastCallDate)}${p.lastDisposition ? ` (${p.lastDisposition})` : ''}.`)
  }
  if (p.keyOutcome) lines.push(`Key outcome: ${p.keyOutcome}`)
  if (p.latestNotes) lines.push(`Latest notes: ${p.latestNotes}`)
  for (const c of p.calls.slice(0, 5)) {
    lines.push(`- ${day(c.date)}${c.disposition ? `, ${c.disposition}` : ''}${c.rep ? `, by ${c.rep}` : ''}${c.notes ? `: ${c.notes}` : ''}`)
  }
  return lines.join('\n')
}

type Row = CsvParseResult['accepted'][number]

/** The LinkedIn slug, lowercased: "https://www.linkedin.com/in/Jane-Doe/" → "jane-doe". */
function slug(url: string): string {
  return (url.match(/linkedin\.com\/in\/([^/?#]+)/i)?.[1] ?? '').toLowerCase()
}

/** A profile link in one shape, so Apollo's "http://www.linkedin.com/in/x" and a search
 *  result's "https://www.linkedin.com/in/x/" are the same person. '' when not a profile. */
export function profileUrl(url: string): string {
  const s = slug(url)
  return s ? `https://www.linkedin.com/in/${s}/` : ''
}

/** Markers around the Trellus part of a person's context, so a refresh can replace it. */
const BLOCK_START = '--- From Trellus Call Analyzer'
const BLOCK_END = '--- End of Trellus ---'

/** The context with its Trellus part replaced by `block` (or removed, when `block` is empty). */
export function withTrellusBlock(context: string, block: string, today = new Date().toISOString().slice(0, 10)): string {
  const start = context.indexOf(BLOCK_START)
  const end = context.indexOf(BLOCK_END)
  const own = (start >= 0 && end > start ? context.slice(0, start) + context.slice(end + BLOCK_END.length) : context).trim()
  if (!block.trim()) return own
  return [own, `${BLOCK_START} (updated ${today}) ---\n${block.trim()}\n${BLOCK_END}`].filter(Boolean).join('\n\n')
}

/** The fields a list row and a stored prospect share, which Trellus can update. */
interface TrellusTarget {
  linkedinUrl: string
  title: string
  company: string
  transcript: string
  contextKind?: Row['contextKind']
  callDate?: number
  disposition?: string
  phones?: string[]
  emails?: string[]
}

/**
 * What Trellus changes about one person. Empty fields are filled; nothing the list had is
 * overwritten; the Trellus part of the context is REPLACED with the current one, never stacked.
 *
 * Only a match on the LinkedIn profile itself makes this a real call ("we spoke"), dated by the
 * last call. A match by name and company could be a different person, and telling a stranger "we
 * spoke" is the worst thing this tool can send, so that keeps its kind and gets the notes as
 * background only, labelled as unconfirmed.
 */
export function trellusPatch<T extends TrellusTarget>(t: T, p: TrellusPerson): { patch: Partial<T>; called: boolean } {
  const sure = !!slug(t.linkedinUrl) && slug(t.linkedinUrl) === slug(p.linkedin)
  const block = sure
    ? trellusContext(p)
    : `Matched by name and company only, so it may not be this person. Never refer to a call or a conversation from it.\n${trellusContext(p)}`
  const called = sure && p.totalCalls > 0
  const patch = {
    title: t.title || p.title,
    company: t.company || p.company,
    transcript: withTrellusBlock(t.transcript, block),
    contextKind: called ? 'call' : t.contextKind,
    callDate: called && p.lastCallDate ? p.lastCallDate : t.callDate,
    // Filled only when empty: a campaign may route people by disposition, and a refresh must not
    // quietly change what someone gets. The latest disposition is in the context text either way.
    disposition: t.disposition || p.lastDisposition || undefined,
    phones: t.phones?.length ? t.phones : p.phones.length ? p.phones : undefined,
    emails: t.emails?.length ? t.emails : p.email ? [p.email] : undefined
  } as Partial<T>
  return { patch, called }
}

/** Fold Trellus into a freshly loaded list. */
export function mergeTrellus(rows: Row[], found: Array<TrellusPerson | null>): { rows: Row[]; matched: number; withCalls: number } {
  let matched = 0
  let withCalls = 0
  const out = rows.map((r, i) => {
    const p = found[i]
    if (!p) return r
    matched++
    const { patch, called } = trellusPatch(r, p)
    if (called) withCalls++
    return { ...r, ...patch }
  })
  return { rows: out, matched, withCalls }
}

/**
 * The people a lead request yields: Apollo's finds first (already known to work there), then each
 * company's LinkedIn results whose headline names that company. One row per profile.
 */
export function leadRequestRows(
  req: Pick<TrellusLeadRequest, 'people'>,
  results: Array<{ company: string; rows: SearchResultRow[] }>
): { rows: CsvParseResult['accepted']; offTarget: number } {
  const found = new Map<string, CsvParseResult['accepted'][number]>()
  for (const p of req.people) {
    const url = profileUrl(p.linkedin)
    if (url && !found.has(url)) {
      found.set(url, { name: p.name, title: p.title, company: p.company, linkedinUrl: url, transcript: [p.title, p.company && `at ${p.company}`].filter(Boolean).join(' ') + ' (found in Apollo)', contextKind: 'pointers' })
    }
  }
  let offTarget = 0
  for (const { company, rows } of results) {
    for (const r of rows) {
      if (!headlineNamesCompany(r.headline, company)) { offTarget++; continue }
      const url = profileUrl(r.url) || r.url
      if (found.has(url)) continue
      found.set(url, {
        name: r.name, title: r.headline, company, linkedinUrl: url,
        transcript: [r.headline && `Headline: ${r.headline}`, r.location && `Location: ${r.location}`].filter(Boolean).join('. '),
        contextKind: 'pointers'
      })
    }
  }
  return { rows: [...found.values()], offTarget }
}
