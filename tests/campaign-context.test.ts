// The single campaign-context box: what it reads, what it hands the drafter, and the prompt that
// fills it.
//
// The box replaced nine separate inputs, and everything those inputs fed — the drafting prompt, the
// proof whitelist the validator checks claims against, the never-say override, the post-relevance
// judgement — now depends on this parse being right. A section the parser misses is an instruction
// the campaign silently ignores, so the failure modes worth pinning are the ones real assistants
// produce: decorated headings, chatty sign-offs, "None.", and paraphrased section names.

import { describe, expect, it } from 'vitest'
import {
  PROMPT_MARKER,
  buildContextPrompt,
  composeCampaignContext,
  contextToConfig,
  looksLikeThePrompt,
  parseCampaignContext
} from '../src/shared/campaign-context.js'
import { pitchBlock, stripDashes } from '../src/main/claude/cli.js'

/** What a good assistant answer looks like, built from the user's real Dreamforce campaign. */
const DREAMFORCE = `CAMPAIGN GOAL:
Meet Salesforce Marketing Cloud teams who will be at Dreamforce, for a short coffee with our founder Aman.

WHAT WE OFFER:
Genetrix implements and runs Marketing Cloud, Data Cloud and Agentforce for teams that need delivery capacity.

CLAIMS WE CAN MAKE:
None.

NEVER SAY:
Do not say I am attending. Aman is attending, not me.
Do not mention that we are Braze partners.

THE ASK:
Would a 20-minute coffee with Aman between sessions be useful?

TONE AND FORMAT:
Warm and brief. Two or three short paragraphs with a blank line between them.

POSTS TO LIKE:
Posts about their Salesforce stack or a project they shipped.

POSTS TO COMMENT ON:
Only posts where they describe a problem they solved.

HOW COMMENTS SHOULD SOUND:
Curious and specific. Never a pitch.`

describe('parseCampaignContext', () => {
  it('reads every section of a well-formed answer', () => {
    const p = parseCampaignContext(DREAMFORCE)
    expect(p.freeform).toBe(false)
    expect(p.goal).toMatch(/coffee with our founder Aman/)
    expect(p.offer).toMatch(/Marketing Cloud, Data Cloud and Agentforce/)
    expect(p.avoid).toMatch(/Aman is attending, not me/)
    expect(p.avoid).toMatch(/Braze partners/)
    expect(p.ask).toMatch(/20-minute coffee/)
    expect(p.tone).toMatch(/blank line between them/)
    expect(p.likeCriteria).toMatch(/Salesforce stack/)
    expect(p.commentCriteria).toMatch(/problem they solved/)
    expect(p.commentStyle).toMatch(/Never a pitch/)
  })

  it('treats "None." as an empty section rather than as content', () => {
    // Otherwise the word "None." becomes the proof whitelist, and the drafter is told it has a
    // verified claim to make.
    expect(parseCampaignContext(DREAMFORCE).proof).toBe('')
    expect(parseCampaignContext('NEVER SAY:\nN/A').avoid).toBe('')
  })

  it('keeps multi-line sections intact, line breaks included', () => {
    expect(parseCampaignContext(DREAMFORCE).avoid.split('\n')).toHaveLength(2)
  })

  it('accepts the decorations assistants add despite being told not to', () => {
    const decorated = `**CAMPAIGN GOAL:** Meet teams at Dreamforce.

## What we offer
Marketing Cloud delivery.

3. THE ASK: A coffee with Aman?

- tone and format:
Short.`
    const p = parseCampaignContext(decorated)
    expect(p.goal).toBe('Meet teams at Dreamforce.')
    expect(p.offer).toBe('Marketing Cloud delivery.')
    expect(p.ask).toBe('A coffee with Aman?')
    expect(p.tone).toBe('Short.')
  })

  it('takes content written on the same line as its heading', () => {
    expect(parseCampaignContext('GOAL: Book calls with RevOps leads.').goal).toBe('Book calls with RevOps leads.')
  })

  it('understands paraphrased headings', () => {
    const p = parseCampaignContext('OBJECTIVE:\nX\n\nCALL TO ACTION:\nY\n\nAVOID:\nZ\n\nVOICE:\nW')
    expect([p.goal, p.ask, p.avoid, p.tone]).toEqual(['X', 'Y', 'Z', 'W'])
  })

  it('does not mistake an ordinary sentence for a heading', () => {
    // A line that merely starts with a heading word, with no colon, is body text. Without this rule
    // "Ask them about..." inside the offer would start a new ASK section and steal the rest.
    const p = parseCampaignContext('WHAT WE OFFER:\nAsk them about their journeys.\nGoal is to save them time.')
    expect(p.offer).toBe('Ask them about their journeys.\nGoal is to save them time.')
    expect(p.ask).toBe('')
    expect(p.goal).toBe('')
  })

  it('never guesses which comment section a bare "COMMENTS" heading meant', () => {
    // Which posts to comment on and how a comment should sound are different instructions. A bare
    // "COMMENTS:" could be either, so it is not treated as a heading at all and stays where it was.
    const p = parseCampaignContext('HOW COMMENTS SHOULD SOUND:\nCurious.\nCOMMENTS:\nshort ones')
    expect(p.commentCriteria).toBe('')
    expect(p.commentStyle).toContain('COMMENTS:')
  })

  it('strips a code fence and a chatty sign-off', () => {
    const wrapped = '```\nTHE ASK:\nA coffee?\n```\n\nLet me know if you want any changes!'
    const p = parseCampaignContext(wrapped)
    expect(p.ask).toBe('A coffee?')
  })

  it('appends a repeated heading instead of discarding the first half', () => {
    expect(parseCampaignContext('NEVER SAY:\nA\n\nNEVER SAY:\nB').avoid).toBe('A\nB')
  })

  it('reports text with no headings as freeform rather than guessing at it', () => {
    const p = parseCampaignContext('Reconnect with people who said now was a bad time.')
    expect(p.freeform).toBe(true)
    expect(p.recognized).toEqual([])
  })
})

describe('contextToConfig', () => {
  it('feeds every field the drafting prompts read', () => {
    const c = contextToConfig(DREAMFORCE, 'transcript')
    expect(c.goal).toMatch(/Dreamforce/)
    expect(c.toneBrief).toMatch(/blank line/)
    expect(c.likeCriteria).toMatch(/Salesforce stack/)
    expect(c.commentCriteria).toMatch(/problem they solved/)
    expect(c.commentGoal).toMatch(/Never a pitch/)
    expect(c.contextText).toBe(DREAMFORCE.trim())
  })

  it('carries the offer, never-say and ask on a PERSONALIZED campaign, not only a pitch one', () => {
    // Before the box only a pitch campaign could say "never mention Braze" or "end by asking X".
    // That was the gap: the Dreamforce campaign was personalized, so neither instruction existed.
    const c = contextToConfig(DREAMFORCE, 'transcript')
    expect(c.pitch?.brief).toMatch(/Agentforce/)
    expect(c.pitch?.avoid).toMatch(/Braze partners/)
    expect(c.pitch?.ask).toMatch(/20-minute coffee/)
    expect(c.pitch?.proof).toBe('')
  })

  it('clears a style guide so the written tone is what the drafter actually uses', () => {
    // A distilled style guide takes precedence over toneBrief in the prompt. Leaving an old one in
    // place would make whatever the user writes under TONE AND FORMAT silently do nothing.
    expect(contextToConfig(DREAMFORCE, 'transcript').styleGuide).toBeNull()
  })

  it('uses freeform text as the goal, or as the offer on a pitch campaign', () => {
    const text = 'Reconnect with people who said now was a bad time.'
    expect(contextToConfig(text, 'transcript').goal).toBe(text)
    expect(contextToConfig(text, 'transcript').pitch).toBeUndefined()
    // A pitch campaign cannot draft without an offer, so freeform becomes the offer.
    expect(contextToConfig(text, 'pitch').pitch?.brief).toBe(text)
    expect(contextToConfig(text, 'pitch').goal).toBe('')
  })

  it('keeps text the user wrote above the first heading, but drops an assistant preamble', () => {
    expect(contextToConfig('This is for June event leads.\n\nTHE ASK:\nA call?', 'transcript').goal).toBe(
      'This is for June event leads.'
    )
    expect(contextToConfig("Sure! Here's your block:\n\nTHE ASK:\nA call?", 'transcript').goal).toBe('')
  })

  it('stores nothing as pitch when no offer, claims, never-say or ask was given', () => {
    expect(contextToConfig('CAMPAIGN GOAL:\nX\n\nTONE AND FORMAT:\nY', 'transcript').pitch).toBeUndefined()
  })

  it('never turns the name-as-purpose toggle back on', () => {
    expect(contextToConfig(DREAMFORCE, 'transcript').deriveGoalFromName).toBe(false)
  })
})

describe('composeCampaignContext', () => {
  it('rebuilds the box from a campaign made before the box existed', () => {
    // Opening an old campaign in the editor must show what it already knew. An empty box, saved,
    // would wipe its goal, tone and offer.
    const text = composeCampaignContext({
      goal: 'Book follow-up calls.',
      toneBrief: 'Short.',
      pitch: { brief: 'RouteIQ plans delivery routes.', ask: 'Want the 2-page overview?' },
      likeCriteria: 'Posts about logistics.'
    })
    const back = contextToConfig(text, 'transcript')
    expect(back.goal).toBe('Book follow-up calls.')
    expect(back.toneBrief).toBe('Short.')
    expect(back.pitch?.brief).toBe('RouteIQ plans delivery routes.')
    expect(back.pitch?.ask).toBe('Want the 2-page overview?')
    expect(back.likeCriteria).toBe('Posts about logistics.')
  })

  it('turns an old distilled style guide into TONE AND FORMAT text, so it is not lost', () => {
    const text = composeCampaignContext({
      goal: 'X',
      styleGuide: {
        tone: 'warm',
        structure: 'two short paragraphs',
        sentenceLength: 'short',
        greeting: 'first name',
        signoff: 'none',
        vocabulary: 'plain',
        avoid: 'exclamation marks'
      }
    })
    expect(parseCampaignContext(text).tone).toMatch(/two short paragraphs/)
  })

  it('prefers the saved raw text over rebuilding, so the user sees their own words', () => {
    expect(composeCampaignContext({ goal: 'derived', contextText: 'exactly what I pasted' })).toBe('exactly what I pasted')
  })

  it('round-trips a full context unchanged in meaning', () => {
    const fields = contextToConfig(DREAMFORCE, 'transcript')
    const again = contextToConfig(composeCampaignContext({ ...fields, contextText: undefined }), 'transcript')
    expect(again.goal).toBe(fields.goal)
    expect(again.pitch).toEqual(fields.pitch)
    expect(again.toneBrief).toBe(fields.toneBrief)
    expect(again.commentGoal).toBe(fields.commentGoal)
  })
})

describe('buildContextPrompt', () => {
  const base = {
    campaignName: 'Dreamforce coffees',
    type: 'transcript' as const,
    actions: { connect: true, message: true, likes: false, comments: false },
    sender: { name: 'Shreyansh', role: 'GTM Lead', company: 'Genetrix Technology', about: 'Salesforce delivery' }
  }

  it('carries who is sending and what the campaign is, so the assistant does not ask again', () => {
    const p = buildContextPrompt(base)
    expect(p).toContain('Shreyansh')
    expect(p).toContain('GTM Lead')
    expect(p).toContain('Genetrix Technology')
    expect(p).toContain('"Dreamforce coffees"')
    expect(p).toMatch(/Personalized/)
  })

  it('asks only for the sections this campaign will use', () => {
    const p = buildContextPrompt(base)
    expect(p).toContain('THE ASK:')
    expect(p).toContain('TONE AND FORMAT:')
    expect(p).not.toContain('POSTS TO LIKE:')
    expect(p).not.toContain('POSTS TO COMMENT ON:')

    const engaging = buildContextPrompt({ ...base, actions: { connect: false, message: false, likes: true, comments: true } })
    expect(engaging).toContain('POSTS TO LIKE:')
    expect(engaging).toContain('HOW COMMENTS SHOULD SOUND:')
    // No messages go out, so there is nothing for an ask or a tone to shape.
    expect(engaging).not.toContain('THE ASK:')
  })

  it('tells the assistant not to invent facts and to ask when the notes are thin', () => {
    const p = buildContextPrompt(base)
    expect(p).toMatch(/Never invent facts/)
    expect(p).toMatch(/ask me up to 5 short questions/)
  })

  it('asks for line breaks to be decided in TONE AND FORMAT', () => {
    expect(buildContextPrompt(base)).toMatch(/blank line between them/)
  })

  it('is recognised if it is pasted back into the box by mistake', () => {
    const p = buildContextPrompt(base)
    expect(p).toContain(PROMPT_MARKER)
    expect(looksLikeThePrompt(p)).toBe(true)
    expect(looksLikeThePrompt(DREAMFORCE)).toBe(false)
  })

  it('every heading it asks for is one the parser reads back', () => {
    // The prompt and the parser are two halves of one contract. A heading requested by the prompt
    // but unknown to the parser would be dropped from every campaign that used it.
    const p = buildContextPrompt({ ...base, actions: { connect: true, message: true, likes: true, comments: true } })
    // A requested section is a capitalised heading followed by a "(…)" description line — which
    // excludes the prompt's own scaffolding headings like "WHAT TO DO:".
    const lines = p.split('\n')
    const headings = lines.filter((l, i) => /^[A-Z][A-Z &']+:$/.test(l) && (lines[i + 1] ?? '').startsWith('('))
    expect(headings).toHaveLength(9)
    const answer = headings.map((h, i) => `${h}\nvalue ${i}`).join('\n\n')
    expect(parseCampaignContext(answer).recognized).toHaveLength(headings.length)
  })
})

describe('the drafter actually receives it', () => {
  it('renders the never-say list and the ask even when no offer was given', () => {
    // A reconnect campaign has an ask and no product. pitchBlock used to bail out at the first
    // missing field, so those instructions were dropped on the floor.
    const block = pitchBlock({ brief: '', avoid: 'Do not mention pricing.', ask: 'Is now a better time?' })
    expect(block).toContain('Do not mention pricing.')
    expect(block).toContain('Is now a better time?')
    expect(block).not.toContain('WHAT THIS CAMPAIGN IS OFFERING')
  })

  it('still renders nothing at all for an empty context', () => {
    expect(pitchBlock(undefined)).toBe('')
    expect(pitchBlock({ brief: '' })).toBe('')
  })

  it('keeps the paragraph breaks a drafted message was written with', () => {
    // stripDashes used to squeeze every run of whitespace, newlines included, into one space — so
    // no instruction to use line breaks could ever survive to the message.
    expect(stripDashes('Hi Igor,\n\nWill you be at Dreamforce?\n\nWorth a coffee?')).toBe(
      'Hi Igor,\n\nWill you be at Dreamforce?\n\nWorth a coffee?'
    )
    expect(stripDashes('Hi Igor — quick one.\n\n\n\nWorth a coffee?')).toBe('Hi Igor, quick one.\n\nWorth a coffee?')
    expect(stripDashes('One  line   with gaps.')).toBe('One line with gaps.')
  })
})
