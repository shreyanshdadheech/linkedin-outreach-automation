// Global vs per-item rewrite instructions, and the drafts already waiting.
//
// Every rewrite note used to be saved as a standing instruction — right for "stop sounding like you
// scraped my profile", wrong for "mention the sandbox gap". And either way the drafts ALREADY
// written and sitting in the review queue never saw the change: you would correct the same thing on
// draft after draft.
//
// `markDraftsStale` is the piece that fixes the second half: a global instruction flags every other
// waiting draft so the card can OFFER an update. Offer, never apply silently — a draft you have
// already read must not change under you.

import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/main/store.js'
import type { Campaign, Prospect } from '../src/shared/types.js'

let dir: string
let store: Store
let campaign: Campaign
const NOW = new Date('2025-06-04T11:00:00+05:30').getTime()

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'instructions-'))
  store = new Store(dir, () => NOW)
  campaign = store.createCampaign({
    status: 'running',
    haltReason: null,
    config: {
      name: 'Test',
      type: 'transcript',
      goal: 'Reconnect.',
      toneBrief: '',
      styleGuide: null,
      genericTemplate: '',
      dryRun: true,
      withdrawStaleInvites: false,
      withdrawOlderThanDays: 30
    }
  })
})
afterEach(() => {
  store.flushNow()
  rmSync(dir, { recursive: true, force: true })
})

function add(over: Partial<Prospect> & { name: string }): Prospect {
  store.addProspects([
    {
      campaignId: campaign.id,
      title: '',
      company: '',
      linkedinUrl: `https://www.linkedin.com/in/${over.name.toLowerCase()}/`,
      transcript: 'We spoke.',
      state: 'not-connected' as const,
      status: 'needs-review' as const,
      connectionNote: 'A drafted note.',
      directMessage: null,
      confidence: 0.8,
      approved: false,
      reviewReason: 'Held.',
      sentAt: null,
      ...over
    }
  ])
  return store.listProspects(campaign.id).find((p) => p.name === over.name)!
}

const byName = (n: string): Prospect => store.listProspects(campaign.id).find((p) => p.name === n)!

describe('markDraftsStale', () => {
  it('flags the OTHER waiting drafts, never the one you are working on', () => {
    const mine = add({ name: 'Mine' })
    add({ name: 'Other' })

    expect(store.markDraftsStale(campaign.id, mine.id)).toBe(1)
    expect(byName('Mine').instructionsStale).toBeFalsy()
    expect(byName('Other').instructionsStale).toBe(true)
  })

  it('leaves history alone — sent, skipped and failed drafts are not yours to redo', () => {
    const mine = add({ name: 'Mine' })
    add({ name: 'Sent', status: 'sent', sentAt: NOW })
    add({ name: 'Skipped', status: 'skipped' })
    add({ name: 'Failed', status: 'failed' })

    expect(store.markDraftsStale(campaign.id, mine.id)).toBe(0)
    for (const n of ['Sent', 'Skipped', 'Failed']) expect(byName(n).instructionsStale).toBeFalsy()
  })

  it('ignores queued people who have no draft yet — theirs will be written with the new rules', () => {
    const mine = add({ name: 'Mine' })
    add({ name: 'NotDraftedYet', status: 'pending', connectionNote: null, reviewReason: null })

    expect(store.markDraftsStale(campaign.id, mine.id)).toBe(0)
    expect(byName('NotDraftedYet').instructionsStale).toBeFalsy()
  })

  it('DOES flag a queued person who already has a draft waiting', () => {
    const mine = add({ name: 'Mine' })
    add({ name: 'Queued', status: 'pending', connectionNote: 'Already written.', reviewReason: null })

    expect(store.markDraftsStale(campaign.id, mine.id)).toBe(1)
    expect(byName('Queued').instructionsStale).toBe(true)
  })

  it('flags a waiting COMMENT as well as a message', () => {
    const mine = add({ name: 'Mine' })
    add({
      name: 'Commenter',
      connectionNote: null,
      pendingComment: {
        postId: 'urn:li:activity:1',
        postText: 'A post.',
        url: 'https://www.linkedin.com/feed/update/urn:li:activity:1/',
        text: 'A drafted comment.',
        postSummary: '',
        rationale: ''
      }
    } as Partial<Prospect> & { name: string })

    expect(store.markDraftsStale(campaign.id, mine.id)).toBe(1)
    expect(byName('Commenter').instructionsStale).toBe(true)
  })

  it('never reaches into another campaign', () => {
    const mine = add({ name: 'Mine' })
    const other = store.createCampaign({
      status: 'running',
      haltReason: null,
      config: { ...campaign.config, name: 'Other campaign' }
    })
    store.addProspects([
      {
        campaignId: other.id,
        name: 'Elsewhere',
        title: '',
        company: '',
        linkedinUrl: 'https://www.linkedin.com/in/elsewhere/',
        transcript: '',
        state: 'not-connected' as const,
        status: 'needs-review' as const,
        connectionNote: 'A drafted note.',
        directMessage: null,
        confidence: 0.8,
        approved: false,
        reviewReason: 'Held.',
        sentAt: null
      }
    ])

    expect(store.markDraftsStale(campaign.id, mine.id)).toBe(0)
    expect(store.listProspects(other.id)[0]!.instructionsStale).toBeFalsy()
  })

  it('survives a reload, so the offer is still there next time you open the app', () => {
    const mine = add({ name: 'Mine' })
    add({ name: 'Other' })
    store.markDraftsStale(campaign.id, mine.id)
    store.flushNow()

    const reopened = new Store(dir, () => NOW)
    const other = reopened.listProspects(campaign.id).find((p) => p.name === 'Other')!
    expect(other.instructionsStale).toBe(true)
  })
})
