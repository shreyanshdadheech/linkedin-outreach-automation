// Guards against ONE bug shape: two places encoding the same knowledge, drifting apart.
//
// It has now bitten this project three times, each time silently:
//
//  1. `parseCsv` returned a `columns` report; the IPC handler hand-rebuilt the result and dropped
//     it, so a whole sheet of dispositions went undetected.
//  2. `createCampaign` hand-listed the fields it copied onto a prospect and never learned about
//     `signalKind` / `audience` / `signalPostUrl`, so the entire job-post flow was dead code.
//  3. The validator rejected "as promised"; the drafting prompt's banned list had never heard of it,
//     so the model wrote it, and a Claude call was spent producing something always destined for
//     the bin.
//
// Every case was invisible: nothing threw, nothing failed, the feature just quietly did nothing.
// These tests make each coupling explicit, so the next divergence fails here instead of in a run.

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  BANNED_ASKS,
  PRIOR_CONTACT_EXAMPLES,
  firstBannedAsk,
  firstPriorContactClaim,
  validateDraft
} from '../src/main/claude/validators.js'
import { CONNECTION_NOTE_LIMIT_AI, CONNECTION_NOTE_LIMIT_LINKEDIN_MAX } from '../src/shared/types.js'
import { CONNECTION_NOTE_MAX_CHARS } from '../src/main/limits.js'

const read = (p: string): string => readFileSync(join(process.cwd(), p), 'utf8')

describe('what the prompts forbid is what the validators enforce', () => {
  it('every prior-contact phrase shown to the drafter is actually caught', () => {
    for (const phrase of PRIOR_CONTACT_EXAMPLES) {
      expect(firstPriorContactClaim(`Hi Sam, ${phrase} — here it is.`), phrase).not.toBeNull()
    }
  })

  it('every filler ask shown to the drafter is actually caught', () => {
    for (const phrase of BANNED_ASKS) {
      expect(firstBannedAsk(`Worth a ${phrase}?`), phrase).not.toBeNull()
    }
  })

  it('the drafting prompts interpolate those lists rather than restating them', () => {
    const cli = read('src/main/claude/cli.ts')
    // A hand-typed copy is exactly how "as promised" came to be missing from the prompt.
    expect(cli).toContain('PRIOR_CONTACT_EXAMPLES.map')
    expect(cli).toContain('BANNED_ASKS.map')
  })

  it('a filler ask is raised for review, not silently allowed', () => {
    const r = validateDraft({
      text: 'Sam, your work on the migration stood out. Worth a quick chat next week?',
      kind: 'direct-message',
      confidence: 0.95,
      concern: '',
      transcript: 'We spoke about the migration.',
      prospectName: 'Sam Ruiz'
    })
    expect(r.flagged).toBe(true)
    expect(r.findings.some((f) => /quick chat/.test(f.message))).toBe(true)
  })
})

describe('one number, one place', () => {
  it('the note limits are defined once and agree', () => {
    expect(CONNECTION_NOTE_MAX_CHARS).toBe(CONNECTION_NOTE_LIMIT_AI)
    expect(CONNECTION_NOTE_LIMIT_LINKEDIN_MAX).toBeGreaterThan(CONNECTION_NOTE_LIMIT_AI)
  })

  it('the renderer no longer keeps its own stale copy of the note limit', () => {
    // It held 200 — correct until the generic template moved to LinkedIn's real 300, after which it
    // was a wrong number sitting in the codebase waiting to be imported.
    let exists = true
    try {
      readFileSync(join(process.cwd(), 'src/renderer/constants.ts'), 'utf8')
    } catch {
      exists = false
    }
    expect(exists).toBe(false)
  })
})

describe('nothing hand-copies a typed record field by field', () => {
  it('the CSV result reaches the renderer by spread, not by re-listing', () => {
    const index = read('src/main/index.ts')
    expect(index).toContain('const { pending: _pending, ...rest } = parsed')
  })

  it('createCampaign carries the signal fields onto the prospect', () => {
    // The three that were dropped. Listed by name because this mapping IS hand-written: the test is
    // the thing standing in for a spread.
    const index = read('src/main/index.ts')
    const seg = index.slice(index.indexOf('private createCampaignWith'), index.indexOf('private async chatStep'))
    for (const field of ['signalKind', 'audience', 'signalPostUrl', 'contextKind', 'disposition', 'phones', 'emails', 'callDate']) {
      expect(seg, `createCampaign drops ${field}`).toContain(`${field}: p.${field}`)
    }
  })

  it('the campaign builder writes every CampaignConfig field', () => {
    const types = read('src/shared/types.ts')
    const iface = types.slice(types.indexOf('export interface CampaignConfig {'))
    const fields = [...iface.slice(0, iface.indexOf('\n}')).matchAll(/^ {2}([a-zA-Z]+)\??:/gm)].map((m) => m[1]!)
    const builder = read('src/renderer/components/NewCampaign.tsx')
    const seg = builder.slice(builder.indexOf('const config: CampaignConfig = {')).slice(0, 2500)

    // Fields that come from the single campaign-context box arrive through one typed spread,
    // `...derivedContext`. They are still impossible to forget: `contextToConfig` is declared to
    // return every key of `ContextFields`, so TypeScript fails the build if one goes missing. So a
    // field passes if the builder sets it literally, OR it is a ContextFields key AND the builder
    // spreads the derived context.
    const ctx = read('src/shared/campaign-context.ts')
    const ctxDecl = ctx.slice(ctx.indexOf('export type ContextFields'), ctx.indexOf('& { contextText: string }') + 30)
    const fromContext = new Set([...ctxDecl.matchAll(/'([a-zA-Z]+)'/g)].map((m) => m[1]!).concat('contextText'))
    expect(fromContext.size, 'could not read ContextFields').toBeGreaterThan(3)
    const spreadsContext = seg.includes('...derivedContext')

    for (const f of fields) {
      const literal = new RegExp(`\\b${f}[,:]`).test(seg)
      const viaContext = spreadsContext && fromContext.has(f)
      expect(literal || viaContext, `the builder never sets config.${f}`).toBe(true)
    }
  })

  it('the auto-save and a named setup store the SAME shape', () => {
    // Two paths persisting the builder; a field added to one and not the other is invisible until
    // someone loads a setup and finds it half-filled.
    const builder = read('src/renderer/components/NewCampaign.tsx')
    expect(builder).toContain("bridge\n        .invoke('saveCampaignDraft', currentDraft())")
    expect(builder).toContain("'saveCampaignSetup', chosen, currentDraft()")
  })
})
