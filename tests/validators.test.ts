// The deterministic gate. These are the checks that stand between a hallucination and a
// real prospect, so they matter as much as the governor. A `block` must never let a bad
// draft through; the grounding check must catch invented facts.

import { describe, expect, it } from 'vitest'
import { validateDraft } from '../src/main/claude/validators.js'
import { CONNECTION_NOTE_MAX_CHARS } from '../src/main/limits.js'

const base = {
  confidence: 0.95,
  concern: '',
  transcript: 'We spoke about scaling their support team. They mentioned Acme grew to 40 people last year.',
  prospectName: 'Priya Nair'
}

describe('blocking checks', () => {
  it('blocks an over-length connection note', () => {
    const result = validateDraft({
      ...base,
      kind: 'connection-note',
      text: 'x'.repeat(CONNECTION_NOTE_MAX_CHARS + 50)
    })
    expect(result.ok).toBe(false)
    expect(
      result.findings.some(
        (f) => f.severity === 'block' && new RegExp(`over the ${CONNECTION_NOTE_MAX_CHARS}`, 'i').test(f.message)
      )
    ).toBe(true)
  })

  it('allows a note exactly at the limit', () => {
    const result = validateDraft({
      ...base,
      kind: 'connection-note',
      text: 'Hi Priya, great chat. '.padEnd(CONNECTION_NOTE_MAX_CHARS, '.').slice(0, CONNECTION_NOTE_MAX_CHARS)
    })
    expect(result.findings.some((f) => f.severity === 'block')).toBe(false)
  })

  it('blocks an unfilled mustache placeholder', () => {
    const result = validateDraft({ ...base, kind: 'direct-message', text: 'Hi {{firstName}}, good to connect.' })
    expect(result.ok).toBe(false)
    expect(result.findings.some((f) => /placeholder/i.test(f.message))).toBe(true)
  })

  it('blocks a bracketed placeholder', () => {
    const result = validateDraft({ ...base, kind: 'direct-message', text: 'Hi [name], good to connect.' })
    expect(result.ok).toBe(false)
  })

  it('blocks a generic-noun placeholder', () => {
    const result = validateDraft({ ...base, kind: 'direct-message', text: 'Looking forward to helping the prospect scale.' })
    expect(result.ok).toBe(false)
  })

  it('blocks an empty draft', () => {
    const result = validateDraft({ ...base, kind: 'direct-message', text: '   ' })
    expect(result.ok).toBe(false)
  })
})

describe('grounding check', () => {
  it('flags a number that is not in the transcript', () => {
    const result = validateDraft({
      ...base,
      kind: 'direct-message',
      text: 'Great chat — with your team at 200 people, scaling support is a real challenge.'
    })
    // 200 is not in the transcript (40 is). Should be flagged for review.
    expect(result.flagged).toBe(true)
    expect(result.findings.some((f) => /200/.test(f.message))).toBe(true)
  })

  it('does not flag a number that IS in the transcript', () => {
    const result = validateDraft({
      ...base,
      kind: 'direct-message',
      text: 'Scaling to 40 people is no small thing — happy to share what has worked.'
    })
    expect(result.findings.some((f) => /does not appear/i.test(f.message))).toBe(false)
  })

  it('flags an invented company name', () => {
    const result = validateDraft({
      ...base,
      kind: 'direct-message',
      text: 'Loved hearing how Globex is scaling — let us keep the conversation going.'
    })
    // Globex is invented; Acme is the real one.
    expect(result.flagged).toBe(true)
    expect(result.findings.some((f) => /Globex/.test(f.message))).toBe(true)
  })

  it('does not flag the real company name from the transcript', () => {
    const result = validateDraft({
      ...base,
      kind: 'direct-message',
      text: 'Loved hearing how Acme is scaling — let us keep the conversation going.'
    })
    expect(result.findings.some((f) => /Acme/.test(f.message))).toBe(false)
  })
})

describe('soft flags', () => {
  it('flags low self-reported confidence for review but does not block', () => {
    const result = validateDraft({
      ...base,
      confidence: 0.4,
      concern: 'The transcript was very thin.',
      kind: 'direct-message',
      text: 'Great to connect after our chat.'
    })
    expect(result.ok).toBe(true) // not blocked
    expect(result.flagged).toBe(true) // but held for review
    expect(result.findings.some((f) => /40%/.test(f.message))).toBe(true)
  })

  it('flags AI-tell phrases', () => {
    const result = validateDraft({
      ...base,
      kind: 'direct-message',
      text: 'I hope this message finds you well. Following our chat about Acme, let us reconnect.'
    })
    expect(result.flagged).toBe(true)
  })

  it('passes a clean, grounded, confident draft', () => {
    const result = validateDraft({
      ...base,
      kind: 'direct-message',
      text: 'Priya — really enjoyed getting into how Acme scaled to 40. Want to pick it back up next week?'
    })
    expect(result.ok).toBe(true)
    expect(result.flagged).toBe(false)
  })
})

// Accented names must not be invented by the validator itself.
//
// From a real run: "The draft names 'Espaa', which is not in the transcript." The company is
// Sofinco España. The proper-noun extractor stripped every non-ASCII character, so "España"
// became "Espaa", which then matched nothing — and a perfectly grounded draft was held. On a list
// full of España / André / Zürich / Álvaro / Tomás this fires constantly.
describe('grounding and accented names', () => {
  const base = {
    kind: 'direct-message' as const,
    confidence: 0.9,
    concern: '',
    contextKind: 'pointers' as const
  }

  it('does not flag an accented company that IS in the source', () => {
    const result = validateDraft({
      ...base,
      text: 'Raul, your work on Salesforce delivery at Sofinco España stood out. Worth a quick look?',
      transcript: 'Project Manager at Sofinco España.',
      prospectName: 'Raul Martin Diaz'
    })
    expect(result.findings.map((f) => f.message).join(' ')).not.toMatch(/Espa/)
    expect(result.ok).toBe(true)
  })

  it('matches across accent differences in EITHER direction', () => {
    const stripped = validateDraft({
      ...base,
      text: 'Raul, your work at Sofinco Espana stood out. Worth a look?',
      transcript: 'Project Manager at Sofinco España.',
      prospectName: 'Raul Martin Diaz'
    })
    expect(stripped.findings.map((f) => f.message).join(' ')).not.toMatch(/Espa/)

    const accented = validateDraft({
      ...base,
      text: 'Carlos, your work at Santo André stood out. Worth a look?',
      transcript: 'Tech lead based in Santo Andre.',
      prospectName: 'Carlos Augusto'
    })
    expect(accented.findings.map((f) => f.message).join(' ')).not.toMatch(/Andr/)
  })

  it('STILL catches a genuinely invented accented name', () => {
    const result = validateDraft({
      ...base,
      text: 'Raul, your work at Telefónica stood out. Worth a look?',
      transcript: 'Project Manager at Sofinco España.',
      prospectName: 'Raul Martin Diaz'
    })
    expect(result.findings.map((f) => f.message).join(' ')).toMatch(/Telefónica/)
  })
})
