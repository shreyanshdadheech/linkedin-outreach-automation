// Working hours in a chosen time zone.
//
// The laptop's clock and the hours you work can be in different zones (someone in India working US
// Eastern hours, say), so the governor reasons about the schedule in the zone the user picked,
// never the machine's. Pure functions over epoch milliseconds: no Electron, no Date.now(), so every
// edge (daylight saving, half-hour zones like India, overnight windows) is testable.

export interface ZonedParts {
  year: number
  /** 1–12 */
  month: number
  day: number
  /** 0–23 */
  hour: number
  minute: number
  second: number
  /** 0 = Sunday … 6 = Saturday */
  weekday: number
}

export interface WorkingWindow {
  timeZone: string
  startHour: number
  endHour: number
  /** Saturday and Sunday are off. */
  weekendPause: boolean
  /** A midday break; start >= end means none. */
  lunch: { startHour: number; endHour: number }
}

/** Why a moment is outside the window, or null when the tool may act. */
export type WindowBlock = 'weekend' | 'lunch' | 'before' | 'after' | null

const HOUR_MS = 3_600_000
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

// Building an Intl formatter is the expensive part, and the governor asks on every action.
const formatters = new Map<string, Intl.DateTimeFormat>()
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short'
    })
    formatters.set(timeZone, f)
  }
  return f
}

export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
    return true
  } catch {
    return false
  }
}

/** The laptop's own zone: the default until the user picks one. */
export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

/** The wall-clock reading of `ms` in `timeZone`. */
export function zonedParts(ms: number, timeZone: string): ZonedParts {
  const out: Record<string, string> = {}
  for (const p of formatter(timeZone).formatToParts(new Date(ms))) out[p.type] = p.value
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    // Some engines still print midnight as "24" under h23.
    hour: Number(out.hour) % 24,
    minute: Number(out.minute),
    second: Number(out.second),
    weekday: WEEKDAYS[out.weekday ?? ''] ?? 0
  }
}

/** How far `timeZone` is ahead of UTC at `ms` (negative west of Greenwich). */
function offsetMs(ms: number, timeZone: string): number {
  const p = zonedParts(ms, timeZone)
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return wall - (ms - (((ms % 1000) + 1000) % 1000))
}

/**
 * The instant a wall clock in `timeZone` reads this date and hour. Day overflow is allowed
 * (`day + 1` past the month's end rolls over), which is how "tomorrow" is computed.
 */
function zonedToUtc(year: number, month: number, day: number, hour: number, timeZone: string): number {
  const guess = Date.UTC(year, month - 1, day, hour)
  // Twice, because the first pass uses the offset at the wrong instant on a daylight-saving day.
  const first = guess - offsetMs(guess, timeZone)
  return guess - offsetMs(first, timeZone)
}

/** Local midnight in `timeZone` on the day containing `ms`. Daily caps reset here. */
export function startOfDay(ms: number, timeZone: string): number {
  const p = zonedParts(ms, timeZone)
  return zonedToUtc(p.year, p.month, p.day, 0, timeZone)
}

/** The next local midnight in `timeZone` after `ms`. */
export function startOfNextDay(ms: number, timeZone: string): number {
  const p = zonedParts(ms, timeZone)
  return zonedToUtc(p.year, p.month, p.day + 1, 0, timeZone)
}

/** A calendar key for the day containing `ms` in `timeZone`, e.g. "2026-10-13". */
export function dayKey(ms: number, timeZone: string): string {
  const p = zonedParts(ms, timeZone)
  return `${p.year}-${p.month}-${p.day}`
}

/** True when `hour` falls in [start, end). start === end, or 0–24, is the whole day; start > end
 * wraps past midnight. */
export function hoursContain(hour: number, startHour: number, endHour: number): boolean {
  if (startHour === endHour) return true
  if (startHour < endHour) return hour >= startHour && hour < endHour
  return hour >= startHour || hour < endHour
}

export function blockAt(ms: number, w: WorkingWindow): WindowBlock {
  const p = zonedParts(ms, w.timeZone)
  if (w.weekendPause && (p.weekday === 0 || p.weekday === 6)) return 'weekend'
  if (w.lunch.startHour < w.lunch.endHour && p.hour >= w.lunch.startHour && p.hour < w.lunch.endHour) return 'lunch'
  if (!hoursContain(p.hour, w.startHour, w.endHour)) {
    // In an overnight window every closed hour sits between the end and the next start.
    return w.startHour < w.endHour && p.hour >= w.endHour ? 'after' : 'before'
  }
  return null
}

/**
 * The first moment at or after `from` when the tool may act. Steps hour by hour in the zone's own
 * clock, which keeps weekends, lunch, daylight saving and half-hour zones all correct without a
 * special case for each.
 */
export function nextOpen(from: number, w: WorkingWindow): number {
  if (blockAt(from, w) === null) return from
  const p = zonedParts(from, w.timeZone)
  let t = from - (p.minute * 60_000 + p.second * 1000 + (((from % 1000) + 1000) % 1000)) + HOUR_MS
  for (let i = 0; i < 24 * 9; i++) {
    if (blockAt(t, w) === null) return t
    t += HOUR_MS
  }
  // Unreachable for any window with at least one open hour a week.
  return from + 24 * HOUR_MS
}

/** "New York" from "America/New_York": the city is what people recognise. */
export function zoneLabel(timeZone: string): string {
  return (timeZone.split('/').pop() ?? timeZone).replace(/_/g, ' ')
}

/** "at 9:00 AM (New York time)", "tomorrow at 9:00 AM (…)", "on Monday at 9:00 AM (…)". */
export function formatResumeTime(at: number, timeZone: string, now: number): string {
  if (at <= now + 60_000) return 'in a moment'
  const time = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' }).format(new Date(at))
  const target = dayKey(at, timeZone)
  let when: string
  if (target === dayKey(now, timeZone)) when = `at ${time}`
  else if (target === dayKey(startOfNextDay(now, timeZone), timeZone)) when = `tomorrow at ${time}`
  else when = `on ${new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long' }).format(new Date(at))} at ${time}`
  return `${when} (${zoneLabel(timeZone)} time)`
}
