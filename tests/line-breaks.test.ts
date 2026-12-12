// A line break is Shift+Enter, never a bare Enter.
//
// This is the defect behind three separate symptoms reported together: templates arriving with no
// line breaks, messages going out that the user had not finished, and the tool reporting "sent"
// when nothing had been. One cause.
//
// In LinkedIn's message composer a plain Enter SENDS. The typing path emitted every character the
// same way, so a `\n` in a template was delivered as an Enter keypress — which fired the message
// off mid-sentence, cleared the box, and left the rest of the text being typed into an empty
// composer. The cleared box then read as proof of a successful send.
//
// `planTyping` is where a keystroke's delivery is decided, and it is pure, so the rule is pinned
// here rather than left to the driver code that cannot be unit-tested.

import { describe, expect, it } from 'vitest'
import { planTyping } from '../src/main/humanize.js'

/** Typos are random; disable them so a plan is about the text and nothing else. */
const plan = (text: string): ReturnType<typeof planTyping> => planTyping(text, 0)

describe('planTyping and line breaks', () => {
  it('marks a newline as its own kind, never as an ordinary character', () => {
    // The whole fix rests on this: the driver branches on `kind`, and a newline that arrives
    // labelled 'char' is typed as a bare Enter and sends the message.
    const strokes = plan('Hi Igor,\nWill you be there?')
    const newlines = strokes.filter((s) => s.kind === 'newline')
    expect(newlines).toHaveLength(1)
    expect(newlines[0]!.char).toBe('\n')
    // And no newline is smuggled through as a plain character.
    expect(strokes.some((s) => s.kind === 'char' && s.char === '\n')).toBe(false)
  })

  it('keeps every line break in a multi-paragraph template', () => {
    const template = 'Hi {{firstName}},\n\nWill you be at Dreamforce?\n\nWorth a coffee?'
    const strokes = plan(template)
    expect(strokes.filter((s) => s.kind === 'newline')).toHaveLength(4)
    // The text is reconstructed exactly, so nothing is dropped or reordered on the way through.
    expect(strokes.map((s) => s.char).join('')).toBe(template)
  })

  it('normalises Windows line endings to a single break', () => {
    // A pasted template can carry \r\n. Typed literally that is TWO keystrokes, and the stray
    // carriage return would be a second Enter — in a composer, a second send.
    const strokes = plan('One\r\nTwo\rThree')
    expect(strokes.filter((s) => s.kind === 'newline')).toHaveLength(2)
    expect(strokes.some((s) => s.char === '\r')).toBe(false)
    expect(strokes.map((s) => s.char).join('')).toBe('One\nTwo\nThree')
  })

  it('never attaches a typo to a line break', () => {
    // With typos on, an ordinary character can be mistyped and backspaced. A line break must not
    // be: there is no neighbouring key to mistype it as, and a stray Enter is a sent message.
    for (let i = 0; i < 40; i++) {
      const strokes = planTyping('a\nb\nc\nd\ne', 1) // typoRate 1 = always, if it can
      for (let j = 0; j < strokes.length; j++) {
        if (strokes[j]!.kind !== 'newline') continue
        expect(strokes[j]!.isTypo).toBe(false)
        // The stroke immediately after a newline is never a backspace correcting it.
        expect(strokes[j + 1]?.kind).not.toBe('backspace')
      }
    }
  })

  it('labels backspaces so they are not typed as characters', () => {
    const strokes = planTyping('hello world', 1)
    for (const s of strokes) {
      if (s.char === '\b') expect(s.kind).toBe('backspace')
    }
  })

  it('gives a line break a real pause, the way a person stops at the end of a line', () => {
    const strokes = plan('a\nb')
    const nl = strokes.find((s) => s.kind === 'newline')!
    expect(nl.delayMs).toBeGreaterThan(0)
  })

  it('leaves text with no line breaks completely unchanged', () => {
    // The common case must not regress: one paragraph, no newline strokes at all.
    const text = 'Hi Igor, will you be at Dreamforce? Worth a coffee.'
    const strokes = plan(text)
    expect(strokes.every((s) => s.kind === 'char')).toBe(true)
    expect(strokes.map((s) => s.char).join('')).toBe(text)
  })

  it('handles a template that is only line breaks without producing character strokes', () => {
    const strokes = plan('\n\n')
    expect(strokes).toHaveLength(2)
    expect(strokes.every((s) => s.kind === 'newline')).toBe(true)
  })
})
