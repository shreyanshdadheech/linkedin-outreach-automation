// Job-post / signal lists: rows built from something the person published, not from a call.
//
// Before this, such a list was HALF read. The LinkedIn URL and the email were found; the name, the
// title, the post itself and the "why it's a lead" note were all discarded — so every message was
// written from the profile alone and the whole reason for the campaign was thrown away.
//
// The other half of the job is safety: none of this is a conversation. A signal list must resolve to
// `contextKind: 'pointers'` so the never-claimed-a-call rules and the hard validator block still hold.

import { describe, expect, it } from 'vitest'
import { parseCsv, buildSignalContext, classifyAudience, resolveSignalColumns } from '../src/main/csv.js'
import { firstPriorContactClaim, validateDraft, PRIOR_CONTACT_EXAMPLES } from '../src/main/claude/validators.js'
import { contextKindOf } from '../src/shared/types.js'

const HEADERS =
  "Location,Date,Posted by,Role / headline,Company,Contact email,Type,Likes,Comments,Why it's a lead (AI),Post text,Profile,Post"

const ROW = [
  '"Pune, India"',
  '2026-08-20',
  'Anita Rao',
  '"Head of Marketing Ops | Salesforce Marketing Cloud"',
  'Zeta Retail',
  'anita.rao@zetaretail.com',
  'Job post',
  '48',
  '12',
  '"Hiring an SFMC developer — likely short on delivery capacity."',
  '"We are hiring a Salesforce Marketing Cloud developer in Pune. Journey Builder essential."',
  'http://www.linkedin.com/in/anita-rao-sfmc',
  'https://www.linkedin.com/feed/update/urn:li:activity:7401234567890123456/'
].join(',')

const parse = (): ReturnType<typeof parseCsv> => parseCsv([HEADERS, ROW].join('\n'))

describe('a job-post export', () => {
  it('reads the columns that were previously thrown away', () => {
    const r = parse()
    expect(r.columns?.name).toBe('Posted by')
    expect(r.columns?.title).toBe('Role / headline')
    expect(r.columns?.company).toBe('Company')
    expect(r.columns?.linkedin).toBe('Profile')
    expect(r.columns?.emails).toEqual(['Contact email'])

    const p = r.accepted[0]!
    expect(p.name).toBe('Anita Rao') // was guessed from the URL slug as "Anita Rao Sfmc"
    expect(p.title).toMatch(/Head of Marketing Ops/)
    expect(p.company).toBe('Zeta Retail')
  })

  it('reports the signal columns it read them from', () => {
    expect(parse().columns?.signal).toEqual({
      postText: 'Post text',
      leadReason: "Why it's a lead (AI)",
      postUrl: 'Post',
      postedDate: 'Date',
      location: 'Location',
      audience: 'Type'
    })
  })

  it('assembles them into ONE labelled block, marking our inference as ours', () => {
    const t = parse().accepted[0]!.transcript
    expect(t).toMatch(/THEIR OWN words/)
    expect(t).toContain('Journey Builder essential')
    expect(t).toMatch(/OUR inference, not something they said/)
    expect(t).toContain('Pune, India')
    expect(t).toContain('urn:li:activity:7401234567890123456')
  })

  it('is research, NEVER a conversation', () => {
    const p = parse().accepted[0]!
    expect(p.contextKind).toBe('pointers')
    expect(p.callDate).toBeUndefined()
    expect(parse().withTranscript).toBe(0)
    expect(parse().withPointers).toBe(1)
  })

  it('does not present the POSTING date as a call date', () => {
    // "Date" here is when they posted. Reporting it as a call date would imply we had spoken.
    expect(parse().columns?.callDate).toBeNull()
  })

  it('tags the context so the drafter can use a hiring post as a hiring post', () => {
    expect(parse().accepted[0]!.signalKind).toBe('job-post')
  })
})

describe('resolveSignalColumns', () => {
  it('claims "Post text" before the bare "Post", which is the URL', () => {
    const cols = resolveSignalColumns(['Post text', 'Post'], [])
    expect(cols.postText).toBe('Post text')
    expect(cols.postUrl).toBe('Post')
  })

  it('never steals a column another field already claimed', () => {
    const cols = resolveSignalColumns(['Date', 'Post text'], ['Date'])
    expect(cols.postedDate).toBeNull()
    expect(cols.postText).toBe('Post text')
  })
})

describe('buildSignalContext', () => {
  const cols = {
    postText: 'Post text',
    leadReason: 'Why',
    postUrl: 'Post',
    postedDate: 'Date',
    location: 'Location',
    postType: 'Type'
  }

  it('produces nothing at all when there is no post — no post, no signal', () => {
    expect(buildSignalContext({ Why: 'a reason', Location: 'Pune' }, cols)).toBe('')
  })

  it('works from the post alone when the optional columns are missing', () => {
    const out = buildSignalContext({ 'Post text': 'We are hiring.' }, cols)
    expect(out).toContain('We are hiring.')
    expect(out).not.toMatch(/OUR inference/)
    expect(out).not.toMatch(/Where they are based/)
  })

  it('repairs mangled text before it can reach a message', () => {
    const out = buildSignalContext({ 'Post text': 'Hiring in EspaÃ±a.' }, cols)
    expect(out).toContain('España')
  })
})

// The "Type" column separates an agency from the company that actually needs the resource. The same
// hiring post means opposite things depending on which it is, and the message that helps one insults
// the other — so it decides the angle, and a value that says neither must never be guessed at.
describe('classifyAudience', () => {
  it('reads the agency family', () => {
    for (const v of [
      'Agency',
      'Recruitment agency',
      'Staffing',
      'Consultancy',
      'IT consulting',
      'Headhunter',
      'Systems integrator',
      'RPO',
      'Implementation partner',
      'Reseller'
    ]) {
      expect(classifyAudience(v)).toBe('agency')
    }
  })

  it('reads the end-company family', () => {
    for (const v of ['Direct', 'Direct company', 'End client', 'End-customer', 'In-house', 'Client-side', 'Employer']) {
      expect(classifyAudience(v)).toBe('direct')
    }
  })

  it('stays SILENT rather than guessing', () => {
    // A wrong read is worse than no read: staff offered to an end client, or "help with your
    // project" to an agency who hears "your client's project", both land badly.
    expect(classifyAudience('Job post')).toBeNull()
    expect(classifyAudience('')).toBeNull()
    expect(classifyAudience(undefined)).toBeNull()
    expect(classifyAudience('Hiring')).toBeNull()
    expect(classifyAudience('Direct agency')).toBeNull() // says both — unknown
  })
})

describe('the audience reaches the draft', () => {
  const withType = (type: string): ReturnType<typeof parseCsv> =>
    parseCsv([HEADERS, ROW.replace(',Job post,', `,${type},`)].join('\n'))

  it('tags an agency row and says so in the context', () => {
    const p = withType('Agency').accepted[0]!
    expect(p.audience).toBe('agency')
    expect(p.transcript).toMatch(/an AGENCY \/ consultancy/)
    expect(p.transcript).toMatch(/service their own clients/)
  })

  it('tags a direct row and says so in the context', () => {
    const p = withType('Direct company').accepted[0]!
    expect(p.audience).toBe('direct')
    expect(p.transcript).toMatch(/the END COMPANY/)
    expect(p.transcript).toMatch(/waiting on the hire/)
  })

  it('leaves it unset — and says nothing about it — when the column does not settle it', () => {
    const p = withType('Job post').accepted[0]!
    expect(p.audience).toBeUndefined()
    expect(p.transcript).not.toMatch(/Who they are:/)
  })

  it('never uses an agency/direct value as the NOUN for the post', () => {
    // "They published this agency on LinkedIn" — the bug this guards.
    expect(withType('Agency').accepted[0]!.transcript).toMatch(/published this post on LinkedIn/)
    expect(withType('Job post').accepted[0]!.transcript).toMatch(/published this job post on LinkedIn/)
  })
})

// "Mahesh, as promised." — a real draft, to someone never spoken to.
//
// Two separate failures, and only one of them was caught. The validator DID block it, so nothing
// was ever sent. But the drafting prompt's own list of banned openers never mentioned "as promised"
// — it only listed "as discussed", "we spoke" and friends — so the model was never told, and the
// tool spent a Claude call producing something it always intended to reject.
describe('"as promised" to someone we never spoke to', () => {
  it('is blocked before it can be sent', () => {
    const result = validateDraft({
      text: 'Mahesh, as promised. Saw your post about the SFMC specialist role and it lines up with what we do.',
      kind: 'direct-message',
      confidence: 0.9,
      concern: '',
      transcript: 'They published this job post. "Hiring an SFMC specialist."',
      prospectName: 'Mahesh Kumar',
      contextKind: 'pointers'
    })
    expect(result.ok).toBe(false)
    expect(result.findings.some((f) => f.severity === 'block' && /as promised/.test(f.message))).toBe(true)
  })

  it('is a phrase the DRAFTER is warned about, not just one the validator catches', () => {
    // The gap that let it be written. Every phrase the validator rejects must appear in the list
    // the prompts show the model, or the two drift apart again.
    expect(PRIOR_CONTACT_EXAMPLES).toContain('as promised')
    for (const phrase of PRIOR_CONTACT_EXAMPLES) {
      expect(firstPriorContactClaim(`Hi there, ${phrase} here is the thing.`)).not.toBeNull()
    }
  })

  it('a signal row can NEVER resolve to "we spoke", even with its contextKind missing', () => {
    // The default for a missing contextKind is 'call', which would have let this draft through.
    expect(contextKindOf({ signalKind: 'job-post' })).toBe('pointers')
    expect(contextKindOf({ signalKind: 'job-post', contextKind: 'call' })).toBe('pointers')
    expect(contextKindOf({ contextKind: 'call' })).toBe('call')
    expect(contextKindOf({})).toBe('call')
  })
})
