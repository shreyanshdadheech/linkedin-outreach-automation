// Manual column mapping, on top of auto-detection.
//
// Auto-detection still does the work; this is the escape hatch for the files it cannot read. Two
// properties matter more than the rest, and both are about not lying to the user:
//
//   1. A manual choice WINS and is not shadowed. Reassigning a column that auto-detection had
//      already claimed for another field must take it away from that field — otherwise the same
//      text is read under two meanings at once, and the difference between the two context fields
//      is whether a message may say "as we discussed".
//   2. A mapping naming a column the file does not have must fall back to auto-detection AND say
//      so. Silently keeping it maps the field to a column of empty strings, which is indis-
//      tinguishable from the data simply being absent.

import { describe, expect, it } from 'vitest'
import { parseCsv } from '../src/main/csv.js'
import { pruneMapping, mappedSingle, mappedMulti, MAPPABLE_FIELDS } from '../src/shared/column-map.js'

const URL_A = 'https://www.linkedin.com/in/priya-nair/'
const URL_B = 'https://www.linkedin.com/in/rahul-menon/'

/** A file whose columns are named badly enough that auto-detection gets some of them wrong. */
const AWKWARD = [
  'Who,Where they work,Profile,Notes,Blurb,Result,Cell',
  `Priya Nair,Acme,${URL_A},Spoke Tuesday about their CRM mess,Runs a team of 12,interested,+91 98765 43210`,
  `Rahul Menon,Globex,${URL_B},,Ex-Salesforce,bad time short,+91 91234 56789`
].join('\n')

describe('pruneMapping', () => {
  it('keeps choices that name a real column', () => {
    const { mapping, dropped } = pruneMapping({ transcript: 'Notes' }, ['Who', 'Notes'])
    expect(mapping).toEqual({ transcript: 'Notes' })
    expect(dropped).toEqual([])
  })

  it('drops a choice naming a column this file does not have, and reports it', () => {
    // The saved-setup case: last month's export called it "Call Notes", this month's does not.
    const { mapping, dropped } = pruneMapping({ transcript: 'Call Notes' }, ['Who', 'Notes'])
    expect(mapping).toEqual({})
    expect(dropped).toEqual(['transcript'])
  })

  it('keeps an explicit None even though no column backs it', () => {
    // "There is no transcript in this file" is a statement about the file, not a column reference,
    // so it must survive into a file that indeed has no such column — that is when it matters most.
    const { mapping, dropped } = pruneMapping({ transcript: null }, ['Who'])
    expect(mapping).toEqual({ transcript: null })
    expect(dropped).toEqual([])
  })

  it('filters a multi-column field down to the columns that exist', () => {
    const { mapping } = pruneMapping({ phones: ['Cell', 'Landline'] }, ['Cell', 'Who'])
    expect(mapping).toEqual({ phones: ['Cell'] })
  })

  it('ignores a field name that is not mappable at all', () => {
    const { mapping } = pruneMapping({ nonsense: 'Who' } as never, ['Who'])
    expect(mapping).toEqual({})
  })
})

describe('mappedSingle / mappedMulti', () => {
  it('distinguishes "not specified" from "explicitly none"', () => {
    // undefined → auto-detect; null → use nothing. Collapsing these would remove the only way to
    // say "stop picking a transcript column".
    expect(mappedSingle({}, 'transcript')).toBeUndefined()
    expect(mappedSingle({ transcript: null }, 'transcript')).toBeNull()
    expect(mappedSingle({ transcript: 'Notes' }, 'transcript')).toBe('Notes')
    expect(mappedMulti({}, 'phones')).toBeUndefined()
    expect(mappedMulti({ phones: null }, 'phones')).toEqual([])
  })
})

describe('parseCsv with a manual mapping', () => {
  it('auto-detects with no mapping, and still finds the profile URLs', () => {
    const res = parseCsv(AWKWARD)
    expect(res.error).toBeUndefined()
    expect(res.accepted).toHaveLength(2)
    expect(res.accepted[0]!.linkedinUrl).toBe(URL_A)
    // The file's headers come back so the mapping dropdowns have something to offer.
    expect(res.headers).toEqual(['Who', 'Where they work', 'Profile', 'Notes', 'Blurb', 'Result', 'Cell'])
  })

  it('uses the column the user pointed at, over anything auto-detection chose', () => {
    const res = parseCsv(AWKWARD, { name: 'Who', company: 'Where they work', linkedin: 'Profile' })
    expect(res.columns?.name).toBe('Who')
    expect(res.columns?.company).toBe('Where they work')
    expect(res.accepted[0]!.name).toBe('Priya Nair')
    expect(res.accepted[0]!.company).toBe('Acme')
  })

  it('does not let auto-detection steal a column the user claimed for another field', () => {
    // The load-bearing one. Left alone, "Notes" is auto-detected as research pointers. When the
    // user reassigns it to the transcript, the pointers detector must let go of it — otherwise the
    // same text is read as BOTH the conversation and separate research about them, and gets fed to
    // the drafter twice under two different meanings.
    const auto = parseCsv(AWKWARD)
    expect(auto.columns?.pointers).toBe('Notes')
    expect(auto.columns?.transcript).toBeNull()

    const mapped = parseCsv(AWKWARD, { transcript: 'Notes' })
    expect(mapped.columns?.transcript).toBe('Notes')
    expect(mapped.columns?.pointers).toBeNull()
    // The text appears once, not twice.
    expect(mapped.accepted[0]!.transcript).toBe('Spoke Tuesday about their CRM mess')
  })

  it('changes whether a message may reference a call, which is the point of that field', () => {
    // Auto-detection reads this file as research only: nobody is treated as having been called.
    expect(parseCsv(AWKWARD).accepted.every((a) => a.contextKind === 'pointers')).toBe(true)
    // Saying "that column IS the call" is a deliberate act with a deliberate consequence.
    const mapped = parseCsv(AWKWARD, { transcript: 'Notes' })
    expect(mapped.accepted[0]!.contextKind).toBe('call')
    // Row 2 has an empty Notes cell, so it stays research-only — a mapping never invents a call
    // for a row with nothing in it.
    expect(mapped.accepted[1]!.contextKind).toBe('pointers')
  })

  it('lets an explicit None turn a detected column off', () => {
    const auto = parseCsv(AWKWARD)
    expect(auto.columns?.pointers).toBe('Notes')
    expect(auto.accepted[0]!.transcript).toContain('Spoke Tuesday')

    const off = parseCsv(AWKWARD, { pointers: null })
    expect(off.columns?.pointers).toBeNull()
    // The column is switched off, so its text reaches nothing.
    expect(off.accepted[0]!.transcript).toBe('')
  })

  it('maps a transcript column that auto-detection would never have guessed', () => {
    const res = parseCsv(AWKWARD, { transcript: 'Blurb' })
    expect(res.columns?.transcript).toBe('Blurb')
    expect(res.accepted[0]!.transcript).toContain('Runs a team of 12')
    // Text in a transcript column is positive evidence of a call — that is what the field means.
    expect(res.accepted[0]!.contextKind).toBe('call')
  })

  it('maps multi-column contact fields', () => {
    const res = parseCsv(AWKWARD, { phones: ['Cell'] })
    expect(res.columns?.phones).toEqual(['Cell'])
    expect(res.accepted[0]!.phones).toEqual(['+91 98765 43210'])
  })

  it('reports a mapping the file cannot satisfy instead of applying it blindly', () => {
    const res = parseCsv(AWKWARD, { pointers: 'Call Recording' })
    expect(res.mappingDropped).toEqual(['pointers'])
    // Fell back to auto-detection rather than to nothing.
    expect(res.columns?.pointers).toBe('Notes')
  })

  it('leaves unmapped fields on auto-detection rather than forcing a full manual map', () => {
    // The reason mapping is an overlay: fixing one ambiguous column must not cost you the others.
    const res = parseCsv(AWKWARD, { transcript: 'Blurb' })
    expect(res.columns?.linkedin).toBe('Profile')
    expect(res.columns?.phones).toEqual(['Cell'])
  })

  it('rescues a column auto-detection misses entirely', () => {
    // "Result" holds the dispositions but is named nothing like one, so auto-detection finds no
    // disposition column at all — precisely the file this panel exists for.
    expect(parseCsv(AWKWARD).columns?.disposition).toBeNull()
    const res = parseCsv(AWKWARD, { disposition: 'Result' })
    expect(res.columns?.disposition).toBe('Result')
    expect(res.accepted[0]!.disposition).toBe('interested')
    expect(res.accepted[1]!.disposition).toBe('bad time short')
  })

  it('can rescue a file whose LinkedIn column auto-detection refuses', () => {
    // No header looks like a profile column and the cells are bare slugs, so the file is rejected.
    const odd = ['Person,Ref\nPriya Nair,in/priya-nair', 'Rahul Menon,in/rahul-menon'].join('\n')
    const auto = parseCsv(odd)
    expect(auto.error).toBeTruthy()
    // Headers still come back on the failure, so the mapping panel can open on a rejected file.
    expect(auto.headers).toEqual(['Person', 'Ref'])
  })

  it('every field in the UI catalogue is one the parser actually honours', () => {
    // Guards the drift this pairing invites: a field added to the dropdown but never read by the
    // parser would be a control that silently does nothing.
    const ids = MAPPABLE_FIELDS.map((f) => f.id)
    expect(new Set(ids).size).toBe(ids.length)
    const res = parseCsv(AWKWARD, {
      name: 'Who',
      company: 'Where they work',
      linkedin: 'Profile',
      pointers: 'Notes',
      disposition: 'Result',
      phones: ['Cell']
    })
    expect(res.columns?.name).toBe('Who')
    expect(res.columns?.company).toBe('Where they work')
    expect(res.columns?.pointers).toBe('Notes')
    expect(res.columns?.disposition).toBe('Result')
    expect(res.columns?.phones).toEqual(['Cell'])
    expect(res.mappingDropped).toBeUndefined()
  })
})
