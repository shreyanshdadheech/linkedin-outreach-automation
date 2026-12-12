// The age parser decides which pending invites count as "stale". Getting it wrong could
// withdraw invites that are too fresh, so pin down the "Sent X ago" → days mapping.

import { describe, expect, it } from 'vitest'
import { parseAgeDays } from '../src/shared/age.js'

describe('parseAgeDays', () => {
  it('parses days, weeks, months, and years', () => {
    expect(parseAgeDays('Sent 3 days ago')).toBe(3)
    expect(parseAgeDays('Sent 5 weeks ago')).toBe(35)
    expect(parseAgeDays('Sent 2 months ago')).toBe(60)
    expect(parseAgeDays('Sent 1 month ago')).toBe(30)
    expect(parseAgeDays('Sent 1 year ago')).toBe(365)
  })

  it('handles "a"/"an" and recent phrasings', () => {
    expect(parseAgeDays('Sent a month ago')).toBe(30)
    expect(parseAgeDays('Sent an hour ago')).toBe(0)
    expect(parseAgeDays('Sent yesterday')).toBe(1)
    expect(parseAgeDays('Sent today')).toBe(0)
  })

  it('separates fresh from stale for a 30-day threshold', () => {
    const stale = (t: string): boolean => {
      const d = parseAgeDays(t)
      return d !== null && d >= 30
    }
    expect(stale('Sent 2 months ago')).toBe(true)
    expect(stale('Sent 6 weeks ago')).toBe(true)
    expect(stale('Sent 3 weeks ago')).toBe(false)
    expect(stale('Sent 10 days ago')).toBe(false)
  })

  it('returns null for text it cannot parse', () => {
    expect(parseAgeDays('Pending')).toBeNull()
    expect(parseAgeDays('')).toBeNull()
  })
})

describe('parseAgeDays reads the short post labels too', () => {
  it('3d, 2w, 1mo, 5h and 10m', () => {
    expect(['3d', '2w', '1mo', '5h', '10m', '1y', '2w • Edited'].map(parseAgeDays)).toEqual([3, 14, 30, 0, 0, 365, 14])
  })
})
