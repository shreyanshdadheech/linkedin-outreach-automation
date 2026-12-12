// Merging prospects that arrive from DIFFERENT sources for the same campaign — typically a
// Trellis call list (CSV, with transcripts) plus a Sales Navigator saved list (names + titles,
// no context).
//
// This cannot dedupe on the profile URL, which is the obvious thing to try and is wrong: the CSV
// carries the vanity URL (/in/brycedamuth/) while Sales Navigator only exposes the member id
// (/in/ACwAAAKgT-oB…/). Both resolve to the same human, but they are different strings, so a
// URL-keyed merge silently imports that person TWICE — and the campaign then messages them twice,
// which is the single worst outcome this tool has.
//
// So we match on the person, and the merge is transcript-preserving: a call transcript is the most
// valuable thing a row can carry and must never be overwritten by a context-free list row.

import type { ContextKind, CsvParseResult } from './types.js'
import { normalizeName } from './inbox.js'

type Row = CsvParseResult['accepted'][number]

/** Normalise a name for matching: case, accents, punctuation, spacing, and LinkedIn's decorations
 *  ("Dr.", ", MBA", "(she/her)") all ignored, so "Jane Doe, MBA" from Sales Nav meets "Jane Doe". */
export function nameKey(name: string): string {
  return normalizeName(name || '')
    .replace(/[^a-z0-9\s]/g, ' ') // "justin g. poggioli" → "justin g poggioli", "mary-jane" → "mary jane"
    .replace(/\s+/g, ' ')
    .trim()
}

/** A LinkedIn URL built from a member id rather than a vanity name. */
export function isMemberIdUrl(url: string): boolean {
  return /\/in\/AC[a-zA-Z0-9_-]{20,}/.test(url || '')
}

export interface MergeResult {
  merged: Row[]
  /** How many incoming rows were folded into an existing person rather than added. */
  mergedCount: number
  /** Names that appeared in both sources — surfaced so the user can sanity-check the matching. */
  mergedNames: string[]
}

/**
 * Fold `incoming` into `existing`, treating rows with the same person as one prospect.
 *
 * Matching order:
 *  1. Exact profile URL (same source, or genuinely the same link).
 *  2. Normalised name — this is what catches vanity-URL vs member-id for the same human.
 *
 * When two rows describe the same person, the result KEEPS the richer context: a real call
 * transcript always wins over an empty Sales Navigator row, and any field the winner is missing
 * (title, company, call date) is filled in from the other.
 */
export function mergeProspectSources(existing: Row[], incoming: Row[]): MergeResult {
  const merged: Row[] = [...existing]
  const byUrl = new Map(merged.map((r, i) => [r.linkedinUrl, i]))
  const byName = new Map<string, number>()
  merged.forEach((r, i) => {
    const k = nameKey(r.name)
    if (k && !byName.has(k)) byName.set(k, i)
  })

  const mergedNames: string[] = []
  let mergedCount = 0

  for (const row of incoming) {
    const nk = nameKey(row.name)
    const idx = byUrl.get(row.linkedinUrl) ?? (nk ? byName.get(nk) : undefined)

    if (idx === undefined) {
      const at = merged.push(row) - 1
      byUrl.set(row.linkedinUrl, at)
      if (nk) byName.set(nk, at)
      continue
    }

    // Same person from a second source — combine rather than duplicate or clobber.
    const current = merged[idx]!
    merged[idx] = combine(current, row)
    mergedCount++
    mergedNames.push(current.name || row.name)
  }

  return { merged, mergedCount, mergedNames }
}

/** Keep the better context, fill the gaps, and never prefer a member-id URL over a vanity one. */
function combine(a: Row, b: Row): Row {
  const score = (r: Row): number => {
    // A real call transcript is worth most; any context beats none.
    if (r.contextKind === 'call' && r.transcript.trim()) return 3
    if (r.transcript.trim()) return 2
    return 1
  }
  const [rich, other] = score(a) >= score(b) ? [a, b] : [b, a]

  // If the richer row has no context text at all but the other does, take the other's text —
  // losing a transcript to a blank list row is the failure this whole module exists to prevent.
  const transcript = rich.transcript.trim() ? rich.transcript : other.transcript
  const contextKind: ContextKind = rich.transcript.trim()
    ? rich.contextKind
    : other.transcript.trim()
      ? other.contextKind
      : rich.contextKind

  // every field the richer row lacks (disposition, phones, emails, signal, persona…) comes from the other
  const filled = { ...rich } as Record<string, unknown>
  for (const [k, v] of Object.entries(other)) {
    const mine = filled[k]
    if (mine === undefined || mine === null || mine === '' || (Array.isArray(mine) && mine.length === 0)) filled[k] = v
  }
  return {
    ...(filled as Row),
    name: rich.name || other.name,
    title: rich.title || other.title,
    company: rich.company || other.company,
    // A human-readable vanity URL is preferred over the opaque member id, but either works —
    // LinkedIn resolves both to the same profile.
    linkedinUrl: isMemberIdUrl(rich.linkedinUrl) && !isMemberIdUrl(other.linkedinUrl) ? other.linkedinUrl : rich.linkedinUrl,
    transcript,
    contextKind,
    callDate: rich.callDate ?? other.callDate
  }
}
