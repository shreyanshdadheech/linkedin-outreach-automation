// Finding a keyword on a profile, and saying WHERE it was found.
//
// Pure and unit-tested, for the same reason the validators are: this decides who ends up on an
// exported list and who silently does not. A sweep that quietly matches the wrong thing produces a
// list that looks authoritative and isn't, and nobody re-checks a CSV of 200 names by hand.
//
// Nothing here navigates or reads a page. It takes the text the driver already pulled off a
// profile and answers two questions about it: did the keyword appear, and in which section.

import type { KeywordHit } from './types.js'

/** How much surrounding text a hit carries, either side of the match. */
const SNIPPET_PAD = 60

/** Section headings the profile reader labels its blocks with, longest first so "Licenses &
 * certifications" is recognised before a bare "Licenses" could shadow it. */
const KNOWN_SECTIONS = [
  'Headline',
  'About',
  'Experience',
  'Current role',
  'Education',
  'Skills',
  'Licenses & certifications',
  'Licenses and certifications',
  'Projects',
  'Recommendations',
  'Honors & awards',
  'Volunteering',
  'Courses',
  'Languages',
  'Publications',
  'Organizations',
  'Interests',
  'Featured',
  'Activity'
]

/**
 * Split the user's keyword box into individual terms.
 *
 * Commas and newlines separate; spaces do NOT, so "Marketing Cloud" stays one phrase. That is the
 * whole point of accepting a phrase: someone searching for "Marketing Cloud" does not want every
 * profile that says "cloud".
 */
export function parseKeywords(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of (raw || '').split(/[,\n]+/)) {
    const term = part.trim().replace(/\s+/g, ' ')
    if (!term) continue
    const key = term.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(term)
  }
  return out
}

/** Escape a user-typed term so it is matched literally — "C++" and ".NET" are real skills. */
export function escapeRegex(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Build the matcher for one term.
 *
 * Word-boundary anchored at each end, but only where the term itself ends in a word character —
 * otherwise "C++" could never match, because `\b` after "+" requires a word character next to it.
 * Anchoring is what keeps "SAP" from matching inside "sapphire"; without it the sweep returns
 * confident nonsense.
 */
function matcherFor(term: string): RegExp {
  const body = escapeRegex(term)
  const lead = /^\w/.test(term) ? '\\b' : ''
  const tail = /\w$/.test(term) ? '\\b' : ''
  return new RegExp(`${lead}${body}${tail}`, 'gi')
}

/**
 * Work out which section a character offset falls in, given text the profile reader labelled with
 * "Section: …" prefixes. Falls back to 'Profile' when the text carries no labels at all, which is
 * honest — we know it is on their profile and not where.
 */
function sectionAt(text: string, index: number): string {
  let section = 'Profile'
  const re = new RegExp(`^(${KNOWN_SECTIONS.map(escapeRegex).join('|')}):`, 'gim')
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m.index > index) break
    section = m[1] ?? section
  }
  return section
}

/** A readable window around the match, collapsed to one line and trimmed at the edges. */
function snippetAround(text: string, start: number, end: number): string {
  const from = Math.max(0, start - SNIPPET_PAD)
  const to = Math.min(text.length, end + SNIPPET_PAD)
  let out = text.slice(from, to).replace(/\s+/g, ' ').trim()
  // Drop a leading "Section:" label that happens to fall inside the window — it is already
  // reported in its own field, and repeating it eats the snippet's budget.
  out = out.replace(new RegExp(`^(${KNOWN_SECTIONS.map(escapeRegex).join('|')}):\\s*`, 'i'), '')
  if (from > 0) out = `…${out}`
  if (to < text.length) out = `${out}…`
  return out
}

/**
 * Find every keyword in one profile's text.
 *
 * At most one hit per keyword per section: a term that appears eleven times in a long Experience
 * block is the same finding eleven times over, and eleven near-identical snippets in a CSV cell
 * make the useful ones harder to see, not easier.
 */
export function findKeywords(profileText: string, keywords: string[]): KeywordHit[] {
  const text = profileText || ''
  if (!text.trim() || keywords.length === 0) return []

  const hits: KeywordHit[] = []
  const takenPerKeyword = new Set<string>()

  for (const keyword of keywords) {
    const re = matcherFor(keyword)
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      const section = sectionAt(text, m.index)
      const dedupeKey = `${keyword.toLowerCase()}::${section}`
      if (!takenPerKeyword.has(dedupeKey)) {
        takenPerKeyword.add(dedupeKey)
        hits.push({ keyword, section, snippet: snippetAround(text, m.index, m.index + m[0].length) })
      }
      // A zero-length match would loop forever; step past it.
      if (m.index === re.lastIndex) re.lastIndex++
    }
  }
  return hits
}

/**
 * One line summarising where a person's keywords were found, for the CSV and the on-screen row.
 * Sections first, because "it's in their headline and their skills" is the thing you actually scan
 * a list for.
 */
export function summariseHits(hits: KeywordHit[]): string {
  if (hits.length === 0) return ''
  const bySection = new Map<string, Set<string>>()
  for (const h of hits) {
    const set = bySection.get(h.section) ?? new Set<string>()
    set.add(h.keyword)
    bySection.set(h.section, set)
  }
  return [...bySection.entries()].map(([section, terms]) => `${section}: ${[...terms].join(', ')}`).join(' · ')
}
