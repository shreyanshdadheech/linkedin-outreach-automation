// Who the message is FROM, and what the drafter is allowed to say about them.
//
// Both rules here come from real bad output: every message opened with "This is Shreyansh" (the prompt
// literally instructed that), and — given only a company name — the AI decided the sender RAN the
// company, which is a false claim sent to a stranger under a real person's name.

import { describe, expect, it } from 'vitest'
import { senderBlock, lessonsBlock } from '../src/main/claude/cli.js'

describe('senderBlock', () => {
  it('FORBIDS self-introduction by name, and never suggests one', () => {
    const b = senderBlock({ name: 'Shreyansh Saha' })
    expect(b).toMatch(/NEVER introduce yourself/i)
    expect(b).toMatch(/"This is Shreyansh Saha"/)
    // The old prompt told it to write `this is <first name>` as an EXAMPLE TO FOLLOW. The only
    // occurrence now must be inside the banned list, never as an instruction.
    expect(b).not.toMatch(/use ONLY the name/i)
    expect(b).toMatch(/LinkedIn already shows the recipient who you are/i)
  })

  it('states the role EXACTLY as given and forbids claiming ownership', () => {
    const b = senderBlock({ name: 'Shreyansh', role: 'Partnerships', company: 'Genetrix' })
    expect(b).toMatch(/you are Partnerships at Genetrix/i)
    expect(b).toMatch(/Do NOT claim to own, run, lead or have founded Genetrix/i)
  })

  it('with a company but NO role, still forbids inventing a position', () => {
    const b = senderBlock({ name: 'Shreyansh', company: 'Genetrix' })
    expect(b).toMatch(/You work at Genetrix/i)
    expect(b).toMatch(/Do NOT claim to own, run, lead or have founded/i)
    expect(b).toMatch(/do not describe your position at all/i)
  })

  it('with nothing given, claims no name, no role and no company', () => {
    const b = senderBlock(undefined)
    expect(b).toMatch(/never state one/i)
    expect(b).toMatch(/never say you run, own or lead any company/i)
  })
})

describe('lessonsBlock — corrections carry to every later draft', () => {
  it('is empty when nothing has been taught', () => {
    expect(lessonsBlock([])).toBe('')
    expect(lessonsBlock(undefined)).toBe('')
  })

  it('lists the user’s standing corrections as instructions', () => {
    const b = lessonsBlock(['Never say "compare notes"', 'Do not mention my job title'])
    expect(b).toMatch(/ALREADY CORRECTED/i)
    expect(b).toMatch(/- Never say "compare notes"/)
    expect(b).toMatch(/- Do not mention my job title/)
  })
})

// Auto-filling the sender from their OWN LinkedIn profile. The distiller's prompt must stay
// conservative: an empty role is correct when the profile doesn't say, because the failure this
// whole feature exists to prevent is the AI deciding the sender RUNS the company.
describe('sender auto-fill prompt rules', () => {
  it('the distiller is told to leave fields blank rather than guess', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync('src/main/claude/cli.ts', 'utf8')
    const start = src.indexOf('async distillSenderProfile')
    expect(start).toBeGreaterThan(-1)
    const body = src.slice(start, start + 2600)
    expect(body).toMatch(/Use ONLY what the profile text states/i)
    expect(body).toMatch(/never assume they founded, own or lead the company/i)
    expect(body).toMatch(/return ""/) // blank when unclear, rather than a guess
  })
})
