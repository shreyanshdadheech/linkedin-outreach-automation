// Pure helpers for the dashboard's prospect roster: the filter tabs, their counts, and the
// grouped display order. Kept out of the component so they're unit-testable (the renderer
// isn't covered by the node test environment) and so main-process code could reuse them.

import type { Prospect, ProspectStatus } from './types.js'

/** The dashboard's filter tabs. 'invites'/'messages' split SENT by what was actually sent;
 * 'liked'/'commented' are driven by the engagement ledger. */
export type RosterFilter =
  | 'all'
  | 'invites'
  | 'messages'
  | 'liked'
  | 'commented'
  | 'queued'
  | 'review'
  | 'skipped'
  | 'failed'
  | 'blocked'

/**
 * What was actually sent to this prospect: a connection invite or a direct message. Resolved
 * from the relationship state the send was made under — an invite is only ever sent to someone
 * 'not-connected'; everything else sendable is a message. Null when nothing was sent.
 */
export function sentKind(p: Prospect): 'invite' | 'message' | null {
  if (p.status !== 'sent') return null
  return p.state === 'not-connected' ? 'invite' : 'message'
}

/** Did we like / comment on any of this person's posts? Read from the engagement ledger. */
function hasEngagement(p: Prospect, kind: 'like' | 'comment'): boolean {
  return (p.engagements ?? []).some((e) => e.kind === kind)
}

export function matchesFilter(p: Prospect, f: RosterFilter): boolean {
  switch (f) {
    case 'all':
      return true
    case 'invites':
      return sentKind(p) === 'invite'
    case 'messages':
      return sentKind(p) === 'message'
    case 'liked':
      return hasEngagement(p, 'like')
    case 'commented':
      return hasEngagement(p, 'comment') || !!p.pendingComment
    case 'queued':
      return p.status === 'pending' || p.status === 'sending'
    case 'review':
      return p.status === 'needs-review' || !!p.pendingComment
    case 'skipped':
      return p.status === 'skipped'
    case 'failed':
      return p.status === 'failed'
    case 'blocked':
      return p.status === 'blocked'
  }
}

const COUNTED_FILTERS = ['invites', 'messages', 'liked', 'commented', 'queued', 'review', 'skipped', 'failed', 'blocked'] as const

export function rosterCounts(prospects: Prospect[]): Record<RosterFilter, number> {
  const counts: Record<RosterFilter, number> = {
    all: prospects.length,
    invites: 0,
    messages: 0,
    liked: 0,
    commented: 0,
    queued: 0,
    review: 0,
    skipped: 0,
    failed: 0,
    blocked: 0
  }
  for (const p of prospects) {
    for (const f of COUNTED_FILTERS) {
      if (matchesFilter(p, f)) counts[f]++
    }
  }
  return counts
}

/**
 * Display order for the "All" view, so the list reads top-down as "what needs me / what's
 * happening / what's next": review requests first (they block progress), then the prospect
 * being worked right now, then the queue in send order, then the retryables, and finally the
 * sent pile (which the dashboard collapses). Within a group, store order is preserved — that
 * IS the send order.
 */
const GROUP_ORDER: Record<ProspectStatus, number> = {
  'needs-review': 0,
  sending: 1,
  pending: 2,
  failed: 3,
  blocked: 4,
  skipped: 5,
  sent: 6
}

function groupRank(p: Prospect): number {
  return GROUP_ORDER[p.status]
}

/** Stable-sort a roster into the grouped display order (does not mutate the input). */
export function groupedOrder(prospects: Prospect[]): Prospect[] {
  return prospects
    .map((p, i) => ({ p, i }))
    .sort((a, b) => groupRank(a.p) - groupRank(b.p) || a.i - b.i)
    .map((x) => x.p)
}

/**
 * What a prospect's row should SHOW, given the tab it is being shown under.
 *
 * The tabs used to decide only WHO appeared. A person who was invited, liked and commented on shows
 * up under Invites, Liked and Commented — correctly — but the row then rendered all three every
 * time, so the three tabs looked identical and a tab told you nothing you did not already know.
 *
 * Status tabs (All, Queued, Review, Skipped, Failed, Blocked) are about where someone STANDS, so
 * they keep the whole picture. Action tabs are about one thing, and show that thing.
 */
export interface RowDetail {
  /** Which engagement records to render. */
  engagements: 'all' | 'like' | 'comment' | 'none'
  /** Whether the sent note/message belongs on this tab at all. */
  sentText: boolean
  /** Whether it should already be open — on Invites/Messages the text IS the point of the tab. */
  sentTextExpanded: boolean
  /** Whether "a comment is waiting for review" belongs here. */
  pendingComment: boolean
}

export function rowDetailFor(filter: RosterFilter): RowDetail {
  switch (filter) {
    case 'liked':
      return { engagements: 'like', sentText: false, sentTextExpanded: false, pendingComment: false }
    case 'commented':
      return { engagements: 'comment', sentText: false, sentTextExpanded: false, pendingComment: true }
    case 'invites':
    case 'messages':
      return { engagements: 'none', sentText: true, sentTextExpanded: true, pendingComment: false }
    default:
      return { engagements: 'all', sentText: true, sentTextExpanded: false, pendingComment: true }
  }
}
