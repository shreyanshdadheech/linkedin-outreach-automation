// The call-vs-pointers split: which CSV column a prospect's context came from decides whether a
// message may reference a conversation. Getting this wrong puts a lie in a real person's inbox
// ("great speaking with you" to someone never called), so it is covered hard here — both the
// detection and the deterministic block that catches a draft claiming contact anyway.

import { describe, expect, it } from 'vitest'
import { parseCsv } from '../src/main/csv.js'
import { firstPriorContactClaim, validateDraft } from '../src/main/claude/validators.js'
import { gatePost } from '../src/main/claude/engagement.js'
import { contextKindOf } from '../src/shared/types.js'

const URL_A = 'https://www.linkedin.com/in/jane-doe/'
const URL_B = 'https://www.linkedin.com/in/john-roe/'

describe('CSV → contextKind detection', () => {
  it('a transcript column means we spoke', () => {
    const csv = [
      'Prospect Name,Prospect LinkedIn URL,Transcript Text',
      `Jane Doe,${URL_A},"We spoke about scaling support to 40."`
    ].join('\n')
    const r = parseCsv(csv)
    expect(r.accepted[0]?.contextKind).toBe('call')
    expect(r.withTranscript).toBe(1)
    expect(r.withPointers).toBe(0)
  })

  it('a pointers/context/research column means we have NOT spoken', () => {
    for (const header of ['Pointers', 'Context', 'Research', 'Personalization Pointers', 'Talking Points']) {
      const csv = [
        `Prospect Name,Prospect LinkedIn URL,${header}`,
        `Jane Doe,${URL_A},"Hiring a support lead right now."`
      ].join('\n')
      const r = parseCsv(csv)
      expect(r.accepted[0]?.contextKind, `header "${header}"`).toBe('pointers')
      expect(r.accepted[0]?.transcript).toContain('Hiring a support lead')
    }
  })

  it('REGRESSION: vague headers ("notes", "summary", "context") no longer imply a call', () => {
    // These used to resolve to the transcript field, so the drafter was told "THE ANCHOR IS THE
    // PHONE CALL" for people who had never been called.
    for (const header of ['Notes', 'Summary', 'Context']) {
      const csv = [
        `Prospect Name,Prospect LinkedIn URL,${header}`,
        `Jane Doe,${URL_A},"Posted about hiring."`
      ].join('\n')
      expect(parseCsv(csv).accepted[0]?.contextKind, `header "${header}"`).toBe('pointers')
    }
  })

  it('handles a MIXED sheet — per row, not per file', () => {
    const csv = [
      'Prospect Name,Prospect LinkedIn URL,Transcript Text,Pointers',
      `Jane Doe,${URL_A},"We spoke about scaling to 40.",`,
      `John Roe,${URL_B},,"Hiring a support lead."`
    ].join('\n')
    const r = parseCsv(csv)
    expect(r.accepted[0]?.contextKind).toBe('call')
    expect(r.accepted[1]?.contextKind).toBe('pointers')
    expect(r.withTranscript).toBe(1)
    expect(r.withPointers).toBe(1)
  })

  it('when a row has BOTH, the call is the anchor and the pointers ride along as grounding', () => {
    const csv = [
      'Prospect Name,Prospect LinkedIn URL,Transcript Text,Research',
      `Jane Doe,${URL_A},"We spoke about scaling to 40.","Also hiring a support lead."`
    ].join('\n')
    const r = parseCsv(csv)
    expect(r.accepted[0]?.contextKind).toBe('call')
    expect(r.accepted[0]?.transcript).toContain('scaling to 40')
    expect(r.accepted[0]?.transcript).toContain('hiring a support lead')
  })

  it('an explicit call-date column is itself evidence of a call, even with no transcript text', () => {
    const csv = [
      'Prospect Name,Prospect LinkedIn URL,Last Call Date',
      `Jane Doe,${URL_A},2026-06-20`
    ].join('\n')
    const r = parseCsv(csv)
    expect(r.accepted[0]?.contextKind).toBe('call')
    expect(r.accepted[0]?.callDate).toBe(Date.parse('2026-06-20'))
  })

  it('a VAGUE "Date" column is NOT evidence of a call, and its date is dropped', () => {
    // On a research sheet "Date" is usually when the row was added — inferring a call from it
    // would make the drafter claim a conversation that never happened.
    const csv = ['Prospect Name,Prospect LinkedIn URL,Pointers,Date', `Jane Doe,${URL_A},"Hiring.",2026-06-20`].join(
      '\n'
    )
    const r = parseCsv(csv)
    expect(r.accepted[0]?.contextKind).toBe('pointers')
    expect(r.accepted[0]?.callDate).toBeUndefined()
  })

  it('a row with no context at all is treated as pointers (never as a call)', () => {
    const csv = ['Prospect Name,Prospect LinkedIn URL', `Jane Doe,${URL_A}`].join('\n')
    expect(parseCsv(csv).accepted[0]?.contextKind).toBe('pointers')
  })
})

describe('contextKindOf — legacy rows', () => {
  it('defaults to call for prospects imported before the split existed', () => {
    expect(contextKindOf({})).toBe('call')
    expect(contextKindOf({ contextKind: 'pointers' })).toBe('pointers')
  })
})

describe('firstPriorContactClaim', () => {
  it('catches the stock openers that assert a conversation happened', () => {
    const claims = [
      'Great speaking with you last week, Jane.',
      'Enjoyed our chat about support.',
      'Following up on our call.',
      'After our conversation I looked into it.',
      'As discussed, here is the deck.',
      'We spoke a little while back.',
      'You mentioned you were hiring.',
      'Thanks for your time yesterday.',
      'Just circling back on this.',
      'Sorry I missed you earlier.',
      'When I called you were busy.'
    ]
    for (const c of claims) expect(firstPriorContactClaim(c), c).not.toBeNull()
  })

  it('leaves a legitimate cold message alone', () => {
    const fine = [
      'Hey Jane, saw you are hiring a support lead. Worth a quick chat?',
      'Jane, noticed the team is scaling. Happy to share what worked for us.',
      'Hi Jane, your post on support tooling was a good read. Open to a chat?'
    ]
    for (const f of fine) expect(firstPriorContactClaim(f), f).toBeNull()
  })
})

describe('post relevance gate — engage only when it is genuinely worth it', () => {
  const post = (text: string, over: Partial<import('../src/shared/types.js').ProspectPost> = {}) => ({
    id: 'urn:li:activity:1',
    text,
    age: '3d',
    repost: false,
    alreadyLiked: false,
    ...over
  })

  it('SKIPS a job-move post about a company they have since left', () => {
    // They now work at Acme; this post is about joining Globex years ago. Reacting to it is the
    // tell of a tool crawling an archive, and it says nothing about why we are contacting them.
    const g = gatePost(post('Excited to announce I have joined Globex as Head of Support!'), {
      alreadyEngaged: false,
      currentCompany: 'Acme'
    })
    expect(g.canLike).toBe(false)
    expect(g.canComment).toBe(false)
    expect(g.staleEmployer).toBe(true)
    expect(g.reason).toMatch(/other than Acme/i)
  })

  it('ALLOWS a job-move post about the company we are actually campaigning on', () => {
    const g = gatePost(post('Excited to announce I have joined Acme as Head of Support!'), {
      alreadyEngaged: false,
      currentCompany: 'Acme'
    })
    expect(g.canLike).toBe(true)
    expect(g.goodNews).toBe(true)
  })

  it('SKIPS content-free posts — bare congratulations and hashtag piles', () => {
    for (const t of ['Congratulations!', 'Amazing', 'so proud', '#hiring #growth #leadership']) {
      const g = gatePost(post(t), { alreadyEngaged: false, currentCompany: 'Acme' })
      expect(g.canLike, `"${t}"`).toBe(false)
      expect(g.reason).toMatch(/no real content/i)
    }
  })

  it('still refuses sensitive subjects outright — no like, no comment', () => {
    const g = gatePost(post('Sad news, our founder passed away last week.'), {
      alreadyEngaged: false,
      currentCompany: 'Acme'
    })
    expect(g.canLike).toBe(false)
    expect(g.canComment).toBe(false)
  })

  it('names the exact words that tripped a sensitive skip, so the reason is checkable', () => {
    const g = gatePost(post('Grateful to share I have been declared cancer-free after a long year.'), {
      alreadyEngaged: false,
      currentCompany: 'Acme'
    })
    expect(g.canLike).toBe(false)
    expect(g.reason).toMatch(/cancer/i)
    expect(g.reason).toMatch(/illness/i)
  })

  // Regression: the old patterns matched ordinary business words and produced confident, WRONG
  // skip reasons ("about illness", "move to a company other than X") — which read as the tool lying.
  it('does NOT read a business post about diagnosing a problem as an illness', () => {
    const g = gatePost(
      post('We finally diagnosed the bottleneck in our support flow — ownership, not triage. Writing up the fix.'),
      { alreadyEngaged: false, currentCompany: 'Acme' }
    )
    expect(g.canLike).toBe(true)
    expect(g.reason).not.toMatch(/illness/i)
  })

  it('does NOT read "500 people joined our webinar" as a move to another company', () => {
    const g = gatePost(post('Amazing turnout — over 500 people joined our webinar on scaling support teams this week.'), {
      alreadyEngaged: false,
      currentCompany: 'Acme'
    })
    expect(g.canLike).toBe(true)
    expect(g.staleEmployer).toBe(false)
    expect(g.reason).not.toMatch(/other than/i)
  })

  it('STILL catches a genuine job move to a company they have left', () => {
    const g = gatePost(post('Thrilled to share I have joined Globex as their new VP of Support!'), {
      alreadyEngaged: false,
      currentCompany: 'Acme'
    })
    expect(g.canLike).toBe(false)
    expect(g.staleEmployer).toBe(true)
    expect(g.reason).toMatch(/other than Acme/i)
  })

  it('SKIPS a repost entirely — not their own post, so no like and no comment', () => {
    const g = gatePost(
      post('Jane Doe reposted this. Worth a read for anyone scaling a support org, lots of detail here.', {
        repost: true,
        actorContext: 'Jane Doe reposted this'
      }),
      { alreadyEngaged: false, currentCompany: 'Acme' }
    )
    expect(g.canLike).toBe(false)
    expect(g.canComment).toBe(false)
    expect(g.reason).toMatch(/repost/i)
    // The reason quotes the real actor-context line so the log is concrete.
    expect(g.reason).toMatch(/reposted this/i)
  })

  it('allows a comment on a substantive post about their actual work', () => {
    const g = gatePost(
      post(
        'We spent the last quarter rebuilding how our support team handles escalations. The biggest surprise was that most of the delay was not triage, it was ownership being unclear once a ticket crossed teams. Writing up what worked.'
      ),
      { alreadyEngaged: false, currentCompany: 'Acme' }
    )
    expect(g.canLike).toBe(true)
    expect(g.canComment).toBe(true)
  })

  it('SKIPS an engagement-bait / lead-magnet post ("comment KEYWORD … and I\'ll send you the PDF")', () => {
    const g = gatePost(
      post(
        'We wrote up every way Journey Builder silently breaks. Comment "JOURNEY" + a connection request and I\'ll send you the PDF.'
      ),
      { alreadyEngaged: false, currentCompany: 'Acme' }
    )
    expect(g.canLike).toBe(false)
    expect(g.canComment).toBe(false)
    expect(g.reason).toMatch(/bait|lead-magnet/i)
  })

  it('does NOT treat a normal "curious how others handle it — comment below" post as bait', () => {
    const g = gatePost(
      post(
        'We rebuilt our escalation flow this quarter and unclear ownership was the real bottleneck. Curious how other teams handle it — comment below.'
      ),
      { alreadyEngaged: false, currentCompany: 'Acme' }
    )
    expect(g.canLike).toBe(true)
    expect(g.reason).not.toMatch(/bait/i)
  })

  it('never engages the same post twice', () => {
    const g = gatePost(post('A perfectly good substantive post about scaling support teams and what we learned.'), {
      alreadyEngaged: true,
      currentCompany: 'Acme'
    })
    expect(g.canLike).toBe(false)
    expect(g.reason).toMatch(/already engaged/i)
  })
})

describe('validateDraft — pointers prospects may never claim contact', () => {
  const base = {
    kind: 'direct-message' as const,
    confidence: 0.95,
    concern: '',
    transcript: 'Hiring a support lead right now.',
    prospectName: 'Jane Doe'
  }

  it('BLOCKS a draft that claims a call when we only researched them', () => {
    const r = validateDraft({
      ...base,
      contextKind: 'pointers',
      text: 'Hey Jane, great speaking with you. Worth 20 minutes next week?'
    })
    expect(r.ok).toBe(false)
    expect(r.findings.some((f) => f.severity === 'block' && /already spoke/i.test(f.message))).toBe(true)
  })

  it('a high confidence score cannot override the block', () => {
    const r = validateDraft({
      ...base,
      confidence: 1,
      contextKind: 'pointers',
      text: 'Jane, as discussed, sending this over.'
    })
    expect(r.ok).toBe(false)
  })

  it('allows a clean cold message to a pointers prospect', () => {
    const r = validateDraft({
      ...base,
      contextKind: 'pointers',
      text: 'Hey Jane, saw you are hiring a support lead. Worth a quick chat?'
    })
    expect(r.ok).toBe(true)
  })

  it('still allows call language for someone we ACTUALLY spoke to', () => {
    const r = validateDraft({
      ...base,
      contextKind: 'call',
      transcript: 'We spoke about scaling support to 40 people.',
      text: 'Hey Jane, enjoyed our chat about scaling to 40. Worth 20 minutes next week?'
    })
    expect(r.ok).toBe(true)
  })

  it('defaults to call when contextKind is absent (legacy callers unchanged)', () => {
    const r = validateDraft({
      ...base,
      transcript: 'We spoke about scaling support.',
      text: 'Hey Jane, enjoyed our chat about scaling. Worth 20 minutes?'
    })
    expect(r.ok).toBe(true)
  })
})
