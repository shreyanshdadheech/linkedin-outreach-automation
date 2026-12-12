// Merging a Trellis call list (CSV, with transcripts) and a Sales Navigator saved list.
//
// The trap this guards: the two sources give DIFFERENT URLs for the same human — the CSV has the
// vanity link (/in/brycedamuth/) and Sales Navigator only exposes the member id (/in/ACwAA…/).
// A URL-keyed merge therefore imports that person twice, and the campaign messages them twice.

import { describe, expect, it } from 'vitest'
import { isMemberIdUrl, mergeProspectSources, nameKey } from '../src/shared/prospect-merge.js'
import { parseConnectedDate } from '../src/main/driver/driver.js'
import type { CsvParseResult } from '../src/shared/types.js'

type Row = CsvParseResult['accepted'][number]

const csvRow = (over: Partial<Row> = {}): Row => ({
  name: 'Bryce Damuth',
  title: 'Email Specialist',
  company: 'Wolverine Worldwide',
  linkedinUrl: 'https://www.linkedin.com/in/brycedamuth/',
  transcript: 'We spoke about their support escalation backlog.',
  contextKind: 'call',
  callDate: Date.parse('2026-05-21'),
  ...over
})

const salesNavRow = (over: Partial<Row> = {}): Row => ({
  name: 'Bryce Damuth',
  title: 'Email Specialist',
  company: 'Wolverine Worldwide',
  linkedinUrl: 'https://www.linkedin.com/in/ACwAAAKgT-oBJ1oyzvAPpeP7ndcEuGSXfot3EE0/',
  transcript: '',
  contextKind: 'pointers',
  ...over
})

describe('nameKey', () => {
  it('matches the same person across punctuation, case and accents', () => {
    expect(nameKey('Justin G. Poggioli')).toBe(nameKey('justin g poggioli'))
    expect(nameKey('Thaís Ribeiro')).toBe(nameKey('Thais Ribeiro'))
    expect(nameKey('  Bryce   Damuth ')).toBe('bryce damuth')
  })

  it('does not collapse genuinely different people', () => {
    expect(nameKey('Bryce Damuth')).not.toBe(nameKey('Bryce Damuthson'))
  })
})

describe('isMemberIdUrl', () => {
  it('spots a member-id URL vs a vanity one', () => {
    expect(isMemberIdUrl('https://www.linkedin.com/in/ACwAAAKgT-oBJ1oyzvAPpeP7ndcEuGSXfot3EE0/')).toBe(true)
    expect(isMemberIdUrl('https://www.linkedin.com/in/brycedamuth/')).toBe(false)
  })
})

describe('mergeProspectSources', () => {
  it('REGRESSION: the same person from both sources becomes ONE prospect, not two', () => {
    const { merged, mergedCount } = mergeProspectSources([csvRow()], [salesNavRow()])
    expect(merged).toHaveLength(1)
    expect(mergedCount).toBe(1)
  })

  it('NEVER loses the call transcript to a context-free Sales Navigator row', () => {
    const { merged } = mergeProspectSources([csvRow()], [salesNavRow()])
    expect(merged[0]!.transcript).toContain('escalation backlog')
    expect(merged[0]!.contextKind).toBe('call')
    expect(merged[0]!.callDate).toBe(Date.parse('2026-05-21'))
  })

  it('works in the other order too — CSV uploaded after the list was read', () => {
    const { merged } = mergeProspectSources([salesNavRow()], [csvRow()])
    expect(merged).toHaveLength(1)
    expect(merged[0]!.transcript).toContain('escalation backlog')
    expect(merged[0]!.contextKind).toBe('call')
  })

  it('prefers the human-readable vanity URL over the member id', () => {
    const { merged } = mergeProspectSources([salesNavRow()], [csvRow()])
    expect(merged[0]!.linkedinUrl).toBe('https://www.linkedin.com/in/brycedamuth/')
  })

  it('fills blanks from the other source without overwriting real values', () => {
    const sparseCsv = csvRow({ title: '', company: '' })
    const { merged } = mergeProspectSources([sparseCsv], [salesNavRow()])
    expect(merged[0]!.title).toBe('Email Specialist') // filled from the list
    expect(merged[0]!.company).toBe('Wolverine Worldwide')
    expect(merged[0]!.transcript).toContain('escalation backlog') // still the CSV's
  })

  it('keeps genuinely different people apart', () => {
    const other = salesNavRow({
      name: 'Spencer Dossett',
      linkedinUrl: 'https://www.linkedin.com/in/ACwAAAVgltkBlzLK55tmm2Sa/'
    })
    const { merged, mergedCount } = mergeProspectSources([csvRow()], [other])
    expect(merged).toHaveLength(2)
    expect(mergedCount).toBe(0)
  })

  it('re-reading the same list tops up rather than duplicating', () => {
    const first = mergeProspectSources([], [salesNavRow()])
    const second = mergeProspectSources(first.merged, [
      salesNavRow(),
      salesNavRow({ name: 'Aarathy Kulathunkal', linkedinUrl: 'https://www.linkedin.com/in/ACwAAAo2zjEB/' })
    ])
    expect(second.merged).toHaveLength(2)
  })

  it('two context-free rows stay pointers with no invented transcript', () => {
    const { merged } = mergeProspectSources([salesNavRow()], [salesNavRow()])
    expect(merged).toHaveLength(1)
    expect(merged[0]!.transcript).toBe('')
    expect(merged[0]!.contextKind).toBe('pointers')
  })
})

// --- connection-date parsing -----------------------------------------------------------
// LinkedIn writes "Connected 3 months ago" far more often than an exact date, so the export's
// date filter leans entirely on this. An unparseable line must return null (never "now"),
// or undated people would silently land in every range.

describe('parseConnectedDate', () => {
  const NOW = new Date(2026, 7, 10, 12, 0, 0).getTime()
  const days = (n: number): number => n * 86_400_000

  it('parses relative ages', () => {
    expect(parseConnectedDate('Connected 3 days ago', NOW)).toBeCloseTo(NOW - days(3), -5)
    expect(parseConnectedDate('Connected 2 weeks ago', NOW)).toBeCloseTo(NOW - days(14), -5)
    expect(parseConnectedDate('Connected 1 month ago', NOW)).toBeCloseTo(NOW - days(30), -5)
    expect(parseConnectedDate('Connected 2 years ago', NOW)).toBeCloseTo(NOW - days(730), -5)
  })

  it('parses an explicit date when LinkedIn gives one', () => {
    expect(parseConnectedDate('Connected on May 21, 2026', NOW)).toBe(Date.parse('May 21, 2026'))
  })

  it('handles today and yesterday', () => {
    expect(parseConnectedDate('Connected today', NOW)).toBe(NOW)
    expect(parseConnectedDate('Connected yesterday', NOW)).toBeCloseTo(NOW - days(1), -5)
  })

  it('returns null — never "now" — when there is no date to read', () => {
    expect(parseConnectedDate('', NOW)).toBeNull()
    expect(parseConnectedDate('Message', NOW)).toBeNull()
    expect(parseConnectedDate('Connected', NOW)).toBeNull()
  })

  it("parses LinkedIn's actual connections-list wording", () => {
    // Verbatim from the real list: it gives an EXACT date here, not a relative age.
    expect(parseConnectedDate('Connected on August 10, 2026')).toBe(Date.parse('August 10, 2026'))
    expect(parseConnectedDate('Connected on August 9, 2026')).toBe(Date.parse('August 9, 2026'))
    expect(parseConnectedDate('Connected on February 3, 2026')).toBe(Date.parse('February 3, 2026'))
  })

  it('a February–March 2026 window includes only that window', () => {
    const from = new Date('2026-02-01T00:00:00').getTime()
    const to = new Date('2026-03-31T23:59:59').getTime()
    const inRange = (s: string): boolean => {
      const t = parseConnectedDate(s)
      return t !== null && t >= from && t <= to
    }
    expect(inRange('Connected on February 3, 2026')).toBe(true)
    expect(inRange('Connected on March 28, 2026')).toBe(true)
    expect(inRange('Connected on August 10, 2026')).toBe(false)
    expect(inRange('Connected on December 15, 2025')).toBe(false) // the 2025 leakage reported
  })
})

describe('merging keeps every field from both sources', () => {
  it('a Sales Nav row folded into a CSV row keeps the disposition, phones and job post, and names with credentials still match', () => {
    const csv = csvRow({ disposition: 'Interested', phones: ['+14155550111'], emails: ['b@x.com'] })
    const nav = salesNavRow({ name: 'Bryce Damuth, MBA', signalKind: 'job-post', signalPostUrl: 'https://www.linkedin.com/feed/update/urn:li:activity:1/', persona: 'Ops lead' })
    const { merged, mergedCount } = mergeProspectSources([csv], [nav])
    expect(mergedCount).toBe(1)
    expect(merged[0]).toMatchObject({
      linkedinUrl: 'https://www.linkedin.com/in/brycedamuth/', transcript: csv.transcript, disposition: 'Interested',
      phones: ['+14155550111'], emails: ['b@x.com'], signalKind: 'job-post', persona: 'Ops lead'
    })
  })
})
