// The evidence ranking that decides whether someone is a connection.
//
// From a real run: ~15 people were treated as 1st-degree connections when they were strangers.
// Every one of them showed the same shape —
//
//   Action bar: Connect, More(⋯)            ← LinkedIn offering to CONNECT
//   ⋯ menu: no connection-related items      ← no "Remove Connection"
//   Fallback — degree badge: 1st             ← the lone dissenter
//   …/sales/people/…?msgType=inmail          ← LinkedIn itself offering an InMail
//   compose has a Subject line               ← InMail = not a connection
//
// Three signals said stranger; the badge said connection; the badge was consulted first and won.
// The run then spent ~40 minutes per person hunting a Message button that did not exist.
//
// `resolveConnectionEvidence` is that ranking, extracted so it can be pinned down without a
// browser. The rule it encodes: LinkedIn never offers "Connect" to an existing connection.

import { describe, expect, it } from 'vitest'
import { resolveConnectionEvidence } from '../src/main/driver/connection-evidence.js'

const bar = (o: Partial<{ connect: boolean; message: boolean; pending: boolean; more: boolean }> = {}) => ({
  connect: false,
  message: false,
  pending: false,
  more: true,
  ...o
})
const menu = (o: Partial<{ connect: boolean; removeConnection: boolean; pending: boolean; opened: boolean }> = {}) => ({
  connect: false,
  removeConnection: false,
  pending: false,
  opened: true,
  ...o
})

describe('resolveConnectionEvidence', () => {
  it('THE BUG: a Connect button beats a degree badge that claims 1st', () => {
    const v = resolveConnectionEvidence({ bar: bar({ connect: true }), menu: menu(), degree: '1st' })

    expect(v.connected).toBe(false)
    expect(v.reason).toMatch(/never offers Connect/i)
    // And the badge must not later be used as "proof" to override the InMail check.
    expect(v.degreeIsProof).toBe(false)
  })

  it('trusts the ⋯ menu above everything — it is the profile\'s own menu', () => {
    expect(resolveConnectionEvidence({ bar: bar({ connect: true }), menu: menu({ removeConnection: true }), degree: null }).connected).toBe(true)
    expect(resolveConnectionEvidence({ bar: bar({ message: true }), menu: menu({ connect: true }), degree: '1st' }).connected).toBe(false)
  })

  it('"Remove Connection" IS proof, and stays proof against an InMail-looking compose', () => {
    const v = resolveConnectionEvidence({ bar: bar({ message: true }), menu: menu({ removeConnection: true }), degree: null })
    expect(v.connected).toBe(true)
    expect(v.degreeIsProof).toBe(true)
  })

  it('a 1st badge with NO Connect button still means connected', () => {
    const v = resolveConnectionEvidence({ bar: bar({ message: true }), menu: menu(), degree: '1st' })
    expect(v.connected).toBe(true)
    expect(v.degreeIsProof).toBe(true)
  })

  it('2nd / 3rd badges mean not connected either way', () => {
    expect(resolveConnectionEvidence({ bar: bar({ message: true }), menu: menu(), degree: '2nd' }).connected).toBe(false)
    expect(resolveConnectionEvidence({ bar: bar({ connect: true }), menu: menu(), degree: '3rd' }).connected).toBe(false)
  })

  it('a Message button alone is only TENTATIVE — Open Profile shows one to anyone', () => {
    const v = resolveConnectionEvidence({ bar: bar({ message: true }), menu: menu(), degree: null })
    expect(v.connected).toBe(true)
    expect(v.degreeIsProof).toBe(false) // so an InMail compose can still reclassify them
  })

  it('knows nothing when there is nothing to read', () => {
    expect(resolveConnectionEvidence({ bar: bar({ more: false }), menu: menu({ opened: false }), degree: null }).connected).toBeNull()
  })

  it('a pending invite outranks the lot', () => {
    expect(resolveConnectionEvidence({ bar: bar({ pending: true, connect: true }), menu: menu(), degree: '1st' }).pending).toBe(true)
    expect(resolveConnectionEvidence({ bar: bar({ message: true }), menu: menu({ pending: true }), degree: '1st' }).pending).toBe(true)
  })
})
