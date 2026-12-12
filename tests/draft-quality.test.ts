// Drafts that read as written by a person, not a model.
//
// Three layers, each cheap, and each tested here:
//  1. The drafting prompt names the habits that give AI writing away (from the "humanizer" guide)
//     and ends with two self-checks (from the small-business outreach guide).
//  2. After drafting, a word check looks for those habits. A clean draft costs nothing more. A draft
//     with one gets exactly ONE targeted rewrite, kept only if it is better.
//  3. Whatever survives is flagged by the validator for a person to see.
//
// The part most worth pinning is PRECISION. Every false hit spends a model call and can hold a good
// draft for review, so ordinary human messages must pass untouched, and so must the prospect's own
// words, the user's product name, and a hand-written template.

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A fake CLI behind the real drafter: every prompt is recorded, every reply is scripted.
const fake = vi.hoisted(() => ({
  calls: [] as Array<{ system: string; prompt: string }>,
  replies: [] as Array<string | Error>
}))

vi.mock('../src/main/claude/backends.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/claude/backends.js')>()
  return {
    ...actual,
    makeBackend: () => ({
      id: 'claude',
      label: 'Claude Code',
      command: 'claude',
      reportsUsage: true,
      bin: 'claude',
      version: async () => '1.0.0',
      generate: async ({ system, prompt }: { system: string; prompt: string }) => {
        fake.calls.push({ system, prompt })
        const next = fake.replies.shift()
        // An auth error makes the drafter give up at once instead of retrying with backoff.
        if (next === undefined) throw new Error('auth error: the test ran out of scripted replies')
        if (next instanceof Error) throw next
        return { text: next, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 } }
      },
      account: () => null,
      notFoundHint: () => '',
      authHint: (m: string) => m
    })
  }
})

vi.mock('../src/main/humanize.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/humanize.js')>()
  return { ...actual, sleep: () => Promise.resolve(), nextActionDelayMs: () => 0, shouldDoNoiseAction: () => false }
})

import { AiCli } from '../src/main/claude/cli.js'
import type { Draft } from '../src/main/claude/cli.js'
import {
  AI_WRITING_EXAMPLES,
  aiWritingTells,
  draftTells,
  validateDraft,
  wordingSources
} from '../src/main/claude/validators.js'
import { CONNECTION_NOTE_MAX_CHARS } from '../src/main/limits.js'
import { Store } from '../src/main/store.js'
import { Governor } from '../src/main/governor.js'
import { DryRunDriver } from '../src/main/driver/dryrun.js'
import { CampaignRunner } from '../src/main/runner.js'
import type { Campaign, CampaignConfig, ProspectPost, ProspectState } from '../src/shared/types.js'

const reply = (message: string, confidence = 0.9): string => JSON.stringify({ message, confidence, concern: '' })

const CONFIG = {
  name: 'Reconnect',
  type: 'transcript',
  goal: 'Get a second conversation going with people whose call was cut short.',
  toneBrief: 'Plain and short. Never say crucial, game-changer or seamless.',
  styleGuide: null
} as unknown as CampaignConfig

beforeEach(() => {
  fake.calls.length = 0
  fake.replies.length = 0
})

describe('the AI-writing check', () => {
  it('leaves ordinary human outreach alone', () => {
    // Each of these is the kind of message the tool should send without a second call. Several use
    // words the guide lists but that people say all the time, which is why they are not checked.
    const human = [
      'Sam, you mentioned the migration slipped to March. Is the data mapping still the sticking point?',
      'Priya, saw you are hiring two Salesforce admins. We take on that kind of build work, would it help to talk this week?',
      'Hi Mark, the key thing from our call was the reporting backlog. Worth a 20 minute look at how we cleared ours?',
      'Rahul, your post on churn was a valuable read. How are you measuring it on the enterprise side?',
      'Anita, we run landscaping for three of the business parks near you. Would a quote for spring be useful?',
      'Leo, I can leverage the same template we used for Apex. Want me to send it over?',
      'Hey Jo, sorry the line dropped. Is Thursday better to finish the conversation about the pricing page?'
    ]
    for (const text of human) expect(aiWritingTells(text), text).toEqual([])
  })

  it('catches the vocabulary, the contrasts and the stock phrasing', () => {
    expect(aiWritingTells('Sam, I would love to delve into your onboarding.')).toEqual(['delve'])
    expect(aiWritingTells("Priya, it's not just a tool, it's a partner.")).toHaveLength(1)
    expect(aiWritingTells('Mark, this is not only faster but also cheaper.')).toHaveLength(1)
    expect(aiWritingTells("In today's fast-paced world, timing is crucial.")).toEqual(['crucial', "In today's fast-paced"])
    expect(aiWritingTells('Our platform serves as a single source of truth.')).toEqual(['serves as'])
  })

  it("excuses the prospect's own words", () => {
    const sources = wordingSources({ name: 'Sam Ruiz', context: 'Sam: honestly, getting the data clean is crucial for us.' })
    expect(aiWritingTells('Sam, you said clean data is crucial. We can help there.', sources)).toEqual([])
  })

  it('excuses a name, wherever it sits in the sentence', () => {
    // A company called Vibrant Health, mid-sentence.
    expect(aiWritingTells('Hi Sam, saw Vibrant Health is opening two clinics.')).toEqual([])
    // The user's own product, opening a sentence. Without the offer it would look like the verb.
    const offer = wordingSources({ name: 'Sam' }, { pitch: { brief: 'Elevate is a reconciliation tool for distributors.' } })
    expect(aiWritingTells('Sam, saw the new depots. Elevate cuts month-end close to a day.', offer)).toEqual([])
    expect(aiWritingTells('Sam, saw the new depots. Elevate cuts month-end close to a day.')).toEqual(['Elevate'])
  })

  it('does not let a name hide the same word used as a habit later on', () => {
    expect(aiWritingTells('Hi Sam, Vibrant Health has a vibrant team.')).toEqual(['vibrant'])
  })

  it('never takes the tone notes as source material, since that is where the user lists words to avoid', () => {
    // The offer side only counts capitalised names. "never say crucial" excuses nothing.
    const sources = wordingSources({ name: 'Sam' }, { goal: 'We help teams ship. Never say crucial.' })
    expect(aiWritingTells('Sam, timing is crucial here.', sources)).toEqual(['crucial'])
  })

  it('the drafting rewrite also fixes the stock phrases and the filler asks', () => {
    expect(draftTells('Hi Sam, I wanted to reach out. Worth a quick chat?')).toEqual(['I wanted to reach out', 'quick chat'])
  })
})

describe('what the prompt forbids is what the check catches', () => {
  it('every word and phrase shown to the drafter is caught', () => {
    for (const phrase of AI_WRITING_EXAMPLES) {
      expect(aiWritingTells(`Hi Sam, ${phrase} here.`), phrase).not.toEqual([])
    }
  })

  it('the prompts interpolate the list rather than restating it', () => {
    const cli = readFileSync(join(process.cwd(), 'src/main/claude/cli.ts'), 'utf8')
    expect(cli.split('AI_WRITING_EXAMPLES.map').length - 1).toBe(4) // messages, job-post replies, comments, posts
  })
})

describe('the validator', () => {
  const base = {
    kind: 'direct-message' as const,
    confidence: 0.95,
    concern: '',
    transcript: 'We spoke about the migration.',
    prospectName: 'Sam Ruiz'
  }

  it('holds an AI draft that still reads as AI-written for review', () => {
    const r = validateDraft({ ...base, text: 'Sam, getting the migration right is crucial. Worth a look at our plan?' })
    expect(r.ok).toBe(true)
    expect(r.flagged).toBe(true)
    expect(r.findings.some((f) => f.severity === 'review' && /"crucial".*AI-written/.test(f.message))).toBe(true)
  })

  it("never judges the user's own template for it", () => {
    const r = validateDraft({ ...base, text: 'Sam, we enhance migration plans for teams like yours. Worth a look?', authoredBy: 'user' })
    expect(r.flagged).toBe(false)
  })

  it('still flags the stock phrases in a template, exactly as before', () => {
    const r = validateDraft({ ...base, text: 'Sam, I wanted to reach out about the migration.', authoredBy: 'user' })
    expect(r.findings.some((f) => /I wanted to reach out/.test(f.message))).toBe(true)
  })

  it('is not excused by the tone notes in the wider grounding', () => {
    const r = validateDraft({
      ...base,
      text: 'Sam, timing is crucial for the migration. Worth a look at our plan?',
      extraGrounding: 'Plain and short. Never say crucial.'
    })
    expect(r.findings.some((f) => /"crucial"/.test(f.message))).toBe(true)
  })
})

describe('the drafter', () => {
  const draft = (cli: AiCli, transcript = 'We spoke briefly. Sam was driving and asked me to call back.'): Promise<Draft> =>
    cli.draftFromTranscript({
      name: 'Sam Ruiz',
      title: 'Head of Ops',
      company: 'Mojo',
      transcript,
      config: CONFIG,
      target: 'direct-message'
    })

  it('tells the model which habits to avoid, and to check its own work', async () => {
    fake.replies.push(reply('Sam, sorry I caught you driving. Is Thursday better for the rest of that call?'))
    await draft(new AiCli())
    const system = fake.calls[0]!.system
    expect(system).toContain('WRITE LIKE A PERSON, NOT LIKE AI')
    expect(system).toContain('"delve"')
    expect(system).toContain('could go to someone else with only the name changed')
    expect(system).toContain('never invent a detail to make it look personal')
  })

  it('spends nothing extra on a clean draft', async () => {
    fake.replies.push(reply('Sam, sorry I caught you driving. Is Thursday better for the rest of that call?'))
    const d = await draft(new AiCli())
    expect(fake.calls).toHaveLength(1)
    expect(d.message).toMatch(/Thursday/)
  })

  it('rewrites a draft that reads as AI-written, once, naming exactly what to fix', async () => {
    fake.replies.push(reply('Sam, finishing our call is crucial. Is Thursday better?'))
    fake.replies.push(reply('Sam, sorry I caught you driving. Is Thursday better for the rest of that call?'))
    const d = await draft(new AiCli())
    expect(fake.calls).toHaveLength(2)
    expect(fake.calls[1]!.prompt).toContain('YOUR PREVIOUS DRAFT NEEDS ONE FIX')
    expect(fake.calls[1]!.prompt).toContain('"crucial"')
    expect(d.message).not.toMatch(/crucial/)
  })

  it('keeps the original when the rewrite is no better, and does not try again', async () => {
    fake.replies.push(reply('Sam, finishing our call is crucial. Is Thursday better?'))
    fake.replies.push(reply('Sam, finishing our call is pivotal. Is Thursday better?'))
    const d = await draft(new AiCli())
    expect(fake.calls).toHaveLength(2)
    expect(d.message).toMatch(/crucial/)
  })

  it('keeps the original when the rewrite call fails, so polishing never costs a draft', async () => {
    fake.replies.push(reply('Sam, finishing our call is crucial. Is Thursday better?'))
    fake.replies.push(new Error('auth error'))
    const d = await draft(new AiCli())
    expect(d.message).toMatch(/crucial/)
  })

  it('does not rewrite words the prospect used themselves', async () => {
    fake.replies.push(reply('Sam, you said the cutover date is crucial. Is Thursday better to plan it?'))
    await draft(new AiCli(), 'Sam said the cutover date is crucial and asked me to call back.')
    expect(fake.calls).toHaveLength(1)
  })

  it('also rewrites a filler ask', async () => {
    fake.replies.push(reply('Sam, sorry I caught you driving. Worth a quick chat this week?'))
    fake.replies.push(reply('Sam, sorry I caught you driving. Is Thursday better for the rest of that call?'))
    const d = await draft(new AiCli())
    expect(fake.calls[1]!.prompt).toContain('"quick chat"')
    expect(d.message).toMatch(/Thursday/)
  })

  it('gives a research-notes connection note the same over-length retry as every other note', async () => {
    // This path used to call the model directly, so an over-long note was held for review untried.
    fake.replies.push(reply(`Sam, ${'saw the depot expansion and the new hiring plan. '.repeat(8)}Worth a look?`))
    fake.replies.push(reply('Sam, saw the depot expansion. We run that kind of rollout, worth a look?'))
    const d = await new AiCli().draftFromTranscript({
      name: 'Sam Ruiz',
      company: 'Mojo',
      transcript: 'Mojo is opening two new depots this quarter.',
      contextKind: 'pointers',
      config: CONFIG,
      target: 'connection-note'
    })
    expect(fake.calls).toHaveLength(2)
    expect(fake.calls[1]!.prompt).toContain('TOO LONG')
    expect(d.message.length).toBeLessThanOrEqual(CONNECTION_NOTE_MAX_CHARS)
  })

  it('rewrites a public comment, but not for words taken from the post', async () => {
    const post = { id: 'p1', text: 'Proud of our vibrant team for shipping the new depot app.', url: 'https://x' } as unknown as ProspectPost
    const comment = (message: string): string => JSON.stringify({ message, confidence: 0.9, concern: '', summary: 's', intent: 'i' })

    fake.replies.push(comment('Congratulations Sam, a vibrant team indeed.'))
    await new AiCli().draftComment({ name: 'Sam Ruiz', post })
    expect(fake.calls).toHaveLength(1)

    fake.calls.length = 0
    fake.replies.push(comment('Congratulations Sam, love to delve into how you built it.'))
    fake.replies.push(comment('Congratulations Sam. How long did the build take?'))
    const d = await new AiCli().draftComment({ name: 'Sam Ruiz', post })
    expect(fake.calls).toHaveLength(2)
    expect(d.message).toMatch(/How long/)
  })
})

describe('in a campaign', () => {
  const WED_11AM = new Date('2025-06-04T11:00:00+05:30').getTime()
  let dir: string
  let store: Store
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'quality-'))
    store = new Store(dir, () => WED_11AM)
  })
  afterEach(() => {
    store.flushNow()
    rmSync(dir, { recursive: true, force: true })
  })

  function campaign(config: Partial<CampaignConfig>, state: ProspectState): Campaign {
    const c = store.createCampaign({
      status: 'draft',
      haltReason: null,
      config: {
        name: 'Q',
        goal: 'Connect.',
        toneBrief: '',
        styleGuide: null,
        dryRun: true,
        withdrawStaleInvites: false,
        withdrawOlderThanDays: 30,
        actions: { messaging: true, likes: false, comments: false },
        ...config
      } as CampaignConfig
    })
    store.addProspects([
      {
        campaignId: c.id,
        name: 'Mark Anderson',
        title: 'Lead',
        company: 'Mojo',
        linkedinUrl: 'https://www.linkedin.com/in/markrobertanderson/',
        transcript: 'We spoke briefly about the reporting backlog.',
        contextKind: 'call' as const,
        state,
        status: 'pending' as const,
        connectionNote: null,
        directMessage: null,
        confidence: null,
        approved: false,
        reviewReason: null,
        sentAt: null
      }
    ])
    return c
  }

  function runner(drafted: Draft): CampaignRunner {
    return new CampaignRunner({
      store,
      governor: new Governor(store, { tier: 'sales-navigator', accountAgeDays: 400, now: () => WED_11AM, dryRun: true }),
      driver: new DryRunDriver(() => {}),
      withdrawDriver: { withdrawStalePendingInvites: async () => [] } as unknown as import('../src/main/driver/driver.js').LinkedInDriver,
      claude: {
        setUsageContext: () => {},
        setModel: () => {},
        providerLabel: 'Claude Code',
        draftFromTranscript: async (): Promise<Draft> => drafted,
        draftThreadReply: async (): Promise<Draft> => drafted
      } as unknown as AiCli,
      tier: 'sales-navigator',
      log: () => {},
      onProspectUpdate: () => {},
      onProgress: () => {}
    })
  }

  it("sends a hand-written template that uses one of the words, because it is the user's own", async () => {
    const c = campaign({ type: 'generic', genericTemplate: 'Hi {{firstName}}, we enhance reporting for ops teams. Open to a look?' }, 'not-connected')
    await runner({ message: 'unused', confidence: 1, concern: '' }).run(c)
    expect(store.listProspects(c.id)[0]!.status).toBe('sent')
  })

  it('holds an AI draft that still has one after its rewrite, and says why', async () => {
    const c = campaign({ type: 'transcript' }, 'connected-no-thread')
    await runner({ message: 'Mark, clearing the reporting backlog is crucial. Is Thursday good?', confidence: 0.95, concern: '' }).run(c)
    const p = store.listProspects(c.id)[0]!
    expect(p.status).toBe('needs-review')
    expect(p.reviewReason).toMatch(/"crucial".*AI-written/)
  })
})
