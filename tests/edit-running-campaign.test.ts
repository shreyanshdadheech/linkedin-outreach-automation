// Editing a campaign's settings after it has started, and the send-click defects behind the
// "typed the message but it did not send" failures.
//
// The send path itself lives in the driver and needs a real LinkedIn page, so what is pinned here
// is the part that is pure and was demonstrably wrong: the list of selectors the tool is willing to
// treat as the Send button. A control that does not send must never be in it.

import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Store } from '../src/main/store.js'
import { SELECTORS } from '../src/main/driver/selectors.js'
import { campaignActionsOf } from '../src/shared/types.js'
import type { Campaign, CampaignConfig } from '../src/shared/types.js'

const WED_11AM = new Date('2025-06-04T11:00:00+05:30').getTime()

let dir: string
let store: Store
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'edit-'))
  store = new Store(dir, () => WED_11AM)
})
afterEach(() => {
  store.flushNow()
  rmSync(dir, { recursive: true, force: true })
})

// --- the Send button selectors ----------------------------------------------------

describe('the Send button selector list', () => {
  it('does not include the "send options" toggle', () => {
    // `msg-form__send-toggle` is the little dropdown BESIDE Send that switches "press Enter to
    // send". Clicking it opens a menu and sends nothing — which is exactly the reported failure:
    // the message stays in the box, the overlay stays open, and the attempt is wasted.
    for (const sel of SELECTORS.messageSend) {
      expect(sel).not.toContain('send-toggle')
    }
  })

  it('still carries the real send-button selectors', () => {
    expect(SELECTORS.messageSend.some((s) => s.includes('msg-form__send-button'))).toBe(true)
    expect(SELECTORS.messageSend.length).toBeGreaterThan(0)
  })

  it('never matches a close/dismiss control', () => {
    // The symptom that started this: a click landing on the composer's X. No selector here should
    // be able to resolve to one even if the DOM shifts under it.
    for (const sel of SELECTORS.messageSend) {
      expect(sel.toLowerCase()).not.toMatch(/close|dismiss|cancel/)
    }
  })
})

// --- editing a campaign in place --------------------------------------------------

function makeCampaign(config: Partial<CampaignConfig> = {}): Campaign {
  return store.createCampaign({
    status: 'paused',
    haltReason: null,
    config: {
      name: 'June outreach',
      type: 'generic',
      goal: 'Get a coffee at Dreamforce.',
      toneBrief: '',
      styleGuide: null,
      genericTemplate: 'Hi {{firstName}}, will you be at Dreamforce?',
      dryRun: true,
      withdrawStaleInvites: false,
      withdrawOlderThanDays: 30,
      actions: { connect: true, message: true, likes: false, comments: false },
      ...config
    }
  })
}

describe('store.updateCampaignConfig', () => {
  it('merges the patch over the stored config, leaving untouched fields alone', () => {
    const c = makeCampaign()
    const updated = store.updateCampaignConfig(c.id, { goal: 'Book a 20-minute call.' })
    expect(updated?.config.goal).toBe('Book a 20-minute call.')
    // Everything not in the patch survives.
    expect(updated?.config.genericTemplate).toBe('Hi {{firstName}}, will you be at Dreamforce?')
    expect(updated?.config.name).toBe('June outreach')
  })

  it('persists the change, so it survives a reload', () => {
    const c = makeCampaign()
    store.updateCampaignConfig(c.id, { toneBrief: 'Short paragraphs with a line break between them.' })
    store.flushNow()
    const reloaded = new Store(dir, () => WED_11AM)
    expect(reloaded.getCampaign(c.id)?.config.toneBrief).toBe('Short paragraphs with a line break between them.')
  })

  it('saves a message template with its line breaks intact', () => {
    // The reported case: a message arriving as one solid block. Whatever shape the user types has
    // to come back out unchanged, newlines and all.
    const c = makeCampaign()
    const withBreaks = 'Hi {{firstName}},\n\nWill you be at Dreamforce?\n\nWorth a coffee?'
    store.updateCampaignConfig(c.id, { genericMessageTemplate: withBreaks })
    store.flushNow()
    expect(new Store(dir, () => WED_11AM).getCampaign(c.id)?.config.genericMessageTemplate).toBe(withBreaks)
  })

  it('refuses to change the campaign\'s identity', () => {
    // `name` and `type` describe the list that was imported and what it was drafted against.
    // Letting them change after the fact leaves a campaign whose people no longer match it.
    const c = makeCampaign()
    const updated = store.updateCampaignConfig(c.id, {
      name: 'Something else',
      type: 'pitch',
      goal: 'A new goal.'
    })
    expect(updated?.config.name).toBe('June outreach')
    expect(updated?.config.type).toBe('generic')
    // The legitimate part of the patch still applies.
    expect(updated?.config.goal).toBe('A new goal.')
  })

  it('refuses to rewrite the per-disposition action map', () => {
    const c = makeCampaign({
      dispositionActions: { interested: { connect: false, message: true, likes: false, comments: false } }
    })
    const updated = store.updateCampaignConfig(c.id, {
      dispositionActions: { interested: { connect: true, message: true, likes: true, comments: true } }
    })
    expect(updated?.config.dispositionActions?.interested).toEqual({
      connect: false,
      message: true,
      likes: false,
      comments: false
    })
  })

  it('can turn actions on and off, and the runner reads the new set', () => {
    const c = makeCampaign()
    store.updateCampaignConfig(c.id, { actions: { connect: false, message: true, likes: true, comments: false } })
    const after = campaignActionsOf(store.getCampaign(c.id)!.config)
    expect(after).toEqual({ connect: false, message: true, likes: true, comments: false, messaging: true })
  })

  it('can take a campaign out of dry run', () => {
    const c = makeCampaign()
    expect(store.getCampaign(c.id)!.config.dryRun).toBe(true)
    store.updateCampaignConfig(c.id, { dryRun: false })
    expect(store.getCampaign(c.id)!.config.dryRun).toBe(false)
  })

  it('returns undefined for a campaign that no longer exists', () => {
    expect(store.updateCampaignConfig('nope', { goal: 'x' })).toBeUndefined()
  })
})

describe('drafts written before a settings change', () => {
  it('are flagged stale rather than silently rewritten', () => {
    // A draft you have already read must not change under you. Flagging reuses the same mechanism
    // as a global rewrite instruction, so the review card already knows how to offer a redraft.
    const c = makeCampaign()
    store.addProspects([
      {
        campaignId: c.id,
        name: 'Igor Ferreira',
        title: 'Salesforce Developer',
        company: 'Acme',
        linkedinUrl: 'https://www.linkedin.com/in/igor-ferreira-s/',
        transcript: '',
        contextKind: 'pointers' as const,
        state: 'connected-no-thread' as const,
        status: 'needs-review' as const,
        connectionNote: null,
        directMessage: 'One solid block with no line breaks at all.',
        confidence: 0.9,
        approved: false,
        reviewReason: 'held',
        sentAt: null
      }
    ])
    store.updateCampaignConfig(c.id, { toneBrief: 'Use line breaks between paragraphs.' })
    const marked = store.markDraftsStale(c.id, '')

    expect(marked).toBe(1)
    const p = store.listProspects(c.id)[0]!
    expect(p.instructionsStale).toBe(true)
    // The draft itself is untouched — the offer to rewrite is the user's to accept.
    expect(p.directMessage).toBe('One solid block with no line breaks at all.')
  })

  it('leaves already-sent people alone', () => {
    // Settings apply to who is still queued. Someone already contacted cannot be un-contacted, so
    // flagging their record would only invite a second message.
    const c = makeCampaign()
    store.addProspects([
      {
        campaignId: c.id,
        name: 'Already Sent',
        title: '',
        company: '',
        linkedinUrl: 'https://www.linkedin.com/in/already-sent/',
        transcript: '',
        state: 'connected-no-thread' as const,
        status: 'sent' as const,
        connectionNote: null,
        directMessage: 'Already went out.',
        confidence: 1,
        approved: true,
        reviewReason: null,
        sentAt: WED_11AM
      }
    ])
    store.updateCampaignConfig(c.id, { goal: 'A different goal.' })
    expect(store.markDraftsStale(c.id, '')).toBe(0)
    expect(store.listProspects(c.id)[0]!.instructionsStale).toBeUndefined()
  })
})
