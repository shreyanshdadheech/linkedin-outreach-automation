// CSV validation, per God rule 4: "make sure that it has mandatory LinkedIn URL to go
// through it because otherwise you won't be able to do it."
//
// The rule is emphatic that the list must be checked, so this rejects loudly rather than
// skipping silently. Every rejected row comes back with a plain-language reason and its
// row number, so the user can fix their file instead of wondering why 12 people were
// quietly dropped.

import Papa from 'papaparse'
import { normalizeProfileUrl } from './driver/selectors.js'
import { dispositionCard } from '../shared/dispositions.js'
import type { LeadAudience, ContextKind, CsvParseResult, CsvRejection } from '../shared/types.js'
import { mappedMulti, mappedSingle, pruneMapping, type ColumnMapping, type MappableField } from '../shared/column-map.js'

/** A pointer into a Google Sheet: which sheet, which tab, which row. */
export interface SheetRef {
  spreadsheetId: string
  gid: string
  row: number
}

/** A parsed row whose LinkedIn URL lives in a linked Google Sheet, not in the CSV. */
export interface PendingSheetRow {
  key: string
  rowNum: number
  name: string
  title: string
  company: string
  transcript: string
  contextKind: ContextKind
  disposition: string
  phones: string[]
  emails: string[]
  ref: SheetRef
}

/** Internal parse result — like the public one, plus rows awaiting sheet resolution. */
export interface ParsedCsv extends CsvParseResult {
  error?: string
  pending: PendingSheetRow[]
}

/**
 * Recognize a Google Sheets URL and pull out the spreadsheet id, tab (gid), and row.
 * Handles the range forms these links use: `94:94`, `A94`, `A94:Z94`, `R94C5`, `94`.
 */
export function parseGoogleSheetLink(s: string): SheetRef | null {
  if (!/docs\.google\.com\/spreadsheets\/d\//i.test(s)) return null
  const id = s.match(/spreadsheets\/d\/([a-zA-Z0-9_-]+)/)?.[1]
  if (!id) return null
  const gid = s.match(/[#&?]gid=(\d+)/)?.[1] ?? '0'
  const rangeRaw = s.match(/range=([^&#\s]+)/)?.[1] ?? ''
  const row = rowFromRange(decodeURIComponent(rangeRaw))
  if (row === null) return null
  return { spreadsheetId: id, gid, row }
}

function rowFromRange(range: string): number | null {
  if (!range) return null
  const rc = range.match(/^R(\d+)C\d+/i)
  if (rc?.[1]) return parseInt(rc[1], 10)
  const a1 = range.match(/[A-Za-z]*(\d+)/) // first number after optional column letters
  if (a1?.[1]) return parseInt(a1[1], 10)
  return null
}

/** Find a Google Sheet link in the LinkedIn column, or failing that, any cell. */
function firstSheetRef(row: Record<string, string>, preferKey: string | null): SheetRef | null {
  if (preferKey) {
    const r = parseGoogleSheetLink(row[preferKey] ?? '')
    if (r) return r
  }
  for (const value of Object.values(row)) {
    const r = parseGoogleSheetLink(value ?? '')
    if (r) return r
  }
  return null
}

/** Header aliases, so "LinkedIn URL", "profile", "linkedin_url" all resolve to one field. */
const FIELD_ALIASES: Record<
  'name' | 'lastName' | 'title' | 'company' | 'linkedin' | 'transcript' | 'pointers' | 'callDate' | 'list' | 'disposition',
  string[]
> = {
  name: [
    'prospect name',
    'name',
    'full name',
    'fullname',
    'prospect',
    'contact',
    // Signal lists name the column after what the person DID, not after "name".
    'posted by',
    'poster',
    'author',
    'shared by',
    'first name'
  ],
  /** Paired with a "First Name" column — joined so the person isn't left as a bare first name. */
  lastName: ['last name', 'lastname', 'surname', 'family name'],
  title: [
    'prospect title',
    'title',
    'job title',
    'role',
    'position',
    'designation',
    // Scraped lists usually carry the LinkedIn headline rather than a clean job title.
    'role / headline',
    'role/headline',
    'role and headline',
    'headline',
    'job title / headline'
  ],
  company: [
    'company name',
    'company',
    'company / account',
    'company/account',
    'account / company',
    'organization',
    'organisation',
    'account',
    'account name',
    'employer'
  ],
  linkedin: [
    'prospect linkedin url',
    'prospect linkedin',
    // Apollo / ZoomInfo / Sales Nav exports name it after the PERSON, precisely because the same
    // file also carries the company's LinkedIn page.
    'person linkedin url',
    'person linkedin',
    'person linkedin profile',
    'contact linkedin url',
    'contact linkedin',
    'lead linkedin url',
    'lead linkedin',
    'personal linkedin url',
    'personal linkedin',
    'linkedin profile url',
    'linkedin profile',
    'linkedin url',
    'linkedin',
    'linkedin_url',
    'linkedinurl',
    'li url',
    'li profile',
    'public profile url',
    'member profile url',
    'profile url',
    'profile',
    'url',
    'link'
  ],
  // ONLY columns that unambiguously mean "we were on a call with this person". Getting this
  // wrong is the worst error the tool can make: a message that references a conversation that
  // never happened. Anything vaguer ("notes", "summary", "context") is treated as pointers.
  transcript: ['transcript text', 'transcript', 'call transcript', 'call notes', 'call summary', 'call recording'],
  // Research / talking points about someone we have NOT spoken to. Deliberately includes the
  // vague headers that used to resolve to `transcript` — the safe direction, since a pointers
  // draft never claims a call, while the reverse would fabricate one.
  pointers: [
    'personalization pointers',
    'personalisation pointers',
    'personalization',
    'personalisation',
    'pointers',
    'talking points',
    'research',
    'research notes',
    'context',
    'latest notes', // Trellus dial report — the AI summary of the last call
    'last notes',
    'notes',
    'summary',
    'why reach out',
    'reason'
  ],
  // When the call happened, so messaging can reflect how long ago it was. Note that only the
  // call-NAMED ones count as evidence a call happened (see VAGUE_DATE_HEADERS below).
  callDate: [
    'last call date',
    'call date',
    'last called',
    'last contacted',
    'date of call',
    'called on',
    'called',
    'call time',
    'call timestamp',
    'meeting date',
    'date',
    'timestamp'
  ],
  // The Trellis "list" a prospect came from — its name sometimes ends in a date
  // (e.g. US_Partnerships_27-05-26), used as a fallback when there's no call-date column.
  list: ['prospect list', 'list', 'list name', 'segment', 'campaign', 'source list'],
  // The outcome tag from the last contact — the "emotion card" that shapes tone/ask.
  disposition: [
    'last disposition', // Trellus dial report — the outcome of the MOST RECENT call
    'latest disposition',
    'disposition',
    'dispositions',
    'call disposition',
    'disposition status',
    'key outcome',
    'call outcome',
    'outcome',
    'call result',
    'call status',
    'lead status',
    'contact outcome'
  ]
}

/**
 * A SIGNAL list: rows built from something the person did in public — most often a job post — rather
 * than from a conversation. The whole substance lives across several columns, so unlike a transcript
 * these are read together and assembled into one labelled block (see `buildSignalContext`).
 *
 * Kept separate from `pointers` because the ORDER matters: "Post text" must be claimed before
 * anything can grab the bare "Post" column (which is the post's URL), and "Why it's a lead" must be
 * claimed before the vague `pointers` keyword sweep takes it as generic notes.
 */
const SIGNAL_ALIASES = {
  postText: ['post text', 'post content', 'post body', 'job post', 'post copy', 'job description'],
  leadReason: [
    "why it's a lead (ai)",
    "why it's a lead",
    'why this is a lead',
    'why it is a lead',
    'lead reason',
    'why they are a lead',
    'signal',
    'lead signal'
  ],
  postUrl: ['post url', 'post link', 'link to post', 'post'],
  postedDate: ['date', 'posted date', 'post date', 'posted on', 'date posted'],
  location: ['location', 'city', 'region', 'based in', 'geo'],
  postType: ['type', 'post type', 'signal type', 'lead type', 'poster type', 'company type', 'category']
} as const

export interface SignalColumns {
  postText: string | null
  leadReason: string | null
  postUrl: string | null
  postedDate: string | null
  location: string | null
  postType: string | null
}

/** Resolve the signal columns, skipping anything another field already claimed. */
export function resolveSignalColumns(headers: string[], taken: Array<string | null>): SignalColumns {
  const claimed = new Set(taken.filter(Boolean) as string[])
  const pick = (aliases: readonly string[]): string | null => {
    const available = headers.filter((h) => !claimed.has(h))
    const hit = resolveHeader(available, aliases as string[])
    if (hit) claimed.add(hit)
    return hit
  }
  // Deliberate order: "Post text" before "Post", so the bare column is left as the URL.
  const postText = pick(SIGNAL_ALIASES.postText)
  const leadReason = pick(SIGNAL_ALIASES.leadReason)
  const postUrl = pick(SIGNAL_ALIASES.postUrl)
  const postedDate = pick(SIGNAL_ALIASES.postedDate)
  const location = pick(SIGNAL_ALIASES.location)
  const postType = pick(SIGNAL_ALIASES.postType)
  return { postText, leadReason, postUrl, postedDate, location, postType }
}

/**
 * Agency or the end company, from whatever the list's "Type" column says.
 *
 * Conservative on purpose. Anything that does not clearly say one or the other returns null and the
 * message keeps its neutral angle — a wrong read here is worse than no read, because offering staff
 * to an end client, or offering to "help with the project" to an agency that hears "your client's
 * project", both land badly. A value matching BOTH families is treated as unknown for the same reason.
 */
export function classifyAudience(raw: string | undefined | null): LeadAudience | null {
  const v = (raw ?? '').toLowerCase()
  if (!v.trim()) return null
  const agency =
    /\bagenc/.test(v) ||
    /\brecruit/.test(v) ||
    /\bstaffing\b/.test(v) ||
    /\bconsultanc/.test(v) ||
    /\bconsulting\b/.test(v) ||
    /\bheadhunt/.test(v) ||
    /\bsystems? integrator\b/.test(v) ||
    /\brpo\b/.test(v) ||
    /\bmsp\b/.test(v) ||
    /\bvendor\b/.test(v) ||
    /\breseller\b/.test(v) ||
    /\bimplementation partner\b/.test(v) ||
    /\bpartner\b/.test(v)
  const direct =
    /\bdirect\b/.test(v) ||
    /\bend[- ]?client\b/.test(v) ||
    /\bend[- ]?customer\b/.test(v) ||
    /\bin[- ]?house\b/.test(v) ||
    /\bclient[- ]?side\b/.test(v) ||
    /\bemployer\b/.test(v) ||
    /\bbrand\b/.test(v)
  if (agency && direct) return null // says both — we do not know, so we do not guess
  if (agency) return 'agency'
  if (direct) return 'direct'
  return null
}

/** Post types worth naming in the context block. A "Type" column that actually holds agency/direct
 * is NOT one — "They published this agency on LinkedIn" is nonsense. */
const POST_TYPE_WORDS = /\b(job post|job|post|hiring|update|article|announcement|repost|poll|newsletter)\b/i

/**
 * The post's own permalink, if the cell holds a real one.
 *
 * Checked rather than trusted: this URL is what the campaign will NAVIGATE to in order to leave a
 * public comment, so a malformed or non-LinkedIn value must produce nothing at all rather than a
 * page visit somewhere unexpected.
 */
export function normalizePostUrl(raw: string | undefined | null): string | undefined {
  const v = (raw ?? '').trim()
  if (!v) return undefined
  const match = v.match(/https?:\/\/[^\s"',]*linkedin\.com\/[^\s"',]+/i)
  if (!match) return undefined
  try {
    const url = new URL(match[0])
    if (!/(^|\.)linkedin\.com$/i.test(url.hostname)) return undefined
    // Only a post: an activity URN, or the /feed/update/ and /posts/ shapes LinkedIn uses.
    const isPost =
      /urn:li:(activity|share|ugcPost):/i.test(url.href) || /\/feed\/update\//i.test(url.pathname) || /\/posts\//i.test(url.pathname)
    return isPost ? url.href : undefined
  } catch {
    return undefined
  }
}

/**
 * Assemble the signal columns into ONE labelled block for the drafter.
 *
 * Labelled rather than concatenated, because the drafter is told to ground every specific claim in
 * this text: it has to be able to tell what the person actually WROTE from what a scraper concluded
 * ABOUT them. "Why it's a lead" is somebody's inference and is marked as such, so it informs the
 * angle without ever being quoted back at them as fact.
 */
export function buildSignalContext(row: Record<string, string>, cols: SignalColumns): string {
  const get = (key: string | null): string => repairMojibake(((key ? row[key] : '') ?? '').trim())
  const post = get(cols.postText)
  if (!post) return '' // no post, no signal — nothing worth assembling

  const when = get(cols.postedDate)
  // The same "Type" column is used by different lists for different things — the kind of post on
  // some, agency-vs-direct on others. Only use it as the noun when it reads like a kind of post.
  const rawType = get(cols.postType)
  const type = rawType && POST_TYPE_WORDS.test(rawType) ? rawType.toLowerCase() : 'post'
  const where = get(cols.location)
  const why = get(cols.leadReason)
  const url = get(cols.postUrl)

  const lines = [
    `They published this ${type} on LinkedIn${when ? ` on ${when}` : ''}. These are THEIR OWN words:`,
    '',
    `"${post}"`
  ]
  const audience = classifyAudience(rawType)
  if (audience) {
    lines.push(
      '',
      audience === 'agency'
        ? 'Who they are: an AGENCY / consultancy — they are hiring to service their own clients or to build bench, not because they personally need the tool.'
        : 'Who they are: the END COMPANY — they need this capability for themselves, and the work is waiting on the hire.'
    )
  }
  if (where) lines.push('', `Where they are based: ${where}`)
  if (why) {
    lines.push(
      '',
      `Why our research flagged them (this is OUR inference, not something they said — use it to choose your angle, never quote it back at them): ${why}`
    )
  }
  if (url) lines.push('', `The post: ${url}`)
  return lines.join('\n')
}

/**
 * Date headers that do NOT prove a call happened — on a research sheet "Date" is usually when
 * the row was added. They still supply the call date once a call is established some other way;
 * they just can't establish it themselves.
 */
const VAGUE_DATE_HEADERS = ['date', 'timestamp', 'meeting date']

/** Pull a DD-MM-YY(YY) date out of a Trellis list name like "US_Partnerships_27-05-26".
 * Returns a timestamp (ms) or undefined. Day-first, since that's the format these use. */
export function parseDateFromListName(name: string | undefined): number | undefined {
  const v = (name ?? '').trim()
  if (!v) return undefined
  const m = v.match(/(\d{1,2})-(\d{1,2})-(\d{2,4})/)
  if (!m) return undefined
  const day = parseInt(m[1] ?? '', 10)
  const month = parseInt(m[2] ?? '', 10)
  let year = parseInt(m[3] ?? '', 10)
  if (year < 100) year += 2000
  if (day < 1 || day > 31 || month < 1 || month > 12 || year < 2000 || year > 2100) return undefined
  const ms = new Date(year, month - 1, day).getTime()
  return Number.isNaN(ms) ? undefined : ms
}

/** Parse a call-date cell to a timestamp (ms). Returns undefined if it's empty or not a
 * sensible date — we only want it when it's real. */
export function parseCallDate(raw: string | undefined): number | undefined {
  const v = (raw ?? '').trim()
  if (!v) return undefined
  const ms = Date.parse(v)
  if (Number.isNaN(ms)) return undefined
  // Guard against nonsense: nothing before 2000 or far in the future.
  const year = new Date(ms).getFullYear()
  if (year < 2000 || year > 2100) return undefined
  return ms
}

// Phone / email can live across SEVERAL columns ("Phone 1", "Phone 2", "Mobile", "Email", …), so
// we match by pattern and gather every non-empty value rather than picking one column.
const PHONE_HEADER = /\b(phone|mobile|cell|telephone|\btel\b|contact number|whats ?app)\b/i
const EMAIL_HEADER = /\b(e[-\s]?mail|email address)\b|\bemail\b/i

/**
 * Repair "mojibake" — UTF-8 text that was decoded as Latin-1 somewhere upstream, so "Läkare Utan
 * Gränser" arrives as "LÃ¤kare Utan GrÃ¤nser". CRM exports opened and re-saved in Excel do this
 * routinely, and the company name goes straight into a message, so the garbage would be sent to a
 * real person under the user's own name.
 *
 * Deliberately timid: it only fires when the string looks mangled AND the repair round-trips
 * exactly (no replacement characters, and re-encoding reproduces the input byte for byte). Text
 * that is genuinely accented — a real "Läkare" — fails that test and is left alone.
 */
export function repairMojibake(raw: string): string {
  if (!/[ÃÂ][\u0080-\u00bf]/.test(raw)) return raw
  try {
    const repaired = Buffer.from(raw, 'latin1').toString('utf8')
    if (repaired.includes('\ufffd')) return raw
    if (Buffer.from(repaired, 'utf8').toString('latin1') !== raw) return raw
    return repaired
  } catch {
    return raw
  }
}

/** Gather every non-empty value across an already-chosen set of columns, deduped. */
function collectMulti(row: Record<string, string>, columns: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const h of columns) {
    const raw = (row[h] ?? '').trim()
    if (!raw) continue
    for (const part of raw.split(/[;,/|]+|\s{2,}/)) {
      const v = cleanContactValue(part)
      const k = v.toLowerCase()
      if (v && !seen.has(k)) {
        seen.add(k)
        out.push(v)
      }
    }
  }
  return out
}

/**
 * Strip the leading apostrophe spreadsheets add to stop a phone number being eaten as a formula.
 * Apollo and Excel both export `'+1 972-506-3400`, and that apostrophe would be copied straight
 * into a dialler.
 */
function cleanContactValue(raw: string): string {
  return raw.trim().replace(/^['`\u2018\u2019]+/, '').trim()
}

function resolveHeader(headers: string[], aliases: string[]): string | null {
  const lower = headers.map((h) => h.trim().toLowerCase())
  for (const alias of aliases) {
    const idx = lower.indexOf(alias)
    if (idx !== -1) return headers[idx] ?? null
  }
  return null
}

/**
 * Exact-alias matching first, then a CONTAINS fallback on a keyword.
 *
 * Real CRM exports decorate their headers ("Last Disposition", "Latest Notes", "Call Transcript
 * Text"), and an exact-match-only list silently misses them — which is how a whole sheet of
 * dispositions went undetected and the emotion card quietly never applied. Only used for the
 * free-text fields (disposition / pointers / transcript); identity fields like LinkedIn stay exact,
 * because "Company LinkedIn" must never be mistaken for the person's profile.
 */
function resolveHeaderLoose(
  headers: string[],
  aliases: string[],
  keyword: RegExp,
  /** Columns already claimed by another field. One column must never fill two roles — e.g. "Call
   * Notes" is the TRANSCRIPT, and letting the pointers keyword also grab it duplicated the text
   * into every draft ("…note\n\nAdditional research notes about this person:\nnote"). */
  taken: Array<string | null> = []
): string | null {
  const exact = resolveHeader(headers, aliases)
  if (exact) return exact
  const claimed = new Set(taken.filter(Boolean) as string[])
  for (const h of headers) {
    if (claimed.has(h)) continue
    if (keyword.test(h.trim().toLowerCase())) return h
  }
  return null
}

/**
 * Columns that describe the ORGANISATION, not the person. A B2B export routinely carries both
 * ("Person Linkedin Url" AND "Company Linkedin Url"), and picking the company page would produce a
 * campaign that messages nobody — so these are excluded from every person-level lookup.
 */
const COMPANY_COLUMN = /\b(compan(?:y|ies)|organi[sz]ation|employer|account|school|university|college|firm|corporate|office|hq|main)\b/i

/**
 * Find the person's LinkedIn column, in three passes of decreasing reliance on naming.
 *
 * The header list alone is too brittle: this is God rule 4's mandatory field, and a file that
 * plainly contains everyone's profile URL was being rejected outright because its column was
 * called "Person Linkedin Url". So after the exact aliases we try any header mentioning LinkedIn,
 * and finally we ignore the names entirely and look at what the CELLS actually hold. Every pass
 * skips company-level columns.
 */
function resolveLinkedInHeader(headers: string[], rows: Array<Record<string, string>>): string | null {
  const personHeaders = headers.filter((h) => !COMPANY_COLUMN.test(h))

  const exact = resolveHeader(personHeaders, FIELD_ALIASES.linkedin)
  if (exact) return exact

  const named = personHeaders.find((h) => /linked\s?in/i.test(h))
  if (named) return named

  // Nothing is named usefully — so ask the data. The column with the most cells that resolve to a
  // real /in/ profile wins; a column of company pages resolves to nothing and cannot win.
  let best: { header: string; hits: number } | null = null
  const sample = rows.slice(0, 200)
  for (const h of personHeaders) {
    let hits = 0
    for (const row of sample) {
      if (normalizeProfileUrl(row[h] ?? '')) hits++
    }
    if (hits > 0 && (!best || hits > best.hits)) best = { header: h, hits }
  }
  return best?.header ?? null
}

/**
 * Parse a prospect list.
 *
 * `mapping` is the user's manual override, and it is applied ON TOP of auto-detection rather than
 * instead of it: a file where only the transcript column was ambiguous should not force the user to
 * hand-pick all eleven other fields. Anything the mapping does not mention stays auto-detected,
 * with one refinement — a column the user has claimed for one field is removed from the pool the
 * auto-detector picks from, so a manual choice can never be shadowed by a guess elsewhere.
 */
export function parseCsv(content: string, mapping?: ColumnMapping): ParsedCsv {
  const parsed = Papa.parse<Record<string, string>>(content, {
    header: true,
    skipEmptyLines: 'greedy',
    transformHeader: (h) => h.trim()
  })

  if (parsed.errors.length > 0 && parsed.data.length === 0) {
    return {
      accepted: [],
      rejected: [],
      duplicatesRemoved: 0,
      pending: [],
      error: `That does not parse as a CSV: ${parsed.errors[0]?.message ?? 'unknown error'}`
    }
  }

  const headers = parsed.meta.fields ?? []

  // The user's manual overrides, with anything naming a column this file does not have discarded.
  // A saved mapping outlives the file it was made for, and a stale column name would quietly map a
  // field to nothing at all and look like missing data. `mappingDropped` is reported back so the UI
  // can say which ones fell back to auto-detection instead of leaving it to be discovered later.
  const { mapping: map, dropped: mappingDropped } = pruneMapping(mapping, headers)

  // Columns the user has claimed by hand. Auto-detection never picks one of these for a DIFFERENT
  // field, so a manual choice cannot be shadowed by a guess — without this, mapping "Notes" to
  // pointers would still leave the transcript detector free to grab it first.
  const claimedByUser = new Set<string>()
  for (const value of Object.values(map)) {
    if (typeof value === 'string') claimedByUser.add(value)
    else if (Array.isArray(value)) for (const v of value) claimedByUser.add(v)
  }
  /** Headers auto-detection may consider for `field`: everything except other fields' manual picks. */
  const poolFor = (field: MappableField): string[] => {
    const mine = map[field]
    const own = new Set<string>(typeof mine === 'string' ? [mine] : Array.isArray(mine) ? mine : [])
    return headers.filter((h) => own.has(h) || !claimedByUser.has(h))
  }
  /** The manual choice when there is one, otherwise whatever auto-detection finds. */
  const pick = (field: MappableField, auto: (pool: string[]) => string | null): string | null => {
    const chosen = mappedSingle(map, field)
    if (chosen !== undefined) return chosen
    return auto(poolFor(field))
  }

  const nameKey = pick('name', (pool) => resolveHeader(pool, FIELD_ALIASES.name))
  const titleKey = pick('title', (pool) => resolveHeader(pool, FIELD_ALIASES.title))
  const companyKey = pick('company', (pool) => resolveHeader(pool, FIELD_ALIASES.company))
  const linkedinKey = pick('linkedin', (pool) => resolveLinkedInHeader(pool, parsed.data))
  // "Transcript Text", "Call Transcript" … but NOT the per-call "Transcript 1/2/3" link columns,
  // which hold a disposition + URL rather than the conversation itself.
  const transcriptKey = pick('transcript', (pool) =>
    resolveHeaderLoose(pool, FIELD_ALIASES.transcript, /transcript(?!\s*\d)/)
  )
  const pointersKey = pick('pointers', (pool) =>
    resolveHeaderLoose(pool, FIELD_ALIASES.pointers, /\bnotes?\b|\bsummary\b/, [transcriptKey])
  )
  const callDateKey = pick('callDate', (pool) => resolveHeader(pool, FIELD_ALIASES.callDate))
  const listKey = resolveHeader(headers, FIELD_ALIASES.list)
  const dispositionKey = pick('disposition', (pool) =>
    resolveHeaderLoose(pool, FIELD_ALIASES.disposition, /disposition|\boutcome\b/)
  )
  const lastNameKey = pick('lastName', (pool) => resolveHeader(pool, FIELD_ALIASES.lastName))
  // Last, so every other field has already claimed its column: "Date" may be a call date, "Post"
  // must not be mistaken for "Post text", and "Why it's a lead" must not be swept up as notes.
  const autoSignal = resolveSignalColumns(poolFor('signalPostText'), [
    nameKey,
    titleKey,
    companyKey,
    linkedinKey,
    transcriptKey,
    pointersKey,
    dispositionKey,
    lastNameKey,
    // A call-date column is only claimed when it NAMES a call; a bare "Date" on a signal list is
    // the posting date, so it stays available here.
    callDateKey && !VAGUE_DATE_HEADERS.includes(callDateKey.trim().toLowerCase()) ? callDateKey : null
  ])
  // Each signal sub-column is individually overridable: a list can have a perfectly detectable post
  // body and a "Link" column that could be anything.
  const signalCols: SignalColumns = {
    postText: mappedSingle(map, 'signalPostText') ?? autoSignal.postText,
    leadReason: mappedSingle(map, 'signalLeadReason') ?? autoSignal.leadReason,
    postUrl: mappedSingle(map, 'signalPostUrl') ?? autoSignal.postUrl,
    postedDate: mappedSingle(map, 'signalPostedDate') ?? autoSignal.postedDate,
    location: mappedSingle(map, 'signalLocation') ?? autoSignal.location,
    postType: mappedSingle(map, 'signalAudience') ?? autoSignal.postType
  }
  // A person's contact details, not the switchboard's. "Company Phone" in these exports is the
  // corporate mainline (and is often plain wrong — every Salesforce row in an Apollo export shares
  // one number), so showing it beside someone's mobile would be misleading.
  const phoneHeaders =
    mappedMulti(map, 'phones') ??
    poolFor('phones').filter((h) => PHONE_HEADER.test(h) && !COMPANY_COLUMN.test(h))
  const emailHeaders =
    mappedMulti(map, 'emails') ??
    poolFor('emails').filter((h) => EMAIL_HEADER.test(h) && !COMPANY_COLUMN.test(h))

  // What we actually recognised. Reported back so the upload preview can SAY "no transcript column
  // found" instead of silently treating everyone as research-only — the exact confusion caused by
  // uploading a CRM export (no transcript column) that looks almost identical to the dial report.
  const columns = {
    name: nameKey,
    title: titleKey,
    company: companyKey,
    linkedin: linkedinKey,
    transcript: transcriptKey,
    pointers: pointersKey,
    disposition: dispositionKey,
    // A bare "Date" on a signal list is the POSTING date, and the signal block reports it as such.
    // Showing it as a call date too would suggest we had spoken to these people.
    callDate: callDateKey && callDateKey === signalCols.postedDate ? null : callDateKey,
    phones: phoneHeaders,
    emails: emailHeaders,
    signal: signalCols.postText
      ? {
          postText: signalCols.postText,
          leadReason: signalCols.leadReason,
          postUrl: signalCols.postUrl,
          postedDate: signalCols.postedDate,
          location: signalCols.location,
          audience: signalCols.postType
        }
      : null
  }

  // A LinkedIn profile URL is mandatory (God rule 4) — but that rule is about the DATA, not about
  // what the column is called. Failing the whole upload just because no header matched rejected
  // files that plainly contained everyone's profile ("Person Linkedin Url"). So we only refuse the
  // file when nothing in it, in any column, is a linkedin.com/in/ link or a sheet link to one.
  if (!linkedinKey) {
    const anyUsable = parsed.data.some((row) => extractLinkedInFromRow(row, null) || firstSheetRef(row, null))
    if (!anyUsable) {
      return {
        accepted: [],
        rejected: [],
        duplicatesRemoved: 0,
        pending: [],
        // Headers come back even on this failure, precisely so the mapping panel can open and the
        // user can point at the column by hand. Without them the error would be a dead end.
        headers,
        error: `No LinkedIn profile URLs found in this file. Every row needs a personal profile link (linkedin.com/in/…) — the column can be called anything, but a company page (linkedin.com/company/…) is not enough to message someone. Found columns: ${
          headers.join(', ') || '(none)'
        }.`
      }
    }
  }

  const accepted: CsvParseResult['accepted'] = []
  const rejected: CsvRejection[] = []
  const pending: PendingSheetRow[] = []
  /** profile URL → its index in `accepted`, so a duplicate row can merge into the kept one. */
  const seen = new Map<string, number>()
  let duplicatesRemoved = 0

  parsed.data.forEach((row, i) => {
    const rowNum = i + 2 // +1 for the header line, +1 to make it 1-based like a spreadsheet

    // "First Name" + "Last Name" columns are joined — otherwise a CRM export leaves everyone as a
    // bare first name, which reads oddly in a message and weakens the recipient-name safety check.
    const firstPart = ((nameKey ? row[nameKey] : '') ?? '').trim()
    const lastPart = ((lastNameKey ? row[lastNameKey] : '') ?? '').trim()
    const name = repairMojibake(
      lastPart && !firstPart.includes(lastPart) ? `${firstPart} ${lastPart}`.trim() : firstPart
    )
    const title = repairMojibake(((titleKey ? row[titleKey] : '') ?? '').trim())
    const company = repairMojibake(((companyKey ? row[companyKey] : '') ?? '').trim())
    // Which column the personalization came from decides whether we may reference a call.
    // When BOTH are present the call is the anchor, and the pointers ride along as extra known
    // facts — they're real research, so they're valid grounding for the draft.
    const transcriptText = repairMojibake(((transcriptKey ? row[transcriptKey] : '') ?? '').trim())
    const pointersText = repairMojibake(((pointersKey ? row[pointersKey] : '') ?? '').trim())
    // A signal list carries its substance across several columns, so they are assembled into one
    // labelled block. It is treated exactly like research pointers — because that is what it is:
    // something we observed in public, never a conversation we had.
    const signalText = buildSignalContext(row, signalCols)
    const researchText = [pointersText, signalText].filter(Boolean).join('\n\n')
    const transcript =
      transcriptText && researchText
        ? `${transcriptText}\n\nAdditional research notes about this person:\n${researchText}`
        : transcriptText || researchText

    const disposition = ((dispositionKey ? row[dispositionKey] : '') ?? '').trim()
    const phones = collectMulti(row, phoneHeaders)
    const emails = collectMulti(row, emailHeaders)

    // Prefer an explicit call-date column; if absent, fall back to a date embedded in the
    // prospect-list name (Trellis lists like "US_Partnerships_27-05-26").
    const datedCall = parseCallDate(callDateKey ? row[callDateKey] : '')
    const listCallDate = parseDateFromListName(listKey ? row[listKey] : '')

    // Did we actually speak to this person? Positive evidence only, never a guess at the text:
    //   - a filled transcript / call-notes column, OR
    //   - a date under a column that unambiguously names a CALL ("last call date"), OR
    //   - a dated dial-list name (that's what those lists are).
    // A bare "Date"/"Timestamp" column is NOT evidence — it could be "date added" on a research
    // sheet, and wrongly inferring a call is the one error that puts a lie in someone's inbox.
    const callDateIsExplicit = !!callDateKey && !VAGUE_DATE_HEADERS.includes(callDateKey.trim().toLowerCase())
    // A disposition tag can itself be proof a conversation happened — "interested", "bad time",
    // "follow up", "not interested" all mean someone actually spoke to them. "Wrong number" and any
    // tag we don't recognise do NOT (impliesCall === false), so they never fabricate a call.
    const dispoImpliesCall = dispositionCard(disposition)?.impliesCall === true
    const spoke =
      !!transcriptText || (datedCall !== undefined && callDateIsExplicit) || listCallDate !== undefined || dispoImpliesCall
    const contextKind: ContextKind = spoke ? 'call' : 'pointers'
    // Only a real call has a meaningful "how long ago did we speak".
    const callDate = spoke ? datedCall ?? listCallDate : undefined

    const rawUrl = (linkedinKey ? row[linkedinKey] : '') ?? ''
    // Prefer the designated column, but if it doesn't hold a real profile URL, look
    // through every other cell for one — recovers exports where the URL is in a
    // different column.
    const url = extractLinkedInFromRow(row, linkedinKey)

    if (!url) {
      // No direct URL. If the row instead points at a Google Sheet (as Trellis exports
      // do), defer it for resolution once we can read that sheet.
      const ref = firstSheetRef(row, linkedinKey)
      if (ref) {
        pending.push({ key: String(rowNum), rowNum, name, title, company, transcript, contextKind, disposition, phones, emails, ref })
        return
      }
      rejected.push({
        row: rowNum,
        reason: rawUrl.trim()
          ? `No usable LinkedIn profile URL in this row. The LinkedIn column has "${truncate(rawUrl.trim(), 60)}", which isn't a linkedin.com/in/... link.`
          : 'No LinkedIn URL in this row.',
        raw: row
      })
      return
    }

    // The same person twice would mean messaging them twice, so only one row survives — but the
    // duplicate's DETAILS are kept. Exports list the same person once per CRM record, each with a
    // different email or phone (one personal, one work), and dropping the later rows outright threw
    // away contact details for someone we are keeping anyway.
    const already = seen.get(url)
    if (already !== undefined) {
      duplicatesRemoved++
      const kept = accepted[already]
      if (kept) {
        kept.phones = mergeUnique(kept.phones, phones)
        kept.emails = mergeUnique(kept.emails, emails)
        // Fill blanks only — the first row's values win, so a merge can never overwrite good data.
        if (!kept.title && title) kept.title = title
        if (!kept.company && company) kept.company = company
        if (!kept.transcript && transcript) kept.transcript = transcript
        if (!kept.disposition && disposition) kept.disposition = disposition
      }
      return
    }
    seen.set(url, accepted.length)

    accepted.push({
      // What KIND of thing we know about them, so the drafter can use a hiring post the way a
      // person would rather than as generic "research".
      signalKind: signalText ? ('job-post' as const) : undefined,
      // Agency vs end company, so the drafter can offer the right thing.
      audience: signalText ? classifyAudience(((signalCols.postType ? row[signalCols.postType] : '') ?? '')) ?? undefined : undefined,
      signalPostUrl: signalText ? normalizePostUrl(signalCols.postUrl ? row[signalCols.postUrl] : '') : undefined,
      name: name || deriveNameFromUrl(url),
      title,
      company,
      linkedinUrl: url,
      transcript,
      contextKind,
      callDate,
      disposition: disposition || undefined,
      phones: phones.length ? phones : undefined,
      emails: emails.length ? emails : undefined
    })
  })

  return {
    accepted,
    rejected,
    duplicatesRemoved,
    pending,
    columns,
    // Every header in the file, in file order — what the mapping dropdowns offer.
    headers,
    // Fields whose saved mapping named a column this file does not have. They fell back to
    // auto-detection rather than silently mapping to nothing.
    mappingDropped: mappingDropped.length > 0 ? mappingDropped : undefined,
    withTranscript: accepted.filter((a) => a.contextKind === 'call').length,
    withPointers: accepted.filter((a) => a.contextKind === 'pointers').length
  }
}

/**
 * Resolve pending Google-Sheet-link rows against a reference CSV the user downloaded from
 * the dial sheet — no Google login needed. Each link points at a row number; we read that
 * line of the reference sheet and pull the LinkedIn URL out of it.
 */
export function resolveWithReferenceSheet(
  pending: PendingSheetRow[],
  referenceCsv: string
): Map<string, string | null> {
  const rows = Papa.parse<string[]>(referenceCsv, { header: false, skipEmptyLines: false }).data
  const out = new Map<string, string | null>()
  for (const p of pending) {
    // Sheet row N (1-based) is line N of the download, i.e. array index N-1.
    const row = rows[p.ref.row - 1]
    out.set(p.key, row ? findLinkedInInCells(row) : null)
  }
  return out
}

/** Scan a row's cells for a LinkedIn profile URL — whole-cell or embedded in text. */
export function findLinkedInInCells(cells: string[]): string | null {
  const embedded = /https?:\/\/[^\s"',]*linkedin\.com\/in\/[^\s"',]+/i
  for (const cell of cells) {
    if (!cell) continue
    const whole = normalizeProfileUrl(cell)
    if (whole) return whole
    const match = cell.match(embedded)
    if (match) {
      const fromMatch = normalizeProfileUrl(match[0])
      if (fromMatch) return fromMatch
    }
  }
  return null
}

/**
 * Find a LinkedIn profile URL for a row: try the designated column first, then scan
 * every cell for a linkedin.com/in/... URL — either a whole-cell URL or one embedded in
 * text alongside other content.
 */
function extractLinkedInFromRow(row: Record<string, string>, preferKey: string | null): string | null {
  if (preferKey) {
    const direct = normalizeProfileUrl(row[preferKey] ?? '')
    if (direct) return direct
  }
  const embedded = /https?:\/\/[^\s"',]*linkedin\.com\/in\/[^\s"',]+/i
  for (const value of Object.values(row)) {
    if (!value) continue
    const whole = normalizeProfileUrl(value)
    if (whole) return whole
    const match = value.match(embedded)
    if (match) {
      const fromMatch = normalizeProfileUrl(match[0])
      if (fromMatch) return fromMatch
    }
  }
  return null
}

/** Union of two optional lists, case-insensitively deduped, order preserved. Returns undefined
 * when the result is empty, matching how the accepted row stores "no phones". */
function mergeUnique(a: string[] | undefined, b: string[]): string[] | undefined {
  const out: string[] = []
  const seen = new Set<string>()
  for (const v of [...(a ?? []), ...b]) {
    const k = v.trim().toLowerCase()
    if (!k || seen.has(k)) continue
    seen.add(k)
    out.push(v.trim())
  }
  return out.length ? out : undefined
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s
}

/** Fallback display name from the profile slug, when the CSV has no name column. */
export function deriveNameFromUrl(url: string): string {
  const match = url.match(/\/in\/([^/]+)/)
  const slug = match?.[1] ?? 'Unknown'
  return slug
    .replace(/-\w{6,}$/, '') // strip LinkedIn's trailing hash suffix
    .split('-')
    .filter((p) => !/^\d+$/.test(p))
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ')
    .trim() || 'Unknown'
}
