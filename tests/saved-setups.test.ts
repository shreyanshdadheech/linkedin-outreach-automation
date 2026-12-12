// Saving a campaign SETUP without creating a campaign.
//
// Distinct from the auto-saved draft (which is only ever "what you last typed" and is overwritten
// as you type). A setup is named, deliberate, and survives the others. The one rule that matters:
// a setup never carries a prospect list, so loading one months later can't silently pair old
// settings with the wrong people.

import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/main/store.js'
import type { CampaignDraft } from '../src/shared/types.js'

let dir: string
let store: Store
let clock = 1_000

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'setups-'))
  clock = 1_000
  store = new Store(dir, () => clock)
})
afterEach(() => {
  store.flushNow()
  rmSync(dir, { recursive: true, force: true })
})

function draft(overrides: Partial<CampaignDraft> = {}): CampaignDraft {
  return {
    name: 'Q3 warm follow-ups',
    type: 'pitch',
    goal: '',
    toneMode: 'brief',
    toneBrief: 'Direct and plain.',
    examples: '',
    styleGuide: null,
    genericTemplate: '',
    pitch: { brief: 'RouteIQ plans FMCG delivery routes inside Salesforce.' },
    dryRun: true,
    withdrawStaleInvites: false,
    withdrawOlderThanDays: 30,
    ...overrides
  }
}

describe('saved campaign setups', () => {
  it('saves the whole form, including the pitch brief', () => {
    store.saveSetup('SFMC outreach', draft())
    const [saved] = store.savedSetups()

    expect(saved!.name).toBe('SFMC outreach')
    expect(saved!.savedAt).toBe(1_000)
    expect(saved!.draft.type).toBe('pitch')
    expect(saved!.draft.pitch?.brief).toMatch(/RouteIQ/)
  })

  it('saving over the same name UPDATES it instead of piling up duplicates', () => {
    const first = store.saveSetup('SFMC outreach', draft({ toneBrief: 'Direct and plain.' }))
    clock = 2_000
    const second = store.saveSetup('sfmc OUTREACH', draft({ toneBrief: 'Warmer.' }))

    expect(store.savedSetups()).toHaveLength(1)
    expect(second.id).toBe(first.id) // same entry, updated
    expect(store.savedSetups()[0]!.draft.toneBrief).toBe('Warmer.')
    expect(store.savedSetups()[0]!.savedAt).toBe(2_000)
  })

  it('keeps different names apart and lists the newest first', () => {
    store.saveSetup('First', draft())
    clock = 2_000
    store.saveSetup('Second', draft())

    expect(store.savedSetups().map((s) => s.name)).toEqual(['Second', 'First'])
  })

  it('falls back to a placeholder rather than storing a nameless setup', () => {
    const saved = store.saveSetup('   ', draft())
    expect(saved.name).toBe('Untitled setup')
  })

  it('deletes one without touching the others', () => {
    const a = store.saveSetup('Keep', draft())
    store.saveSetup('Drop', draft())
    store.deleteSetup(store.savedSetups().find((s) => s.name === 'Drop')!.id)

    expect(store.savedSetups().map((s) => s.name)).toEqual(['Keep'])
    expect(store.savedSetups()[0]!.id).toBe(a.id)
  })

  it('survives a reload from disk', () => {
    store.saveSetup('SFMC outreach', draft())
    store.flushNow()

    const reopened = new Store(dir, () => clock)
    expect(reopened.savedSetups()).toHaveLength(1)
    expect(reopened.savedSetups()[0]!.draft.pitch?.brief).toMatch(/RouteIQ/)
  })

  it('is independent of the auto-saved draft — neither overwrites the other', () => {
    store.saveSetup('SFMC outreach', draft({ toneBrief: 'The saved one.' }))
    store.setCampaignDraft(draft({ toneBrief: 'Whatever I am typing now.' }))

    expect(store.savedSetups()[0]!.draft.toneBrief).toBe('The saved one.')
    expect(store.getCampaignDraft()?.toneBrief).toBe('Whatever I am typing now.')
  })

  it('never carries a prospect list — a setup is settings only', () => {
    const saved = store.saveSetup('SFMC outreach', draft())
    expect(Object.keys(saved.draft)).not.toContain('prospects')
    expect(Object.keys(saved.draft)).not.toContain('accepted')
  })
})
