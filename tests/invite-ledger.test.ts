// The pending-invite count feeds the "too many pending invites" breaker, so it must go DOWN when
// an invite ends: accepted, withdrawn for real, or expired by LinkedIn. It used to only go up, and
// after 400 sends in total every invite was refused for good.

import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/main/store.js'
import type { CampaignConfig, ProspectState } from '../src/shared/types.js'

const DAY = 24 * 60 * 60 * 1000
let dir: string
let store: Store
let clock = 1_000 * DAY

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'invites-'))
  clock = 1_000 * DAY
  store = new Store(dir, () => clock)
})
afterEach(() => {
  store.flushNow()
  rmSync(dir, { recursive: true, force: true })
})

function seed(names: string[]): string[] {
  const c = store.createCampaign({ status: 'draft', haltReason: null, config: { name: 'Q' } as unknown as CampaignConfig })
  return store
    .addProspects(names.map((name) => ({
      campaignId: c.id, name, title: '', company: '', linkedinUrl: `https://www.linkedin.com/in/${name.toLowerCase().replace(/ /g, '-')}/`,
      transcript: '', contextKind: 'pointers' as const, state: 'invite-pending' as ProspectState, status: 'sent' as const,
      connectionNote: null, directMessage: null, confidence: null, approved: false, reviewReason: null, sentAt: clock
    })))
    .map((p) => p.id)
}

describe('pending invites', () => {
  it('goes down when an invite is accepted, withdrawn for real, or older than six months', () => {
    const [a, b, c] = seed(['Ann Lee', 'Bo Chan', 'Cy Diaz'])
    for (const id of [a, b, c]) store.recordInviteSent(id!)
    expect(store.pendingInviteCount()).toBe(3)

    store.markInviteAccepted(a!)
    expect(store.pendingInviteCount()).toBe(2)

    // a dry-run preview withdraws nothing, so it changes nothing
    store.setStandaloneWithdrawn([{ name: 'Bo Chan', sentAgo: '5 weeks ago', ageDays: 35, withdrawnAt: clock, simulated: true }])
    expect(store.pendingInviteCount()).toBe(2)
    store.setStandaloneWithdrawn([{ name: 'bo chan', sentAgo: '5 weeks ago', ageDays: 35, withdrawnAt: clock, simulated: false }])
    expect(store.pendingInviteCount()).toBe(1)

    clock += 200 * DAY
    expect(store.pendingInviteCount()).toBe(0)
  })
})

describe('the send-time block', () => {
  it('treats a profile link in different letter case as the same person', () => {
    store.addDoNotContact({ linkedinUrl: 'https://www.linkedin.com/in/jane-doe/', name: 'Jane Doe', reason: 'asked not to' })
    expect(store.contactBlock('https://www.linkedin.com/in/Jane-Doe/')).toMatch(/do-not-contact/)
  })
})
