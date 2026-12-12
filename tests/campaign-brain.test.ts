// The Campaign brain: inbox scanner, reply planner, do-not-contact, tool memory and the campaign
// chat's Apollo steps.
//
// What these pin is the plan's safety shape (OVERVIEW §15a): only campaign prospects' conversations
// are opened, a reply stops every queued message to that person, a "not interested" is never
// contacted again by any campaign, an approved answer goes out hours later through the governor,
// Apollo credits are spent only on ids handed in, and the chat creates nothing by itself.

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'

vi.mock('../src/main/humanize.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/humanize.js')>()
  return { ...actual, sleep: () => Promise.resolve(), nextActionDelayMs: () => 0, shouldDoNoiseAction: () => false }
})

import { conversationListScript, type ConversationRow } from '../src/main/driver/inbox-list.js'
import { matchUnreadConversations, newMessagesFromThem, normalizeName, replyRule, replySendTime } from '../src/shared/inbox.js'
import { memorySummary, personaOutcomes, describeOutcome } from '../src/shared/memory.js'
import { CampaignBrain, htmlToText, type BrainDriver } from '../src/main/brain.js'
import { Store } from '../src/main/store.js'
import { Governor } from '../src/main/governor.js'
import { DryRunDriver } from '../src/main/driver/dryrun.js'
import { CampaignRunner } from '../src/main/runner.js'
import { EMPTY_BRIEF } from '../src/shared/brief.js'
import type { AiCli, Draft } from '../src/main/claude/cli.js'
import type { Campaign, CampaignConfig, Prospect, ProspectState } from '../src/shared/types.js'

const WED_11AM = new Date('2025-06-04T11:00:00+05:30').getTime()
const HOUR = 3_600_000

let dir: string
let store: Store
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brain-'))
  store = new Store(dir, () => WED_11AM)
})
afterEach(() => {
  store.flushNow()
  rmSync(dir, { recursive: true, force: true })
})

const CONFIG = { name: 'Q', type: 'transcript', goal: 'Talk partnerships.', toneBrief: '', styleGuide: null, dryRun: true, withdrawStaleInvites: false, withdrawOlderThanDays: 30 } as unknown as CampaignConfig

function seed(people: Array<{ name: string; slug: string; sentAt?: number | null; persona?: string; status?: Prospect['status']; state?: ProspectState }>, config = CONFIG): Campaign {
  const c = store.createCampaign({ status: 'draft', haltReason: null, config })
  store.addProspects(
    people.map((p) => ({
      campaignId: c.id,
      name: p.name,
      title: 'Head of Partnerships',
      company: 'Acme',
      linkedinUrl: `https://www.linkedin.com/in/${p.slug}/`,
      transcript: '',
      contextKind: 'pointers' as const,
      state: p.state ?? ('connected-no-thread' as ProspectState),
      status: p.status ?? ('sent' as const),
      connectionNote: null,
      directMessage: null,
      confidence: null,
      approved: false,
      reviewReason: null,
      sentAt: p.sentAt === undefined ? WED_11AM - 48 * HOUR : p.sentAt,
      persona: p.persona
    }))
  )
  return c
}

// --- the conversation list, read in a page ---------------------------------------------

describe('reading the /messaging/ conversation list', () => {
  const page = (body: string): JSDOM['window'] & { eval: (s: string) => unknown } =>
    new JSDOM(`<!doctype html><html><body>${body}</body></html>`, { runScripts: 'outside-only' }).window as never

  it('reads names, previews and unread state without referring to anything outside itself', () => {
    const win = page(`
      <ul>
        <li class="msg-conversation-listitem msg-conversation-card__convo-item-container--unread">
          <a href="/messaging/thread/2-abc==/"><h3 class="msg-conversation-listitem__participant-names">Priya Nair</h3>
          <p class="msg-conversation-card__message-snippet">Priya: Sounds interesting, tell me more</p></a>
        </li>
        <li class="msg-conversation-listitem">
          <a href="/messaging/thread/2-def==/?x=1"><img alt="Rahul Menon's profile picture"><p>You: Thanks!</p></a>
        </li>
        <li><a href="/in/someone/">not a conversation</a></li>
      </ul>`)
    const rows = win.eval(conversationListScript()) as ConversationRow[]
    expect(rows).toEqual([
      { name: 'Priya Nair', preview: 'Priya: Sounds interesting, tell me more', unread: true, threadUrl: 'https://www.linkedin.com/messaging/thread/2-abc==/' },
      { name: 'Rahul Menon', preview: 'You: Thanks!', unread: false, threadUrl: 'https://www.linkedin.com/messaging/thread/2-def==/' }
    ])
  })

  it('spots an unread badge or label inside the row, and never lists one thread twice', () => {
    const win = page(`
      <li><a href="/messaging/thread/2-a/"><h3>Jo Bloggs</h3><span class="notification-badge notification-badge--show">1</span></a>
          <a href="/messaging/thread/2-a/">again</a></li>
      <li><a href="/messaging/thread/2-b/" aria-label="Unread conversation with Sam"><h3>Sam Ruiz</h3></a></li>`)
    const rows = win.eval(conversationListScript()) as ConversationRow[]
    expect(rows.map((r) => [r.name, r.unread])).toEqual([
      ['Jo Bloggs', true],
      ['Sam Ruiz', true]
    ])
  })
})

// --- matching and the rules -------------------------------------------------------------

describe('matching conversations to campaign prospects', () => {
  it('strips the decorations LinkedIn adds to names', () => {
    expect(normalizeName('Dr. Jane Doe, MBA (she/her) 🚀')).toBe('jane doe')
    expect(normalizeName('José  Álvarez')).toBe('jose alvarez')
  })

  it('opens only unread conversations with people a campaign actually contacted', () => {
    seed([
      { name: 'Priya Nair', slug: 'priya' },
      { name: 'Never Sent', slug: 'never', sentAt: null, status: 'pending' }
    ])
    const rows = [
      { name: 'Priya Nair', unread: true },
      { name: 'Priya Nair, PMP', unread: false },
      { name: 'Never Sent', unread: true },
      { name: 'My Friend', unread: true }
    ]
    const m = matchUnreadConversations(rows, store.allProspects())
    expect(m.map((x) => x.prospect.name)).toEqual(['Priya Nair'])
  })

  it('picks the most recently contacted prospect when two share a name', () => {
    seed([{ name: 'Sam Lee', slug: 'old', sentAt: WED_11AM - 100 * HOUR }])
    seed([{ name: 'Sam Lee', slug: 'new', sentAt: WED_11AM - 2 * HOUR }])
    expect(matchUnreadConversations([{ name: 'Sam Lee', unread: true }], store.allProspects())[0]!.prospect.linkedinUrl).toContain('/new/')
  })

  it('takes only what they wrote after our last message', () => {
    expect(
      newMessagesFromThem([
        { fromThem: true, text: 'old question' },
        { fromThem: false, text: 'our note' },
        { fromThem: true, text: 'Sounds good' },
        { fromThem: true, text: 'When?' }
      ])
    ).toEqual(['Sounds good', 'When?'])
    expect(newMessagesFromThem([{ fromThem: true, text: 'They wrote first' }])).toEqual(['They wrote first'])
  })

  it('applies one fixed rule per kind of reply', () => {
    expect(replyRule('interested', 0)).toMatchObject({ status: 'review', keepDraft: true, doNotContact: false })
    expect(replyRule('not-interested', 0)).toMatchObject({ status: 'closed', doNotContact: true, keepDraft: false })
    expect(replyRule('not-now', 0, 90).followUpAt).toBe(90 * 86_400_000)
    expect(replyRule('out-of-office', 0).followUpAt).toBe(7 * 86_400_000)
    expect(replyRule('wrong-person', 0).status).toBe('review')
  })

  it('never sends an answer seconds after their reply', () => {
    const now = WED_11AM
    expect(replySendTime(now, now, null, () => 0)).toBe(now + 2 * HOUR)
    expect(replySendTime(now, now - 10 * HOUR, null, () => 0)).toBe(now + 20 * 60_000)
    expect(replySendTime(now, now - 10 * HOUR, now - 10 * 60_000, () => 1)).toBe(now - 10 * 60_000 + 2 * HOUR)
  })
})

// --- store: inbox, do-not-contact, handoff ----------------------------------------------

describe('the inbox store', () => {
  const item = (prospectId: string, messages: string[]) => ({
    prospectId,
    campaignId: 'c',
    name: 'P',
    linkedinUrl: 'https://www.linkedin.com/in/p/',
    messages,
    detectedAt: 1,
    status: 'review' as const,
    category: null,
    reason: '',
    draft: '',
    warnings: []
  })

  it('never adds the same reply twice', () => {
    expect(store.addInboxItem(item('p1', ['Hi  there']))).not.toBeNull()
    expect(store.addInboxItem(item('p1', ['Hi there']))).toBeNull()
    expect(store.addInboxItem(item('p1', ['Hi there', 'and more']))).not.toBeNull()
  })

  it('blocks campaigns from anyone who replied or is on the do-not-contact list', () => {
    expect(store.contactBlock('https://www.linkedin.com/in/p/')).toBeNull()
    store.addInboxItem(item('p1', ['yes']))
    expect(store.contactBlock('https://www.linkedin.com/in/p/')).toMatch(/replied/)
    store.addDoNotContact({ linkedinUrl: 'https://www.linkedin.com/in/x/', name: 'X', reason: 'said no' })
    expect(store.contactBlock('https://www.linkedin.com/in/x/')).toMatch(/do-not-contact/)
  })

  it('hands a planned campaign to the builder exactly once', () => {
    store.setChatHandoff({ draft: { name: 'A' }, prospects: [] })
    expect(store.takeChatHandoff()?.draft.name).toBe('A')
    expect(store.takeChatHandoff()).toBeNull()
  })
})

describe('a campaign skips people who replied or said no', () => {
  it('marks them skipped with the reason and sends nothing', async () => {
    const c = seed(
      [
        { name: 'Said No', slug: 'no', sentAt: null, status: 'pending', state: 'not-connected' },
        { name: 'Replied', slug: 'replied', sentAt: null, status: 'pending', state: 'not-connected' }
      ],
      { ...CONFIG, type: 'generic', genericTemplate: 'Hi {{firstName}}, worth a look?', actions: { messaging: true, likes: false, comments: false } } as CampaignConfig
    )
    store.addDoNotContact({ linkedinUrl: 'https://www.linkedin.com/in/no/', name: 'Said No', reason: 'said they were not interested' })
    const replied = store.listProspects(c.id).find((p) => p.name === 'Replied')!
    store.addInboxItem({ prospectId: 'other', campaignId: 'x', name: 'Replied', linkedinUrl: replied.linkedinUrl, messages: ['hi'], detectedAt: 1, status: 'review', category: null, reason: '', draft: '', warnings: [] })
    const runner = new CampaignRunner({
      store,
      governor: new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM, dryRun: true }),
      driver: new DryRunDriver(() => {}),
      withdrawDriver: { withdrawStalePendingInvites: async () => [] } as never,
      claude: { setUsageContext: () => {}, setModel: () => {}, providerLabel: 'Claude Code' } as unknown as AiCli,
      tier: 'sales-navigator',
      log: () => {},
      onProspectUpdate: () => {},
      onProgress: () => {}
    })
    await runner.run(c)
    const after = store.listProspects(c.id)
    expect(after.map((p) => p.status)).toEqual(['skipped', 'skipped'])
    expect(after[0]!.reviewReason).toMatch(/do-not-contact/)
    expect(after[1]!.reviewReason).toMatch(/replied/)
  })
})

// --- the scanner and planner, end to end with a fake LinkedIn and a fake Claude ------------

describe('the inbox scanner and reply planner', () => {
  function brainWith(opts: {
    rows: Array<{ name: string; unread: boolean }>
    threads: Record<string, Array<{ fromThem: boolean; text: string }>>
    plans: Record<string, { category: string; reply: string; followUpInDays?: number }>
    now?: () => number
    live?: boolean
  }) {
    const opened: string[] = []
    const sent: Array<{ url: string; text: string }> = []
    const driver: BrainDriver = {
      readInboxList: async () => ({ rows: opts.rows.map((r) => ({ ...r, preview: '', threadUrl: `https://www.linkedin.com/messaging/thread/${r.name}/` })) }),
      readThreadFresh: async (url) => {
        opened.push(url)
        return opts.threads[url] ?? null
      },
      sendMessage: async (url, text) => {
        sent.push({ url, text })
        return { ok: true }
      }
    }
    const claude = {
      setUsageContext: () => {},
      planReply: async ({ name }: { name: string }) => ({ ...opts.plans[name]!, reason: 'because' })
    } as unknown as ConstructorParameters<typeof CampaignBrain>[0]['claude']
    const notes: string[] = []
    const brain = new CampaignBrain({
      store,
      driver,
      claude,
      // The app hands the brain a LIVE governor; a dry-run one records nothing.
      governor: () =>
        new Governor(store, {
          tier: 'sales-navigator',
          accountAgeDays: 400,
          now: () => WED_11AM,
          dryRun: !opts.live,
          schedule: { timeZone: 'Asia/Kolkata', startHour: 9, endHour: 18 }
        }),
      trellus: () => null,
      inboxScanEnabled: () => true,
      linkedinFree: () => true,
      sender: () => ({ name: 'Shreyansh', company: 'Genetrix' }),
      log: () => {},
      notify: (t) => notes.push(t),
      changed: () => {},
      sleep: async () => {},
      now: opts.now ?? (() => WED_11AM)
    })
    return { brain, opened, sent, notes }
  }

  const URL = (s: string): string => `https://www.linkedin.com/in/${s}/`

  it('opens only campaign prospects, drafts answers for review, and closes the door on a no', async () => {
    seed([{ name: 'Priya Nair', slug: 'priya' }, { name: 'Rahul Menon', slug: 'rahul' }])
    const { brain, opened, notes } = brainWith({
      rows: [
        { name: 'Priya Nair', unread: true },
        { name: 'Rahul Menon', unread: true },
        { name: 'A Client', unread: true }
      ],
      threads: {
        [URL('priya')]: [{ fromThem: false, text: 'Our note' }, { fromThem: true, text: 'Tell me more?' }],
        [URL('rahul')]: [{ fromThem: false, text: 'Our note' }, { fromThem: true, text: 'Not interested, thanks.' }]
      },
      plans: {
        'Priya Nair': { category: 'interested', reply: 'Happy to, Priya. Does Thursday work for a short call?' },
        'Rahul Menon': { category: 'not-interested', reply: '' }
      }
    })
    const res = await brain.scanInbox('manual')
    expect(res).toMatchObject({ ok: true, newReplies: 2 })
    expect(opened).toEqual([URL('priya'), URL('rahul')])
    const inbox = store.listInbox()
    const priya = inbox.find((i) => i.name === 'Priya Nair')!
    expect(priya).toMatchObject({ status: 'review', category: 'interested', messages: ['Tell me more?'] })
    expect(priya.draft).toMatch(/Thursday/)
    expect(inbox.find((i) => i.name === 'Rahul Menon')).toMatchObject({ status: 'closed', category: 'not-interested', draft: '' })
    expect(store.contactBlock(URL('rahul'))).toMatch(/do-not-contact/)
    expect(notes).toEqual(['Replies waiting'])

    // A second check of the same unchanged replies adds nothing.
    expect((await brain.scanInbox('manual')).newReplies).toBe(0)
    expect(store.listInbox()).toHaveLength(2)
  })

  it('sends an approved answer only when it is due, through the governor, and only once', async () => {
    seed([{ name: 'Priya Nair', slug: 'priya' }])
    let now = WED_11AM
    const { brain, sent } = brainWith({
      rows: [{ name: 'Priya Nair', unread: true }],
      threads: { [URL('priya')]: [{ fromThem: false, text: 'Our note' }, { fromThem: true, text: 'Interested' }] },
      plans: { 'Priya Nair': { category: 'interested', reply: 'Great, Priya. Does Thursday suit?' } },
      now: () => now,
      live: true
    })
    await brain.scanInbox('manual')
    const id = store.listInbox()[0]!.id
    const ok = brain.approve(id, 'Great, Priya. Does Thursday suit you?')
    expect(ok.sendAfter).toBeGreaterThanOrEqual(WED_11AM + 2 * HOUR)
    expect(await brain.sendDueReply()).toBe(false)
    expect(sent).toHaveLength(0)
    now = ok.sendAfter! + 1
    expect(await brain.sendDueReply()).toBe(true)
    expect(sent).toEqual([{ url: URL('priya'), text: 'Great, Priya. Does Thursday suit you?' }])
    expect(store.getInboxItem(id)!.status).toBe('sent')
    expect(store.countActionsSince('message', 0)).toBe(1)
    expect(await brain.sendDueReply()).toBe(false)
  })

  it('never touches LinkedIn from the background tick while something else holds the window', async () => {
    seed([{ name: 'Priya Nair', slug: 'priya' }])
    let free = false
    const opened: string[] = []
    const brain = new CampaignBrain({
      store,
      driver: {
        readInboxList: async () => {
          opened.push('inbox')
          return { rows: [] }
        },
        readThreadFresh: async () => null,
        sendMessage: async () => ({ ok: true })
      },
      claude: { setUsageContext: () => {} } as never,
      governor: () => new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM, dryRun: true }),
      trellus: () => null,
      inboxScanEnabled: () => true,
      linkedinFree: () => free,
      sender: () => ({}),
      log: () => {},
      notify: () => {},
      changed: () => {},
      sleep: async () => {},
      now: () => WED_11AM
    })
    store.setInboxMeta({ nextScanAt: WED_11AM - 1 })
    await brain.tick()
    expect(opened).toEqual([])
    // Between a run's prospects the runner is the caller, so the window is the brain's to use.
    await brain.tick({ insideRun: true })
    expect(opened).toEqual(['inbox'])
    free = true
  })

  it('brings a "not now" back as a drafted follow-up when its date arrives', async () => {
    seed([{ name: 'Priya Nair', slug: 'priya' }])
    let now = WED_11AM
    const { brain } = brainWith({
      rows: [{ name: 'Priya Nair', unread: true }],
      threads: { [URL('priya')]: [{ fromThem: false, text: 'Our note' }, { fromThem: true, text: 'Busy until next month' }] },
      plans: { 'Priya Nair': { category: 'not-now', reply: 'Hi Priya, checking back as promised.', followUpInDays: 30 } },
      now: () => now
    })
    await brain.scanInbox('manual')
    const item = store.listInbox()[0]!
    expect(item).toMatchObject({ status: 'waiting', draft: '' })
    expect(await brain.prepareDueFollowUps()).toBe(0)
    now = item.followUpAt! + 1
    expect(await brain.prepareDueFollowUps()).toBe(1)
    expect(store.getInboxItem(item.id)).toMatchObject({ status: 'review', category: 'not-now' })
    expect(store.getInboxItem(item.id)!.draft).toMatch(/Priya/)
  })
})

// --- memory ---------------------------------------------------------------------------

describe('tool memory', () => {
  it('labels small samples "too early to tell" and counts outcomes per persona', () => {
    seed(Array.from({ length: 25 }, (_, i) => ({ name: `P${i}`, slug: `p${i}`, persona: 'Partner directors' })))
    seed([{ name: 'C1', slug: 'c1', persona: 'CTOs' }])
    const ps = store.allProspects()
    const inbox = [
      { prospectId: ps[0]!.id, category: 'interested' },
      { prospectId: ps[1]!.id, category: 'not-interested' }
    ] as never
    const o = personaOutcomes(ps, inbox, [{ prospectId: ps[2]!.id, accepted: true }])
    const pd = o.find((x) => x.persona === 'Partner directors')!
    expect(pd).toMatchObject({ sent: 25, accepted: 1, replied: 2, interested: 1, notInterested: 1, tooEarly: false })
    expect(describeOutcome(o.find((x) => x.persona === 'CTOs')!)).toMatch(/too early to tell/)
  })

  it('gives a planning call only the relevant parts, and keeps it short', () => {
    const summary = memorySummary(
      {
        company: { website: 'genetrix.tech', websiteSummary: 'Salesforce delivery partner.', notes: 'Never approach Accenture.', updatedAt: 0 },
        personas: [
          { id: '1', name: 'Partnership directors', who: 'Salesforce partner companies in South America', whyTheyCare: '', angle: 'capacity', createdAt: 0 },
          { id: '2', name: 'Bakery owners', who: 'Small bakeries in Ohio', whyTheyCare: '', angle: 'flour', createdAt: 0 }
        ],
        intelligence: [],
        outcomes: [{ persona: 'Partnership directors', sent: 4, accepted: 0, replied: 1, interested: 1, notInterested: 0, tooEarly: true }]
      },
      'Salesforce partners in South America'
    )
    expect(summary).toMatch(/Never approach Accenture/)
    expect(summary).toMatch(/Partnership directors/)
    expect(summary).toMatch(/too early to tell/)
    expect(summary).not.toMatch(/Bakery/)
    expect(memorySummary({ company: { website: '', websiteSummary: 'x'.repeat(9000), notes: '', updatedAt: 0 }, personas: [], intelligence: [], outcomes: [] }, 'y').length).toBeLessThanOrEqual(3500)
  })
})

// --- the chat's last steps ---------------------------------------------------------------

describe('the campaign chat hand-off', () => {
  function plainBrain(): CampaignBrain {
    return new CampaignBrain({
      store,
      driver: {} as BrainDriver,
      claude: {} as never,
      governor: () => new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM, dryRun: true }),
      trellus: () => null,
      inboxScanEnabled: () => true,
      linkedinFree: () => true,
      sender: () => ({}),
      log: () => {},
      notify: () => {},
      changed: () => {},
      sleep: async () => {}
    })
  }

  it('leaves out people already in a campaign or on the do-not-contact list', () => {
    seed([{ name: 'Old', slug: 'old' }])
    store.addDoNotContact({ linkedinUrl: 'https://www.linkedin.com/in/no/', name: 'No', reason: 'said no' })
    const row = (name: string, url: string) => ({ name, title: '', company: '', linkedinUrl: url, transcript: '', contextKind: 'pointers' as const })
    const r = plainBrain().newProspectsOnly([row('Old', 'linkedin.com/in/old'), row('No', 'https://www.linkedin.com/in/no'), row('New', 'https://linkedin.com/in/new/')])
    expect(r.duplicates).toBe(2)
    expect(r.accepted.map((a) => a.linkedinUrl)).toEqual(['https://www.linkedin.com/in/new/'])
  })

  it('remembers a finished brief as a persona and a plan, without creating anything', () => {
    const { persona, intelligenceId } = plainBrain().rememberBrief(
      { ...EMPTY_BRIEF, name: 'SA partners', audience: 'Salesforce partners in South America', goal: 'Open partnerships', offer: 'Delivery capacity', type: 'pitch' },
      'linkedin',
      'Salesforce partners in South America'
    )
    expect(persona).toBe('SA partners')
    expect(store.listCampaigns()).toHaveLength(0)
    expect(store.listPersonas()[0]).toMatchObject({ name: 'SA partners', who: 'Salesforce partners in South America' })
    const intel = store.listIntelligence()[0]!
    expect(intel).toMatchObject({ id: intelligenceId, source: 'linkedin' })
    expect(intel.questions.find((q) => q.id === 'offer')?.answer).toBe('Delivery capacity')
  })

  it('a created campaign carries each person\'s persona', () => {
    const index = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf8')
    const seg = index.slice(index.indexOf('private createCampaignWith'), index.indexOf('private async chatStep'))
    expect(seg).toContain('persona: p.persona')
  })

  it('reads plain text out of a web page', () => {
    expect(htmlToText('<html><style>a{}</style><script>x()</script><h1>We build</h1> <p>Salesforce&nbsp;&amp; data</p></html>')).toBe('We build Salesforce & data')
  })
})

// keep the Draft type import used (the runner test above relies on its shape)
export type _D = Draft
