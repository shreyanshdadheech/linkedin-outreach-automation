import { describe, it, expect } from 'vitest'
import { stripDashes } from '../src/main/claude/cli.js'

describe('stripDashes — em/en dashes are never allowed in a message', () => {
  it('replaces a spaced em dash with a comma', () => {
    expect(stripDashes('Aman — sorry again for the timing.')).toBe('Aman, sorry again for the timing.')
  })

  it('replaces an unspaced em dash', () => {
    expect(stripDashes('scaling to 40—worth 20 minutes?')).toBe('scaling to 40, worth 20 minutes?')
  })

  it('replaces en dashes too', () => {
    expect(stripDashes('great chat – let’s reconnect')).toBe('great chat, let’s reconnect')
  })

  it('leaves ordinary hyphens alone', () => {
    expect(stripDashes('our co-founder runs a 9-5 shop')).toBe('our co-founder runs a 9-5 shop')
  })

  it('does not leave a stray comma before end punctuation', () => {
    expect(stripDashes('happy to talk —')).toBe('happy to talk')
    expect(stripDashes('worth a look — .')).toBe('worth a look.')
  })

  it('collapses doubled commas created by the swap', () => {
    expect(stripDashes('yes, — and also')).toBe('yes, and also')
  })
})
