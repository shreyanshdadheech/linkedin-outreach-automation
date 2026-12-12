// CSV validation. God rule 4 is emphatic that the list must be validated and a LinkedIn
// URL is mandatory — these tests pin down exactly that: good rows through, bad rows
// rejected loudly with reasons, duplicates removed, no-URL-column rejected wholesale.

import { describe, expect, it } from 'vitest'
import {
  parseCsv,
  repairMojibake,
  parseCallDate,
  parseDateFromListName,
  parseGoogleSheetLink,
  resolveWithReferenceSheet
} from '../src/main/csv.js'
import { isSpecificConversationUrl, normalizeProfileUrl } from '../src/main/driver/selectors.js'

describe('normalizeProfileUrl', () => {
  it('accepts and canonicalizes real profile URLs', () => {
    expect(normalizeProfileUrl('https://www.linkedin.com/in/jane-doe')).toBe('https://www.linkedin.com/in/jane-doe/')
    expect(normalizeProfileUrl('linkedin.com/in/jane-doe/')).toBe('https://www.linkedin.com/in/jane-doe/')
    expect(normalizeProfileUrl('  https://linkedin.com/in/jane-doe?utm=x  ')).toBe('https://www.linkedin.com/in/jane-doe/')
    expect(normalizeProfileUrl('https://in.linkedin.com/in/jane-doe')).toBe('https://www.linkedin.com/in/jane-doe/')
  })

  it('rejects non-profile and non-LinkedIn URLs', () => {
    expect(normalizeProfileUrl('https://www.linkedin.com/company/acme')).toBeNull()
    expect(normalizeProfileUrl('https://twitter.com/in/jane')).toBeNull()
    expect(normalizeProfileUrl('not a url')).toBeNull()
    expect(normalizeProfileUrl('')).toBeNull()
    expect(normalizeProfileUrl('https://www.linkedin.com/feed/')).toBeNull()
  })
})

describe('parseCallDate', () => {
  it('parses common date formats to a timestamp', () => {
    expect(parseCallDate('2026-06-20')).toBe(Date.parse('2026-06-20'))
    expect(parseCallDate('2026-06-20T14:30:00Z')).toBe(Date.parse('2026-06-20T14:30:00Z'))
    expect(typeof parseCallDate('6/20/2026')).toBe('number')
  })

  it('returns undefined for empty or nonsense values', () => {
    expect(parseCallDate('')).toBeUndefined()
    expect(parseCallDate('   ')).toBeUndefined()
    expect(parseCallDate('not a date')).toBeUndefined()
    expect(parseCallDate('1850-01-01')).toBeUndefined() // absurdly old → rejected
  })
})

describe('parseCsv — call date column', () => {
  it('reads a "Last Call Date" column onto accepted rows', () => {
    const csv = [
      'Prospect Name,Prospect LinkedIn URL,Last Call Date',
      'Jane Doe,https://www.linkedin.com/in/jane-doe/,2026-06-20'
    ].join('\n')
    const result = parseCsv(csv)
    expect(result.accepted).toHaveLength(1)
    expect(result.accepted[0]?.callDate).toBe(Date.parse('2026-06-20'))
  })

  it('leaves callDate undefined when there is no such column', () => {
    const csv = ['Prospect Name,Prospect LinkedIn URL', 'Jane Doe,https://www.linkedin.com/in/jane-doe/'].join('\n')
    const result = parseCsv(csv)
    expect(result.accepted[0]?.callDate).toBeUndefined()
  })

  it('falls back to a date embedded in the Prospect List name when there is no call-date column', () => {
    const csv = [
      'Prospect Name,Prospect LinkedIn URL,Prospect List',
      'Jane Doe,https://www.linkedin.com/in/jane-doe/,US_Partnerships_27-05-26'
    ].join('\n')
    const result = parseCsv(csv)
    expect(result.accepted[0]?.callDate).toBe(new Date(2026, 4, 27).getTime()) // 27 May 2026 (day-first)
  })

  it('prefers an explicit call-date column over the list-name date', () => {
    const csv = [
      'Prospect Name,Prospect LinkedIn URL,Prospect List,Last Call Date',
      'Jane Doe,https://www.linkedin.com/in/jane-doe/,US_Partnerships_27-05-26,2026-06-20'
    ].join('\n')
    const result = parseCsv(csv)
    expect(result.accepted[0]?.callDate).toBe(Date.parse('2026-06-20'))
  })

  it('leaves callDate undefined for list names with no date (just numeric ranges)', () => {
    const csv = [
      'Prospect Name,Prospect LinkedIn URL,Prospect List',
      'Jane Doe,https://www.linkedin.com/in/jane-doe/,Appexchange_EU-SA_1-500'
    ].join('\n')
    const result = parseCsv(csv)
    expect(result.accepted[0]?.callDate).toBeUndefined()
  })
})

describe('parseDateFromListName', () => {
  it('extracts a DD-MM-YY date', () => {
    expect(parseDateFromListName('US_Partnerships_27-05-26')).toBe(new Date(2026, 4, 27).getTime())
  })
  it('ignores numeric ranges that are not dates', () => {
    expect(parseDateFromListName('Appexchange_EU-SA_1-500')).toBeUndefined()
    expect(parseDateFromListName('UKUAE_Partners_6-120')).toBeUndefined()
    expect(parseDateFromListName('US_Appexchange_Best_New')).toBeUndefined()
    expect(parseDateFromListName('')).toBeUndefined()
  })
})

describe('parseGoogleSheetLink', () => {
  it('extracts spreadsheet id, gid, and row from the Trellis-style link', () => {
    const link =
      'https://docs.google.com/spreadsheets/d/1kKhrzOpvTFjRTbS0qW1WRwh6GPqBxilb33meVm9C3eg/edit?gid=831019751#gid=831019751&range=94:94'
    const ref = parseGoogleSheetLink(link)
    expect(ref).toEqual({
      spreadsheetId: '1kKhrzOpvTFjRTbS0qW1WRwh6GPqBxilb33meVm9C3eg',
      gid: '831019751',
      row: 94
    })
  })

  it('handles A1 and R1C1 range forms and a missing gid', () => {
    expect(parseGoogleSheetLink('https://docs.google.com/spreadsheets/d/ABC/edit#range=A42')?.row).toBe(42)
    expect(parseGoogleSheetLink('https://docs.google.com/spreadsheets/d/ABC/edit#range=R7C3')?.row).toBe(7)
    expect(parseGoogleSheetLink('https://docs.google.com/spreadsheets/d/ABC/edit#range=A5:Z5')?.row).toBe(5)
    expect(parseGoogleSheetLink('https://docs.google.com/spreadsheets/d/ABC/edit#range=12:12')?.gid).toBe('0')
  })

  it('returns null for non-sheet links and links without a row', () => {
    expect(parseGoogleSheetLink('https://www.linkedin.com/in/jane')).toBeNull()
    expect(parseGoogleSheetLink('https://docs.google.com/spreadsheets/d/ABC/edit#gid=5')).toBeNull()
  })
})

describe('resolveWithReferenceSheet', () => {
  it('reads the LinkedIn URL from the referenced row of a downloaded dial sheet', () => {
    const primary = [
      'Prospect Name,Prospect LinkedIn URL,Transcript Text',
      'Priya,https://docs.google.com/spreadsheets/d/ABC/edit?gid=0#gid=0&range=3:3,We spoke.'
    ].join('\n')
    const parsed = parseCsv(primary)
    expect(parsed.pending).toHaveLength(1)

    // The dial sheet: row 3 (line 3) holds Priya's real LinkedIn URL in some column.
    const reference = [
      'Header,Cols,Here',
      'Someone,else,https://www.linkedin.com/in/someone',
      'Priya Nair,Head of Support,https://www.linkedin.com/in/priya-nair'
    ].join('\n')

    const resolved = resolveWithReferenceSheet(parsed.pending, reference)
    expect(resolved.get(parsed.pending[0]!.key)).toBe('https://www.linkedin.com/in/priya-nair/')
  })

  it('returns null when the referenced row has no LinkedIn URL', () => {
    const primary = [
      'Prospect Name,Prospect LinkedIn URL',
      'X,https://docs.google.com/spreadsheets/d/ABC/edit#range=2:2'
    ].join('\n')
    const parsed = parseCsv(primary)
    const reference = 'a,b,c\nno,url,here'
    const resolved = resolveWithReferenceSheet(parsed.pending, reference)
    expect(resolved.get(parsed.pending[0]!.key)).toBeNull()
  })
})

describe('parseCsv', () => {
  it('defers rows whose LinkedIn column is a Google Sheet link (pending resolution)', () => {
    const csv = [
      'Prospect Name,Prospect LinkedIn URL,Transcript Text',
      'Priya,https://docs.google.com/spreadsheets/d/ABC/edit?gid=83#gid=83&range=94:94,We spoke.'
    ].join('\n')
    const result = parseCsv(csv)
    // Not accepted yet (needs the sheet), not rejected — it's pending.
    expect(result.accepted).toHaveLength(0)
    expect(result.rejected).toHaveLength(0)
    expect(result.pending).toHaveLength(1)
    expect(result.pending[0]?.ref.row).toBe(94)
    expect(result.pending[0]?.name).toBe('Priya')
  })

  it('accepts valid rows and derives missing names from the slug', () => {
    const csv = [
      'name,linkedin,transcript',
      'Jane Doe,https://linkedin.com/in/jane-doe,We talked about pricing.',
      ',https://linkedin.com/in/john-smith,Discussed the demo.'
    ].join('\n')
    const result = parseCsv(csv)
    expect(result.error).toBeUndefined()
    expect(result.accepted).toHaveLength(2)
    expect(result.accepted[0]?.name).toBe('Jane Doe')
    expect(result.accepted[1]?.name).toBe('John Smith') // derived from slug
    expect(result.accepted[1]?.transcript).toBe('Discussed the demo.')
  })

  it('rejects rows with no or invalid LinkedIn URL, with a reason and row number', () => {
    const csv = [
      'name,linkedin,transcript',
      'Good,https://linkedin.com/in/good,ok',
      'Bad URL,not-a-link,ok',
      'No URL,,ok'
    ].join('\n')
    const result = parseCsv(csv)
    expect(result.accepted).toHaveLength(1)
    expect(result.rejected).toHaveLength(2)
    expect(result.rejected[0]?.row).toBe(3)
    expect(result.rejected[0]?.reason).toMatch(/No usable LinkedIn/i)
    expect(result.rejected[1]?.reason).toMatch(/No LinkedIn URL/i)
  })

  it('recovers the real LinkedIn URL from another column when the designated one is a sheet link', () => {
    // The "Prospect LinkedIn URL" column holds a Google Sheet row-link, but the actual
    // profile URL is plain text in another column — the parser should find it.
    const csv = [
      'Prospect Name,Prospect LinkedIn URL,Source,Transcript Text',
      'Priya Nair,https://docs.google.com/spreadsheets/d/1kKh/edit?gid=83#gid=83&range=94:94,https://www.linkedin.com/in/priya-nair,We spoke.'
    ].join('\n')
    const result = parseCsv(csv)
    expect(result.accepted).toHaveLength(1)
    expect(result.accepted[0]?.linkedinUrl).toBe('https://www.linkedin.com/in/priya-nair/')
  })

  it('finds a LinkedIn URL embedded in a cell alongside other text', () => {
    const csv = [
      'Prospect Name,Prospect LinkedIn URL,Transcript Text',
      'Jane,see profile https://linkedin.com/in/jane-doe here,notes'
    ].join('\n')
    const result = parseCsv(csv)
    expect(result.accepted[0]?.linkedinUrl).toBe('https://www.linkedin.com/in/jane-doe/')
  })

  it('removes duplicate profile URLs so nobody is messaged twice', () => {
    const csv = [
      'name,linkedin,transcript',
      'Jane,https://linkedin.com/in/jane-doe,a',
      'Jane again,https://www.linkedin.com/in/jane-doe/,b'
    ].join('\n')
    const result = parseCsv(csv)
    expect(result.accepted).toHaveLength(1)
    expect(result.duplicatesRemoved).toBe(1)
  })

  it('rejects the whole file when there is no LinkedIn column at all', () => {
    const csv = ['name,notes', 'Jane,hello'].join('\n')
    const result = parseCsv(csv)
    expect(result.error).toMatch(/No LinkedIn profile URLs found/i)
    expect(result.accepted).toHaveLength(0)
  })

  it('reads the real CRM export columns, including title and company', () => {
    const csv = [
      'Prospect Name,Prospect Title,Company Name,Prospect List,Disposition,Prospect LinkedIn URL,Transcript Text',
      'Priya Nair,Head of Support,Acme,Q3 List,Interested,https://linkedin.com/in/priya-nair,We discussed scaling support.'
    ].join('\n')
    const result = parseCsv(csv)
    expect(result.error).toBeUndefined()
    expect(result.accepted).toHaveLength(1)
    const p = result.accepted[0]!
    expect(p.name).toBe('Priya Nair')
    expect(p.title).toBe('Head of Support')
    expect(p.company).toBe('Acme')
    expect(p.linkedinUrl).toBe('https://www.linkedin.com/in/priya-nair/')
    expect(p.transcript).toBe('We discussed scaling support.')
  })

  it('leaves title and company empty when those columns are absent', () => {
    const csv = ['name,linkedin,transcript', 'Jane,https://linkedin.com/in/jane,note'].join('\n')
    const result = parseCsv(csv)
    expect(result.accepted[0]?.title).toBe('')
    expect(result.accepted[0]?.company).toBe('')
  })

  it('resolves header aliases', () => {
    const csv = ['Full Name,Profile URL,Call Notes', 'Jane,https://linkedin.com/in/jane,note'].join('\n')
    const result = parseCsv(csv)
    expect(result.accepted).toHaveLength(1)
    expect(result.accepted[0]?.transcript).toBe('note')
  })
})

// --- messaging URL safety -----------------------------------------------------------------
// Regression: the driver fell back to LinkedIn's GENERIC composer (`/messaging/compose/`, no
// recipient) when a profile's Message button was missing. That opens the messaging app on an
// unrelated conversation — in a real run it sat on a different person's message box while
// processing someone else, and its InMail-style Subject line then flipped a genuine 1st-degree
// connection to "not connected". Only a URL that names the person may ever be followed.
describe('isSpecificConversationUrl — never follow a generic compose link', () => {
  it('REFUSES the generic composer and the inbox', () => {
    for (const u of [
      'https://www.linkedin.com/messaging/compose/',
      '/messaging/compose/',
      'https://www.linkedin.com/messaging/',
      '/messaging/thread/',
      ''
    ]) {
      expect(isSpecificConversationUrl(u), u).toBe(false)
    }
  })

  it('ACCEPTS a real thread id or an addressed compose link', () => {
    expect(isSpecificConversationUrl('/messaging/thread/2-ZjE4YTk0OTAt/')).toBe(true)
    expect(isSpecificConversationUrl('https://www.linkedin.com/messaging/compose/?recipient=ACoAAB3v')).toBe(true)
    expect(isSpecificConversationUrl('/messaging/compose/?connectionOf=ACoAAB3v')).toBe(true)
  })

  it('never accepts a Sales Navigator messaging URL', () => {
    expect(isSpecificConversationUrl('https://www.linkedin.com/sales/people/ACoAAC,name,Y0o6?msgType=inmail')).toBe(false)
    expect(isSpecificConversationUrl('/sales/messaging/thread/2-abcdefgh/')).toBe(false)
  })
})

// Regression: a CRM export (no Transcript column) and the dial report (with transcripts) can have
// near-identical filenames. Uploading the wrong one used to silently make everyone "research only"
// with no indication why. The parser now reports which columns it recognised.
describe('column detection is reported', () => {
  const url = 'http://www.linkedin.com/in/jane-doe'

  it('reports the transcript column when present, and marks the row as a call', () => {
    const csv = `Name,LinkedIn,Transcript Text\nJane Doe,${url},"Rep: Hello. | Prospect: Hi."`
    const r = parseCsv(csv)
    expect(r.columns?.transcript).toBe('Transcript Text')
    expect(r.accepted[0]!.contextKind).toBe('call')
  })

  it('reports transcript AND pointers as NOT FOUND on a CRM-style export', () => {
    const csv = `First Name,Last Name,Title,Company / Account,LinkedIn URL,Lead Status,Primary Phone,Mobile,Email
Hershita,Thakur,Director,ClifyX,${url},Nurturing,17329100424,,hthakur@clifyx.com`
    const r = parseCsv(csv)
    expect(r.columns?.transcript).toBeNull()
    expect(r.columns?.pointers).toBeNull()
    // …and the rest is still read properly:
    expect(r.accepted[0]!.name).toBe('Hershita Thakur') // First + Last joined
    expect(r.accepted[0]!.company).toBe('ClifyX') // "Company / Account" recognised
    expect(r.columns?.disposition).toBe('Lead Status')
    expect(r.columns?.phones).toEqual(['Primary Phone', 'Mobile'])
    expect(r.accepted[0]!.contextKind).toBe('pointers')
  })
})

// Regression: the parse result must survive the trip to the renderer INTACT. The IPC handler used
// to hand-build {accepted, rejected, duplicatesRemoved} and silently drop withTranscript /
// withPointers / columns — so a file full of transcripts still displayed "0 with call transcripts,
// 0 with personalization pointers" (which cannot even add up to the accepted count).
describe('parse result carries the counts that the upload preview reads', () => {
  it('withTranscript + withPointers always equals the accepted count', () => {
    const csv = [
      'Name,LinkedIn,Transcript Text,Notes',
      'Ann,http://www.linkedin.com/in/ann-a,"Rep: Hi. | Prospect: Hello.",',
      'Bob,http://www.linkedin.com/in/bob-b,,"Runs RevOps at Acme"',
      'Cid,http://www.linkedin.com/in/cid-c,"Rep: Hey. | Prospect: Yes.",'
    ].join('\n')
    const r = parseCsv(csv)
    expect(r.accepted).toHaveLength(3)
    expect(r.withTranscript).toBe(2)
    expect(r.withPointers).toBe(1)
    expect((r.withTranscript ?? 0) + (r.withPointers ?? 0)).toBe(r.accepted.length)
    expect(r.columns?.transcript).toBe('Transcript Text')
  })
})

// --- B2B exports (Apollo / ZoomInfo shape) --------------------------------------
//
// A real Apollo export was rejected outright with "No LinkedIn URL column found" — while every
// row plainly contained one, under the header "Person Linkedin Url". The file also carries the
// COMPANY's LinkedIn page, its switchboard number, and the same person on several rows.

const APOLLO_HEADERS =
  'First Name,Last Name,Title,Company Name,Company Name for Emails,Email,Home Phone,Mobile Phone,Other Phone,# Employees,Person Linkedin Url,Website,Company Linkedin Url,Address,City,Country,Company Phone,Salesforce ID'

function apolloRow(o: {
  first: string
  last: string
  title?: string
  company?: string
  email?: string
  mobile?: string
  other?: string
  slug: string
}): string {
  return [
    o.first,
    o.last,
    `"${o.title ?? 'Marketing Cloud Lead'}"`,
    o.company ?? 'Targetbase',
    'Targetbase',
    o.email ?? '',
    '',
    o.mobile ?? '',
    o.other ?? '',
    '360',
    `http://www.linkedin.com/in/${o.slug}`,
    'https://targetbase.com',
    'http://www.linkedin.com/company/targetbase',
    '"Carrollton, Texas, United States"',
    'Carrollton',
    'United States',
    "'+1 972-506-3400",
    '00QJ3000003M7qDMAS'
  ].join(',')
}

describe('B2B export headers (Apollo / ZoomInfo)', () => {
  it('finds the PERSON\'s LinkedIn column and never the company page', () => {
    const csv = [APOLLO_HEADERS, apolloRow({ first: 'Mark', last: 'Anderson', slug: 'markrobertanderson' })].join('\n')
    const result = parseCsv(csv)

    expect(result.error).toBeUndefined()
    expect(result.columns?.linkedin).toBe('Person Linkedin Url')
    expect(result.accepted).toHaveLength(1)
    expect(result.accepted[0]!.linkedinUrl).toBe('https://www.linkedin.com/in/markrobertanderson/')
  })

  it('joins First + Last, and reads Company Name rather than "Company Name for Emails"', () => {
    const csv = [
      APOLLO_HEADERS,
      apolloRow({ first: 'Mark', last: 'Anderson', company: 'Mojo Mortgages (part of Houseful)', slug: 'markrobertanderson' })
    ].join('\n')
    const result = parseCsv(csv)

    expect(result.accepted[0]!.name).toBe('Mark Anderson')
    expect(result.columns?.company).toBe('Company Name')
    expect(result.accepted[0]!.company).toBe('Mojo Mortgages (part of Houseful)')
  })

  it('takes the person\'s phones, not the company switchboard, and strips the spreadsheet apostrophe', () => {
    const csv = [
      APOLLO_HEADERS,
      apolloRow({ first: 'Riya', last: 'Sircar', mobile: "'+91 86525 36211", other: "'+1 215-847-4550", slug: 'riya-sircar' })
    ].join('\n')
    const result = parseCsv(csv)

    expect(result.columns?.phones).toEqual(['Home Phone', 'Mobile Phone', 'Other Phone'])
    expect(result.columns?.phones).not.toContain('Company Phone')
    expect(result.accepted[0]!.phones).toEqual(['+91 86525 36211', '+1 215-847-4550'])
  })

  it('merges contact details from duplicate rows instead of throwing them away', () => {
    // Apollo lists the same person once per CRM record — same profile, different email each time.
    const csv = [
      APOLLO_HEADERS,
      apolloRow({ first: 'David', last: 'Thomas', email: 'davidmt05@yahoo.com', mobile: "'+1 404-490-5299", slug: 'davidmt05' }),
      apolloRow({ first: 'David', last: 'Thomas', email: 'dthomas@microbiomelabs.com', mobile: "'+1 757-705-5583", slug: 'davidmt05' })
    ].join('\n')
    const result = parseCsv(csv)

    expect(result.accepted).toHaveLength(1)
    expect(result.duplicatesRemoved).toBe(1)
    expect(result.accepted[0]!.emails).toEqual(['davidmt05@yahoo.com', 'dthomas@microbiomelabs.com'])
    expect(result.accepted[0]!.phones).toEqual(['+1 404-490-5299', '+1 757-705-5583'])
  })

  it('accepts a list with no personalization column at all (every row is research-only)', () => {
    const csv = [
      APOLLO_HEADERS,
      apolloRow({ first: 'Mark', last: 'Anderson', slug: 'markrobertanderson' }),
      apolloRow({ first: 'Beverly', last: 'Wolf', slug: 'beverlywolf' })
    ].join('\n')
    const result = parseCsv(csv)

    expect(result.accepted).toHaveLength(2)
    expect(result.columns?.transcript).toBeNull()
    expect(result.columns?.pointers).toBeNull()
    // Nothing may claim a call — there is no evidence of one anywhere in the file.
    expect(result.accepted.every((a) => a.contextKind === 'pointers')).toBe(true)
    expect(result.withTranscript).toBe(0)
  })

  it('finds profile URLs even when NO header names them', () => {
    const csv = ['Person,Job,Where,Ref', 'Mark Anderson,Lead,Mojo,http://www.linkedin.com/in/markrobertanderson'].join('\n')
    const result = parseCsv(csv)

    expect(result.error).toBeUndefined()
    expect(result.accepted[0]!.linkedinUrl).toBe('https://www.linkedin.com/in/markrobertanderson/')
  })

  it('still refuses a file whose only LinkedIn links are company pages', () => {
    const csv = ['First Name,Company Name,Company Linkedin Url', 'Mark,Mojo,http://www.linkedin.com/company/mojomortgages'].join('\n')
    const result = parseCsv(csv)

    expect(result.accepted).toHaveLength(0)
    expect(result.error).toMatch(/No LinkedIn profile URLs found/i)
    expect(result.error).toMatch(/company page/i)
  })
})

describe('repairMojibake', () => {
  it('repairs UTF-8 that was decoded as Latin-1 upstream', () => {
    expect(repairMojibake('LÃ¤kare Utan GrÃ¤nser')).toBe('Läkare Utan Gränser')
    expect(repairMojibake('Santo AndrÃ©')).toBe('Santo André')
    expect(repairMojibake('Sofinco EspaÃ±a')).toBe('Sofinco España')
  })

  it('leaves correctly-encoded text — accents included — completely alone', () => {
    expect(repairMojibake('Läkare Utan Gränser')).toBe('Läkare Utan Gränser')
    expect(repairMojibake('Zürich')).toBe('Zürich')
    expect(repairMojibake('Targetbase')).toBe('Targetbase')
    expect(repairMojibake('')).toBe('')
  })
})
