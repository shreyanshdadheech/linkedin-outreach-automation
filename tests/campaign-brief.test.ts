// The chat-first campaign builder: the brief's rules, the Trellus connector, and pulling people from
// LinkedIn search.
//
// What these pin: while collecting, only what the user said is recorded; when planning, the AI may
// fill gaps but never overwrite the user, and everything it fills is visibly "inferred"; a Trellus
// match by name alone never turns a stranger into "we spoke"; and the brief becomes exactly the
// campaign fields the drafting prompts already read.

import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { applyBriefUpdate, briefContextText, EMPTY_BRIEF, missingFields, type CampaignBrief } from '../src/shared/brief.js'
import { parseCampaignContext, contextToConfig } from '../src/shared/campaign-context.js'
import { parseConnectionCode, TrellusClient, mergeTrellus, trellusContext, withTrellusBlock, type TrellusPerson } from '../src/main/trellus.js'
import { peopleResultsScript, peopleSearchUrl, type SearchResultRow } from '../src/main/driver/people-search.js'
import { CampaignBrain, peopleSummary, type BrainDriver } from '../src/main/brain.js'
import { Store } from '../src/main/store.js'
import { Governor } from '../src/main/governor.js'

// --- the brief ----------------------------------------------------------------------------

describe('the campaign brief', () => {
  it('knows what is still missing, and what the kind of campaign adds', () => {
    expect(missingFields(EMPTY_BRIEF)).toEqual(['name', 'type', 'audience', 'goal', 'actions'])
    const pitch: CampaignBrief = { ...EMPTY_BRIEF, name: 'A', type: 'pitch', audience: 'x', goal: 'y', actions: { connect: true, message: false, likes: false, comments: false } }
    expect(missingFields(pitch)).toEqual(['offer', 'ask'])
    expect(missingFields({ ...pitch, type: 'generic' })).toEqual(['connectTemplate'])
    expect(missingFields({ ...pitch, actions: { connect: false, message: false, likes: false, comments: false } })).toContain('actions')
  })

  it('records what the user said as theirs, and drops anything badly shaped', () => {
    const r = applyBriefUpdate(EMPTY_BRIEF, {}, { goal: ' Book calls ', type: 'banana', actions: { connect: true, likes: 'yes' }, nonsense: 1 }, 'collect')
    expect(r.brief.goal).toBe('Book calls')
    expect(r.brief.type).toBe('')
    expect(r.brief.actions).toEqual({ connect: true, message: false, likes: false, comments: false })
    expect(r.sources).toEqual({ goal: 'user', actions: 'user' })
    expect(r.changed).toEqual(['goal', 'actions'])
  })

  it('lets a plan fill gaps, never overwrite the user, and marks what it filled', () => {
    const start = applyBriefUpdate(EMPTY_BRIEF, {}, { goal: 'Book calls' }, 'collect')
    const r = applyBriefUpdate(start.brief, start.sources, { goal: 'Something else', tone: 'Plain and short' }, 'plan')
    expect(r.brief.goal).toBe('Book calls')
    expect(r.brief.tone).toBe('Plain and short')
    expect(r.sources).toEqual({ goal: 'user', tone: 'inferred' })
    // A later change the user asks for makes the field theirs again.
    expect(applyBriefUpdate(r.brief, r.sources, { tone: 'Casual' }, 'refine').sources.tone).toBe('user')
  })

  it('becomes exactly the fields the drafting prompts read', () => {
    const b: CampaignBrief = {
      ...EMPTY_BRIEF,
      type: 'pitch',
      audience: 'Salesforce partners in Brazil',
      goal: 'Open partnerships',
      offer: 'Overflow delivery',
      avoid: 'pricing',
      ask: 'A 20 minute call?',
      tone: 'Plain',
      actions: { connect: true, message: true, likes: false, comments: false },
      commentStyle: 'ignored, comments are off'
    }
    const parsed = parseCampaignContext(briefContextText(b))
    expect(parsed).toMatchObject({ offer: 'Overflow delivery', avoid: 'pricing', ask: 'A 20 minute call?', tone: 'Plain', commentStyle: '' })
    expect(parsed.goal).toContain('Salesforce partners in Brazil')
    const cfg = contextToConfig(briefContextText(b), 'pitch')
    expect(cfg.pitch?.brief).toBe('Overflow delivery')
  })
})

// --- Trellus -----------------------------------------------------------------------------

const person = (o: Partial<TrellusPerson>): TrellusPerson => ({
  name: 'Priya Nair', title: 'Head of Ops', company: 'Mojo', linkedin: 'https://www.linkedin.com/in/priya-nair/', liKey: 'in/priya-nair', email: 'p@mojo.com',
  phones: ['+1 555'], city: '', country: '', totalCalls: 2, firstCallDate: Date.UTC(2026, 8, 1), lastCallDate: Date.UTC(2026, 9, 2), lastDisposition: 'Bad time',
  keyOutcome: '', latestNotes: 'Asked to call back after the board meeting.', leadType: '',
  calls: [{ date: Date.UTC(2026, 9, 2), disposition: 'Bad time', durationSec: 40, rep: 'Shreyansh', notes: 'Walking into a board meeting', transcriptLink: '' }],
  ...o
})

describe('the Trellus connector', () => {
  const code = (o: object): string => 'trellus-connect:' + Buffer.from(JSON.stringify(o)).toString('base64url')

  it('reads a connection code and refuses anything else', () => {
    expect(parseConnectionCode(code({ url: 'https://trellus.example.com/x', key: 'k'.repeat(40) }))).toEqual({ url: 'https://trellus.example.com', key: 'k'.repeat(40) })
    expect(parseConnectionCode('hello')).toBeNull()
    expect(parseConnectionCode(code({ url: 'http://evil.example.com', key: 'k'.repeat(40) }))).toBeNull()
    expect(parseConnectionCode(code({ url: 'https://x.com', key: 'short' }))).toBeNull()
  })

  it('looks people up with the key, in batches, keeping the order', async () => {
    const calls: Array<{ url: string; auth: string; n: number }> = []
    const f = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { people: unknown[] }
      calls.push({ url, auth: (init.headers as Record<string, string>).Authorization!, n: body.people.length })
      return new Response(JSON.stringify({ ok: true, results: body.people.map((_, i) => (i === 0 ? person({}) : null)) }))
    }) as unknown as typeof fetch
    const out = await new TrellusClient({ url: 'https://t.example.com', key: 'K' }, f).lookup(Array.from({ length: 1001 }, () => ({ name: 'x' })))
    expect(calls.map((c) => c.n)).toEqual([1000, 1])
    expect(calls[0]).toMatchObject({ url: 'https://t.example.com/api/connector?lookup=1', auth: 'Bearer K' })
    expect(out).toHaveLength(1001)
    expect(out[0]?.name).toBe('Priya Nair')
    expect(out[1]).toBeNull()
  })

  it('says plainly when the code was revoked', async () => {
    const f = (async () => new Response(JSON.stringify({ ok: false, error: 'bad key' }), { status: 401 })) as unknown as typeof fetch
    await expect(new TrellusClient({ url: 'https://t.example.com', key: 'K' }, f).whoami()).rejects.toThrow(/revoked/)
  })

  it('turns a LinkedIn-profile match into a dated call, with the history as context', () => {
    const rows = [{ name: 'Priya Nair', title: '', company: '', linkedinUrl: 'https://www.linkedin.com/in/Priya-Nair/', transcript: '', contextKind: 'pointers' as const }]
    const r = mergeTrellus(rows, [person({})])
    expect(r).toMatchObject({ matched: 1, withCalls: 1 })
    expect(r.rows[0]).toMatchObject({ contextKind: 'call', callDate: Date.UTC(2026, 9, 2), title: 'Head of Ops', company: 'Mojo', disposition: 'Bad time', emails: ['p@mojo.com'] })
    expect(r.rows[0]!.transcript).toContain('board meeting')
    expect(trellusContext(person({}))).toMatch(/called 2 times, last on 2026-10-02 \(Bad time\)/)
  })

  it('never turns a name-only match into "we spoke"', () => {
    const rows = [{ name: 'Priya Nair', title: '', company: 'Mojo', linkedinUrl: 'https://www.linkedin.com/in/someone-else/', transcript: 'Headline: Ops', contextKind: 'pointers' as const }]
    const r = mergeTrellus(rows, [person({})])
    expect(r).toMatchObject({ matched: 1, withCalls: 0 })
    expect(r.rows[0]!.contextKind).toBe('pointers')
    expect(r.rows[0]!.callDate).toBeUndefined()
    expect(r.rows[0]!.transcript).toMatch(/^Headline: Ops\n\n--- From Trellus Call Analyzer \(updated \d{4}-\d{2}-\d{2}\) ---\nMatched by name and company only/)
  })
})

describe('keeping Trellus details current', () => {
  it('replaces the Trellus part of the context instead of stacking a second copy', () => {
    const once = withTrellusBlock('Headline: Ops', 'Trellus: called 1 time.', '2026-10-01')
    const twice = withTrellusBlock(once, 'Trellus: called 3 times.', '2026-10-14')
    expect(twice).toBe('Headline: Ops\n\n--- From Trellus Call Analyzer (updated 2026-10-14) ---\nTrellus: called 3 times.\n--- End of Trellus ---')
    expect(withTrellusBlock(twice, '')).toBe('Headline: Ops')
  })

  it('brings waiting prospects up to date when a campaign starts, and leaves sent ones alone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'refresh-'))
    const store = new Store(dir)
    try {
      const c = store.createCampaign({ status: 'draft', haltReason: null, config: { name: 'Q', type: 'transcript', goal: '', toneBrief: '', styleGuide: null, dryRun: true, withdrawStaleInvites: false, withdrawOlderThanDays: 30 } as never })
      const base = { campaignId: c.id, title: '', company: 'Mojo', contextKind: 'pointers' as const, state: 'unknown' as const, connectionNote: null, directMessage: null, confidence: null, approved: false, reviewReason: null, updatedAt: 0 }
      store.addProspects([
        { ...base, name: 'Priya Nair', linkedinUrl: 'https://www.linkedin.com/in/priya-nair/', transcript: withTrellusBlock('Old notes', 'Trellus: called 1 time.', '2026-10-01'), status: 'pending', sentAt: null },
        { ...base, name: 'Already Sent', linkedinUrl: 'https://www.linkedin.com/in/sent/', transcript: '', status: 'sent', sentAt: 1 }
      ])
      const asked: number[] = []
      const f = (async (_u: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { people: unknown[] }
        asked.push(body.people.length)
        return new Response(JSON.stringify({ ok: true, results: [person({ totalCalls: 3 })] }))
      }) as unknown as typeof fetch
      const logs: string[] = []
      const brain = new CampaignBrain({
        store, driver: {} as BrainDriver, claude: {} as never,
        governor: () => new Governor(store, { tier: 'premium', accountAgeDays: 400, dryRun: true }),
        trellus: () => ({ url: 'https://t.example.com', key: 'K'.repeat(20) }),
        inboxScanEnabled: () => true, linkedinFree: () => true, sender: () => ({}),
        log: (_l, m) => logs.push(m), notify: () => {}, changed: () => {}, sleep: async () => {}, fetchImpl: f
      })
      expect(await brain.refreshTrellus(c.id)).toEqual({ refreshed: 1, withCalls: 1 })
      expect(asked).toEqual([1])
      const priya = store.listProspects(c.id).find((p) => p.name === 'Priya Nair')!
      expect(priya.contextKind).toBe('call')
      expect(priya.transcript.match(/From Trellus/g)).toHaveLength(1)
      expect(priya.transcript).toContain('called 3 times')
      expect(priya.transcript.startsWith('Old notes')).toBe(true)
      expect(logs[0]).toMatch(/brought 1 of 1 waiting people up to date/)
    } finally {
      store.flushNow()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// --- LinkedIn search ------------------------------------------------------------------------

describe('reading LinkedIn people-search results', () => {
  it('reads names, links, headlines and locations without referring to anything outside itself', () => {
    const win = new JSDOM(
      `<!doctype html><html><body><main><ul>
        <li><a href="https://www.linkedin.com/in/ana-souza-12/?miniProfileUrn=x"><span aria-hidden="true">Ana Souza</span><span class="visually-hidden">View Ana Souza's profile</span></a>
            <div class="entity-result__primary-subtitle">Partner Director at Acme</div><div class="entity-result__secondary-subtitle">São Paulo, Brazil</div></li>
        <li><a href="/in/ana-souza-12/">dup</a></li>
        <li><a href="/in/headless/"><span aria-hidden="true">LinkedIn Member</span></a></li>
      </ul></main><a href="/in/me/">Me, outside main</a></body></html>`,
      { runScripts: 'outside-only' }
    ).window as unknown as { eval: (s: string) => unknown }
    expect(win.eval(peopleResultsScript()) as SearchResultRow[]).toEqual([
      { name: 'Ana Souza', url: 'https://www.linkedin.com/in/ana-souza-12/', headline: 'Partner Director at Acme', location: 'São Paulo, Brazil' }
    ])
  })

  it('builds the search URL', () => {
    expect(peopleSearchUrl('partner director', 2, ['S'])).toBe(
      'https://www.linkedin.com/search/results/people/?keywords=partner+director&origin=GLOBAL_SEARCH_HEADER&network=%5B%22S%22%5D&page=2'
    )
  })
})

// --- a chat turn ---------------------------------------------------------------------------

describe('a brief chat turn', () => {
  let dir: string
  let store: Store
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'brief-'))
    store = new Store(dir)
  })
  afterEach(() => {
    store.flushNow()
    rmSync(dir, { recursive: true, force: true })
  })

  it('plans straight away when the user asks it to build the rest', async () => {
    const phases: string[] = []
    const brain = new CampaignBrain({
      store,
      driver: {} as BrainDriver,
      claude: {
        setUsageContext: () => {},
        briefTurn: async ({ phase }: { phase: string }) => {
          phases.push(phase)
          return phase === 'collect'
            ? { reply: 'On it.', updates: {}, wantsPlan: true }
            : { reply: 'Here is the campaign…', updates: { tone: 'Plain', goal: 'overwrite attempt' }, wantsPlan: false }
        }
      } as never,
      governor: () => new Governor(store, { tier: 'premium', accountAgeDays: 400, dryRun: true }),
      trellus: () => null,
      inboxScanEnabled: () => true,
      linkedinFree: () => true,
      sender: () => ({}),
      log: () => {},
      notify: () => {},
      changed: () => {},
      sleep: async () => {}
    })
    const start = applyBriefUpdate(EMPTY_BRIEF, {}, { goal: 'Book calls' }, 'collect')
    const r = await brain.briefTurn({ messages: [{ role: 'user', text: 'build the rest' }], brief: start.brief, sources: start.sources, phase: 'collect', people: [] })
    expect(phases).toEqual(['collect', 'plan'])
    expect(r).toMatchObject({ reply: 'Here is the campaign…', phase: 'refine' })
    expect(r.brief).toMatchObject({ goal: 'Book calls', tone: 'Plain' })
    expect(r.sources).toEqual({ goal: 'user', tone: 'inferred' })
  })

  it('describes the list to the planner, with what Trellus says', () => {
    const s = peopleSummary([
      { name: 'A', title: 'CTO', company: 'X', linkedinUrl: 'u', transcript: '', contextKind: 'call', callDate: Date.UTC(2026, 9, 1), disposition: 'Bad time' },
      { name: 'B', title: '', company: '', linkedinUrl: 'v', transcript: '', contextKind: 'pointers' }
    ])
    expect(s).toMatch(/^2 people\. 1 have a recorded call; last dispositions: Bad time 1\./)
    expect(s).toContain('A, CTO at X (last call 2026-10-01, Bad time)')
  })
})
