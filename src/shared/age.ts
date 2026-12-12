/**
 * LinkedIn's age text → days, or null when there is no age in it. Reads both shapes it uses:
 * the long one on the Sent page ("Sent 3 weeks ago", "a month ago", "yesterday") and the short
 * label on posts ("3d", "2w", "1mo", "5h"; "m" is minutes there, months are "mo"). Months count as
 * 30 days and years as 365: good enough for "older than a month".
 */
export function parseAgeDays(text: string): number | null {
  const t = (text || '').trim().toLowerCase()
  if (/today|hour|minute|just now/.test(t)) return 0
  if (/yesterday/.test(t)) return 1
  const long = t.match(/(\d+|a|an)\s*(day|week|month|year)/)
  if (long) {
    const n = long[1] === 'a' || long[1] === 'an' ? 1 : parseInt(long[1] ?? '', 10)
    return ({ day: 1, week: 7, month: 30, year: 365 } as Record<string, number>)[long[2]!]! * n
  }
  const short = t.match(/(\d+)\s*(mo|m|w|d|h|min|s|y)/)
  if (!short) return null
  return ({ y: 365, mo: 30, w: 7, d: 1, h: 0, min: 0, m: 0, s: 0 } as Record<string, number>)[short[2]!]! * Number(short[1])
}
