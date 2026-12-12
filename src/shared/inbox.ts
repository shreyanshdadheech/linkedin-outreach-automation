// The inbox scanner's and reply planner's rules. Pure, so every rule is tested without LinkedIn.

import type { InboxStatus, Prospect, ReplyCategory } from './types.js'

/** "Dr. Jane Doe, MBA (she/her) 🚀" → "jane doe". Names are how a conversation row is matched to a
 * prospect, and LinkedIn decorates them freely. */
export function normalizeName(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\(.*?\)/g, ' ')
    .split(',')[0]!
    .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
    .replace(/^\s*(dr|mr|mrs|ms|prof)\.?\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/**
 * Which conversation rows belong to people a campaign actually contacted. Everyone else (clients,
 * friends, recruiters) is never opened and so never marked read. Only unread rows are returned.
 * When two contacted prospects share a name, the most recently contacted one wins.
 */
export function matchUnreadConversations<R extends { name: string; unread: boolean }>(
  rows: R[],
  prospects: Prospect[]
): Array<{ row: R; prospect: Prospect }> {
  const contacted = new Map<string, Prospect>()
  for (const p of prospects) {
    if (!p.sentAt) continue
    const key = normalizeName(p.name)
    const prev = contacted.get(key)
    if (!prev || (prev.sentAt ?? 0) < p.sentAt) contacted.set(key, p)
  }
  const out: Array<{ row: R; prospect: Prospect }> = []
  const taken = new Set<string>()
  for (const row of rows) {
    if (!row.unread) continue
    const prospect = contacted.get(normalizeName(row.name))
    if (!prospect || taken.has(prospect.linkedinUrl)) continue
    taken.add(prospect.linkedinUrl)
    out.push({ row, prospect })
  }
  return out
}

/** What they wrote after our last message. With none of ours in the thread, everything they wrote. */
export function newMessagesFromThem(thread: Array<{ fromThem: boolean; text: string }>): string[] {
  let lastOurs = -1
  thread.forEach((m, i) => {
    if (!m.fromThem) lastOurs = i
  })
  return thread
    .slice(lastOurs + 1)
    .filter((m) => m.fromThem && m.text.trim())
    .map((m) => m.text.trim())
}

const DAY = 86_400_000

/**
 * The fixed rule for each kind of reply. Claude classifies; this decides what happens.
 *  - interested / asks a question → draft an answer, hold it for review
 *  - not now → no reply; come back for a follow-up later
 *  - not interested → no reply; never contact again, from any campaign
 *  - out of office → wait, then follow up
 *  - wrong person / referral → flag it for you
 */
export function replyRule(
  category: ReplyCategory,
  now: number,
  followUpInDays?: number
): { status: InboxStatus; followUpAt?: number; doNotContact: boolean; keepDraft: boolean } {
  const days = (d: number): number => now + Math.max(1, Math.min(180, Math.round(followUpInDays ?? d))) * DAY
  switch (category) {
    case 'interested':
      return { status: 'review', doNotContact: false, keepDraft: true }
    case 'not-now':
      return { status: 'waiting', followUpAt: days(30), doNotContact: false, keepDraft: false }
    case 'not-interested':
      return { status: 'closed', doNotContact: true, keepDraft: false }
    case 'out-of-office':
      return { status: 'waiting', followUpAt: days(7), doNotContact: false, keepDraft: false }
    case 'wrong-person':
      return { status: 'review', doNotContact: false, keepDraft: true }
  }
}

const MIN = 60_000
const HOUR = 60 * MIN

/**
 * When an approved answer may go out. Never seconds after theirs: at least 2–4 hours after their
 * reply was found, at least 20–45 minutes after you approve, and 1–2 hours after the previous inbox
 * reply, so replies are spaced hours apart. `rand` is injected so tests are exact.
 */
export function replySendTime(
  now: number,
  detectedAt: number,
  lastReplySentAt: number | null,
  rand: () => number = Math.random
): number {
  const between = (a: number, b: number): number => a + rand() * (b - a)
  return Math.round(
    Math.max(
      now + between(20 * MIN, 45 * MIN),
      detectedAt + between(2 * HOUR, 4 * HOUR),
      lastReplySentAt ? lastReplySentAt + between(1 * HOUR, 2 * HOUR) : 0
    )
  )
}

/** When the next inbox check is due: a few times a day, jittered. */
export function nextInboxScan(now: number, rand: () => number = Math.random): number {
  return Math.round(now + (3 + rand() * 2) * HOUR)
}
