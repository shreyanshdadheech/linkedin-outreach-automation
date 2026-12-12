// One box for everything a campaign needs to know, and a prompt that fills it.
//
// The campaign builder used to ask for context in nine separate places: a message goal, four pitch
// fields (offer, allowed claims, never say, the ask), a tone brief or pasted examples, a comment
// goal, two post filters, and a "use the name as the purpose" toggle. Several overlapped, each
// appeared only under certain combinations of campaign type and actions, and nothing explained how
// they related. In practice the user wrote the same thing three times in three slightly different
// ways, or skipped the ones whose purpose wasn't obvious.
//
// Now there is one box. The user copies a prompt the tool builds for this exact campaign into any
// AI assistant, adds their own notes, and pastes the answer back. The answer uses fixed headings,
// and this module turns those headings back into the fields every drafting prompt, validator and
// post-relevance judgement already reads. Nothing downstream had to change shape, which is the
// point: the safety behaviour those fields drive (the proof whitelist, the never-say override, the
// grounding check) is exactly what it was.
//
// Pure and unit-tested. It decides what reaches every message, so a parse that quietly drops a
// section is a campaign that quietly ignores an instruction.

import type { CampaignConfig, CampaignType, PitchBrief, StyleGuide } from './types.js'
import { escapeRegex } from './keyword-scan.js'

export type ContextKey =
  | 'goal'
  | 'offer'
  | 'proof'
  | 'avoid'
  | 'ask'
  | 'tone'
  | 'likeCriteria'
  | 'commentCriteria'
  | 'commentStyle'

export interface ContextSection {
  key: ContextKey
  /** The heading the prompt asks for, and what `composeCampaignContext` writes. */
  heading: string
  /** Other wordings an assistant might use instead. Matched case-insensitively. */
  aliases: string[]
  /** One line on what this section feeds, for the "what the tool read" summary. */
  label: string
}

/**
 * The sections, in the order the prompt asks for them.
 *
 * Aliases exist because assistants paraphrase headings no matter how firmly they are told not to.
 * Bare "COMMENTS" is deliberately NOT an alias of anything: it could mean which posts to comment on
 * or how a comment should sound, and guessing wrong would put one instruction in the other's slot.
 */
export const CONTEXT_SECTIONS: ContextSection[] = [
  {
    key: 'goal',
    heading: 'CAMPAIGN GOAL',
    aliases: ['GOAL', 'CAMPAIGN GOAL', 'OBJECTIVE', 'PURPOSE', 'CAMPAIGN PURPOSE', 'MESSAGE GOAL'],
    label: 'Goal'
  },
  {
    key: 'offer',
    heading: 'WHAT WE OFFER',
    aliases: ['WHAT WE OFFER', 'OFFER', 'THE OFFER', 'OFFERING', 'WHAT WE DO', 'WHAT WE ARE OFFERING', "WHAT WE'RE OFFERING"],
    label: 'Offer'
  },
  {
    key: 'proof',
    heading: 'CLAIMS WE CAN MAKE',
    aliases: ['CLAIMS WE CAN MAKE', 'CLAIMS', 'ALLOWED CLAIMS', 'PROOF', 'PROOF POINTS'],
    label: 'Allowed claims'
  },
  {
    key: 'avoid',
    heading: 'NEVER SAY',
    aliases: ['NEVER SAY', 'AVOID', 'DO NOT SAY', "DON'T SAY", 'THINGS TO AVOID'],
    label: 'Never say'
  },
  {
    key: 'ask',
    heading: 'THE ASK',
    aliases: ['THE ASK', 'ASK', 'CALL TO ACTION', 'CTA'],
    label: 'The ask'
  },
  {
    key: 'tone',
    heading: 'TONE AND FORMAT',
    aliases: ['TONE AND FORMAT', 'TONE & FORMAT', 'TONE', 'TONE AND STYLE', 'TONE & STYLE', 'STYLE', 'VOICE', 'FORMAT'],
    label: 'Tone & format'
  },
  {
    key: 'likeCriteria',
    heading: 'POSTS TO LIKE',
    aliases: ['POSTS TO LIKE', 'WHICH POSTS TO LIKE', 'LIKES'],
    label: 'Posts to like'
  },
  {
    key: 'commentCriteria',
    heading: 'POSTS TO COMMENT ON',
    aliases: ['POSTS TO COMMENT ON', 'WHICH POSTS TO COMMENT ON', 'COMMENT ON'],
    label: 'Posts to comment on'
  },
  {
    key: 'commentStyle',
    heading: 'HOW COMMENTS SHOULD SOUND',
    aliases: ['HOW COMMENTS SHOULD SOUND', 'COMMENT STYLE', 'COMMENT GOAL', 'COMMENT TONE'],
    label: 'Comment style'
  }
]

export type ParsedContext = Record<ContextKey, string> & {
  /** Sections actually found, in the order they appeared. */
  recognized: ContextKey[]
  /** No headings at all — the whole box is freeform text. */
  freeform: boolean
  /** Text before the first heading, which is usually an assistant's "Sure, here you go". */
  preamble: string
}

const EMPTY: Record<ContextKey, string> = {
  goal: '',
  offer: '',
  proof: '',
  avoid: '',
  ask: '',
  tone: '',
  likeCriteria: '',
  commentCriteria: '',
  commentStyle: ''
}


/** Every alias → its section, longest first so "CAMPAIGN GOAL" wins over "GOAL". */
const ALIAS_INDEX: Array<{ alias: string; key: ContextKey }> = CONTEXT_SECTIONS.flatMap((s) =>
  s.aliases.map((alias) => ({ alias, key: s.key }))
).sort((a, b) => b.alias.length - a.alias.length)

/**
 * A heading line: optional markdown decoration, a known heading, then a colon or the end of the
 * line. Requiring the colon-or-EOL is what keeps an ordinary sentence that happens to begin with
 * "Goal is to…" or "Ask them about…" from being read as a new section.
 */
const HEADING_RE = new RegExp(
  '^\\s*(?:#{1,6}\\s*|\\d{1,2}[.)]\\s*|[-*•]\\s+)?(?:\\*\\*|__)?\\s*(' +
    ALIAS_INDEX.map((a) => escapeRegex(a.alias)).join('|') +
    ')\\s*(?:\\*\\*|__)?\\s*(?::\\s*(?:\\*\\*|__)?\\s*(.*)|$)',
  'i'
)

/** Assistant sign-offs that would otherwise be absorbed into the last section. */
const CHATTER_RE = /^(let me know|hope (this|that) helps|feel free|happy to (adjust|tweak|revise)|want me to|i can (also|adjust|tweak))/i

/** "None", "N/A", "-" — the prompt tells the assistant to write "None." for an empty section. */
const NONE_RE = /^(none|n\/?a|nothing|not applicable|-+)\.?$/i

function clean(body: string[]): string {
  const text = body.join('\n').trim()
  return NONE_RE.test(text) ? '' : text
}

/**
 * Split the box into its sections.
 *
 * Tolerant of how assistants actually reply: code fences, markdown headings or bold, numbered
 * headings, lowercase, content on the same line as the heading, a chatty first line, and a chatty
 * sign-off. When there are no recognisable headings at all, the text is reported as freeform
 * rather than guessed at — `contextToConfig` decides what freeform text means for a campaign type.
 */
export function parseCampaignContext(raw: string): ParsedContext {
  const out: ParsedContext = { ...EMPTY, recognized: [], freeform: false, preamble: '' }
  const lines = (raw || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((l) => !/^\s*```/.test(l)) // an assistant wrapping the block in a code fence

  // Drop trailing chatter ("Let me know if you'd like changes!") and blank lines after it.
  while (lines.length && (lines[lines.length - 1]!.trim() === '' || CHATTER_RE.test(lines[lines.length - 1]!.trim()))) {
    lines.pop()
  }

  let current: ContextKey | null = null
  let buffer: string[] = []
  const preamble: string[] = []
  const flush = (): void => {
    if (current === null) return
    const text = clean(buffer)
    // A repeated heading appends rather than overwrites — losing the first half silently would be
    // worse than a slightly longer section.
    out[current] = out[current] ? `${out[current]}\n${text}`.trim() : text
    if (!out.recognized.includes(current)) out.recognized.push(current)
  }

  for (const line of lines) {
    const m = HEADING_RE.exec(line)
    const key = m ? ALIAS_INDEX.find((a) => a.alias.toLowerCase() === m[1]!.toLowerCase())?.key : undefined
    if (m && key) {
      flush()
      current = key
      buffer = m[2] && m[2].trim() ? [m[2].trim()] : []
      continue
    }
    if (current === null) preamble.push(line)
    else buffer.push(line)
  }
  flush()

  out.preamble = preamble.join('\n').trim()
  if (out.recognized.length === 0) {
    out.freeform = true
    out.preamble = ''
  }
  return out
}

/** The fields `contextToConfig` writes. Everything else in a config is left alone. */
export type ContextFields = Pick<
  CampaignConfig,
  'goal' | 'toneBrief' | 'styleGuide' | 'pitch' | 'likeCriteria' | 'commentCriteria' | 'commentGoal' | 'deriveGoalFromName'
> & { contextText: string }

/**
 * Turn the box into the config fields the rest of the tool reads.
 *
 * Two decisions here matter more than the mechanics:
 *
 *  - The offer, allowed claims, never-say list and ask are stored as `pitch` for EVERY campaign
 *    type, not only pitch campaigns. Before the box, only a pitch campaign could carry them, so a
 *    personalised campaign had no way to say "never mention pricing" or "end by asking X". The
 *    system prompt now reads them whenever they are present.
 *  - `styleGuide` is cleared. A style guide distilled from examples takes precedence over the
 *    written tone in the prompt, so leaving an old one in place would mean whatever the user writes
 *    under TONE AND FORMAT is silently ignored.
 *
 * Freeform text (no headings) is the campaign goal — or, on a pitch campaign, the offer, since a
 * pitch campaign cannot draft at all without one.
 */
export function contextToConfig(text: string, type: CampaignType): ContextFields {
  const contextText = (text || '').trim()
  const p = parseCampaignContext(contextText)

  if (p.freeform) {
    return {
      contextText,
      goal: type === 'pitch' ? '' : contextText,
      pitch: type === 'pitch' && contextText ? { brief: contextText } : undefined,
      toneBrief: '',
      styleGuide: null,
      likeCriteria: '',
      commentCriteria: '',
      commentGoal: '',
      deriveGoalFromName: false
    }
  }

  const hasPitchParts = Boolean(p.offer || p.proof || p.avoid || p.ask)
  const pitch: PitchBrief | undefined = hasPitchParts
    ? { brief: p.offer, proof: p.proof, avoid: p.avoid, ask: p.ask }
    : undefined

  return {
    contextText,
    // A preamble the user wrote themselves (not assistant chatter) is real context, so it rides
    // along with the goal rather than vanishing.
    goal: [p.goal, p.preamble && !looksLikeChatter(p.preamble) ? p.preamble : ''].filter(Boolean).join('\n\n'),
    pitch,
    toneBrief: p.tone,
    styleGuide: null,
    likeCriteria: p.likeCriteria,
    commentCriteria: p.commentCriteria,
    commentGoal: p.commentStyle,
    deriveGoalFromName: false
  }
}

function looksLikeChatter(s: string): boolean {
  return /^(sure|here('s| is| are)|absolutely|of course|great|okay|ok)\b/i.test(s.trim())
}

/** Describe a distilled style guide as plain TONE AND FORMAT text, for campaigns made before the box. */
function styleGuideAsText(g: StyleGuide): string {
  return [
    g.tone && `Tone: ${g.tone}.`,
    g.structure && `Structure: ${g.structure}.`,
    g.sentenceLength && `Sentence length: ${g.sentenceLength}.`,
    g.greeting && `Greeting: ${g.greeting}.`,
    g.signoff && `Sign-off: ${g.signoff}.`,
    g.vocabulary && `Vocabulary: ${g.vocabulary}.`,
    g.avoid && `Never: ${g.avoid}.`
  ]
    .filter(Boolean)
    .join(' ')
    .replace(/\.\./g, '.')
}

/**
 * Rebuild the box from separate fields — for a campaign or saved setup created before the box
 * existed, so opening it shows everything it already knew instead of an empty box that, once
 * saved, would wipe all of it.
 */
export function composeCampaignContext(c: {
  goal?: string
  toneBrief?: string
  styleGuide?: StyleGuide | null
  pitch?: PitchBrief
  likeCriteria?: string
  commentCriteria?: string
  commentGoal?: string
  contextText?: string
}): string {
  if (c.contextText && c.contextText.trim()) return c.contextText.trim()
  const values: Record<ContextKey, string> = {
    goal: (c.goal ?? '').trim(),
    offer: (c.pitch?.brief ?? '').trim(),
    proof: (c.pitch?.proof ?? '').trim(),
    avoid: (c.pitch?.avoid ?? '').trim(),
    ask: (c.pitch?.ask ?? '').trim(),
    tone: (c.toneBrief ?? '').trim() || (c.styleGuide ? styleGuideAsText(c.styleGuide) : ''),
    likeCriteria: (c.likeCriteria ?? '').trim(),
    commentCriteria: (c.commentCriteria ?? '').trim(),
    commentStyle: (c.commentGoal ?? '').trim()
  }
  return CONTEXT_SECTIONS.filter((s) => values[s.key])
    .map((s) => `${s.heading}:\n${values[s.key]}`)
    .join('\n\n')
}

/** A line the prompt contains and an answer never should — spots the prompt pasted back by mistake. */
export const PROMPT_MARKER = 'Output ONLY the block below'

export function looksLikeThePrompt(text: string): boolean {
  return (text || '').includes(PROMPT_MARKER)
}

const TYPE_EXPLAINED: Record<CampaignType, string> = {
  transcript:
    "Personalized. Each message is written from that person's own context in my list (a call we had, research notes, or a post they published). This block is the campaign-wide background that sits behind every one of those messages.",
  pitch:
    'Product pitch. Every message is built around what we are offering, so WHAT WE OFFER is the most important section. Make it specific: what it is, who it is for, and the problem it solves.',
  generic:
    'Generic. Connection notes and first messages use a fixed template I write myself. This block is used when the tool replies inside an existing conversation and when it decides which posts to engage with.'
}

/**
 * The prompt the user copies into an assistant.
 *
 * Built for THIS campaign: it already carries who the user is, what kind of campaign it is and what
 * the campaign will do, so the assistant asks only for what is genuinely missing, and only the
 * sections this campaign will actually use are requested. It asks the assistant to interview the
 * user when the notes are thin, because a confident block built on guesses is worse than a
 * question.
 */
export function buildContextPrompt(opts: {
  campaignName: string
  type: CampaignType
  actions: { connect: boolean; message: boolean; likes: boolean; comments: boolean }
  sender: { name?: string; role?: string; company?: string; about?: string }
}): string {
  const { campaignName, type, actions, sender } = opts
  const writes = actions.connect || actions.message

  const doing = [
    actions.connect && "send connection requests (with a short note) to people I'm not connected to yet",
    actions.message && "message people I'm already connected to",
    actions.likes && 'like some of their LinkedIn posts',
    actions.comments && 'leave short public comments on some of their posts'
  ].filter(Boolean) as string[]

  const me = [
    sender.name && `- Name: ${sender.name}`,
    sender.role && `- Role: ${sender.role}`,
    sender.company && `- Company: ${sender.company}`,
    sender.about && `- What the company does: ${sender.about}`
  ].filter(Boolean) as string[]

  const sections: Array<[string, string]> = [
    ['CAMPAIGN GOAL', '1 to 3 sentences: what this campaign is trying to achieve, and who it is for.'],
    ['WHAT WE OFFER', 'What we are offering these people, in plain words, and why it matters to them. 2 to 5 sentences.']
  ]
  if (writes) {
    sections.push(
      ['CLAIMS WE CAN MAKE', 'Only specific facts I gave you: numbers, customer names, results. One per line. Write "None." if I gave none.'],
      ['NEVER SAY', 'Anything the messages must never say or promise. One per line. Write "None." if there is nothing.'],
      ['THE ASK', 'The one simple thing each message should end by asking for. One line. Keep it light and easy to say yes to.'],
      [
        'TONE AND FORMAT',
        'How the messages should sound and look: length, warmth, how to greet them, and whether to break the message into short paragraphs with a blank line between them.'
      ]
    )
  }
  if (actions.likes) {
    sections.push(['POSTS TO LIKE', 'Which of their LinkedIn posts are worth a like. 1 or 2 sentences.'])
  }
  if (actions.comments) {
    sections.push(
      ['POSTS TO COMMENT ON', 'Which of their posts are worth a short public comment. Stricter than liking: only posts a reply can genuinely add to.'],
      ['HOW COMMENTS SHOULD SOUND', 'What a comment should quietly achieve, and how it should sound. A comment is never a sales pitch.']
    )
  }

  return [
    'I am setting up a LinkedIn outreach campaign in a tool that writes one message per person. I need you to write a CAMPAIGN CONTEXT block for it, in the exact format at the end of this message.',
    '',
    ...(me.length ? ['ABOUT ME (the tool already knows this, so do not repeat it in the block):', ...me, ''] : []),
    'ABOUT THIS CAMPAIGN:',
    `- Name: "${campaignName.trim() || 'Untitled campaign'}"`,
    `- Type: ${TYPE_EXPLAINED[type]}`,
    `- The tool will: ${doing.length ? doing.join('; ') : 'nothing yet (no actions chosen)'}.`,
    '',
    'MY NOTES ON THIS CAMPAIGN:',
    '[Replace this line with everything you know: who you are targeting and why now, the event, offer or news behind it, what you want from them, and anything that must or must not be said.]',
    '',
    'WHAT TO DO:',
    '1. If my notes leave out something you need for one of the sections below, ask me up to 5 short questions first, all in one message. Then write the block.',
    '2. Write the way a real person talks. No marketing language, no buzzwords, no em dashes.',
    '3. Never invent facts, numbers, customer names or results. Only use what I tell you.',
    `4. ${PROMPT_MARKER}. Use these headings exactly, each on its own line, in capitals, followed by a colon. No markdown, no bold, and nothing before or after the block.`,
    '',
    ...sections.flatMap(([h, d]) => [`${h}:`, `(${d})`, ''])
  ]
    .join('\n')
    .trim()
}
