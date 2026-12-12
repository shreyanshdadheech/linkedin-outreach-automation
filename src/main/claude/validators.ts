// The deterministic gate between a draft and a real person.
//
// The user chose auto-send with a low-confidence flag. Self-reported confidence alone is
// a thin safety net — a model that hallucinates a fact is, by construction, confident
// about it. So these checks do not ask Claude anything. They are objective, they run on
// every draft, and a `block` verdict means the message does not send, full stop; it goes
// to the review queue instead.

import { CONNECTION_NOTE_MAX_CHARS } from '../limits.js'
import type { ContextKind, PitchBrief } from '../../shared/types.js'
import { escapeRegex } from '../../shared/keyword-scan.js'

export type Severity = 'block' | 'review'

export interface Finding {
  severity: Severity
  message: string
}

export interface ValidationResult {
  ok: boolean
  /** True if anything at all was raised, even if nothing blocked. */
  flagged: boolean
  findings: Finding[]
}

/** Below this, a draft goes to review regardless of what the validators think. */
const CONFIDENCE_FLOOR = 0.75

/** Anything a human would have had to fill in. If one of these ships, we look automated. */
const PLACEHOLDER_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\{\{.*?\}\}/, label: 'a {{mustache}} placeholder' },
  { re: /\[[^\]]{2,30}\]/, label: 'a [bracketed] placeholder' },
  { re: /\bXX+\b/, label: 'an XX placeholder' },
  { re: /\b(?:the prospect|the candidate|the recipient|the company)\b/i, label: 'an unfilled generic noun' },
  { re: /\b(?:insert|your name here|company name)\b/i, label: 'an instruction left in the text' },
  { re: /\bTODO\b/i, label: 'a TODO' },
  { re: /\bLorem ipsum\b/i, label: 'placeholder filler text' }
]

/** Phrases that make outreach read as machine-written. Not dangerous, but they cost replies. */
const AI_TELLS: RegExp[] = [
  /\bI hope this (?:message|email) finds you well\b/i,
  /\bI wanted to reach out\b/i,
  /\bcircling back\b/i,
  /\bas an AI\b/i,
  /\bleverage synerg/i,
  /\bat your earliest convenience\b/i
]

/**
 * The habits that make text read as written by a model rather than a person, distilled from the
 * "humanizer" writing guide. ONE list: `says` is what the drafting prompt shows the model, `re` is
 * what the checker looks for, so the two cannot drift (see `tests/no-drift.test.ts`).
 *
 * Every entry is chosen for PRECISION in a short LinkedIn message, because each hit costs a rewrite
 * call. Words that real people use in DMs all the time ("key", "valuable", "highlight", "robust",
 * "leverage") are left out on purpose, even though the guide lists some of them: flagging them
 * would spend calls rewriting messages that were fine.
 */
const AI_WRITING: ReadonlyArray<{ says: string; re: RegExp }> = [
  { says: 'delve', re: /\bdelv(?:e|es|ed|ing)\b/i },
  { says: 'crucial', re: /\bcrucial(?:ly)?\b/i },
  { says: 'pivotal', re: /\bpivotal\b/i },
  { says: 'tapestry', re: /\btapestr(?:y|ies)\b/i },
  { says: 'testament', re: /\btestament\b/i },
  { says: 'underscore', re: /\bunderscor(?:e|es|ed|ing)\b/i },
  { says: 'showcase', re: /\bshowcas(?:e|es|ed|ing)\b/i },
  { says: 'fostering', re: /\bfostering\b/i },
  { says: 'vibrant', re: /\bvibrant\b/i },
  { says: 'intricate', re: /\bintrica(?:te|cies|cy)\b/i },
  { says: 'interplay', re: /\binterplay\b/i },
  { says: 'landscape', re: /\blandscapes?\b/i },
  { says: 'garner', re: /\bgarner(?:s|ed|ing)?\b/i },
  { says: 'enhance', re: /\benhanc(?:e|es|ed|ing|ement)\b/i },
  { says: 'additionally', re: /\badditionally\b/i },
  { says: 'realm', re: /\brealms?\b/i },
  { says: 'game-changer', re: /\bgame[- ]?chang(?:er|ers|ing)\b/i },
  { says: 'cutting-edge', re: /\bcutting[- ]edge\b/i },
  { says: 'groundbreaking', re: /\bground[- ]?breaking\b/i },
  { says: 'revolutionize', re: /\brevolutioni[sz](?:e|es|ed|ing)\b/i },
  { says: 'seamless', re: /\bseamless(?:ly)?\b/i },
  { says: 'empower', re: /\bempower(?:s|ed|ing|ment)?\b/i },
  { says: 'elevate', re: /\belevat(?:e|es|ed|ing)\b/i },
  { says: 'unlock potential', re: /\bunlock(?:s|ing)?\s+(?:the\s+|your\s+|their\s+|its\s+)?(?:full\s+)?potential\b/i },
  { says: 'ever-evolving', re: /\bever[- ](?:evolving|changing)\b/i },
  { says: "in today's fast-paced world", re: /\bin\s+today['’]s\s+(?:fast[- ]paced|digital|competitive|rapidly|modern|ever)/i },
  { says: 'navigate the complexities', re: /\bnavigat(?:e|es|ing)\s+the\s+(?:complexities|intricacies|challenges)\b/i },
  { says: 'paving the way', re: /\bpav(?:e|es|ed|ing)\s+the\s+way\b/i },
  { says: 'what the future holds', re: /\bwhat\s+the\s+future\s+holds\b/i },
  { says: 'serves as', re: /\bserves\s+as\b/i },
  { says: 'stands as', re: /\bstands\s+as\b/i },
  { says: "it's not just X, it's Y", re: /\bnot\s+just\s+(?:about\s+)?[^.?!,;:]{1,40}?[,;]?\s+(?:but|it['’]s|it\s+is|they['’]re|we['’]re)\b/i },
  { says: 'not only X but also Y', re: /\bnot\s+only\b[^.?!]{1,60}?\bbut\b/i }
]

/** The AI-writing words and phrases in plain form, for the drafting prompt. */
export const AI_WRITING_EXAMPLES: readonly string[] = AI_WRITING.map((t) => t.says)

/**
 * What a draft's wording may legitimately draw on, split by how each part may be used. Built by
 * `wordingSources` so the drafter's rewrite and the validator excuse exactly the same words.
 */
export interface WordingSources {
  /** The prospect's own material. Any word in it may be echoed, in any case: a prospect who said
   * "it's crucial we fix this" on the call can be quoted back. */
  prospect: string
  /** The user's description of the offer and of themselves. Only its CAPITALISED words count, and
   * only as names: a product called "Elevate" opening a sentence is the product, not a habit. Its
   * ordinary words excuse nothing, because this is also where a user writes "never say crucial". */
  offer: string
}

/**
 * The two sources, from the prospect and the campaign.
 *
 * The tone notes and the never-say list are left out entirely. They are where a user lists the
 * words to avoid, and counting them as source material would excuse exactly those words.
 */
export function wordingSources(
  p: { name: string; title?: string; company?: string; context?: string; extraInfo?: string },
  offer: {
    goal?: string
    pitch?: PitchBrief
    senderName?: string | null
    senderCompany?: string
    senderContext?: string
  } = {}
): WordingSources {
  return {
    prospect: [p.name, p.title, p.company, p.context, p.extraInfo].filter(Boolean).join(' '),
    offer: [offer.goal, offer.pitch?.brief, offer.pitch?.proof, offer.senderName, offer.senderCompany, offer.senderContext]
      .filter(Boolean)
      .join('\n')
  }
}

/** True when the character at `at` begins a sentence, so a capital there is grammar, not a name. */
function startsSentence(text: string, at: number): boolean {
  return /(?:^|[.!?]\s+|\n\s*)$/.test(text.slice(0, at))
}

/**
 * Every AI-writing habit in `text`, as the words that matched, in the order the list gives them.
 *
 * Three kinds of match are excused, because they are facts rather than a model's habit:
 *  - It is capitalised in the middle of a sentence, which makes it a name: a company called
 *    Vibrant Health, the user's product "Elevate". Without this the rewrite would be told to stop
 *    naming the product it is meant to be selling.
 *  - It is capitalised at the start of a sentence and the user's offer spells it the same way, so
 *    it is still that name.
 *  - The same words appear in the prospect's own material.
 */
export function aiWritingTells(text: string, sources: Partial<WordingSources> = {}): string[] {
  const prospect = fold(sources.prospect ?? '')
  const offer = sources.offer ?? ''
  const found: string[] = []
  for (const { re } of AI_WRITING) {
    const all = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`)
    for (const m of text.matchAll(all)) {
      const capital = /^\p{Lu}/u.test(m[0])
      if (capital && (!startsSentence(text, m.index ?? 0) || offer.includes(m[0]))) continue
      if (prospect.includes(fold(m[0]))) continue
      found.push(m[0])
      break
    }
  }
  return found
}

/**
 * Everything the drafting layer rewrites a draft for, before any human sees it: the AI-writing
 * habits, the stock machine phrases, and the filler asks. All three are flagged by `validateDraft`
 * anyway, so fixing them at drafting time is one call that saves a draft from the review queue.
 */
export function draftTells(text: string, sources: Partial<WordingSources> = {}): string[] {
  const stock = AI_TELLS.map((re) => text.match(re)?.[0]).filter((m): m is string => !!m)
  const ask = firstBannedAsk(text)
  return [...aiWritingTells(text, sources), ...stock, ...(ask ? [ask] : [])]
}

/**
 * Phrases that assert we have already spoken to / met this person. For a prospect we have only
 * researched (`contextKind: 'pointers'`), any one of these is a lie in the reader's inbox — the
 * single most damaging thing this tool could send — so it is a hard BLOCK, never a soft warning.
 * Kept deliberately literal: these are the exact stock openers a model reaches for.
 */
const PRIOR_CONTACT_CLAIMS: RegExp[] = [
  /\b(?:great|good|lovely|nice)\s+(?:speaking|talking|chatting)\s+(?:with|to)\s+you\b/i,
  /\b(?:enjoyed|loved)\s+(?:our|the)\s+(?:call|chat|conversation|catch[- ]?up|discussion)\b/i,
  /\b(?:following up|follow(?:ing)? up)\s+on\s+(?:our|the|that)\s+(?:call|chat|conversation|discussion|meeting)\b/i,
  /\bafter\s+(?:our|the|that)\s+(?:call|chat|conversation|discussion|meeting)\b/i,
  /\b(?:on|during|from)\s+(?:our|the|that)\s+(?:call|chat|conversation|discussion|meeting)\b/i,
  /\bas\s+(?:we\s+)?discussed\b/i,
  /\bas\s+promised\b/i,
  /\bwe\s+(?:spoke|talked|chatted|met|connected)\b/i,
  /\bwhen\s+we\s+(?:spoke|talked|chatted|met)\b/i,
  /\byou\s+mentioned\b/i,
  /\bthanks?\s+(?:again\s+)?for\s+(?:your\s+time|the\s+(?:call|chat|conversation))\b/i,
  /\b(?:picking|pick)\s+up\s+where\s+we\s+left\s+off\b/i,
  /\bcircl(?:ing|e)\s+back\b/i,
  /\bour\s+(?:last|previous|recent)\s+(?:call|chat|conversation|discussion)\b/i,
  /\bthe\s+other\s+day\s+(?:we|you)\b/i,
  /\bsorry\s+(?:I\s+)?missed\s+you\b/i,
  /\bcaught\s+you\s+at\s+a\s+bad\s+time\b/i,
  /\bwhen\s+I\s+called\b/i,
  /\bmy\s+call\b/i
]

/**
 * The same list in plain words, for the DRAFTING prompts.
 *
 * The two used to drift, and that is how "as promised" got written: the validator blocked it, but
 * the prompt's own banned-phrase list never mentioned it, so the model was never told. Anything the
 * validator will reject has to be something the drafter was warned about — otherwise the tool spends
 * a Claude call producing something it always intended to throw away.
 */
export const PRIOR_CONTACT_EXAMPLES = [
  'great speaking with you',
  'enjoyed our chat',
  'following up on our call',
  'after our conversation',
  'as discussed',
  'as promised',
  'we spoke',
  'when we spoke',
  'you mentioned',
  'thanks for your time',
  'picking up where we left off',
  'circling back',
  'our last conversation',
  'sorry I missed you',
  'caught you at a bad time',
  'when I called',
  'my call'
] as const

/**
 * The filler asks. ONE list, shown to the drafter and enforced here.
 *
 * These were prompt-only: the user asked for better CTAs, the prompts were told, and nothing checked
 * — so a draft that reached for "compare notes" anyway went out unremarked. A rule with no backstop
 * is a suggestion. Flagged for REVIEW rather than blocked: this is a quality problem, not a false
 * claim, and a human reading the draft is the right place to settle it.
 */
export const BANNED_ASKS = [
  'compare notes',
  'pick your brain',
  'quick chat',
  'explore synergies',
  'touch base',
  'hop on a call',
  '15 minutes of your time',
  "let me know if you'd be open to connecting",
  'would love to connect and learn more'
] as const

/** The first filler ask in `text`, or null. */
export function firstBannedAsk(text: string): string | null {
  for (const phrase of BANNED_ASKS) {
    const re = new RegExp(escapeRegex(phrase).replace(/'/g, "['’]"), 'i')
    const m = text.match(re)
    if (m) return m[0]
  }
  return null
}

/**
 * The first phrase in `text` that claims prior contact, or null. Exported so the drafting layer
 * and the validator share ONE definition — and so it can be tested directly.
 */
export function firstPriorContactClaim(text: string): string | null {
  for (const re of PRIOR_CONTACT_CLAIMS) {
    const m = text.match(re)
    if (m) return m[0]
  }
  return null
}

export interface ValidateArgs {
  text: string
  /** Notes are hard-capped; direct messages are not. */
  kind: 'connection-note' | 'direct-message'
  confidence: number
  concern: string
  /** The only source of truth about the call. Used for the grounding check. */
  transcript: string
  prospectName: string
  /** Whether we have actually spoken to this person. 'pointers' (research only) forbids any
   * claim of prior contact. Defaults to 'call' so existing callers are unchanged. */
  contextKind?: ContextKind
  /** Other legitimate context a message may reference — chiefly the campaign goal.
   * Numbers and names that appear here are grounded, not invented. */
  extraGrounding?: string
  /** The note limit that applies. Defaults to the AI writing target; a hand-written generic
   * template passes LinkedIn's real 300 instead, since nothing rewrites or shortens it. */
  noteMaxChars?: number
  /** Who wrote the words. 'user' for a hand-written template: the AI-writing check judges the
   * model's habits, so it must not hold every prospect of a campaign because the user's own
   * template says "enhance". Defaults to 'ai'. */
  authoredBy?: 'ai' | 'user'
  /** What the AI-writing check excuses (`wordingSources`). NOT `extraGrounding`: that includes the
   * tone notes, which is where the user lists the words to avoid. Defaults to the transcript and
   * the name. */
  wording?: WordingSources
}

export function validateDraft(args: ValidateArgs): ValidationResult {
  const {
    text,
    kind,
    confidence,
    concern,
    transcript,
    prospectName,
    contextKind = 'call',
    extraGrounding = '',
    noteMaxChars = CONNECTION_NOTE_MAX_CHARS,
    authoredBy = 'ai',
    wording = { prospect: `${transcript} ${prospectName}`, offer: '' }
  } = args
  const findings: Finding[] = []

  // --- blocking ------------------------------------------------------------------

  const trimmed = text.trim()

  if (trimmed.length === 0) {
    findings.push({ severity: 'block', message: 'The draft is empty.' })
    return { ok: false, flagged: true, findings }
  }

  // A note over the limit does not get truncated by LinkedIn — it fails to send. This is
  // the one check where being off by a single character means the action silently
  // doesn't happen, so it is a hard block, not a warning.
  if (kind === 'connection-note' && trimmed.length > noteMaxChars) {
    findings.push({
      severity: 'block',
      message: `The connection note is ${trimmed.length} characters — ${
        trimmed.length - noteMaxChars
      } over the ${noteMaxChars} limit. LinkedIn would reject it.`
    })
  }

  for (const { re, label } of PLACEHOLDER_PATTERNS) {
    const match = trimmed.match(re)
    if (match) {
      findings.push({
        severity: 'block',
        message: `The draft still contains ${label}: "${match[0]}". This would have been sent to a real person as-is.`
      })
    }
  }

  // We have never spoken to a 'pointers' prospect, so a message that claims we did is a
  // falsehood sent to a real person under the user's own name. Hard block — no confidence score
  // from the model can override it.
  if (contextKind === 'pointers') {
    const claim = firstPriorContactClaim(trimmed)
    if (claim) {
      findings.push({
        severity: 'block',
        message: `The draft says "${claim}", which claims you already spoke to ${prospectName} — you have not. This person came from research pointers, not a call.`
      })
    }
  }

  // --- grounding -----------------------------------------------------------------
  // The check that actually protects the relationship: does every specific claim about
  // the call appear in the transcript? This is a heuristic and it is tuned to be quiet —
  // it only looks at the two things a model most often invents (numbers, and proper
  // nouns like company or product names), and it flags for review rather than blocking,
  // because a false positive here is cheap and a false negative is not.

  // Accent-folded so "Espana" in a draft still matches "España" in the source, and vice versa.
  // Both sides go through the same fold, so the comparison can't be tripped by how a name was
  // typed — only by a fact that genuinely is not there.
  const haystack = fold(`${transcript} ${prospectName} ${extraGrounding}`)

  const ungroundedNumbers = extractSignificantNumbers(trimmed).filter((n) => !haystack.includes(fold(n)))
  if (ungroundedNumbers.length > 0) {
    findings.push({
      severity: 'review',
      message: `The draft mentions ${ungroundedNumbers
        .map((n) => `"${n}"`)
        .join(', ')}, which does not appear anywhere in the transcript. If Claude invented that figure, the message is worse than useless.`
    })
  }

  const ungroundedNames = extractProperNouns(trimmed).filter((w) => !haystack.includes(fold(w)))
  if (ungroundedNames.length > 0) {
    findings.push({
      severity: 'review',
      message: `The draft names ${ungroundedNames
        .map((w) => `"${w}"`)
        .join(', ')}, which is not in the transcript. Check this is a real thing they said and not a plausible invention.`
    })
  }

  // --- soft ----------------------------------------------------------------------

  if (confidence < CONFIDENCE_FLOOR) {
    findings.push({
      severity: 'review',
      message: `Claude scored its own confidence at ${Math.round(confidence * 100)}%${
        concern ? `: ${concern}` : '.'
      }`
    })
  }

  const lazyAsk = firstBannedAsk(trimmed)
  if (lazyAsk) {
    findings.push({
      severity: 'review',
      message: `"${lazyAsk}" is filler that gives the reader no reason to reply. Ask for something specific, or ask a question they can answer in one line.`
    })
  }

  for (const re of AI_TELLS) {
    const match = trimmed.match(re)
    if (match) {
      findings.push({
        severity: 'review',
        message: `"${match[0]}" is a phrase that reads as machine-written and depresses reply rates.`
      })
    }
  }

  // The drafter already had one rewrite to remove these. If any survived, a person should see it
  // before it goes out under the user's name.
  if (authoredBy === 'ai') {
    const tells = aiWritingTells(trimmed, wording)
    if (tells.length > 0) {
      findings.push({
        severity: 'review',
        message: `The draft uses ${tells.map((t) => `"${t}"`).join(', ')}, which reads as AI-written. Say it in plainer words.`
      })
    }
  }

  const blocked = findings.some((f) => f.severity === 'block')
  return { ok: !blocked, flagged: findings.length > 0, findings }
}

/**
 * Numbers worth checking: money, percentages, multipliers, years, and counts with units.
 * Deliberately ignores bare small integers ("a couple of things", "step 2") — those are
 * almost never hallucinated facts and flagging them would make the whole check noise.
 */
function extractSignificantNumbers(text: string): string[] {
  const found = new Set<string>()
  const patterns = [
    /\$\s?[\d,]+(?:\.\d+)?[kmb]?/gi, // $50k, $1.2M
    /\b\d+(?:\.\d+)?\s?%/g, // 40%
    /\b\d+(?:\.\d+)?x\b/gi, // 3x
    /\b(?:19|20)\d{2}\b/g, // years
    /\b\d{2,}\b/g, // any number of 2+ digits
    /\b\d+\s?(?:months?|weeks?|years?|days?|people|employees|customers|users|hours?)\b/gi
  ]
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      if (m[0]) found.add(m[0].trim())
    }
  }
  return [...found]
}

/**
 * Capitalized words that look like the names of companies, products, or tools — the
 * other thing models invent. Excludes sentence-initial words (which are capitalized for
 * grammar, not because they're names) and a stoplist of common capitalized words.
 */
const STOPLIST = new Set([
  'i',
  'we',
  'you',
  'the',
  'a',
  'an',
  // Contractions — capitalized "I'd", "I'm" etc. are NOT names.
  "i'd", "i'm", "i've", "i'll",
  "we'd", "we're", "we've", "we'll",
  "you'd", "you're", "you've", "you'll",
  "it's", "that's", "there's", "let's", "here's", "what's",
  "don't", "can't", "won't", "didn't", "doesn't", "isn't", "wasn't",
  'monday','tuesday','wednesday','thursday','friday','saturday','sunday',
  'january','february','march','april','may','june','july','august','september','october','november','december',
  'linkedin',
  'hi','hey','hello','thanks','cheers','best','regards'
])

/** Lower-cased and stripped of diacritics, so accents can never decide a grounding check. */
function fold(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
}

function extractProperNouns(text: string): string[] {
  const found = new Set<string>()
  // Split into sentences so we can ignore the first word of each — it's capitalized
  // because it starts a sentence, not because it's a name.
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    const words = sentence.trim().split(/\s+/)
    for (let i = 1; i < words.length; i++) {
      const raw = words[i]
      if (!raw) continue
      // Drop a trailing possessive so "Acme's" is checked as "Acme", and strip edge
      // punctuation the tokenizer left on.
      // Keep ANY letter, not just A-Z. Stripping non-ASCII turned "España" into "Espaa", which
      // then matched nothing in the transcript and got a perfectly grounded draft held for
      // "naming Espaa, which is not in the transcript" — on a list full of accented company names.
      const word = raw
        .replace(/[^\p{L}\p{N}&'’-]/gu, '')
        .replace(/’/g, "'") // normalize curly apostrophes so contractions match the stoplist
        .replace(/'s$/i, '')
      if (word.length < 3) continue
      if (!/^\p{Lu}/u.test(word)) continue
      if (STOPLIST.has(word.toLowerCase())) continue
      // ALLCAPS is usually emphasis or an acronym the user already knows; skip.
      if (word === word.toUpperCase() && word.length < 5) continue
      found.add(word)
    }
  }
  return [...found]
}

/** Merge every finding into one line the user can act on without opening anything. */
export function summarize(result: ValidationResult): string {
  return result.findings.map((f) => f.message).join(' ')
}
