// The dashboard's roster helpers: the filter tabs' predicates and counts, the invite-vs-message
// split of SENT prospects, and the grouped display order (review → working → queue → sent).
// Also covers the store's queue-aware reordering, which the grouped display depends on.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rowDetailFor, groupedOrder, matchesFilter, rosterCounts, sentKind } from '../src/shared/roster.js'
import { Store } from '../src/main/store.js'
import type { Prospect, ProspectState, ProspectStatus } from '../src/shared/types.js'

let n = 0
function prospect(status: ProspectStatus, state: ProspectState = 'unknown'): Prospect {
  n++
  return {
    id: `p${n}`,
    campaignId: 'c1',
    name: `P${n}`,
    title: '',
    company: '',
    linkedinUrl: `https://www.linkedin.com/in/p${n}/`,
    transcript: 't',
    state,
    status,
    connectionNote: null,
    directMessage: null,
    confidence: null,
    approved: false,
    reviewReason: null,
    sentAt: null,
    updatedAt: 0
  }
}

describe('sentKind — what was actually sent', () => {
  it('splits sent prospects into invites (not-connected) and messages (connected)', () => {
    expect(sentKind(prospect('sent', 'not-connected'))).toBe('invite')
    expect(sentKind(prospect('sent', 'connected-no-thread'))).toBe('message')
    expect(sentKind(prospect('sent', 'connected-with-thread'))).toBe('message')
    // Nothing sent → no kind, whatever the state.
    expect(sentKind(prospect('pending', 'not-connected'))).toBeNull()
    expect(sentKind(prospect('skipped', 'invite-pending'))).toBeNull()
  })
})

describe('filter tabs', () => {
  const roster = [
    prospect('sent', 'not-connected'), // an invite
    prospect('sent', 'connected-no-thread'), // a message
    prospect('sent', 'connected-with-thread'), // a message
    prospect('pending'),
    prospect('sending'),
    prospect('needs-review'),
    prospect('skipped', 'invite-pending'),
    prospect('failed'),
    prospect('blocked')
  ]

  it('counts every tab correctly', () => {
    const c = rosterCounts(roster)
    expect(c.all).toBe(9)
    expect(c.invites).toBe(1)
    expect(c.messages).toBe(2)
    expect(c.queued).toBe(2) // pending + sending
    expect(c.review).toBe(1)
    expect(c.skipped).toBe(1)
    expect(c.failed).toBe(1)
    expect(c.blocked).toBe(1)
  })

  it('every prospect matches "all", and each non-all tab partitions by its own rule', () => {
    for (const p of roster) expect(matchesFilter(p, 'all')).toBe(true)
    // invites + messages together are exactly the sent ones.
    const sent = roster.filter((p) => matchesFilter(p, 'invites') || matchesFilter(p, 'messages'))
    expect(sent.map((p) => p.status)).toEqual(['sent', 'sent', 'sent'])
  })
})

describe('grouped display order', () => {
  it('reads review → working → queue → failed/blocked/skipped → sent, keeping in-group order', () => {
    const sentA = prospect('sent', 'not-connected')
    const queued1 = prospect('pending')
    const review = prospect('needs-review')
    const working = prospect('sending')
    const queued2 = prospect('pending')
    const skipped = prospect('skipped')
    const ordered = groupedOrder([sentA, queued1, review, working, queued2, skipped])
    expect(ordered.map((p) => p.id)).toEqual([review.id, working.id, queued1.id, queued2.id, skipped.id, sentA.id])
  })
})

describe('store.moveProspect — queue-aware reordering', () => {
  let dir: string
  let store: Store

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'roster-'))
    store = new Store(dir)
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('a queued prospect skips over sent rows and swaps with its nearest QUEUED neighbour', () => {
    const rows = ['A', 'B', 'C'].map((name) => ({
      campaignId: 'c1',
      name,
      title: '',
      company: '',
      linkedinUrl: `https://www.linkedin.com/in/${name.toLowerCase()}/`,
      transcript: 't',
      state: 'unknown' as const,
      status: 'pending' as const,
      connectionNote: null,
      directMessage: null,
      confidence: null,
      approved: false,
      reviewReason: null,
      sentAt: null
    }))
    const [a, b, c] = store.addProspects(rows)
    // B is already sent — it sits between the two queued rows in store order.
    store.updateProspect(b!.id, { status: 'sent' })

    // Moving C up must skip over sent B and land above A — one click, a visible queue change.
    store.moveProspect(c!.id, 'up')
    const names = store.listProspects('c1').map((p) => p.name)
    expect(names.indexOf('C')).toBeLessThan(names.indexOf('A'))

    // A (now the last queued row) moving down swaps back above/below within the queue only.
    store.moveProspect(a!.id, 'down')
    const names2 = store.listProspects('c1').map((p) => p.name)
    expect(names2.indexOf('A')).toBeGreaterThan(names2.indexOf('C'))
  })

  it('at the queue edge, nothing moves', () => {
    const rows = ['X'].map((name) => ({
      campaignId: 'c1',
      name,
      title: '',
      company: '',
      linkedinUrl: `https://www.linkedin.com/in/${name.toLowerCase()}/`,
      transcript: 't',
      state: 'unknown' as const,
      status: 'pending' as const,
      connectionNote: null,
      directMessage: null,
      confidence: null,
      approved: false,
      reviewReason: null,
      sentAt: null
    }))
    store.addProspects(rows)
    const before = store.listProspects('c1').map((p) => p.id)
    store.moveProspect(before[0]!, 'up')
    store.moveProspect(before[0]!, 'down')
    expect(store.listProspects('c1').map((p) => p.id)).toEqual(before)
  })
})

describe('engagement filters', () => {
  const liked = { ...prospect('sent', 'connected-no-thread'), engagements: [{ postId: 'p1', kind: 'like' as const, at: 1 }] }
  const commented = {
    ...prospect('sent', 'connected-no-thread'),
    engagements: [{ postId: 'p2', kind: 'comment' as const, at: 1, text: 'nice' }]
  }
  const heldComment = { ...prospect('pending'), pendingComment: { postId: 'p3', postText: 'x', text: 'y' } }

  it('counts liked and commented from the engagement ledger', () => {
    const c = rosterCounts([liked, commented, heldComment, prospect('sent', 'not-connected')])
    expect(c.liked).toBe(1)
    expect(c.commented).toBe(2) // one posted comment + one held comment
    expect(c.invites).toBe(1)
  })

  it('a held comment shows in both review and commented', () => {
    expect(matchesFilter(heldComment, 'review')).toBe(true)
    expect(matchesFilter(heldComment, 'commented')).toBe(true)
  })
})

// The tabs used to decide only WHO appeared. Someone invited, liked AND commented on shows up under
// all three tabs — correctly — but the row then rendered all three every time, so the tabs looked
// identical and selecting one told you nothing you did not already know.
describe('rowDetailFor — what a tab actually shows', () => {
  it('Liked shows likes and nothing else', () => {
    const d = rowDetailFor('liked')
    expect(d.engagements).toBe('like')
    expect(d.sentText).toBe(false)
    expect(d.pendingComment).toBe(false)
  })

  it('Commented shows comments, including one still waiting for approval', () => {
    const d = rowDetailFor('commented')
    expect(d.engagements).toBe('comment')
    expect(d.sentText).toBe(false)
    // A drafted comment is the thing this tab is about, even before it is posted.
    expect(d.pendingComment).toBe(true)
  })

  it('Invites and Messages show the text that went out, already open', () => {
    for (const f of ['invites', 'messages'] as const) {
      const d = rowDetailFor(f)
      expect(d.engagements).toBe('none')
      expect(d.sentText).toBe(true)
      // The text IS the point of the tab, so it does not need a click to reveal.
      expect(d.sentTextExpanded).toBe(true)
    }
  })

  it('status tabs keep the whole picture — they are about where someone stands', () => {
    for (const f of ['all', 'queued', 'review', 'skipped', 'failed', 'blocked'] as const) {
      const d = rowDetailFor(f)
      expect(d.engagements, f).toBe('all')
      expect(d.sentText, f).toBe(true)
      expect(d.sentTextExpanded, f).toBe(false)
    }
  })

  it('every action tab narrows something — otherwise it is just "All" again', () => {
    for (const f of ['liked', 'commented', 'invites', 'messages'] as const) {
      const d = rowDetailFor(f)
      expect(d.engagements !== 'all' || !d.sentText, f).toBe(true)
    }
  })
})
