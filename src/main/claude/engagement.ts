// Deterministic gates for public engagement (likes and comments on prospects' posts).
//
// This is the engagement counterpart to validators.ts, and it exists for the same reason
// (soul.md, non-negotiable #4): Claude proposes, hard checks decide. It matters more here than
// anywhere else in the tool, because a comment is PUBLIC, PERMANENT and attributed to the user —
// a bad direct message is seen by one person, a bad comment is seen by the prospect's whole
// network and cannot be quietly skipped.
//
// Everything in this file is pure and unit-tested.

import { ENGAGEMENT } from '../limits.js'
import { firstPriorContactClaim } from './validators.js'
import type { ProspectPost } from '../../shared/types.js'
import { parseAgeDays } from '../../shared/age.js'

/**
 * Subjects we never engage with, at all — no like, no comment. Judged by simple keyword match on
 * the post text and NOT delegated to the model: a model's misread here is a public condolence-post
 * "Congratulations", which is unrecoverable. Deliberately over-broad; the cost of skipping a
 * harmless post is nothing, the cost of one wrong engagement is real.
 */
const SENSITIVE_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\b(passed away|passing of|rest in peace|\brip\b|condolence|funeral|obituary|in memory of|we lost|sadly lost)\b/i, label: 'bereavement' },
  { re: /\b(laid off|lay ?offs?|redundan(?:t|cy|cies)|let go from|lost my job|losing my job|job loss|restructur(?:e|ing)|downsiz)/i, label: 'job loss' },
  { re: /\b(open to work|looking for(?: my)? next(?: role| opportunity)|seeking(?: new)? opportunities|job search(?:ing)?|unemployed)\b/i, label: 'job seeking' },
  // Narrow on purpose: bare "diagnosed"/"diagnosis" and "hospital" match ordinary business posts
  // ("we diagnosed the bottleneck", "partnered with the hospital"), which is what produced false
  // "illness" skips. Match the personal-medical forms only.
  { re: /\b(cancer|chemo(?:therapy)?|hospitali[sz]ed|surgery|diagnosed with|terminal illness|icu|palliative)\b/i, label: 'illness' },
  { re: /\b(election|vote for|voting|ballot|political|politician|parliament|congress|senate|protest|genocide|ceasefire|war in|invasion|refugee)\b/i, label: 'politics' },
  { re: /\b(earthquake|tsunami|famine|flooding|wildfire|shooting|terror(?:ist)?|casualt(?:y|ies)|victims of|tragedy|tragic)\b/i, label: 'tragedy' },
  { re: /\b(divorce|miscarriage|mental health crisis|suicide|depression|burnout leave)\b/i, label: 'personal hardship' },
  { re: /\b(lawsuit|sued|litigation|fraud|scandal|investigation into|allegations?)\b/i, label: 'legal/controversy' }
]

/** Marketing language that must never appear in a comment posted under the user's name. */
const SALESY_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\b(book a (?:demo|call)|schedule a (?:demo|call)|let'?s (?:connect|chat|talk) about how|dm me|drop me a (?:dm|line)|reach out to us|get in touch)\b/i, label: 'a call-to-action' },
  { re: /\b(our (?:platform|product|solution|software|tool)|we (?:help|enable|empower|specialize|specialise)|check out our|at \w+ we)\b/i, label: 'a pitch for what we sell' },
  { re: /\b(free trial|pricing|discount|offer ends|limited time|sign up)\b/i, label: 'promotional language' },
  { re: /https?:\/\/|www\./i, label: 'a link' }
]

/** Posts that are unambiguously good news — the only kind a short generic comment may auto-send on. */
const GOOD_NEWS_PATTERNS =
  /\b(excited to (?:announce|share|join|start)|thrilled to|delighted to|happy to (?:announce|share)|proud to (?:announce|share)|pleased to announce|new role|joining|joined|starting (?:a )?new|promoted|promotion|new chapter|work anniversary|\d+ years at|celebrating|award|recognit?ion|honou?red to|we(?:'| a)?re hiring|launch(?:ed|ing)?|milestone|funding|raised our|series [abcd]\b|graduat)/i

/** The stock openers a short congratulatory comment is allowed to use when auto-sending. */
const SAFE_COMMENT_OPENERS =
  /^(congrats|congratulations|well deserved|richly deserved|great news|great to see|lovely to see|nice one|love this|love to see it|amazing news|fantastic news|excellent news|happy for you|good luck)\b/i

/**
 * A post announcing a job move. Used with the prospect's CURRENT company (from our records) to
 * tell "they just joined the company we're actually talking to them about" — genuinely worth
 * engaging — from "they joined some previous employer years ago", which is stale history and
 * reacting to it looks like someone scrolling an archive rather than noticing something.
 */
// High-precision on purpose. The old version matched the bare word "joined"/"joining" and generic
// announcement phrases ("excited to announce"), so "500 people joined our webinar" or "excited to
// announce our new feature" were wrongly read as job moves to a company they'd left. Require the
// shape of an actual person-changed-jobs announcement.
const JOB_CHANGE_PATTERNS =
  /\b(has joined|have joined|i(?:'|’)?ve joined|joined \w+ as|joined the team|joining as|starting (?:a )?new (?:role|chapter|position|job)|new role at|new position at|new job at|first day at|excited to (?:start|join)|thrilled to (?:be joining|join)|delighted to join|happy to join|proud to join|pleased to join)\b/i

/** Content so thin that any comment on it would be filler ("Congrats!", a bare reshare, a link). */
const LOW_SUBSTANCE_PATTERNS = [
  /^(congrats|congratulations|well done|thank you|thanks|amazing|great news|love this|so proud|welcome)[\s!.,]*$/i,
  /^#?\w+(\s+#\w+)*$/ // nothing but hashtags
]

/**
 * Lead-magnet / engagement-bait posts — "comment JOURNEY and I'll send you the PDF", "DM me for the
 * link", "tag a friend", "repost to enter". Writing a thoughtful reply on one of these is off-target:
 * you're meant to drop a keyword (or it's a giveaway funnel), and a normal comment reads as if the
 * tool didn't understand the post. Skip them for outreach engagement entirely — no like, no comment.
 * High-precision so genuine "what do you think? comment below" posts are NOT caught.
 */
const ENGAGEMENT_BAIT_PATTERNS: RegExp[] = [
  /\bcomment\b\s*(?:the word\s*)?["'“][^"'”\n]{1,24}["'”]/i, // comment "JOURNEY" / comment 'X'
  /\bcomment\b\s+[A-Z]{3,}\b/, // comment JOURNEY  (all-caps keyword — case-sensitive on purpose)
  /\b(i(?:'|’)?ll|i will|then i(?:'|’)?ll|and i(?:'|’)?ll)\s+(send|dm|share|email|deliver)\s+(you|it|the|them)\b/i,
  /\b(dm|pm)\s+me\b[^.!?\n]{0,28}\b(for|to get|and i|the link|a copy|details)\b/i,
  /\btag\s+(a friend|someone|three|3|a colleague)\b/i,
  /\b(repost|reshare|share|like|follow)\b[^.!?\n]{0,24}\bto\s+(enter|win|receive|get|qualify|be entered)\b/i,
  /\bto (get|grab|receive|download|claim)\b[^.!?\n]{0,45}\b(pdf|guide|checklist|template|playbook|cheat ?sheet|ebook|framework|swipe file|the link|a copy)\b/i,
  /\blink in (the )?comments\b/i,
  /\bcomment\b[^.!?\n]{0,30}\bconnection request\b/i
]

export interface PostGate {
  /** May we react to (like) this post? */
  canLike: boolean
  /** May we write a public comment on it? Strictly narrower than canLike. */
  canComment: boolean
  /** Why not, in plain words — logged so a skip is never mysterious. */
  reason: string
  /** Matched an unambiguous good-news pattern (a precondition for auto-sending a comment). */
  goodNews: boolean
  /** A job-move post that names a company we do NOT have on record as their employer — i.e.
   * old history, not news. Never engaged. */
  staleEmployer: boolean
}

/**
 * Decide what, if anything, we may do with one of a prospect's posts. Sensitive subjects are
 * excluded from BOTH liking and commenting — a Like on a redundancy post is its own kind of
 * tone-deaf, not merely a lesser mistake.
 */
export function gatePost(
  post: ProspectPost,
  opts: {
    alreadyEngaged: boolean
    /** The prospect's CURRENT employer from our records. Lets a job-move post be judged as news
     * (they just joined the company we're talking to them about) vs. stale history. */
    currentCompany?: string
  }
): PostGate {
  const no = (reason: string, staleEmployer = false): PostGate => ({
    canLike: false,
    canComment: false,
    reason,
    goodNews: false,
    staleEmployer
  })

  if (opts.alreadyEngaged) return no('already engaged with this post')
  if (post.alreadyLiked) return no('already reacted to this post')

  // Only their OWN posts. A repost, a comment on someone else's post, or a bare reaction is not
  // theirs to speak for — skip it entirely (no like, no comment). Quote the card's actor-context
  // line so the reason is concrete and the log shows the real wording.
  if (post.repost) {
    const ctx = (post.actorContext || '').trim()
    return no(ctx ? `it is a repost, not their own post ("${ctx.slice(0, 60)}")` : 'it is a repost, not their own post')
  }

  const text = (post.text || '').trim()
  if (text.length === 0) return no('the post has no readable text')

  for (const { re, label } of SENSITIVE_PATTERNS) {
    const m = re.exec(text)
    // Name the exact words that tripped it, so the reason is checkable rather than a mystery
    // assertion ("it mentions 'diagnosed with' (illness)"), not a bare "it is about illness".
    if (m) return no(`it mentions "${m[0]}" (${label}) — not ours to react to`)
  }

  // Engagement-bait / lead-magnet ("comment X to get Y", "DM me for the link", giveaways). A genuine
  // reply is the wrong move here, so skip the post entirely.
  for (const re of ENGAGEMENT_BAIT_PATTERNS) {
    const m = re.exec(text)
    if (m) return no(`it is an engagement-bait / lead-magnet post ("${m[0].trim()}…") — not one to reply to`)
  }

  const ageDays = parseAgeDays(post.age)
  if (ageDays !== null && ageDays > ENGAGEMENT.maxPostAgeDays) {
    return no(`the post is about ${ageDays} days old — too old to be browsing`)
  }

  // A job-move post that never names their current employer is about a PREVIOUS one. Reacting to
  // it is the tell of a tool working through an archive, and it says nothing relevant to why we
  // are contacting them. Skip entirely — no like, no comment.
  const company = (opts.currentCompany || '').trim()
  if (JOB_CHANGE_PATTERNS.test(text) && company && !text.toLowerCase().includes(company.toLowerCase())) {
    return no(`it is about a move to a company other than ${company} — old history, not news`, true)
  }

  // Nothing but a stock congratulation or a pile of hashtags: there is no "there" there.
  for (const re of LOW_SUBSTANCE_PATTERNS) {
    if (re.test(text)) return no('the post has no real content to respond to')
  }

  const goodNews = GOOD_NEWS_PATTERNS.test(text)

  // Commenting needs more than liking does: enough substance to say something real, and words of
  // their own (commenting on a bare reshare is commenting on someone else's post).
  // Reposts were already refused above, so anything here is their own post.
  let canComment = true
  let reason = 'ok to like and comment'
  if (text.length < ENGAGEMENT.minPostCharsForComment && !goodNews) {
    canComment = false
    reason = 'ok to like; too short to say anything meaningful about'
  }

  return { canLike: true, canComment, reason, goodNews, staleEmployer: false }
}

export interface CommentCheck {
  ok: boolean
  /** Blocking problems, in plain words. */
  problems: string[]
}

/**
 * A reply left ON a job post, which is a different thing from a comment on someone's ordinary post.
 *
 * The normal comment validator forbids anything that sounds like an offer, and rightly so: nobody
 * asked you to sell under their post about a promotion. A job post is the one place where a brief
 * offer is the ON-TOPIC reply — they have publicly said they need something — so this variant
 * permits that single sentence and tightens everything around it instead.
 *
 * What it still refuses, and why:
 *  - Links, emails and phone numbers. A public comment carrying contact details is an advert, and
 *    LinkedIn's own spam heuristics treat it as one.
 *  - Hard CTAs ("DM me", "book a call"). Under a job post they read as a pitch to an audience,
 *    because the audience is everyone reading the applicants' comments.
 *  - Anything that reads like APPLYING. This is the failure mode: the comment sits in a thread of
 *    candidates, so "I'm interested in this role" is not just wrong, it is embarrassing.
 *  - Length. Everything above holds only while it stays short.
 */
const JOB_REPLY_BANNED: Array<{ re: RegExp; label: string }> = [
  // Bare domains count. LinkedIn auto-links "genetrix.tech/sfmc", so leaving out the scheme does
  // not make it any less of an advert in the thread.
  {
    re: /https?:\/\/|www\.|\b[\w.+-]+@[\w-]+\.[a-z]{2,}\b|\b[a-z0-9][a-z0-9-]*\.(?:com|tech|io|co|net|org|ai|in|uk|dev|app|me|biz|info|xyz|studio|agency)\b/i,
    label: 'a link or contact details'
  },
  { re: /\b\+?\d[\d\s().-]{7,}\d\b/, label: 'a phone number' },
  {
    re: /\b(dm me|drop me a (?:dm|line)|book a (?:call|demo)|schedule a (?:call|demo)|click (?:here|the link)|check out our|visit our|sign up|free trial|pricing|discount)\b/i,
    label: 'a call to action or promotional language'
  },
  {
    re: /\b(i(?:'| a)?m interested in (?:this|the) (?:role|position|job)|please consider (?:me|my)|my (?:resume|cv|profile|application)|applying for|i would like to apply|kindly consider)\b/i,
    label: 'wording that reads as applying for the job'
  }
]

export function validateJobPostComment(args: {
  text: string
  post: ProspectPost
  prospectName: string
  senderGrounding?: string
}): CommentCheck {
  const { post, prospectName, senderGrounding = '' } = args
  const text = (args.text || '').trim()
  const problems: string[] = []

  if (text.length === 0) return { ok: false, problems: ['The comment is empty.'] }
  // Deliberately tighter than an ordinary comment: a public offer is only tolerable while brief.
  const max = Math.min(ENGAGEMENT.maxCommentChars, 240)
  if (text.length > max) {
    problems.push(`The reply is ${text.length} characters — over the ${max} limit for a comment on a job post.`)
  }
  if (/[—–]/.test(text)) problems.push('The comment contains an em or en dash.')
  if (/\{\{|\[[a-z_ ]+\]|\bTBD\b/i.test(text)) problems.push('The comment still contains a placeholder.')

  const claim = firstPriorContactClaim(text)
  if (claim) {
    problems.push(
      `The comment says "${claim}", which refers to a private conversation. A public comment must never mention a call or prior contact.`
    )
  }

  for (const { re, label } of JOB_REPLY_BANNED) {
    const m = text.match(re)
    if (m) {
      problems.push(`The reply contains ${label} ("${m[0]}"), which does not belong in a public comment.`)
      break
    }
  }

  // Same grounding rule as any comment: numbers must trace back to the post or to our own details.
  const haystack = `${post.text} ${prospectName} ${senderGrounding}`.toLowerCase()
  const ungrounded = (text.match(/\b\d[\d,.]*\b/g) ?? [])
    .map((n) => n.trim())
    .filter((n) => n.replace(/\D/g, '').length >= 2)
    .filter((n) => !haystack.includes(n.toLowerCase()))
  if (ungrounded.length > 0) {
    problems.push(`The reply cites ${ungrounded.map((n) => `"${n}"`).join(', ')}, which is not in the post.`)
  }

  return { ok: problems.length === 0, problems }
}

/**
 * Validate a drafted comment before it can be posted or even queued.
 *
 * The rule that matters most: a comment may be grounded ONLY in the post it replies to. The call
 * transcript and research pointers are PRIVATE — repeating any of it in a public comment leaks a
 * business conversation to the prospect's entire network. So this rejects anything asserting prior
 * contact, and flags specifics (numbers, unusual proper nouns) that do not appear in the post.
 */
export function validateComment(args: {
  text: string
  post: ProspectPost
  prospectName: string
  /** The sender's own name/company — legitimately theirs to mention, so it never counts as
   * ungrounded. */
  senderGrounding?: string
}): CommentCheck {
  const { post, prospectName, senderGrounding = '' } = args
  const text = (args.text || '').trim()
  const problems: string[] = []

  if (text.length === 0) return { ok: false, problems: ['The comment is empty.'] }
  if (text.length > ENGAGEMENT.maxCommentChars) {
    problems.push(`The comment is ${text.length} characters — over the ${ENGAGEMENT.maxCommentChars} limit for a comment.`)
  }
  if (/[—–]/.test(text)) problems.push('The comment contains an em or en dash.')
  if (/\{\{|\[[a-z_ ]+\]|\bTBD\b/i.test(text)) problems.push('The comment still contains a placeholder.')

  // A public comment must never reveal that a private call happened.
  const claim = firstPriorContactClaim(text)
  if (claim) {
    problems.push(
      `The comment says "${claim}", which refers to a private conversation. A public comment must never mention a call or prior contact.`
    )
  }

  for (const { re, label } of SALESY_PATTERNS) {
    if (re.test(text)) {
      problems.push(`The comment contains ${label}, which does not belong in a public comment.`)
      break
    }
  }

  // Grounding: every specific claim must trace back to the POST (plus the prospect's own name and
  // the sender's own details). Anything else is either invented or leaked from private context.
  const haystack = `${post.text} ${prospectName} ${senderGrounding}`.toLowerCase()
  const ungroundedNumbers = (text.match(/\b\d[\d,.]*\b/g) ?? [])
    .map((n) => n.trim())
    .filter((n) => n.replace(/\D/g, '').length >= 2) // ignore "1", "a couple of 3s" noise
    .filter((n) => !haystack.includes(n.toLowerCase()))
  if (ungroundedNumbers.length > 0) {
    problems.push(
      `The comment mentions ${ungroundedNumbers.map((n) => `"${n}"`).join(', ')}, which does not appear in the post.`
    )
  }

  return { ok: problems.length === 0, problems }
}

/**
 * May this comment post WITHOUT a human seeing it first?
 *
 * Only the narrow case the user asked for: a short, generic congratulation on an unambiguous
 * good-news post. Anything with an opinion, a question, a specific, or a mention of what we do
 * goes to the review queue instead. Being conservative here is the whole point — this is the one
 * place the tool writes in public unsupervised.
 */
export function isAutoSendSafeComment(text: string, gate: PostGate): boolean {
  const t = (text || '').trim()
  if (!gate.goodNews) return false
  if (t.length === 0 || t.length > ENGAGEMENT.autoSendMaxChars) return false
  if (!SAFE_COMMENT_OPENERS.test(t)) return false
  if (/[?]/.test(t)) return false // a question invites a reply we haven't vetted
  if (/\d/.test(t)) return false // no specifics
  if (/\b(we|our|us|i)\b/i.test(t)) return false // no first-person claims about ourselves
  for (const { re } of SALESY_PATTERNS) if (re.test(t)) return false
  if (firstPriorContactClaim(t)) return false
  // One or two short sentences, nothing more.
  if (t.split(/[.!]+\s/).filter(Boolean).length > 2) return false
  return true
}
