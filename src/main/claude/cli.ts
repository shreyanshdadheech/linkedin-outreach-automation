// Drafting through a command-line assistant the user is already logged into — NOT an API key.
//
// Two backends are supported and either can be selected in Setup (see `backends.ts`):
//   Claude Code (`claude`)  ·  ChatGPT / Codex (`codex`)
// Everything in this file — every prompt, every rule, every validator hand-off — is shared between
// them. Only the invocation differs, which is why the backend is a swappable object rather than a
// branch in each method.
//
// The model drafts; the deterministic validators still decide (soul.md, non-negotiable #4).

import { CONNECTION_NOTE_MAX_CHARS, ENGAGEMENT } from '../limits.js'
import { dispositionCard } from '../../shared/dispositions.js'
import {
  AI_WRITING_EXAMPLES,
  BANNED_ASKS,
  draftTells,
  firstPriorContactClaim,
  PRIOR_CONTACT_EXAMPLES,
  wordingSources,
  type WordingSources
} from './validators.js'
import { makeBackend, type CliBackend } from './backends.js'
import type { AiCallKind, AiProvider, AiUsageRecord, CampaignConfig, ContextKind, LeadAudience, PitchBrief, ProspectPost, ReplyCategory, SavedPost, SenderProfile, SignalKind } from '../../shared/types.js'
import { BRIEF_FIELDS, missingFields, type BriefKey, type BriefPhase, type BriefSource, type CampaignBrief } from '../../shared/brief.js'
import type { ThreadMessage } from '../driver/driver.js'

/** Which single message to write — decided from the prospect's connection state. */
export type DraftTarget = 'connection-note' | 'direct-message'

export interface Draft {
  message: string
  confidence: number
  concern: string
  /** True for a generic campaign's hand-written template with its merge fields filled in. Those are
   * the user's own words, so the validator's AI-writing check does not judge them. */
  fromTemplate?: boolean
}

/** A drafted comment, plus the two things the review card shows to make a fast decision: a short
 * summary of the post, and a one-line note on what the comment is trying to do. */
export interface CommentDraft extends Draft {
  /** 30–50 words, plainly summarising what their post says. */
  postSummary: string
  /** 10–20 words on what this comment is doing / trying to say. */
  rationale: string
}

/** Planning calls: thinking about who to contact. They never write a message to a person. */
const PLANNER_SYSTEM =
  'You help plan B2B outreach campaigns on LinkedIn. You reason about which companies and roles fit a request, using web search when it helps, and you are honest when something is a guess. You never invent facts about the user\'s company, customers or results. Always respond with ONLY the raw JSON object or text the user asks for, with no code fences.'

export class AiCli {
  /** The CLI actually doing the generating. Swapped by `setProvider`. */
  private backend: CliBackend
  /** Where to report each call's token usage. Set by the app so usage lands in the store. */
  private onUsage: ((record: AiUsageRecord) => void) | null = null
  /** Who the current call is being made FOR, so usage can be attributed per prospect rather than
   * dumped into one campaign-wide total. The runner sets this before each prospect. */
  private usageContext: { campaignId: string | null; prospectId: string | null } = {
    campaignId: null,
    prospectId: null
  }
  /** Standing corrections from the user's own rewrites, applied to every draft. */
  private lessons: string[] = []
  /** CLI model alias for drafting (e.g. 'opus', 'sonnet', 'haiku'), or null for the CLI's own
   * default. The runner sets this from the campaign before each prospect. Only the generation
   * path passes it through — `--version`/`--help` never do. */
  private model: string | null = null

  constructor(provider: AiProvider = 'claude') {
    this.backend = makeBackend(provider)
  }

  /** Switch which command-line assistant drafts from here on. Cheap — it only re-resolves a path. */
  setProvider(provider: AiProvider): void {
    if (this.backend.id !== provider) this.backend = makeBackend(provider)
  }

  get provider(): AiProvider {
    return this.backend.id
  }

  /** How the current backend should be named in the UI and in log lines. */
  get providerLabel(): string {
    return this.backend.label
  }

  /** False when the CLI does not report token counts (Codex), so the usage card can say so rather
   * than presenting a zero as if it were measured. */
  get reportsUsage(): boolean {
    return this.backend.reportsUsage
  }

  /** Wire token accounting. Every call the CLI makes is reported here, verbatim from its own
   * JSON envelope — nothing is estimated. */
  setUsageSink(sink: ((record: AiUsageRecord) => void) | null): void {
    this.onUsage = sink
  }

  /** Attribute subsequent calls to this campaign/prospect. Cleared with nulls between prospects. */
  setUsageContext(campaignId: string | null, prospectId: string | null): void {
    this.usageContext = { campaignId, prospectId }
  }

  /** Replace the standing writing lessons (from the user's rewrites) used by every later draft. */
  setWritingLessons(lessons: string[]): void {
    this.lessons = lessons.filter((l) => l && l.trim())
  }

  /** Choose the model subsequent drafts use. A blank/whitespace value (or null) means "the CLI's
   * configured default" — no `--model` flag is passed. */
  setModel(model: string | null): void {
    const m = (model || '').trim()
    this.model = m || null
  }

  /** The account the selected CLI is signed in as. Read-only, best-effort; null when it can't be
   * determined (not logged in, or the CLI keeps it somewhere we don't read). */
  account(): { email: string | null; displayName: string | null; organization: string | null; plan: string | null } | null {
    return this.backend.account()
  }

  /** Fast, free presence check — is the CLI installed and runnable? Returns its version. */
  async version(): Promise<string | null> {
    return this.backend.version()
  }

  /** Full check: installed AND able to generate (confirms the user is logged in). */
  async check(): Promise<{ ok: boolean; reason?: string; version?: string }> {
    const v = await this.version()
    if (!v) return { ok: false, reason: this.backend.notFoundHint() }
    try {
      const text = await this.run('Reply with exactly the word: ok', 'ok?', 60_000)
      const looksOk = /ok/i.test(text)
      return looksOk
        ? { ok: true, version: v }
        : {
            ok: false,
            version: v,
            reason: `The ${this.backend.label} responded, but not as expected. Try running \`${this.backend.command}\` once in a terminal to confirm it works.`
          }
    } catch (err) {
      return { ok: false, version: v, reason: this.hint(err) }
    }
  }

  /** Turn a raw CLI failure into something the user can act on, in the selected CLI's own terms. */
  private hint(err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err)
    if (/log ?in|auth|unauthor|credential|API key|not installed|not on PATH/i.test(msg)) {
      return /not installed|not on PATH/i.test(msg) ? this.backend.notFoundHint() : this.backend.authHint(msg)
    }
    return `The ${this.backend.label} failed: ${msg}`
  }

  /**
   * Draft the ONE message this prospect's connection state calls for — a connection note
   * if not connected, a direct message if connected. The runner resolves the state
   * before calling, so Claude is only ever asked for the message that will be sent.
   */
  async draftFromTranscript(args: {
    name: string
    title?: string
    company?: string
    transcript: string
    config: CampaignConfig
    target: DraftTarget
    /** 'call' = we spoke, the message may reference it. 'pointers' = research only, we have
     * NEVER spoken, so the message must not imply any prior contact. Defaults to 'call' for
     * legacy callers. */
    contextKind?: ContextKind
    thread?: ThreadMessage[]
    daysSinceCall?: number
    daysSinceLastMessage?: number
    extraInfo?: string
    /** Who the message is from — name, role, company, what the company does. The drafter uses ONLY
     * these facts and never introduces itself by name (LinkedIn already shows the sender). */
    sender?: SenderProfile
    /** The user's own instruction about what to FIX in a previous draft. Weighted heavily. */
    revisionNote?: string
    /** The disposition/outcome tag ("bad time short", "interested", …) — the emotion card. */
    disposition?: string
    /** What the research IS, when we know — e.g. a job they posted. Shapes a pointers draft only;
     * a call transcript needs no such hint. */
    signalKind?: SignalKind
    /** Agency vs end company — decides what the message can usefully offer. */
    audience?: LeadAudience
  }): Promise<Draft> {
    const {
      name,
      title,
      company,
      transcript,
      config,
      target,
      contextKind = 'call',
      signalKind,
      audience,
      thread,
      daysSinceCall,
      daysSinceLastMessage,
      extraInfo,
      sender,
      revisionNote,
      disposition
    } = args
    const isNote = target === 'connection-note'
    const hasThread = !isNote && !!thread && thread.length > 0
    // The whole prompt forks here. Everything call-shaped ("you spoke", "how long ago") is
    // WRONG for a pointers prospect and would fabricate a conversation.
    const spoke = contextKind === 'call'
    if (!spoke) {
      return await this.draftFromPointers({
        name,
        title,
        company,
        pointers: transcript,
        config,
        target,
        thread,
        extraInfo,
        sender,
        revisionNote,
        disposition,
        signalKind,
        audience
      })
    }

    // The disposition "emotion card": where this person stands, from the last contact's outcome.
    // It sets the FRAMING (warm follow-up vs patient re-touch vs light re-intro); the transcript
    // below supplies the specifics.
    const card = dispositionCard(disposition)
    const dispoBlock = card
      ? `\nWHERE THINGS STAND — the last contact was dispositioned as "${card.label}". ${card.guidance} Use this to set the tone and the ask; take every specific fact from the transcript below.\n`
      : ''

    const threadBlock = hasThread
      ? `\n\nThere is ALREADY a LinkedIn message history with this person (below, oldest first). Read it carefully — what has been said, who said it, whether they replied, and whether we've already sent a reconnect like the one you're about to write. Then follow the "existing thread" rules above to decide what is actually right to send.\n\n<prior_messages>\n${formatThread(thread!, name)}\n</prior_messages>`
      : ''

    // Three different tasks: a connection note; a connected person we've ALREADY got a message
    // thread with (where blindly re-sending the same reconnect would be pushy); or a connected
    // person with no thread (the plain cold reconnect).
    const task = isNote
      ? `Write a LinkedIn connection request note to ${name} — you are NOT yet connected.

ABSOLUTE HARD LIMIT: ${CONNECTION_NOTE_MAX_CHARS} characters INCLUDING spaces and punctuation. This is non-negotiable — LinkedIn rejects anything over ${CONNECTION_NOTE_MAX_CHARS}. Count every character. Aim for about ${CONNECTION_NOTE_MAX_CHARS - 30} to leave a safe margin. Shorter is better.

Open with their first name, then just ONE or TWO short sentences and a light ask. This is a cold-ish touch, so reference one specific, real thing from the call — but keep it TIGHT. If you must cut, cut detail, never the ask.`
      : hasThread
        ? `You are messaging ${name}, who you are ALREADY connected to AND already have a message history with (shown below). Read that history carefully and write ONE message that a thoughtful person would actually send now. Use your judgment — do NOT fall back on a stock line.

THE ANCHOR IS THE PHONE CALL. Ground the message in the recent call from the transcript: you spoke, it got cut short / they were busy, and you'd like to continue. That is always the reason you're reaching out.

THEN decide, by READING the thread, whether the earlier messages need to be brought up at all:
- If a topic in the thread is still open, unresolved, or relevant to what came up on the call, weave it in and CONNECT it to the call — merge the two into one natural thought (e.g. "after our call I realised the [thing] I'd messaged you about is still relevant — worth picking up?").
- If the earlier messages are old, already resolved, off-topic, or they replied and it concluded, do NOT drag them in. Just talk about the call and the ask.
- Do NOT default to "did you get a chance to see my last message?" as a generic opener. Only reference a prior message when it genuinely needs addressing, and even then merge it with the call context rather than leading with a bare nudge.

A good shape WHEN a prior message is genuinely relevant: "Hey ${name.split(/\s+/)[0] || name} — did you get a chance to look at what I sent after our call? I still think [the specific thing] is relevant. Happy to jump on a quick call or keep going here." A good shape when it is NOT relevant: a plain, warm reconnect about the call with a light ask.

ONE EXCEPTION — HOLD OFF: if you have ALREADY sent essentially this same reconnect VERY recently (it's the latest message, today or yesterday), do NOT send another — that's pushy. Set confidence LOW (~0.3), put a one-line "already messaged them this just now, better to wait a couple of days" in "concern", and make "message" a minimal holding line (I'll review and likely skip).

Never repeat anything already said in the thread verbatim. End with a light ask: continue here on LinkedIn, or a quick call. Everything factual still comes only from the transcript and the records above.`
        : `Write a LinkedIn message to ${name} — you are ALREADY connected. This is a COLD-ISH, standalone follow-up to a phone call — the reader is opening it fresh, NOT continuing a live chat. Open with their first name, briefly note that you'd called/spoken, and make a light ask. Keep it short (a couple of sentences) and professional — do NOT be effusive or over-familiar, and do NOT write as if the call is still happening.`

    const extraBlock = extraInfo?.trim()
      ? `\nExtra context I added about this person — you MAY weave it in as a warm, genuine, positive nod to build rapport, but ONLY that. NEVER frame it as a reason, excuse, or obstacle for anything — not for the missed call, not for scheduling, not for them being busy or hard to reach. (Example: if they love their dog, "hope the pup's doing well" is a fine warm aside; "maybe when the dog isn't demanding a walk" is WRONG — it implies the fact got in the way of us connecting.) It must never read as if this detail is what's between us and a conversation. If it doesn't fit cleanly and naturally, leave it out entirely.\n"${extraInfo.trim()}"\n`
      : ''

    const confidenceInstruction = hasThread
      ? `Now score confidence honestly:
- If you HELD OFF because they were already sent this same reconnect just now: confidence LOW (~0.3), concern = the one-line "wait a couple of days" recommendation.
- If your message merges the call with a genuinely-relevant earlier topic, or is a clean call-focused reconnect: score it on its merits — high if it fits naturally, lower if you had to force the connection.
- If the thread suggests they're disengaged or it would be odd to message again, score LOW and say why in "concern".
Base this on the REAL relationship between the transcript and the previous messages — not on how thin the transcript is.`
      : `Now score confidence. This is a reconnect-after-a-bad-time campaign, so DEFAULT TO HIGH confidence (0.85+). A short, vague, or interrupted call — they were busy, the line dropped, they asked you to call back, nothing of substance was discussed — is completely fine and should still score HIGH: the whole point is simply to gently re-open the conversation. Do NOT lower confidence just because the transcript is thin or generic. Only score LOW (below 0.75) if the transcript clearly shows the person is NOT interested in talking to us — they asked not to be contacted, declined, or were annoyed. In that one case, explain why in "concern".`

    const prompt = `${task}
${whoBlock(name, title, company)}${senderBlock(sender)}${recencyBlock(daysSinceCall)}${nudgeLogicBlock(name, daysSinceCall, daysSinceLastMessage)}${dispoBlock}${extraBlock}
Here is the transcript of the call I had with them. Everything you say about our conversation must come from this transcript and the details above, and nothing else. If it is not in here, you do not know it.

<transcript>
${transcript || '(No transcript was provided for this person.)'}
</transcript>${threadBlock}

${confidenceInstruction}${revisionBlock(revisionNote)}

Respond with ONLY this JSON object, no prose and no code fences:
{"message": "the message text", "confidence": 0.0, "concern": "the recommendation / why this should be reviewed (already messaged today, bump on unanswered note, poor fit, not interested); else empty string"}`

    return await this.runDraft(
      buildSystemPrompt(config, 'call', this.lessons),
      prompt,
      isNote,
      wordingSources({ name, title, company, context: transcript, extraInfo }, offerOf(config, sender))
    )
  }

  /**
   * Run one drafting call, fix any AI-sounding wording, and, for a connection note, keep it under
   * LinkedIn's hard limit.
   *
   * The model routinely overshoots the note limit no matter how the prompt is worded. So we
   * MEASURE it and, if it's over, hand the exact overage back and ask for a shorter rewrite — up
   * to 3 times. We deliberately do NOT trim it afterwards (a hard cut mangles the tone): if it is
   * STILL over after the retries it comes back as-is, and the deterministic validator holds it for
   * review so a human can shorten it before it goes out.
   *
   * `sources` is what the draft's wording may draw on without that counting as an AI habit.
   */
  private async runDraft(system: string, prompt: string, isNote: boolean, sources: WordingSources): Promise<Draft> {
    const kind: AiCallKind = isNote ? 'draft-note' : 'draft-message'
    const first = parseJson<Draft>(await this.run(system, prompt, 120_000, kind))
    // Wording first, length second: a rewrite can lengthen a note, and the length loop below then
    // measures the version that will actually be used.
    let draft = await this.rewriteTells(system, prompt, { ...first, message: stripDashes(first.message) }, kind, sources)
    let message = draft.message

    if (isNote) {
      for (let attempt = 0; attempt < 3 && message.length > CONNECTION_NOTE_MAX_CHARS; attempt++) {
        const over = message.length - CONNECTION_NOTE_MAX_CHARS
        const retryPrompt = `${prompt}

YOUR PREVIOUS DRAFT WAS TOO LONG: ${message.length} characters, ${over} OVER the ${CONNECTION_NOTE_MAX_CHARS}-character limit (spaces and punctuation count). Rewrite it MUCH SHORTER so "message" is UNDER ${CONNECTION_NOTE_MAX_CHARS} characters — aim for about ${CONNECTION_NOTE_MAX_CHARS - 25}. Cut detail, keep only the first name, one short reason, and the ask. Do NOT exceed ${CONNECTION_NOTE_MAX_CHARS}. Keep the tone natural — do not just truncate.
Your previous (too-long) draft was: "${message}"`
        draft = parseJson<Draft>(await this.run(system, retryPrompt, 120_000, kind))
        message = stripDashes(draft.message)
      }
    }
    return { ...draft, message }
  }

  /**
   * One rewrite when a draft reads as AI-written or reaches for a filler ask.
   *
   * The validator holds such a draft for review anyway, so one targeted call here usually saves a
   * person a review and the prospect a worse message. A clean draft costs nothing extra: the check
   * is a word match, not a model call.
   *
   * One attempt, never a loop. The rewrite is kept only when it has fewer problems than the
   * original, and if the call fails the original stands: this is a polish step, and it must never
   * cost the user a draft. Whatever survives is flagged by the validator for a person to see.
   */
  private async rewriteTells<T extends { message: string }>(
    system: string,
    prompt: string,
    draft: T,
    kind: AiCallKind,
    sources: WordingSources
  ): Promise<T> {
    const tells = draftTells(draft.message, sources)
    if (tells.length === 0) return draft
    const one = tells.length === 1
    const retryPrompt = `${prompt}

YOUR PREVIOUS DRAFT NEEDS ONE FIX. It used ${tells.map((t) => `"${t}"`).join(', ')}, which ${one ? 'reads' : 'read'} as AI-written or filler. Write it again without ${one ? 'it' : 'them'}, in the plain words a person would actually type. Keep the same facts and length, and keep every rule above.
Your previous draft was: "${draft.message}"`
    try {
      const next = parseJson<T>(await this.run(system, retryPrompt, 120_000, kind))
      const message = stripDashes(typeof next.message === 'string' ? next.message : '')
      if (message.trim() && draftTells(message, sources).length < tells.length) return { ...next, message }
    } catch {
      // The first draft is still a usable draft. The validator flags what is left of the problem.
    }
    return draft
  }

  /**
   * Draft for someone we have **never spoken to**, from research/personalization pointers
   * (e.g. "they're hiring a support lead"). This is a deliberately separate prompt rather than
   * a flag on the transcript one, because the transcript prompt's entire spine is "THE ANCHOR IS
   * THE PHONE CALL" — reusing it here would manufacture a conversation that never happened,
   * which is the worst thing this tool could send. Here the anchor is the observed fact, and
   * claiming ANY prior contact is explicitly forbidden.
   */
  private async draftFromPointers(args: {
    name: string
    title?: string
    company?: string
    pointers: string
    config: CampaignConfig
    target: DraftTarget
    thread?: ThreadMessage[]
    extraInfo?: string
    sender?: SenderProfile
    revisionNote?: string
    disposition?: string
    /** What the pointers ARE, when we know. A job post is used differently from a profile note. */
    signalKind?: SignalKind
    /** Agency vs end company — decides what the message can usefully offer. */
    audience?: LeadAudience
  }): Promise<Draft> {
    const {
      name,
      title,
      company,
      pointers,
      config,
      target,
      thread,
      extraInfo,
      sender,
      revisionNote,
      disposition,
      signalKind,
      audience
    } = args
    const isNote = target === 'connection-note'
    const hasThread = !isNote && !!thread && thread.length > 0
    const first = name.split(/\s+/)[0] || name

    // Only dispositions that DON'T imply a conversation reach the pointers path (e.g. "wrong number
    // removed", or an unrecognised tag). Their guidance is written to be safe here — it never claims
    // prior contact — so it just adds useful framing (e.g. don't mention the phone number).
    const card = dispositionCard(disposition)
    const dispoBlock = card && !card.impliesCall ? `\n${card.guidance}\n` : ''

    const threadBlock = hasThread
      ? `\n\nThere IS already a LinkedIn message history with this person (below, oldest first). You have never spoken on a call, but these messages were exchanged. Read them and write what genuinely makes sense next — never repeat what has already been said, and do not reintroduce yourself if you already have.\n\n<prior_messages>\n${formatThread(thread!, name)}\n</prior_messages>`
      : ''

    const task = isNote
      ? `Write a LinkedIn connection request note to ${name} — you are NOT yet connected, and you have NEVER spoken to them.

ABSOLUTE HARD LIMIT: ${CONNECTION_NOTE_MAX_CHARS} characters INCLUDING spaces and punctuation. LinkedIn rejects anything longer. Aim for about ${CONNECTION_NOTE_MAX_CHARS - 30}. Shorter is better.

Open with their first name, reference the ONE specific thing from the pointers below that makes you worth talking to, and make a light ask. One or two short sentences total.`
      : hasThread
        ? `Write the next LinkedIn message to ${name}. You are already connected and have exchanged messages before (below), but you have NEVER spoken on a call. Ground the message in the specific thing from the pointers below, connect it to the thread where that is natural, and make a light ask.`
        : `Write a LinkedIn message to ${name} — you are already connected, but you have NEVER spoken to them. This is a cold, standalone outreach message. Open with their first name, reference the ONE specific thing from the pointers below that makes this worth their time, and make a light ask. A couple of short sentences, professional, not salesy.`

    const extraBlock = extraInfo?.trim()
      ? `\nExtra context I added about this person — you MAY weave it in as a warm, genuine nod, but ONLY that, and only if it fits naturally. Never frame it as a reason or an obstacle for anything.\n"${extraInfo.trim()}"\n`
      : ''

    // The audience angle only applies to a post we are responding to; it means nothing for a
    // generic pointer row, and an unclassified list keeps the neutral angle rather than a guess.
    const signalBlock =
      signalKind === 'job-post' ? `${JOB_POST_GUIDANCE}${audience ? AUDIENCE_GUIDANCE[audience] : ''}` : ''

    const prompt = `${task}
${whoBlock(name, title, company)}${senderBlock(sender)}${dispoBlock}${signalBlock}${extraBlock}
YOU HAVE NEVER SPOKEN TO THIS PERSON. This is the most important rule in this prompt. There was no call, no meeting, no reply, no introduction, and no previous relationship${hasThread ? ' beyond the LinkedIn messages shown below' : ''}. You must NEVER write anything that implies otherwise. Specifically, NEVER write any of these, or anything like them: ${PRIOR_CONTACT_EXAMPLES.map((p) => `"${p}"`).join(', ')}. Every one of these is rejected automatically, so a message containing one is wasted work. "As promised" and "as discussed" are the two that slip out most often: you have promised them nothing and discussed nothing, because you have never been in contact. If you cannot write a good message without implying you spoke, score confidence LOW and say so in "concern" instead of inventing a conversation.

Here is what I actually know about them — research and personalization pointers, NOT a conversation. Everything specific you say must come from here (or the records above) and nothing else. If it is not in here, you do not know it. Do not invent numbers, timelines, funding, headcount, or intentions.

<pointers>
${pointers || '(No personalization pointers were provided for this person.)'}
</pointers>${threadBlock}

${revisionBlock(revisionNote)}

Now score confidence honestly. Score HIGH (0.85+) when the pointers give you one concrete, specific, non-generic hook that makes the outreach genuinely relevant. Score LOW (below 0.75) when the pointers are empty, vague, or so generic that the message could be sent to anyone ("works in tech", "is a manager") — a message with no real hook is not worth sending, and I would rather review it. Also score LOW if the only way to make it work was to imply you had spoken.

Respond with ONLY this JSON object, no prose and no code fences:
{"message": "the message text", "confidence": 0.0, "concern": "why this should be reviewed (no real hook, too generic, poor fit); else empty string"}`

    const system = buildSystemPrompt(config, 'pointers', this.lessons)
    // Through the same runDraft as the other paths. This one used to call the model directly, so
    // its connection notes never got the over-length retry every other note gets, and an over-long
    // note was simply held for review.
    let draft = await this.runDraft(
      system,
      prompt,
      isNote,
      wordingSources({ name, title, company, context: pointers, extraInfo }, offerOf(config, sender))
    )
    // Deterministic backstop: if the model claimed prior contact anyway, do not let it through on
    // its own say-so — force it into the review queue with the reason stated plainly.
    const claimed = firstPriorContactClaim(draft.message)
    if (claimed) {
      draft = {
        ...draft,
        confidence: Math.min(draft.confidence, 0.3),
        concern: `The draft says "${claimed}", implying you had already spoken to ${first} — you have not. Reword or skip.`
      }
    }
    return draft
  }

  /**
   * Draft for an OFFER-LED ("pitch") campaign: the user has described what they're selling, who
   * it's for, how they want it explained and what they want said, and Claude writes a bespoke
   * message per person from that brief.
   *
   * This is a third prompt rather than a flag on the other two because the ANCHOR is different in
   * each. The transcript prompt's spine is "the phone call happened"; the pointers prompt's spine
   * is "here is one real thing I noticed about you". Here the spine is the OFFER — and the per-
   * person context, when there is any, is the angle into it rather than the subject.
   *
   * Two rules do the heavy lifting, and both exist because a pitch prompt is exactly where a
   * drafter starts embellishing:
   *  - Every claim about the product must come from the brief. No invented metrics, customers,
   *    integrations, pricing, or outcomes.
   *  - If we have never spoken to this person, nothing may imply we have. Same hard net as the
   *    pointers path, since a pitch list is almost always people we have never called.
   */
  async draftFromPitch(args: {
    name: string
    title?: string
    company?: string
    config: CampaignConfig
    target: DraftTarget
    /** Whatever the CSV knew about this person — a call transcript or research pointers. Often
     * empty on a pitch list, which is fine: the brief carries the message. */
    context?: string
    /** 'call' = we spoke and may reference it; 'pointers' = we never have. */
    contextKind?: ContextKind
    thread?: ThreadMessage[]
    extraInfo?: string
    sender?: SenderProfile
    revisionNote?: string
    disposition?: string
    daysSinceCall?: number
  }): Promise<Draft> {
    const {
      name,
      title,
      company,
      config,
      target,
      context = '',
      contextKind = 'pointers',
      thread,
      extraInfo,
      sender,
      revisionNote,
      disposition,
      daysSinceCall
    } = args
    const isNote = target === 'connection-note'
    const hasThread = !isNote && !!thread && thread.length > 0
    const spoke = contextKind === 'call'
    const first = name.split(/\s+/)[0] || name
    const pitch = config.pitch

    // The disposition card is safe on both paths: the ones that imply a conversation are only
    // ever reached when contextKind is 'call', and the rest never claim prior contact.
    const card = dispositionCard(disposition)
    const dispoBlock = card && (spoke || !card.impliesCall) ? `\n${card.guidance}\n` : ''

    const contextBlock = context.trim()
      ? spoke
        ? `\nWHAT WE ALREADY KNOW ABOUT THIS PERSON — the transcript of a call we genuinely had with them${
            daysSinceCall !== undefined ? ` about ${daysSinceCall} day${daysSinceCall === 1 ? '' : 's'} ago` : ''
          }. Use it to pick WHICH part of the offer matters to them, and you may reference the conversation:\n\n<their_context>\n${context.trim()}\n</their_context>\n`
        : `\nWHAT WE ALREADY KNOW ABOUT THIS PERSON — research notes only. WE HAVE NEVER SPOKEN TO THEM. Use this to pick WHICH part of the offer matters to them; never present it as something they told you:\n\n<their_context>\n${context.trim()}\n</their_context>\n`
      : `\nWE KNOW NOTHING SPECIFIC ABOUT THIS PERSON beyond their name, title, and company above. Do NOT invent a detail about them to fake personalization, and do NOT pad with flattery about their role or industry. Aim the offer at what someone in THEIR job would actually care about, and let the offer itself carry the message.\n`

    const threadBlock = hasThread
      ? `\n\nThere IS already a LinkedIn message history with this person (below, oldest first). Read it and write what genuinely makes sense next — never repeat what has already been said, and do not reintroduce yourself if you already have.\n\n<prior_messages>\n${formatThread(thread!, name)}\n</prior_messages>`
      : ''

    const extraBlock = extraInfo?.trim()
      ? `\nExtra context I added about this person — you MAY weave it in as a warm, genuine nod, but ONLY that, and only if it fits naturally.\n"${extraInfo.trim()}"\n`
      : ''

    const neverSpokeBlock = spoke
      ? ''
      : `\nYOU HAVE NEVER SPOKEN TO THIS PERSON. There was no call, no meeting, no reply, and no previous relationship${
          hasThread ? ' beyond the LinkedIn messages shown below' : ''
        }. NEVER write "great speaking with you", "as discussed", "following up on our call", "you mentioned", "circling back", or anything else implying prior contact.\n`

    const task = isNote
      ? `Write a LinkedIn connection request note to ${name} that opens the door for the offer described below.

ABSOLUTE HARD LIMIT: ${CONNECTION_NOTE_MAX_CHARS} characters INCLUDING spaces and punctuation. LinkedIn rejects anything longer. Aim for about ${CONNECTION_NOTE_MAX_CHARS - 30}.

At this length you are NOT pitching the whole thing. Name the one part of the offer that is most likely to matter to someone in their role, in plain words, and make a light ask. One or two short sentences.`
      : hasThread
        ? `Write the next LinkedIn message to ${name}. You are already connected and have exchanged messages before (below). Move the offer described below forward from where the conversation actually left off, without repeating what has already been said.`
        : `Write a LinkedIn message to ${name} — you are already connected. Pitch the offer described below the way a person would explain it to one specific colleague: plainly, in a couple of short sentences, aimed at the part they would actually care about. Not a brochure, not a broadcast.`

    const prompt = `${task}
${whoBlock(name, title, company)}${senderBlock(sender)}${dispoBlock}${contextBlock}${extraBlock}${neverSpokeBlock}${threadBlock}

HOW TO USE THE OFFER BRIEF (it is in your system prompt, above):
- The brief is your ONLY source of truth about what we sell. Every claim you make about it must be in there. Do NOT invent metrics, customers, integrations, timelines, pricing, guarantees, or outcomes — not even plausible ones.
- Do NOT summarise or paraphrase the whole brief. Pick the ONE thing in it most relevant to THIS person and say only that. A message that tries to cover the offer says nothing.
- Do not name-drop the product in the first line. Lead with the problem or the outcome it addresses; the name can come after, or not at all in a connection note.
- Never write like marketing copy. No "revolutionary", "cutting-edge", "game-changing", "seamlessly", "empower", "solutions provider", no feature lists, no buzzword stacking, no statistics that are not in the brief.

${revisionBlock(revisionNote)}

Now score confidence honestly. Score HIGH (0.85+) when the message is grounded entirely in the brief and is genuinely aimed at what someone in this person's role would care about — a pitch campaign does not need per-person trivia to be worth sending, so thin context about them is NOT by itself a reason to score low. Score LOW (below 0.75) when: the brief was too vague for you to say anything concrete, you had to stretch or invent a claim to make it land, the offer is an obviously poor fit for this person's role or company, or the only version you could write reads like a mass blast.

Respond with ONLY this JSON object, no prose and no code fences:
{"message": "the message text", "confidence": 0.0, "concern": "why this should be reviewed (vague brief, weak fit, had to stretch a claim); else empty string"}`

    const system = buildSystemPrompt(config, contextKind, this.lessons, pitch)
    let draft = await this.runDraft(
      system,
      prompt,
      isNote,
      wordingSources({ name, title, company, context, extraInfo }, offerOf(config, sender))
    )
    // Same deterministic backstop as the pointers path: if the model claimed prior contact to
    // someone we never called, it does not get through on its own confidence score.
    if (!spoke) {
      const claimed = firstPriorContactClaim(draft.message)
      if (claimed) {
        draft = {
          ...draft,
          confidence: Math.min(draft.confidence, 0.3),
          concern: `The draft says "${claimed}", implying you had already spoken to ${first} — you have not. Reword or skip.`
        }
      }
    }
    return draft
  }

  /**
   * A short public reply to leave ON a job post.
   *
   * Different from `draftComment` in what it is FOR. That one reacts to something a person shared;
   * this one answers a request someone made in public. It sits in a thread of applicants, under the
   * poster's name, where everyone reading the role will see it — so brevity and not sounding like a
   * candidate matter more than anything clever.
   */
  async draftJobPostComment(args: {
    name: string
    postText: string
    audience?: LeadAudience
    goal: string
    sender?: SenderProfile
    senderContext?: string
    revisionNote?: string
  }): Promise<CommentDraft> {
    const { name, postText, audience, goal, sender, senderContext, revisionNote } = args
    const first = name.split(/\s+/)[0] || name

    const angle =
      audience === 'agency'
        ? 'They are an AGENCY hiring to service their own clients or build bench, so what helps them is capacity: taking delivery, or people joining their team. Never hint at their end client.'
        : audience === 'direct'
          ? 'They are the END COMPANY and the work is waiting on this hire, so what helps them is the work moving. Do not offer them candidates.'
          : 'You do not know whether they are an agency or the end company, so keep the offer general and short.'

    const system = `You write very short public replies to job posts on LinkedIn, on behalf of the user. One or two sentences, plain, human, and never salesy.

WHAT THIS COMMENT IS: someone posted publicly that they need something. You are replying, in the open, to say you may be able to help. It is a nudge toward a conversation, not the conversation.

WHAT THIS COMMENT IS NOT: an application. Your reply will sit in a thread full of candidates, so it must be unmistakable in the first few words that you are offering help, not asking for the job.

HARD RULES:
- Two sentences at most. Under 240 characters. Shorter is better; the whole point is that it is easy to read and easy to reply to.
- Open with their first name.
- Say the one thing you can do, in the plainest possible words. No adjectives about your company, no track record, no "we specialise in".
- End softly. "Happy to share more if useful" or "open to a chat if that helps" — an opening, not a demand.
- NEVER include a link, an email address, a phone number, "DM me", "book a call", pricing, or anything that reads as an advert. LinkedIn treats those as spam and so does everyone reading.
- NEVER mention a call, a conversation, or any prior contact — you have had none and this is public.
- No em dashes or en dashes. No hashtags. No emoji. No exclamation marks.
- Do not restate the job description back at them. They wrote it.
- Never use words that read as AI-written: ${AI_WRITING_EXAMPLES.map((w) => `"${w}"`).join(', ')}.

Always respond with ONLY the raw JSON object the user asks for — no explanation, no code fences.`

    const prompt = `Write a short public reply to this job post by ${name}.

WHAT THEY POSTED (their own words):
"""
${postText.slice(0, 1200)}
"""

WHO THEY ARE: ${angle}

WHAT WE DO / WHY WE ARE REPLYING (from the campaign — say only what this supports, never invent a service):
${goal}
${senderBlock(sender)}${senderContext?.trim() ? `\nOne line about the sender: ${senderContext.trim()}\n` : ''}
${revisionBlock(revisionNote)}

Now write it. Open with "${first}". One or two sentences. Under 240 characters. It must be obvious you are offering help, not applying.

Respond with ONLY this JSON object, no prose and no code fences:
{"message": "the comment text", "postSummary": "30-50 words plainly summarising what their post asks for", "rationale": "10-20 words on what this reply is doing", "confidence": 0.0, "concern": "why this should be reviewed; else empty string"}`

    const drafted = parseJson<CommentDraft>(await this.run(system, prompt, 120_000, 'draft-comment'))
    // A comment that fails its deterministic check is discarded, not held, so the wording is fixed
    // here, where a rewrite is still possible. The post is their own words and may be echoed.
    const draft = await this.rewriteTells(
      system,
      prompt,
      { ...drafted, message: stripDashes(drafted.message) },
      'draft-comment',
      wordingSources({ name, context: postText }, { goal, senderName: sender?.name, senderCompany: sender?.company, senderContext })
    )
    return { ...draft, message: stripDashes(draft.message) }
  }

  /**
   * Look at a prospect's recent posts and decide whether ANY of them is genuinely worth engaging
   * with — and if so, which one and how.
   *
   * The default answer is "none". Engagement is opportunistic: if this person has not posted
   * anything we can respond to with something real, the right move is to skip straight to the
   * message. Liking filler to hit a quota is exactly what makes automation obvious, and it is
   * worse than doing nothing.
   */
  async judgePostRelevance(args: {
    name: string
    title?: string
    company?: string
    /** What this campaign is about — relevance is judged against it, not in the abstract. */
    goal: string
    /** The user's own description of which posts are worth a like. Narrows what qualifies; it
     * never loosens the safety gate, which has already run before this is called. */
    likeCriteria?: string
    /** The user's own description of which posts are worth a public comment. Same rules. */
    commentCriteria?: string
    posts: ProspectPost[]
  }): Promise<{ postId: string | null; action: 'comment' | 'like' | 'none'; reason: string }> {
    const { name, title, company, goal, posts } = args
    const likeCriteria = (args.likeCriteria ?? '').trim()
    const commentCriteria = (args.commentCriteria ?? '').trim()
    if (posts.length === 0) return { postId: null, action: 'none', reason: 'they have no recent posts' }

    const system = `You decide whether it is worth publicly engaging with someone's LinkedIn posts.

You are advising a person who is about to reach out to this prospect. Engagement (a like, or a short comment) is optional and OPPORTUNISTIC — it happens only when the prospect has posted something a thoughtful person would genuinely react to. Your default answer is "none".

Answer "none" when:
- The posts are stock milestone noise: bare congratulations, "excited to announce" with no substance, hashtag piles, generic motivational lines.
- The posts are about a previous employer, or old history that has nothing to do with why we are contacting them now.
- The content is not relatable to the outreach — nothing about their work, their team, their problems, or their current company.
- You would only be able to write filler ("Great insights!", "Congrats!") — that is worse than staying silent.
- The post is ENGAGEMENT-BAIT or a lead magnet: it asks people to "comment <a keyword> to get X", "DM me for the link", "tag a friend", "repost/like to enter", a giveaway, or a funnel to collect leads. A thoughtful reply there is off-target — you are meant to drop a keyword, not converse — so it reads as if you did not understand the post. Always answer "none" for these.

Answer "comment" ONLY when the post has real substance to respond to: they describe something they did, a problem, a lesson, an opinion, a launch, or a recent move to the company we are contacting them about.

Answer "like" when the post is relevant and positive but there is nothing meaningful to add in words.

Be strict. Most people's feeds do not deserve a comment. Choosing "none" is a good outcome, not a failure.

The person doing the outreach may tell you which posts they want engaged with. Treat anything they say as an EXTRA filter that narrows what qualifies. It can rule a post out; it can never rule one back in, and it never relaxes any rule above. A post that does not match what they asked for is "none", even if it would otherwise have been fine.

Always respond with ONLY the raw JSON object requested — no explanation, no code fences.`

    const list = posts
      .map((p, i) => `[${i}] (${p.age || 'unknown age'}${p.repost ? ', reshare' : ''})\n${p.text.slice(0, 700)}`)
      .join('\n\n')

    // The user's own criteria, when they wrote any. Stated as a narrowing filter and labelled per
    // action, so "like anything about their hiring plans" and "only comment on posts where they
    // describe a problem" are two different instructions rather than one blurred one.
    const criteria = [
      likeCriteria ? `Posts they want LIKED:\n${likeCriteria}` : '',
      commentCriteria ? `Posts they want COMMENTED on:\n${commentCriteria}` : ''
    ]
      .filter(Boolean)
      .join('\n\n')

    const prompt = `The prospect: ${name}${title ? `, ${title}` : ''}${company ? ` at ${company}` : ''}.

Why we are reaching out to them (the campaign goal):
${goal}
${
  criteria
    ? `\nWhat they have asked you to engage with. This NARROWS the choice — a post that does not match is "none":\n\n${criteria}\n`
    : ''
}
Their recent posts:

${list}

Pick AT MOST ONE post worth engaging with, judged against the outreach above. If none of them is genuinely worth it, say so — that is the expected answer for most people.

Respond with ONLY this JSON object, no prose and no code fences:
{"index": -1, "action": "none", "reason": "one short sentence"}

Where "index" is the number in brackets of the post you chose (or -1 for none), and "action" is "comment", "like", or "none".`

    try {
      const raw = parseJson<{ index: number; action: string; reason: string }>(
        await this.run(system, prompt, 120_000, 'judge-posts')
      )
      const action = raw.action === 'comment' || raw.action === 'like' ? raw.action : 'none'
      const post = posts[raw.index]
      if (action === 'none' || !post) {
        return { postId: null, action: 'none', reason: raw.reason || 'nothing worth engaging with' }
      }
      return { postId: post.id, action, reason: raw.reason || '' }
    } catch {
      // If the judgement fails for any reason, engage with NOTHING. Failing closed here costs a
      // like; failing open costs a tone-deaf public comment.
      return { postId: null, action: 'none', reason: 'could not judge the posts, so engaged with nothing' }
    }
  }

  /**
   * Turn the sender's OWN LinkedIn profile into the four facts every draft needs: name, role,
   * company, and what that company does.
   *
   * Deliberately conservative. A blank field is correct when the profile does not say — the whole
   * reason this exists is that the model previously GUESSED the sender's role and decided they ran
   * the company. It is better to leave "role" empty (the drafter then says nothing about it) than
   * to invent a seniority the profile never claimed.
   */
  async distillSenderProfile(args: { name: string; profileText: string }): Promise<SenderProfile> {
    const { name, profileText } = args
    if (!profileText.trim()) return { name: name.trim() || undefined }

    const system = `You extract four plain facts about a person from their own LinkedIn profile.

RULES:
- Use ONLY what the profile text states. Never infer, upgrade or embellish.
- "role" is their CURRENT job title as written (e.g. "Business Development", "Partnerships Lead"). If the profile does not clearly state a current title, return "" — do NOT guess, and never assume they founded, own or lead the company unless the profile says exactly that.
- "company" is the CURRENT employer's name only. If unclear, return "".
- "about" is ONE short factual sentence about what that COMPANY does (not about the person), drawn from the profile. If the profile does not say, return "".
- No marketing language, no adjectives like "leading" or "innovative". Plain and short.

Always respond with ONLY the raw JSON object requested — no explanation, no code fences.`

    const prompt = `Here is my own LinkedIn profile.

<profile>
${profileText.slice(0, 4000)}
</profile>
${name.trim() ? `\nThe name on the profile is "${name.trim()}".\n` : ''}
Respond with ONLY this JSON object, no prose and no code fences:
{"name": "", "role": "", "company": "", "about": ""}`

    try {
      const raw = parseJson<{ name?: string; role?: string; company?: string; about?: string }>(
        await this.run(system, prompt, 90_000, 'other')
      )
      const clean = (v?: string): string | undefined => {
        const t = (v ?? '').trim()
        return t && t.toLowerCase() !== 'unknown' && t !== '-' ? t : undefined
      }
      return {
        name: clean(raw.name) ?? (name.trim() || undefined),
        role: clean(raw.role),
        company: clean(raw.company),
        about: clean(raw.about)
      }
    } catch {
      // The profile read still gives us the name even if the distillation failed.
      return { name: name.trim() || undefined }
    }
  }

  /**
   * Draft a public comment on one of a prospect's posts.
   *
   * A different job from every other draft in this file, and a different register: this is not
   * outreach, it is showing up in someone's comments like a normal person. Short, curious,
   * additive, never a pitch — often literally just "Congratulations".
   *
   * The critical constraint is what it is NOT given: no transcript, no pointers, no campaign
   * goal. A comment is public, so grounding it in a private call would leak that conversation to
   * the prospect's whole network. The post is the only context, by construction — not by asking
   * the model nicely.
   */
  async draftComment(args: {
    name: string
    post: ProspectPost
    /** Who the comment is from. Used only to keep the voice right — never announced. */
    sender?: SenderProfile
    /** One short line about what the user does, so a mild relate-back is possible. Optional. */
    senderContext?: string
    /** The comment goal for this campaign — its own goal, distinct from the message goal. */
    goal?: string
    /** What the user asked to change about a previous draft, applied on a regenerate. */
    revisionNote?: string
  }): Promise<CommentDraft> {
    const { name, post, sender, senderContext, goal, revisionNote } = args
    const first = name.split(/\s+/)[0] || name

    const system = `You write short LinkedIn COMMENTS on other people's posts, as the user, in the first person.

You are a normal, curious professional leaving a comment — not a marketer, not a bot, not a salesperson.

HOW TO WRITE:
- SHORT. Most good comments are one sentence. Many are three words.
- Curious and additive: react to the actual substance, ask something genuine, or add one small observation.
- On plain good news (a new role, a promotion, an award, a launch), a simple "Congratulations ${first}." is not lazy, it is correct. Use it often.
- Sound like a person typing quickly on their phone. No corporate voice, no "Great insights!", no "Well said!", no "Couldn't agree more", no emoji spam, no hashtags.
- Never use words that read as AI-written: ${AI_WRITING_EXAMPLES.map((w) => `"${w}"`).join(', ')}.
- NEVER use em dashes (—) or en dashes (–). Use a comma.
- No exclamation-mark pile-ups. At most one, usually none.

HARD RULES:
1. The POST is the only thing you know. Everything you say must come from it. Do not invent facts about them, their company, or their work.
2. NEVER refer to any prior contact — no call, no meeting, no message, no "as we discussed", no "you mentioned". You are commenting in public.
3. NEVER pitch. No product, no service, no "we help companies", no call to action, no links, no asking them to DM you.
4. Do not be effusive or sycophantic. Do not compliment them as a person. React to the thing they posted.
5. What you write appears publicly under the user's real name. If you cannot say something genuine and safe about this post, say so with low confidence rather than writing filler.

Always respond with ONLY the raw JSON object the user asks for — no explanation, no code fences.${lessonsBlock(this.lessons)}`

    const relate = senderContext?.trim()
      ? `\nIf, and ONLY if, it fits completely naturally, you may make a very mild nod to your own world: ${senderContext.trim()}. This must be a light aside at most, never a pitch, and never the point of the comment. Most of the time, leave it out entirely.\n`
      : ''

    const prompt = `Write a comment to leave on ${name}'s LinkedIn post.
${sender?.name?.trim() ? `\nYou are commenting as ${sender.name.trim()}. Never sign the comment or state your own name in it — the comment already appears under your name.\n` : ''}${relate}
Here is their post, in full. It is the only thing you know about this.

<post>
${post.text}
</post>

${goal && goal.trim() ? `What this campaign hopes a comment achieves (keep it subtle, a comment is not a pitch): ${goal.trim()}\n\n` : ''}${
      revisionNote && revisionNote.trim()
        ? `The user reviewed your previous comment and asked for THIS change — honour it exactly while keeping every hard rule above: "${revisionNote.trim()}"\n\n`
        : ''
    }Decide what a thoughtful person would actually type here. If it is plain good news, a short congratulation is the right answer. If there is real substance, one curious sentence about that substance is better. Keep it under ${ENGAGEMENT.maxCommentChars} characters, and much shorter than that in most cases.

Now score confidence. HIGH (0.85+) when the post gives you something concrete and safe to respond to. LOW (below 0.75) when the post is vague, when anything you could write would be filler, or when the subject is at all sensitive and a public comment from a stranger would be unwelcome. A low score is a perfectly good outcome, I will review it.

Also give me two short things for my review card:
- "summary": 30 to 50 words, plainly summarising what THEIR post says (not your comment). Neutral, no fluff.
- "intent": 10 to 20 words on what your comment is doing — what it responds to and what it is trying to say.

Respond with ONLY this JSON object, no prose and no code fences:
{"message": "the comment text", "confidence": 0.0, "concern": "why this needs review, else empty string", "summary": "30-50 word summary of their post", "intent": "10-20 words on what this comment is doing"}`

    // Fixed at drafting time for the same reason as the job-post reply: a comment that fails its
    // check is discarded, not held for review.
    const raw = await this.rewriteTells(
      system,
      prompt,
      parseJson<Draft & { summary?: string; intent?: string }>(await this.run(system, prompt, 120_000, 'draft-comment')),
      'draft-comment',
      wordingSources({ name, context: post.text }, { goal, senderName: sender?.name, senderCompany: sender?.company, senderContext })
    )
    return {
      message: stripDashes(raw.message).trim(),
      confidence: raw.confidence,
      concern: raw.concern,
      postSummary: (raw.summary ?? '').trim(),
      rationale: (raw.intent ?? '').trim()
    }
  }

  /**
   * A LinkedIn post of the user's own, from their instructions. Optionally grounded in what the
   * tool knows about them and their company (`aboutMe`) and in saved posts that did well
   * (`examples`), which show what lands — never to be copied.
   */
  async writePost(args: {
    instructions: string
    aboutMe?: string
    examples?: SavedPost[]
    sender?: SenderProfile
    /** A redraft: the previous text and what to change about it. */
    previous?: string
    revisionNote?: string
  }): Promise<string> {
    const { instructions, aboutMe, examples = [], sender, previous, revisionNote } = args
    const system = `You write LinkedIn posts for the user, in the first person, as them.

HOW TO WRITE:
- Plain, specific, and human. One clear idea per post. Concrete details beat claims.
- A first line that makes someone stop scrolling, without clickbait or a question nobody asked.
- Short paragraphs, white space between them. No walls of text.
- No hashtag piles (two at most, usually none), no emoji bullets, no "Agree?" endings, no engagement bait.
- Never use words that read as AI-written: ${AI_WRITING_EXAMPLES.map((w) => `"${w}"`).join(', ')}.
- NEVER use em dashes (—) or en dashes (–). Use a comma or a full stop.
- Never invent facts, numbers, clients or results. If something is not given, leave it out or keep it general.

Always respond with ONLY the raw JSON object the user asks for — no explanation, no code fences.${lessonsBlock(this.lessons)}`

    const me = [sender?.name && `Name: ${sender.name}`, sender?.role && `Role: ${sender.role}`, sender?.company && `Company: ${sender.company}`, sender?.about && `What the company does: ${sender.about}`]
      .filter(Boolean)
      .join('\n')
    const prompt = `Write a LinkedIn post.

What I want:
${instructions.trim()}
${me ? `\nWho I am:\n${me}\n` : ''}${aboutMe?.trim() ? `\nWhat you know about me, my company and earlier work. Use what fits, ignore the rest:\n${aboutMe.trim()}\n` : ''}${
      examples.length
        ? `\nPosts I saved because they did well. Learn from their shape, hook and length. Never copy their words or claim their stories:\n\n${examples
            .map((p, i) => `[${i + 1}] ${p.authorName || 'Someone'}${p.likes !== null ? `, ${p.likes} reactions` : ''}${p.comments !== null ? `, ${p.comments} comments` : ''}\n${p.text.slice(0, 1200)}`)
            .join('\n\n')}\n`
        : ''
    }${previous?.trim() ? `\nYour previous draft:\n"""${previous.trim()}"""\n${revisionNote?.trim() ? `Change it like this, keeping every rule above: "${revisionNote.trim()}"\n` : 'Write a clearly different take.\n'}` : ''}
Respond with ONLY this JSON object, no prose and no code fences:
{"message": "the post text, with \\n for line breaks"}`

    const sources = wordingSources({ name: '', context: [instructions, aboutMe, previous, revisionNote].filter(Boolean).join('\n') }, { senderName: sender?.name, senderCompany: sender?.company, senderContext: sender?.about })
    const first = parseJson<{ message: string }>(await this.run(system, prompt, 180_000, 'draft-post'))
    const draft = await this.rewriteTells(system, prompt, { message: stripDashes(String(first.message ?? '')) }, 'draft-post', sources)
    return draft.message.trim()
  }

  /**
   * Which of these feed posts fit the research instructions, with one short reason each.
   * Batched so a long feed read stays inside one prompt per batch. A batch that fails picks nothing.
   */
  async matchPosts(instructions: string, posts: Array<Pick<SavedPost, 'authorName' | 'authorHeadline' | 'text' | 'likes' | 'comments'>>): Promise<Array<{ index: number; why: string }>> {
    const system = `You pick LinkedIn posts that match what the user is researching. Be strict: a post that only loosely touches the topic does not match. Always respond with ONLY the raw JSON object requested — no explanation, no code fences.`
    const out: Array<{ index: number; why: string }> = []
    const BATCH = 25
    for (let start = 0; start < posts.length; start += BATCH) {
      const batch = posts.slice(start, start + BATCH)
      const list = batch
        .map((p, i) => `[${i}] ${p.authorName || 'Unknown'}${p.authorHeadline ? ` (${p.authorHeadline.slice(0, 80)})` : ''} · ${p.likes ?? '?'} reactions · ${p.comments ?? '?'} comments\n${p.text.slice(0, 600)}`)
        .join('\n\n')
      const prompt = `What I am looking for:
${instructions.trim()}

Posts from my feed:

${list}

Respond with ONLY this JSON object, no prose and no code fences:
{"matches": [{"index": 0, "why": "one short sentence on why it fits"}]}
Use an empty list when none fit.`
      try {
        const raw = parseJson<{ matches?: Array<{ index: number; why?: string }> }>(await this.run(system, prompt, 120_000, 'match-posts'))
        for (const m of raw.matches ?? []) {
          if (Number.isInteger(m.index) && m.index >= 0 && m.index < batch.length) out.push({ index: start + m.index, why: String(m.why ?? '').trim() })
        }
      } catch {
        // a failed batch matches nothing; the rest of the feed still gets judged
      }
    }
    return out
  }

  /**
   * Generic campaign, live conversation only: the next message in an existing thread. No
   * transcript — the thread and the goal are all it has.
   */
  async draftThreadReply(args: {
    name: string
    thread: ThreadMessage[]
    config: CampaignConfig
    sender?: SenderProfile
  }): Promise<Draft> {
    const { name, thread, config, sender } = args
    const prompt = `You are already in a conversation with ${name}. Here it is, oldest first.
${senderBlock(sender)}
<conversation>
${formatThread(thread, name)}
</conversation>

Write the next message in this conversation, moving it toward the campaign goal. It must read as a natural continuation — no reintroductions, no repeating what has already been said.

If the conversation does not give you a natural, non-forced way to move toward the goal, score confidence low and say why. A pushy non-sequitur to someone already engaging with you is the most expensive mistake available here.

Respond with ONLY this JSON object, no prose and no code fences:
{"message": "the message text", "confidence": 0.0, "concern": "what's wrong if confidence is below 0.75, else empty string"}`

    const system = buildSystemPrompt(config, 'call', this.lessons)
    const draft = parseJson<Draft>(await this.run(system, prompt, 120_000, 'draft-reply'))
    // Grounded on the name only, like the validator that checks this reply next: it never sees the
    // thread, so excusing a word here because they used it would just move the flag to review.
    return await this.rewriteTells(
      system,
      prompt,
      { ...draft, message: stripDashes(draft.message) },
      'draft-reply',
      wordingSources({ name }, offerOf(config, sender))
    )
  }

  // --- campaign brain: reply planner and campaign planning ------------------------

  /**
   * Classify a prospect's reply and, when it deserves one, draft the answer. The category decides
   * what happens next (see `replyRule` in shared/inbox.ts); this only reads and writes.
   * `followUp` asks for the follow-up to an earlier "not now" or out-of-office instead.
   */
  async planReply(args: {
    name: string
    config: CampaignConfig
    thread: ThreadMessage[]
    newMessages: string[]
    sender?: SenderProfile
    followUp?: boolean
  }): Promise<{ category: ReplyCategory; reason: string; reply: string; followUpInDays?: number }> {
    const { name, config, thread, newMessages, sender, followUp } = args
    const system = buildSystemPrompt(config, 'call', this.lessons)
    const task = followUp
      ? `${name} told us earlier that now was not a good time (or was away). That was a while ago. Write a short, warm follow-up that re-opens the conversation without pressure. Do not repeat the earlier message. Use category "interested" for this follow-up.`
      : `${name} has replied to us on LinkedIn. Their new message(s), after our last one:\n${newMessages.map((m) => `"""${m.slice(0, 2000)}"""`).join('\n')}\n\nFirst decide what the reply means, then write our answer only when one is warranted.`
    const prompt = `${task}
${senderBlock(sender)}
The conversation so far, oldest first:
<conversation>
${formatThread(thread, name)}
</conversation>

Categories:
- "interested": they are interested, or they asked a question. Answer it plainly, and move toward the campaign's ask. Never invent facts about the offer.
- "not-now": not a good time, maybe later. No reply needed. Say in how many days to follow up if they gave a time ("next quarter" = 90).
- "not-interested": a clear no, or asked not to be contacted. No reply.
- "out-of-office": an automatic away message. No reply. Days until they are back, if it says.
- "wrong-person": they are not the right person or they referred us to someone else. Write a one-line thank-you only if they named someone, and put who they named in "reason".

Respond with ONLY this JSON object, no prose and no code fences:
{"category": "interested", "reason": "one line on why", "reply": "the message to send, or empty string", "followUpInDays": 0}`

    const raw = parseJson<{ category?: string; reason?: string; reply?: string; followUpInDays?: number }>(
      await this.run(system, prompt, 120_000, 'reply-plan')
    )
    const allowed: ReplyCategory[] = ['interested', 'not-now', 'not-interested', 'out-of-office', 'wrong-person']
    // An unknown label is treated as a reply that needs a person, never as a "no" that blocks them.
    const category = allowed.includes(raw.category as ReplyCategory) ? (raw.category as ReplyCategory) : 'wrong-person'
    let reply = stripDashes(typeof raw.reply === 'string' ? raw.reply : '').trim()
    if (reply) {
      reply = (
        await this.rewriteTells(system, prompt, { message: reply }, 'reply-plan', wordingSources({ name, context: newMessages.join(' ') }, offerOf(config, sender)))
      ).message.trim()
    }
    return {
      category,
      reason: String(raw.reason ?? '').slice(0, 300),
      reply,
      followUpInDays: typeof raw.followUpInDays === 'number' && raw.followUpInDays > 0 ? raw.followUpInDays : undefined
    }
  }

  /** Planning runs on the strongest model and may search the web. Drafting never does either. */
  private planOpts(): { model: string | null; allowedTools: string[] } {
    return { model: this.backend.id === 'claude' ? 'opus' : null, allowedTools: ['WebSearch', 'WebFetch'] }
  }

  /**
   * One turn of the campaign-brief conversation. Claude reads the conversation and the brief so
   * far, records what the user said (collect / refine) or fills the gaps (plan), and answers.
   * The rules for what it may write are enforced again in code by `applyBriefUpdate`.
   */
  async briefTurn(args: {
    messages: Array<{ role: 'user' | 'assistant'; text: string }>
    brief: CampaignBrief
    sources: Partial<Record<BriefKey, BriefSource>>
    phase: BriefPhase
    people: string
    memory: string
    sender?: SenderProfile
  }): Promise<{ reply: string; updates: Record<string, unknown>; wantsPlan: boolean }> {
    const { messages, brief, sources, phase, people, memory, sender } = args
    const missing = new Set(missingFields(brief))
    const fields = (Object.keys(BRIEF_FIELDS) as BriefKey[])
      .map((k) => {
        const v = brief[k]
        const shown = v === null || v === '' ? '(empty)' : typeof v === 'string' ? v : JSON.stringify(v)
        return `- ${k} (${BRIEF_FIELDS[k].about})${missing.has(k) ? ' [REQUIRED, missing]' : ''}${sources[k] ? ` [set by ${sources[k]}]` : ''}: ${shown}`
      })
      .join('\n')
    const rules: Record<BriefPhase, string> = {
      collect: `PHASE: COLLECT. Record in "updates" ONLY what the user has actually said in the conversation. Never guess, never fill a field from your own judgement, never infer a field the user did not state. Then, in "reply", acknowledge briefly and ask about the most important missing required fields: at most 3 short questions, one line each, numbered. If nothing required is missing, say the brief is complete and that they can press "Plan the rest" or "Build campaign". If the user asks you to plan, build, fill in or decide the rest yourself, set "wantsPlan": true, record nothing new, and reply with one short line saying you will plan it.`,
      plan: `PHASE: PLAN. The user asked you to build the rest. Fill EVERY empty field in "updates" from the user's words, what the tool remembers, the people on the list and their Trellus history, a quick web search when useful, and your judgement. Never change a field set by the user. "proof" may only contain facts stated by the user or in the memory; if there are none, leave it empty rather than inventing any. Then write "reply" as one paragraph, plain prose, describing the campaign as it will run: who it reaches, what the messages say and offer, the ask, what it does (requests, messages, likes, comments) and the tone. End with one line naming which parts you inferred, and invite changes.`,
      refine: `PHASE: REFINE. Apply the user's latest requested changes to the brief in "updates", touching only the fields they asked to change. Reply in one or two sentences saying what changed. If the change is substantial, follow with the updated one-paragraph brief. If they ask you to re-plan everything, set "wantsPlan": true.`
    }
    const prompt = `You are helping the user set up a LinkedIn outreach campaign by building a campaign brief with them in a chat.
${senderBlock(sender)}
${memory ? `What the tool remembers about the company and past campaigns:\n${memory}\n` : ''}
The people on the list so far:
${people || '(no list loaded yet)'}

The brief so far:
${fields}

The conversation (oldest first):
${messages.slice(-24).map((m) => `${m.role === 'user' ? 'USER' : 'YOU'}: ${m.text}`).join('\n')}

${rules[phase]}

"actions" is an object {"connect": bool, "message": bool, "likes": bool, "comments": bool}. "type" is one of "pitch", "transcript", "generic".
Respond with ONLY this JSON object, no prose and no code fences:
{"reply": "…", "updates": {"field": "value"}, "wantsPlan": false}`
    const system =
      'You build LinkedIn outreach campaign briefs with the user, in a chat. You are concise and concrete, you never invent facts about the user\'s company, customers or results, and you follow the phase rules exactly. Always respond with ONLY the raw JSON object asked for, no code fences.'
    const raw = parseJson<{ reply?: string; updates?: Record<string, unknown>; wantsPlan?: boolean }>(
      await this.run(system, prompt, phase === 'plan' ? 300_000 : 180_000, 'plan', phase === 'plan' ? this.planOpts() : { model: null })
    )
    return {
      reply: stripDashes(String(raw.reply ?? '')).trim(),
      updates: raw.updates && typeof raw.updates === 'object' ? raw.updates : {},
      wantsPlan: raw.wantsPlan === true
    }
  }

  /** Read the company website's text into a short profile: what we sell, to whom, proof. */
  async summarizeWebsite(args: { url: string; text: string }): Promise<string> {
    const prompt = `This is the text of our company website (${args.url}):
"""${args.text.slice(0, 15_000)}"""

Summarise it for someone planning outreach: what we sell, who it is for, the problems it solves, and any concrete proof points stated on the site (customers, numbers). Plain prose, under 200 words. Only what the site says.`
    return stripDashes((await this.run(PLANNER_SYSTEM, prompt, 180_000, 'plan', { model: this.planOpts().model })).trim())
  }

  // --- process plumbing -----------------------------------------------------------

  /**
   * One generation call, with retries. The backend owns the invocation; this owns the policy:
   * what to retry, what to give up on, and recording what it cost.
   */
  private async run(
    system: string,
    prompt: string,
    timeoutMs: number,
    kind: AiCallKind = 'other',
    opts: { model?: string | null; allowedTools?: string[] } = {}
  ): Promise<string> {
    let lastErr: unknown = null
    for (let attempt = 0; attempt < 3; attempt++) {
      const startedAt = Date.now()
      try {
        const { text, usage } = await this.backend.generate({
          system,
          prompt,
          model: opts.model !== undefined ? opts.model : this.model,
          timeoutMs,
          allowedTools: opts.allowedTools
        })
        // Token usage is recorded verbatim from the CLI's own report, never estimated. A backend
        // that doesn't report it (Codex) sends zeros, and `reportsUsage` tells the UI to say so.
        this.onUsage?.({
          at: Date.now(),
          campaignId: this.usageContext.campaignId,
          prospectId: this.usageContext.prospectId,
          kind,
          ...usage,
          durationMs: Date.now() - startedAt
        })
        return text
      } catch (err) {
        lastErr = err
        // Auth / install problems are permanent for this run — don't retry into them.
        if (/log ?in|auth|unauthor|credential|API key|not installed|not on PATH|ENOENT/i.test(String(err))) break
        if (attempt < 2) await new Promise((r) => setTimeout(r, 1500 * (attempt + 1) + Math.random() * 800))
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
  }
}

/**
 * How to write to someone because of a job they posted.
 *
 * A hiring post is the strongest cold signal there is — it is public, dated, specific, and it says
 * out loud what the person currently lacks. It is also the easiest one to ruin. The three failure
 * modes this block exists to prevent:
 *
 *  - Applying for the job. They posted a role; a message about it reads as a candidate unless the
 *    reason for writing is made obvious immediately.
 *  - Sounding surveilled. "I saw you posted 4 days ago about your Journey Builder gap" is true and
 *    unpleasant. One plain reference is warm; detail is creepy.
 *  - Selling against their choice. They have decided to hire. Telling them not to is arguing with
 *    a decision they have already made and announced.
 */
const JOB_POST_GUIDANCE = `
YOU ARE WRITING BECAUSE OF SOMETHING THEY POSTED — most likely a role they are hiring for. That shapes the whole message:

- Make it obvious in the FIRST LINE that you are not applying. They are reading replies to a job post, so a message that opens by admiring the role gets filed as a candidate and never read again.
- Reference the post ONCE, plainly, the way a person would ("saw you're hiring for X"). Do NOT quote it back at them, do not recite its details, and never mention how you found it, how long ago it was, or how many people engaged with it. Knowing too much reads as surveillance, not attention.
- What a hiring post actually tells you is that there is more work than there are people to do it, right now. Speak to THAT, not to the vacancy. The opening is a live problem with a deadline attached.
- Do not argue with the hire. They have decided, publicly. Anything that reads as "you don't need to hire, you need us" contradicts a decision they have already announced and makes you sound like you were not listening.
- The research note about WHY they were flagged is our own inference. It may guide your angle. It is never a fact about them and must never be repeated to them.
- If the post is not a hire at all (a product launch, a milestone, an opinion), ignore all of the above and just treat it as the specific real thing you noticed.
- THE CAMPAIGN MAY ALSO HAVE LEFT A PUBLIC COMMENT ON THIS POST. That comment is not a conversation, it may not have been posted, and they will not have read it. Never refer to it, never follow on from it, and above all never write "as promised", "as mentioned" or anything else implying you already said you would send something. You have promised them nothing.
`

/**
 * The angle for a job post, by WHO posted it.
 *
 * The same hiring post means two different things depending on who put it up, and the message that
 * works for one insults the other:
 *
 *  - An END COMPANY is hiring because work is waiting on a person. What is useful to them is the
 *    work getting done. What is NOT useful is being sold people, which is just their hiring problem
 *    handed back in a different shape.
 *  - An AGENCY is hiring to service its own clients. Two things genuinely help them — taking the
 *    delivery, or putting people into their team — and which one lands depends on the deal, so
 *    naming both briefly is the point rather than a hedge. The trap here is sounding like a
 *    competitor: any hint that you would deal with their client directly ends the conversation.
 *
 * These describe the AUDIENCE and what they care about. What you are actually offering still comes
 * from the campaign goal and the sender's own details — nothing here may invent a service.
 */
const AUDIENCE_GUIDANCE: Record<'agency' | 'direct', string> = {
  direct: `
WHO YOU ARE WRITING TO: the END COMPANY — they need this capability themselves, and the work is waiting on a hire.

- What they actually feel is time. A role posted today is a person starting in two or three months, and the project sits still until then. That gap is the only thing worth speaking to.
- Frame your offer (as described in the campaign goal above) around the WORK getting done, not around people. "We can take the build on" reads as relief; "we have candidates" reads as another recruiter in their inbox.
- Cost and risk are secondary notes, not the opener, and only if you have something concrete to say. Never assert a saving you were not given.
- Do NOT offer to supply staff to an end company unless the campaign goal explicitly says that is what you do. It hands their hiring problem straight back to them.
`,
  agency: `
WHO YOU ARE WRITING TO: an AGENCY / consultancy / staffing firm — they are hiring to service THEIR clients or to build bench, not because they need the tool themselves.

- Write peer to peer, supplier to partner. They are in the same business as you, so anything that explains their own market to them lands badly.
- Two things can help them and it is worth naming both in one short line, because the flexibility IS the offer: take the delivery off them, or put people into their team. Do not write two paragraphs about it, and still end with ONE ask.
- NEVER imply you would work with their end client directly, ask who the client is, or say anything that could read as going around them. That single suspicion ends the conversation, and it is the reason most messages from people like you get ignored.
- Their pressure is winning or servicing work without the capacity to deliver it, and margin on every hour. Speak to that, not to "we help companies like yours".
- Only offer what the campaign goal above actually says you do. If it does not mention supplying people, do not offer people.
`
}

export function lessonsBlock(lessons?: string[]): string {
  const list = (lessons ?? []).map((l) => l.trim()).filter(Boolean)
  if (list.length === 0) return ''
  // The user has already corrected these once. Repeating the same mistake after being told is the
  // fastest way for the tool to feel unlearnable, so this sits high in the system prompt.
  return `\n\nWHAT THIS USER HAS ALREADY CORRECTED — these are standing instructions from their own edits. Follow every one of them in this message, even if nothing in this specific prospect's context reminds you of it:\n${list
    .map((l) => `- ${l}`)
    .join('\n')}\n`
}

/**
 * The OFFER block for a pitch campaign — the user's own description of what they're selling,
 * placed in the SYSTEM prompt so it frames every draft rather than competing with the per-person
 * details in the user prompt.
 *
 * `proof` is fenced off deliberately: it is the whitelist of claims the drafter may make, and it
 * is also what `campaignGrounding` feeds the validator, so the two agree on what counts as a
 * stated fact. Without that pairing, every real product name in the brief would be flagged as an
 * invention and every draft would land in the review queue.
 */
export function pitchBlock(pitch?: PitchBrief): string {
  const brief = pitch?.brief?.trim()
  const proof = pitch?.proof?.trim()
  const avoid = pitch?.avoid?.trim()
  const ask = pitch?.ask?.trim()
  if (!brief) {
    // No offer, but the campaign context may still carry claims, a never-say list or an ask —
    // a reconnect campaign has an ask and no product. Those used to be dropped on the floor
    // because this block bailed out at the first missing field.
    return [
      proof
        ? `

SPECIFIC CLAIMS YOU ARE ALLOWED TO MAKE. These are verified. Anything of this kind that is NOT listed here is off limits:

<proof_points>
${proof}
</proof_points>`
        : '',
      avoid
        ? `

NEVER SAY ANY OF THIS. The user has explicitly ruled these out, and this overrides everything else:

<never_say>
${avoid}
</never_say>`
        : '',
      ask
        ? `

THE ASK THE USER WANTS AT THE END OF THE MESSAGE — use this one, phrased naturally in your own words rather than pasted:
"${ask}"`
        : ''
    ].join('')
  }

  return `

WHAT THIS CAMPAIGN IS OFFERING — written by the user, in their own words. This is the ONLY thing you know about what we sell. Everything you claim about it must come from this section. If it is not in here, you do not know it and you do not say it:

<offer_brief>
${brief}
</offer_brief>${
    proof
      ? `

SPECIFIC CLAIMS YOU ARE ALLOWED TO MAKE. These are verified. You may use them verbatim or in your own words. Anything of this kind that is NOT listed here is off limits, no matter how plausible it sounds:

<proof_points>
${proof}
</proof_points>`
      : `

You have NO verified numbers, customer names, or results for this offer. Do not produce any. Write about what it does, not about how well it has done.`
  }${
    avoid
      ? `

NEVER SAY ANY OF THIS. The user has explicitly ruled these out, and this overrides everything else in the brief:

<never_say>
${avoid}
</never_say>`
      : ''
  }${
    ask
      ? `

THE ASK THE USER WANTS AT THE END OF THE MESSAGE — use this one, phrased naturally in your own words rather than pasted:
"${ask}"`
      : ''
  }

WRITING THE PITCH: one specific, relevant thing, in plain language, in the fewest words that carry it. You are writing to one named person who owes you nothing, not broadcasting to a list. Do not stack benefits, do not list features, and never let the message read like marketing copy.`
}

/** The offer side of `wordingSources`: what the user wrote about the offer and themselves. */
function offerOf(config: CampaignConfig, sender?: SenderProfile): Parameters<typeof wordingSources>[1] {
  return { goal: config.goal, pitch: config.pitch, senderName: sender?.name, senderCompany: sender?.company }
}

/**
 * The stable, per-campaign system prompt: goal, tone, and the hard rules. Identical
 * across every prospect in a campaign, so the CLI's own prompt cache reuses it.
 */
function buildSystemPrompt(
  config: CampaignConfig,
  mode: ContextKind = 'call',
  lessons?: string[],
  // Defaults to the campaign's own context. Before the single context box, only a pitch campaign
  // could carry an offer, a never-say list or an ask, and only the pitch path passed one here.
  pitch: PitchBrief | undefined = config.pitch
): string {
  const style = config.styleGuide
  const spoke = mode === 'call'

  const styleBlock = style
    ? `The voice you are writing in, distilled from the user's own past messages:
- Tone: ${style.tone}
- Structure: ${style.structure}
- Sentence length: ${style.sentenceLength}
- Greeting: ${style.greeting}
- Sign-off: ${style.signoff}
- Vocabulary: ${style.vocabulary}
- Never: ${style.avoid}`
    : `The voice you are writing in: ${config.toneBrief || 'direct, warm, and human. No corporate filler.'}`

  // When "use the name as the purpose" is on, the AI infers what the campaign is about from its
  // NAME (plus any typed goal). Otherwise it's just the typed goal.
  const goalBlock = config.deriveGoalFromName
    ? `${config.goal?.trim() ? config.goal.trim() + '\n\n' : ''}This campaign is named "${config.name}". Infer from that name what the campaign is about — its purpose, its audience, and the kind of outreach it implies — and let that shape every message. Do not mention or quote the campaign name itself.`
    : config.goal?.trim() ||
      // A pitch campaign's purpose lives in its offer brief, so a typed goal is optional there —
      // this keeps the section from being empty rather than asking the user to say it twice.
      (pitch?.brief?.trim()
        ? 'Start a real conversation with people who would genuinely benefit from the offer described below, and get a reply.'
        : config.goal)

  return `You write short LinkedIn outreach messages on behalf of the user. You are writing AS them, in the first person — never about them.

THE GOAL OF THIS CAMPAIGN:
${goalBlock}${pitchBlock(pitch)}${lessonsBlock(lessons)}

${styleBlock}

THIS IS A LINKEDIN MESSAGE, NOT AN EMAIL. Write it the way you'd fire off a quick, friendly DM to someone you just spoke with:

- Open by addressing them by their first name.
- Keep it conversational and simple — a couple of short, plain sentences carrying one clear thought. Short wins.
- No email scaffolding: no "Dear", no "Hi there," sitting on its own line, no subject-line feel, no formal sign-off.
- Keep it to one short paragraph by default. If the voice and format notes above ask for line breaks or short paragraphs, follow them exactly and separate paragraphs with a blank line.
- Write ONE complete message, start to finish. Never begin mid-sentence or drop the reader into the middle of a thought.

THE ASK (this is where most outreach dies). End with ONE clear, easy, specific ask that is worth their time:
- Make the ask about THEM and what they'd get, not about your calendar. The reader should be able to tell, in one line, why replying is worth it.
- Be concrete. Name the actual thing you'd talk about, drawn from what you know about them, instead of a generic meeting request.
- BANNED as lazy filler — never write these, in any wording: ${BANNED_ASKS.map((a) => `"${a}"`).join(', ')}. Each one is flagged automatically and sent back for review.
- The lightest ask that gets a reply beats the biggest one. A direct question they can answer in one line is often better than asking for a call at all — questions get replies; calendar requests get ignored.
- Never stack two asks, and never add a deadline or urgency you don't genuinely have.

WRITE LIKE A PERSON, NOT LIKE AI. People spot machine-written outreach in one line and stop reading.
- Never use these words or phrases, in any form: ${AI_WRITING_EXAMPLES.map((w) => `"${w}"`).join(', ')}. A draft that uses one is sent back to be rewritten.
- No lists of three ("faster, cheaper and simpler"). One point lands. Three reads like ad copy.
- No hype and no inflated importance. Use the plain word a person would say out loud.
- No clause tacked on with "-ing" to sound thoughtful (", ensuring...", ", highlighting...").
- Do not flatter their company or their career. React to one specific fact instead.
- No vague upbeat closer ("excited to see what's next").

HARD RULES:

1. The person's name, job title, and company are given to you in the prompt from our own records — use those exactly.${
    spoke
      ? ' Do NOT take a company name or a job title from the transcript; call transcripts are often mis-heard and get these wrong. Everything you say about your actual CONVERSATION, on the other hand, must come from the transcript — no invented numbers, timelines, or claims. If the transcript does not say it, you do not know it.'
      : ' Everything specific you say must come from the research pointers you are given — no invented numbers, timelines, funding, headcount, or motives. If the pointers do not say it, you do not know it.'
  }${
    pitch?.brief?.trim()
      ? ' And everything you say about what we are OFFERING must come from the offer brief above — no invented metrics, customers, integrations, pricing, guarantees, or results.'
      : ''
  }

2. The connection note has a hard limit of ${CONNECTION_NOTE_MAX_CHARS} characters, including spaces. Going over means it does not send. Count them.

3. ${
    spoke
      ? 'Write like a person who was on that call, not like a marketer who read a summary of it. Reference the specific thing, not the category of thing.'
      : 'Write like a person who noticed one specific, real thing about them and had a genuine reason to reach out. Reference the specific thing, not the category of thing. You have NEVER spoken to them, so never imply you have.'
  }

4. No placeholders. Never emit "[name]", "{{company}}", "the prospect", or anything a human would have to fill in. What you write is what gets sent.

5. Sound like a human being, but COLD-ISH and professional — this is a standalone ${
    spoke ? 'follow-up to a phone call' : 'first approach to someone who does not know you'
  }, not a warm reply in a live chat. No "I hope this message finds you well". No "I wanted to reach out". No "circling back". Do NOT gush or over-empathize: avoid "totally understand", "no rush at all", "no worries", "pick up where we left off", and anything that sounds like you're mid-conversation. No exclamation marks unless the style guide above calls for them.

   NEVER use em dashes (—) or en dashes (–) anywhere in the message. Use a comma instead. This is absolute.

6. ${
    pitch?.brief?.trim()
      ? `Score confidence on whether this message is worth sending: HIGH when it is grounded entirely in the offer brief and aimed at something this person would plausibly care about; LOW when the brief was too vague to say anything concrete, when you had to stretch a claim, or when the offer is a poor fit for their role.${
          spoke ? '' : ' You have NEVER spoken to this person — never write anything implying you have.'
        }`
      : spoke
      ? 'Confidence defaults to HIGH for these reconnect campaigns. A thin or vague call is NOT a reason for low confidence — reconnecting after a bad time is exactly the goal. Score low ONLY when the transcript clearly shows the person is not interested (they declined or asked not to be contacted).'
      : `You have NEVER spoken to this person. NEVER write anything implying you have — every one of these is rejected automatically: ${PRIOR_CONTACT_EXAMPLES.map(
          (p) => `"${p}"`
        ).join(', ')}. Score confidence LOW when the pointers give you no specific, non-generic hook.`
  }

BEFORE YOU ANSWER, reread the message and fix it if either is true:
1. It could go to someone else with only the name changed. Use the specific thing you were given about them. If you were given nothing specific, aim it at what someone in their role cares about, and never invent a detail to make it look personal.
2. It has a phrase the sender would never say out loud. Say it the way they would.

Always respond with ONLY the raw JSON object the user asks for — no explanation, no code fences.`
}

/**
 * The user's own instruction about what was wrong with a previous draft.
 *
 * Placed LAST and stated as overriding, because it is the most reliable signal in the whole
 * prompt: a human read the actual output and said what to fix. The most common complaint is that
 * a draft reads like scraped profile data, so it is named explicitly here rather than left to
 * inference.
 */
function revisionBlock(note?: string): string {
  const n = (note || '').trim()
  if (!n) return ''
  return `

THE PREVIOUS DRAFT WAS REJECTED BY THE SENDER. This is their instruction, and it OVERRIDES the general guidance above:
"${n}"

Rewrite accordingly. Do not repeat the fault they described. If they say it sounds generic, scraped, or automated, that means: stop restating their profile back at them, drop any phrasing that could be sent to a hundred people, and make the specific reason you are writing to THIS person the whole point of the message. Shorter and plainer is almost always the fix.`
}

/** A one-line "who they are" context block from the CSV's name/title/company columns.
 * These are the authoritative facts about the prospect — the company especially must come
 * from here, never from the (often mis-transcribed) call transcript. */
function whoBlock(name: string, title?: string, company?: string): string {
  const first = name.split(/\s+/)[0] || name
  const facts: string[] = []
  if (title?.trim()) facts.push(`their role is ${title.trim()}`)
  if (company?.trim()) facts.push(`they work at ${company.trim()}`)
  const factLine = facts.length ? ` From our records: ${facts.join(', ')}.` : ''
  const companyNote = company?.trim()
    ? ` If you mention their company, use exactly "${company.trim()}" — ignore any company name that appears in the transcript.`
    : ''
  return `\nYou are writing to ${name}; address them by their first name, "${first}".${factLine}${companyNote}\n`
}

/** Tell the model how long ago the call was, and how that should change the framing. The
 * memory of a call fades: days ago they still remember it vividly; weeks or months ago they
 * may barely recall it, so the message has to jog their memory rather than assume it. */
function recencyBlock(daysSinceCall?: number): string {
  if (daysSinceCall === undefined) return ''
  const d = daysSinceCall
  const howLong =
    d <= 1 ? 'today or yesterday' : d < 7 ? `${d} days ago` : d < 14 ? 'about a week ago' : d < 45 ? `about ${Math.round(d / 7)} weeks ago` : d < 75 ? 'about two months ago' : d < 135 ? 'a few months ago' : 'several months ago'

  let guidance: string
  if (d < 7) {
    guidance =
      'It was recent enough that they likely remember it — you can reference the call briefly (e.g. that you called and caught them at a busy moment) and ask if there is a better time. Keep it light and brief; do NOT over-apologize or gush ("totally understand", "no rush at all"), and do not write as if the call is still going.'
  } else if (d < 21) {
    guidance =
      'Enough time has passed that they may not remember the details — gently remind them you spoke a week or two ago before making your point; do not assume the specifics are fresh in their mind.'
  } else {
    guidance =
      'This was a while ago and they likely do NOT remember the conversation well. Do not act as if it just happened. Reintroduce the context lightly ("we spoke a little while back…"), acknowledge it has been some time, and keep it low-pressure — you are essentially re-opening a cold-ish thread.'
  }
  return `\nTiming: this call happened ${howLong} (${d} day${d === 1 ? '' : 's'} ago, relative to today). ${guidance}\n`
}

/** Compare the LAST time WE messaged them on LinkedIn against the call date, and steer tone/
 * content accordingly. This is the "check the dates" logic the user asked for:
 *   - messaged recently (≤3 days) + no newer call → a VERY light one-line nudge, or hold off
 *   - messaged recently BUT the call is newer → something new to say, so a call-grounded NUDGE
 *   - the call was long ago and we've already messaged since → don't recap the call, just nudge
 */
function nudgeLogicBlock(name: string, daysSinceCall?: number, daysSinceLastMessage?: number): string {
  if (daysSinceLastMessage === undefined) return '' // no known prior message → normal reconnect logic
  const first = name.split(/\s+/)[0] || name
  const lm = daysSinceLastMessage
  const lastMsgWhen = lm === 0 ? 'today' : lm === 1 ? 'yesterday' : `${lm} days ago`
  let s = `\nDATES — READ CAREFULLY. You last messaged ${name} on LinkedIn ${lastMsgWhen}.`

  const callNewer = daysSinceCall !== undefined && daysSinceCall < lm

  if (lm <= 3) {
    s += ` That is RECENT, so a fresh full reconnect now would be pushy.`
    if (callNewer) {
      s += ` HOWEVER the call is more recent than that last message (${daysSinceCall} day${daysSinceCall === 1 ? '' : 's'} ago), so there genuinely IS something new: send a SHORT message grounded in the call, but in a light NUDGE tone — one or two sentences, low-pressure, NOT a fresh reintroduction.`
    } else {
      s += ` There is nothing new since that message (the call is not more recent), so do NOT restate the call. Either recommend holding off (set confidence low and say so in "concern"), or write a VERY light one-line nudge and nothing more, e.g. "Hey ${first}, just checking if you had a chance to see my last message." No pitch, no recap.`
    }
  } else if (daysSinceCall !== undefined && daysSinceCall >= 7) {
    s += ` The call itself was a while ago (${daysSinceCall} days ago) and you have already messaged since, so they do NOT need to be told about the call or what you discussed again. Keep this to a light nudge on your last message — no recap of the call.`
  } else {
    s += ` Enough time has passed since that message that a brief, well-judged follow-up is reasonable — keep it light and do not repeat what you already said.`
  }
  return s + '\n'
}

/** Render a thread for a prompt, but BOUNDED: only the most recent messages, each truncated, so
 * a very long history (some are 50+ messages) can't blow up the prompt — which is the most likely
 * cause of the CLI choking on thread replies. Oldest-first within the kept window. */
function formatThread(thread: ThreadMessage[], name: string, maxMessages = 16, maxChars = 500): string {
  const recent = thread.slice(-maxMessages)
  const omitted = thread.length - recent.length
  const lines = recent.map((m) => {
    const who = m.fromThem ? name : 'Me'
    const text = m.text.length > maxChars ? `${m.text.slice(0, maxChars)}…` : m.text
    return `${who}: ${text}`
  })
  if (omitted > 0) lines.unshift(`(…${omitted} earlier message${omitted === 1 ? '' : 's'} omitted…)`)
  return lines.join('\n')
}

/**
 * Who the message is FROM.
 *
 * Two hard-won rules live here:
 *
 * 1. NO SELF-INTRODUCTION. This used to literally instruct the model to write `this is <name>`,
 *    and it dutifully opened every message with it. On LinkedIn the recipient already sees your
 *    name, photo and headline above the message — announcing yourself is the single clearest tell
 *    that a message was machine-written (nobody types "This is Shreyansh" into a LinkedIn chat).
 *
 * 2. NO INVENTED ROLE OR OWNERSHIP. Given only a company name, the model would decide the sender
 *    RUNS it ("I run Genetrix") — a false claim, sent to a stranger, under a real person's name.
 *    Role and company facts may come ONLY from what the user actually filled in.
 */
export function senderBlock(sender?: SenderProfile): string {
  const name = sender?.name?.trim()
  const role = sender?.role?.trim()
  const company = sender?.company?.trim()
  const about = sender?.about?.trim()

  const lines: string[] = []
  lines.push(
    name
      ? `YOU ARE ${name}, writing as yourself in the first person.`
      : `You are writing as yourself in the first person. You have NOT been given your own name, so never state one.`
  )

  // The anti-tell. Stated in the negative AND with examples, because the model reaches for a
  // self-introduction by default when it knows its own name.
  lines.push(
    `NEVER introduce yourself or state your own name in the message. LinkedIn already shows the recipient who you are, so writing your name reads as automated. Do NOT open with, or include anywhere: "This is ${name || 'X'}", "My name is…", "${name || 'X'} here", "I'm ${name || 'X'} from…", or a signature/sign-off with your name. Just say the thing you actually want to say.`
  )

  if (role && company) lines.push(`Your role: you are ${role} at ${company}.`)
  else if (role) lines.push(`Your role: ${role}.`)
  else if (company) lines.push(`You work at ${company}.`)

  if (about) lines.push(`What ${company || 'your company'} does: ${about}`)

  // The ownership guard — only relevant once a company is known.
  if (company) {
    lines.push(
      `State your role EXACTLY as given above and nothing more. Do NOT claim to own, run, lead or have founded ${company}, and do NOT invent a team size, a title, or a seniority you were not given. If the role above is empty, do not describe your position at all.`
    )
  } else {
    lines.push(`You have NOT been told your role or company, so never claim one, and never say you run, own or lead any company.`)
  }

  return `\n${lines.join(' ')}\n`
}

/**
 * Remove em/en dashes from a message — a hard, non-negotiable style rule for every campaign
 * (the user does not want them, ever). Models reach for "—" constantly, so instructing isn't
 * enough; we deterministically rewrite them to commas and tidy the spacing/punctuation left
 * behind. Ordinary hyphens ("co-founder", "9-5") are U+002D and are deliberately untouched.
 */
export function stripDashes(s: string): string {
  // Every pattern here works on HORIZONTAL whitespace only. The last step used to squeeze any run
  // of two or more whitespace characters — and a newline is whitespace — so a draft written as
  // "Hi Igor,\n\nWill you be there?" was flattened onto one line before it was ever stored. No
  // tone instruction about line breaks could survive that.
  return s
    .replace(/[ \t]*[—–][ \t]*/g, ', ') // em (U+2014) / en (U+2013) dash, with any spacing → comma
    .replace(/[ \t]+,/g, ',') // " ," → ","
    .replace(/,[ \t]*,/g, ', ') // collapse doubled commas
    .replace(/,[ \t]*([.!?])/g, '$1') // ", ." → "." (dash right before end punctuation)
    // A dash at the very END of the message leaves a dangling comma — drop it. Whole-message only,
    // not per line: "Hi Igor," on its own line is a greeting, and its comma belongs there.
    .replace(/,\s*$/, '')
    .replace(/^\s*,\s*/, '') // ditto at the very start
    .replace(/[ \t]{2,}/g, ' ') // squeeze any double spaces we created
    .replace(/[ \t]+$/gm, '') // no trailing spaces before a line break
    .replace(/\n{3,}/g, '\n\n') // at most one blank line between paragraphs
    .trim()
}

/** Parse the model's inner JSON, tolerating stray code fences or surrounding prose. */
function parseJson<T>(text: string): T {
  const trimmed = text.trim()
  // Prefer a fenced block if present, else the outermost {...}.
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/)
  const candidate = fence?.[1] ?? trimmed
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start === -1 || end === -1 || end < start) {
    throw new Error('The drafting CLI did not return a JSON object.')
  }
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as T
  } catch {
    throw new Error('The drafting CLI returned malformed JSON.')
  }
}

/** Turn a CLI generation failure into an actionable message for the user. */

