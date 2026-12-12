// The disposition "emotion card": maps a CRM/dial-sheet outcome tag to drafting guidance, and
// decides whether that outcome proves a real conversation happened (impliesCall).

import { describe, expect, it } from 'vitest'
import { dispositionCard } from '../src/shared/dispositions.js'
import { effectiveActionsFor } from '../src/shared/types.js'
import { parseCsv } from '../src/main/csv.js'

describe('dispositionCard', () => {
  it('reads the two bad-time variants (soon vs later) distinctly', () => {
    const short = dispositionCard('Bad time short')!
    expect(short.label).toMatch(/soon/i)
    expect(short.impliesCall).toBe(true)

    const long = dispositionCard('Bad Time - Long')!
    expect(long.label).toMatch(/later/i)
    expect(long.impliesCall).toBe(true)
    // "next month" phrasing lands on the "later" variant too.
    expect(dispositionCard('bad time, call back next month')!.label).toMatch(/later/i)
  })

  it('separates "interested" from "not interested"', () => {
    expect(dispositionCard('Interested')!.label).toBe('Interested')
    const no = dispositionCard('Not interested')!
    expect(no.label).toMatch(/not interested/i)
    expect(no.guidance).toMatch(/do not push|low-pressure|no hard ask/i)
    expect(no.impliesCall).toBe(true)
  })

  it('follow-up required is its own thing (checked before plain "interested")', () => {
    const f = dispositionCard('Follow up required')!
    expect(f.label).toMatch(/follow-up/i)
    expect(f.impliesCall).toBe(true)
  })

  it('wrong number does NOT imply a call and forbids mentioning the phone', () => {
    const w = dispositionCard('Wrong number removed')!
    expect(w.impliesCall).toBe(false)
    expect(w.guidance).toMatch(/no conversation|never actually reached|do not mention the phone/i)
    expect(w.guidance).toMatch(/do not reference any prior call/i)
  })

  it('an unknown tag is passed through but claims NO call', () => {
    const u = dispositionCard('awaiting legal review')!
    expect(u.label).toBe('awaiting legal review')
    expect(u.impliesCall).toBe(false)
    expect(u.guidance).toMatch(/awaiting legal review/)
  })

  it('a voicemail tag is now RECOGNISED as never-reached (not an unknown tag)', () => {
    const v = dispositionCard('left voicemail x3')!
    expect(v.label).toMatch(/never reached/i)
    expect(v.impliesCall).toBe(false)
  })

  it('returns null for empty/missing', () => {
    expect(dispositionCard('')).toBeNull()
    expect(dispositionCard(undefined)).toBeNull()
    expect(dispositionCard('   ')).toBeNull()
  })
})

describe('CSV disposition column', () => {
  const url = 'https://www.linkedin.com/in/jane-doe/'

  it('reads a Disposition column and, for a conversational outcome, marks the row as a call', () => {
    const csv = `Name,LinkedIn URL,Disposition\nJane Doe,${url},Interested`
    const r = parseCsv(csv)
    expect(r.accepted).toHaveLength(1)
    expect(r.accepted[0]!.disposition).toBe('Interested')
    // "interested" implies a conversation happened, so with no transcript it's still a 'call'.
    expect(r.accepted[0]!.contextKind).toBe('call')
  })

  it('a "wrong number" disposition alone does NOT fabricate a call (stays pointers)', () => {
    const csv = `Name,LinkedIn URL,Call Outcome\nJane Doe,${url},Wrong number removed`
    const r = parseCsv(csv)
    expect(r.accepted[0]!.disposition).toBe('Wrong number removed')
    expect(r.accepted[0]!.contextKind).toBe('pointers')
  })

  it('gathers phone(s) and email(s) across multiple columns', () => {
    const csv = `Name,LinkedIn URL,Phone 1,Mobile,Email\nJane,${url},+1 555 111 2222,+1 555 333 4444,jane@acme.com`
    const r = parseCsv(csv)
    expect(r.accepted[0]!.phones).toEqual(['+1 555 111 2222', '+1 555 333 4444'])
    expect(r.accepted[0]!.emails).toEqual(['jane@acme.com'])
  })
})

describe('effectiveActionsFor — per-disposition routing', () => {
  const config = {
    actions: { messaging: true, likes: false, comments: false },
    dispositionActions: {
      'not interested': { messaging: false, likes: true, comments: true },
      interested: { messaging: true, likes: false, comments: false }
    }
  }

  it('uses the disposition override when one is set (case/space-insensitive)', () => {
    // Legacy overrides stored one `messaging` flag; it expands to BOTH connect and message, so a
    // campaign configured before the split keeps behaving exactly as it did.
    expect(effectiveActionsFor(config, 'Not Interested')).toEqual({
      connect: false,
      message: false,
      likes: true,
      comments: true,
      messaging: false
    })
    expect(effectiveActionsFor(config, '  interested ')).toEqual({
      connect: true,
      message: true,
      likes: false,
      comments: false,
      messaging: true
    })
  })

  it('falls back to the campaign actions when the disposition has no override (or is empty)', () => {
    const campaignWide = { connect: true, message: true, likes: false, comments: false, messaging: true }
    expect(effectiveActionsFor(config, 'bad time short')).toEqual(campaignWide)
    expect(effectiveActionsFor(config, undefined)).toEqual(campaignWide)
  })

  it('routes connect and message SEPARATELY when a disposition asks for it', () => {
    const split = {
      actions: { connect: true, message: true, likes: false, comments: false },
      dispositionActions: {
        // Already spoke and they were warm → message them, but do not send a new invite.
        interested: { connect: false, message: true, likes: false, comments: false },
        // Never reached → invite only; there is no conversation to continue.
        'wrong number removed': { connect: true, message: false, likes: false, comments: false }
      }
    }
    expect(effectiveActionsFor(split, 'interested')).toEqual({
      connect: false,
      message: true,
      likes: false,
      comments: false,
      messaging: true
    })
    expect(effectiveActionsFor(split, 'wrong number removed')).toEqual({
      connect: true,
      message: false,
      likes: false,
      comments: false,
      messaging: true
    })
  })
})

// The dispositions that actually appear in the user's Trellus dial report. Several of these used to
// fall through to the generic "unknown tag" branch, so the emotion card said nothing useful.
describe('real dial-report dispositions', () => {
  it('"No Answer" means we NEVER spoke — no call may be referenced', () => {
    const c = dispositionCard('No Answer')!
    expect(c.impliesCall).toBe(false)
    expect(c.guidance).toMatch(/never actually spoke|no conversation/i)
    expect(c.guidance).toMatch(/do not mention the call attempts|voicemail/i)
  })

  it('"Left Company" never references the old company or prior discussion', () => {
    const c = dispositionCard('Left Company')!
    expect(c.impliesCall).toBe(false)
    expect(c.label).toMatch(/left the company/i)
    expect(c.guidance).toMatch(/do not reference that company/i)
  })

  it('"Disqualified" forbids pitching', () => {
    const c = dispositionCard('Disqualified')!
    expect(c.guidance).toMatch(/do not pitch/i)
  })

  it('"Brush Off" is a minimal, no-pressure touch', () => {
    const c = dispositionCard('Brush Off')!
    expect(c.guidance).toMatch(/no-pressure|no pitch/i)
  })

  it('"Bad time (short)" still reads as reconnect-soon', () => {
    expect(dispositionCard('Bad time (short)')!.label).toMatch(/soon/i)
  })
})
