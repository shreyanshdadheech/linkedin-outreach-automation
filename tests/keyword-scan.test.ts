// The keyword sweep decides who ends up on an exported list and who silently does not.
//
// That is why this is pinned as hard as the validators are. A sweep that matches the wrong thing
// produces a CSV that looks authoritative and isn't, and nobody re-checks 200 names by hand — the
// wrong list just gets worked. The two failure modes that matter:
//
//   - False positives: "SAP" matching inside "sapphire", or "Marketing Cloud" being torn into two
//     words so every profile mentioning "cloud" comes back a match.
//   - Useless positives: reporting "matched" with no idea WHERE, so a current Salesforce architect
//     and someone who took a Salesforce course in 2016 are indistinguishable on the list.

import { describe, expect, it } from 'vitest'
import { findKeywords, parseKeywords, summariseHits } from '../src/shared/keyword-scan.js'

const PROFILE = [
  'Headline: Head of CRM at Acme',
  'About: I spend my days on Salesforce Marketing Cloud delivery and journey design.',
  'Experience: Acme, 2019-present. Led the Data Cloud migration. Previously at Sapphire Systems.',
  'Skills: Salesforce, SQL, Braze',
  'Licenses & certifications: Salesforce Certified Marketing Cloud Consultant, 2016'
].join('\n\n')

describe('parseKeywords', () => {
  it('splits on commas and newlines but NOT on spaces', () => {
    // The whole reason phrases are supported: someone searching "Marketing Cloud" does not want
    // every profile that says "cloud".
    expect(parseKeywords('Salesforce, Marketing Cloud\nData Cloud')).toEqual([
      'Salesforce',
      'Marketing Cloud',
      'Data Cloud'
    ])
  })

  it('trims, collapses inner whitespace, drops blanks and case-duplicates', () => {
    expect(parseKeywords('  Salesforce ,, salesforce\n\nMarketing   Cloud , ')).toEqual([
      'Salesforce',
      'Marketing Cloud'
    ])
  })

  it('returns nothing for an empty box', () => {
    expect(parseKeywords('')).toEqual([])
    expect(parseKeywords('   \n , ')).toEqual([])
  })
})

describe('findKeywords', () => {
  it('finds a term and names the section it is in', () => {
    const hits = findKeywords(PROFILE, ['Data Cloud'])
    expect(hits).toHaveLength(1)
    expect(hits[0]!.section).toBe('Experience')
    expect(hits[0]!.snippet).toContain('Data Cloud migration')
  })

  it('reports the SAME term separately in each section it appears in', () => {
    // The finding that makes the list actionable: Salesforce in their skills is a different fact
    // from Salesforce in a 2016 certificate, and the export has to be able to show both.
    const sections = findKeywords(PROFILE, ['Salesforce']).map((h) => h.section)
    expect(sections).toContain('About')
    expect(sections).toContain('Skills')
    expect(sections).toContain('Licenses & certifications')
  })

  it('does not match inside a longer word', () => {
    // "Sapphire Systems" is in the Experience block. A substring match would call this an SAP shop.
    expect(findKeywords(PROFILE, ['SAP'])).toEqual([])
    expect(findKeywords('We use sapphire glass', ['sap'])).toEqual([])
  })

  it('matches a phrase as a phrase, not as loose words', () => {
    expect(findKeywords(PROFILE, ['Marketing Cloud']).length).toBeGreaterThan(0)
    // The same profile must NOT match a phrase whose words are present but never adjacent.
    expect(findKeywords(PROFILE, ['Cloud Marketing'])).toEqual([])
  })

  it('ignores case in both directions', () => {
    expect(findKeywords(PROFILE, ['salesforce']).length).toBeGreaterThan(0)
    expect(findKeywords('works on SALESFORCE daily', ['Salesforce'])).toHaveLength(1)
  })

  it('treats punctuation in a term literally rather than as a pattern', () => {
    // A regex-special term must not blow up or match everything — ".NET" and "C++" are real skills.
    expect(findKeywords('Skills: C++, .NET, Go', ['C++'])).toHaveLength(1)
    expect(findKeywords('Skills: C++, .NET, Go', ['.NET'])).toHaveLength(1)
    // "." as a wildcard would match any character; literally, it matches nothing here.
    expect(findKeywords('Skills: anet', ['.NET'])).toEqual([])
  })

  it('collapses a term repeated many times within one section to a single hit', () => {
    const noisy = 'Experience: Salesforce Salesforce Salesforce Salesforce consultant.'
    expect(findKeywords(noisy, ['Salesforce'])).toHaveLength(1)
  })

  it('returns nothing for empty text or no keywords, rather than throwing', () => {
    expect(findKeywords('', ['Salesforce'])).toEqual([])
    expect(findKeywords(PROFILE, [])).toEqual([])
  })

  it('still reports a hit when the text carries no section labels at all', () => {
    // A profile the reader could only partly parse must not silently drop its matches.
    const hits = findKeywords('just some unlabelled text mentioning Salesforce here', ['Salesforce'])
    expect(hits).toHaveLength(1)
    expect(hits[0]!.section).toBe('Profile')
  })

  it('gives a snippet with enough context to judge the mention', () => {
    const hits = findKeywords(PROFILE, ['Marketing Cloud'])
    expect(hits[0]!.snippet).toMatch(/journey design|days on Salesforce/)
    // One line, not a wall of text.
    expect(hits[0]!.snippet).not.toContain('\n')
    expect(hits[0]!.snippet.length).toBeLessThan(200)
  })
})

describe('summariseHits', () => {
  it('groups the terms under the section they were found in', () => {
    const summary = summariseHits(findKeywords(PROFILE, ['Salesforce', 'Data Cloud']))
    expect(summary).toContain('Skills: Salesforce')
    expect(summary).toContain('Experience: Data Cloud')
  })

  it('is empty when nothing matched, so an unmatched row reads as unmatched', () => {
    expect(summariseHits([])).toBe('')
  })
})
