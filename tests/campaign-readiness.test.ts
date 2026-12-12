// Why the "Create campaign" button won't go.
//
// The regression this exists to prevent: when the pitch campaign type was added, `ready` gained a
// pitch-brief gate but the explanatory hint did not. A pitch campaign with an empty brief greyed
// the button out and told the user "Add a goal and a valid list to continue" — while their goal and
// their list were both fine, and the button swallowed the click so there was no way to find out.
// Every gate now names itself here, and these tests hold each one to that.

import { describe, expect, it } from 'vitest'
import { campaignBlockers, type ReadinessInput } from '../src/shared/campaign-readiness.js'

function input(overrides: Partial<ReadinessInput> = {}): ReadinessInput {
  return {
    type: 'transcript',
    prospectCount: 12,
    parseError: null,
    actions: { connect: true, message: true, likes: false, comments: false },
    senderReviewed: true,
    senderName: 'Shreyansh Saha',
    goal: 'Book a follow-up call.',
    deriveGoalFromName: false,
    pitchBrief: '',
    ...overrides
  }
}

const ids = (i: ReadinessInput): string[] => campaignBlockers(i).map((b) => b.id)

describe('campaignBlockers', () => {
  it('is empty when everything is filled in', () => {
    expect(campaignBlockers(input())).toEqual([])
  })

  it('THE BUG: a pitch campaign with no brief blames the BRIEF, not the goal or the list', () => {
    const blockers = campaignBlockers(input({ type: 'pitch', goal: '', pitchBrief: '' }))

    expect(blockers.map((b) => b.id)).toEqual(['pitch'])
    // Named after what the user now provides: the WHAT WE OFFER section of the context box.
    expect(blockers[0]!.what).toMatch(/offer/i)
    // The old hint said this, wrongly, while the list was loaded and fine.
    expect(blockers[0]!.fix).not.toMatch(/valid list/i)
    expect(blockers[0]!.anchor).toBe('blk-context')
  })

  it('a pitch brief satisfies the goal requirement — it is not asked for twice', () => {
    expect(ids(input({ type: 'pitch', goal: '', pitchBrief: 'RouteIQ plans FMCG delivery routes.' }))).toEqual([])
  })

  it('names an empty list, and quotes the parser when the file was rejected', () => {
    expect(ids(input({ prospectCount: 0 }))).toEqual(['list'])
    const rejected = campaignBlockers(input({ prospectCount: 0, parseError: 'No LinkedIn profile URLs found.' }))
    expect(rejected[0]!.fix).toMatch(/No LinkedIn profile URLs found/)
  })

  it('names an unconfirmed sender, and says something different when the name is blank', () => {
    expect(ids(input({ senderReviewed: false }))).toEqual(['sender'])
    expect(campaignBlockers(input({ senderReviewed: false }))[0]!.fix).toMatch(/These are correct/)
    expect(campaignBlockers(input({ senderReviewed: false, senderName: '  ' }))[0]!.fix).toMatch(/Fill in at least your name/)
  })

  it('names a campaign that would do nothing', () => {
    expect(ids(input({ actions: { connect: false, message: false, likes: false, comments: false } }))).toEqual(['actions'])
  })

  it('does not demand a goal or a pitch brief for a likes/comments-only campaign', () => {
    const engagementOnly = { connect: false, message: false, likes: true, comments: true }
    expect(ids(input({ actions: engagementOnly, goal: '' }))).toEqual([])
    expect(ids(input({ type: 'pitch', actions: engagementOnly, goal: '', pitchBrief: '' }))).toEqual([])
  })

  it('accepts "use the name as the purpose" in place of a written goal', () => {
    expect(ids(input({ goal: '', deriveGoalFromName: false }))).toEqual(['goal'])
    expect(ids(input({ goal: '', deriveGoalFromName: true }))).toEqual([])
  })

  it('reports EVERY problem at once, not one at a time', () => {
    const blockers = campaignBlockers(
      input({ type: 'pitch', prospectCount: 0, senderReviewed: false, goal: '', pitchBrief: '' })
    )
    expect(blockers.map((b) => b.id)).toEqual(['list', 'sender', 'pitch'])
  })

  it('gives every blocker somewhere to jump to', () => {
    const all = campaignBlockers(
      input({
        type: 'pitch',
        prospectCount: 0,
        actions: { connect: true, message: true, likes: false, comments: false },
        senderReviewed: false,
        goal: '',
        pitchBrief: ''
      })
    )
    expect(all.length).toBeGreaterThan(0)
    for (const b of all) {
      expect(b.anchor).toMatch(/^blk-/)
      expect(b.what.length).toBeGreaterThan(0)
      expect(b.fix.length).toBeGreaterThan(0)
    }
  })
})
