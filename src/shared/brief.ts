// The campaign brief the chat builds, and the rules for filling it. Pure and tested.
//
// The chat works in three phases, and the rules differ in each:
//  - collect: the AI may only record what the user actually said, and asks about what is missing.
//    It never guesses. A field is either the user's, or still empty.
//  - plan: the user asked it to build the rest. It fills the empty fields from memory, Trellus
//    and its own judgement, and every field it fills is marked "inferred" so the user can see it.
//  - refine: the user changes things in the chat; every field they change becomes theirs again.

import type { CampaignActions, CampaignType } from './types.js'
import { composeCampaignContext } from './campaign-context.js'

export interface CampaignBrief {
  name: string
  type: CampaignType | ''
  /** Who the campaign is for, in the user's words. */
  audience: string
  goal: string
  offer: string
  proof: string
  avoid: string
  ask: string
  tone: string
  actions: Required<Pick<CampaignActions, 'connect' | 'message' | 'likes' | 'comments'>> | null
  likeCriteria: string
  commentCriteria: string
  commentStyle: string
  /** Generic campaigns only: the hand-written note and message. */
  connectTemplate: string
  messageTemplate: string
}

export type BriefKey = keyof CampaignBrief
export type BriefSource = 'user' | 'inferred'
export type BriefPhase = 'collect' | 'plan' | 'refine'

export const EMPTY_BRIEF: CampaignBrief = {
  name: '',
  type: '',
  audience: '',
  goal: '',
  offer: '',
  proof: '',
  avoid: '',
  ask: '',
  tone: '',
  actions: null,
  likeCriteria: '',
  commentCriteria: '',
  commentStyle: '',
  connectTemplate: '',
  messageTemplate: ''
}

/** How each field is labelled on screen and described to the AI. */
export const BRIEF_FIELDS: Record<BriefKey, { label: string; about: string }> = {
  name: { label: 'Name', about: 'a short campaign name' },
  type: { label: 'Kind', about: '"pitch" (built around an offer), "transcript" (each person\'s own context leads: a call, notes, a post) or "generic" (fixed templates the user writes)' },
  audience: { label: 'Who it is for', about: 'who the campaign targets: roles, companies, region, relationship (e.g. people we called last month)' },
  goal: { label: 'Goal', about: 'what the campaign should achieve' },
  offer: { label: 'What we offer', about: 'what we are offering, specifically' },
  proof: { label: 'Claims we can make', about: 'facts, numbers, customers the messages may cite; empty is allowed' },
  avoid: { label: 'Never say', about: 'claims, topics or words the messages must never use' },
  ask: { label: 'The ask', about: 'the one thing each message asks for' },
  tone: { label: 'Tone and format', about: 'how messages should sound and look' },
  actions: { label: 'What it does', about: 'which of: connection requests, messages to existing connections, likes, comments' },
  likeCriteria: { label: 'Posts to like', about: 'which posts to like (only if likes are on)' },
  commentCriteria: { label: 'Posts to comment on', about: 'which posts to comment on (only if comments are on)' },
  commentStyle: { label: 'How comments sound', about: 'how comments should sound (only if comments are on)' },
  connectTemplate: { label: 'Connection note', about: 'generic campaigns only: the exact connection note, may use {{firstName}}' },
  messageTemplate: { label: 'Message', about: 'generic campaigns only: the exact message to existing connections, may use {{firstName}}' }
}

/** The fields a campaign cannot be built without. */
export function requiredFields(brief: CampaignBrief): BriefKey[] {
  const keys: BriefKey[] = ['name', 'type', 'audience', 'goal', 'actions']
  if (brief.type === 'pitch') keys.push('offer', 'ask')
  if (brief.type === 'transcript') keys.push('ask')
  if (brief.type === 'generic') {
    if (brief.actions?.connect) keys.push('connectTemplate')
    if (brief.actions?.message) keys.push('messageTemplate')
  }
  return keys
}

function isEmpty(v: unknown): boolean {
  return v === null || v === undefined || (typeof v === 'string' && !v.trim())
}

export function missingFields(brief: CampaignBrief): BriefKey[] {
  return requiredFields(brief).filter((k) => isEmpty(brief[k]) || (k === 'actions' && !Object.values(brief.actions ?? {}).some(Boolean)))
}

/** Coerce one value the AI proposed into the field's shape, or undefined if it doesn't fit. */
function coerce<K extends BriefKey>(key: K, value: unknown): CampaignBrief[K] | undefined {
  if (key === 'type') return (['pitch', 'transcript', 'generic'].includes(String(value)) ? value : undefined) as CampaignBrief[K]
  if (key === 'actions') {
    if (!value || typeof value !== 'object') return undefined
    const a = value as Record<string, unknown>
    return { connect: a.connect === true, message: a.message === true, likes: a.likes === true, comments: a.comments === true } as CampaignBrief[K]
  }
  return (typeof value === 'string' ? value.trim().slice(0, 4000) : undefined) as CampaignBrief[K]
}

/**
 * Apply what the AI proposed this turn. Unknown keys and badly shaped values are dropped.
 *  - collect / refine: whatever it recorded is the user's (it was told to record only what they said).
 *  - plan: it may only FILL empty fields, never overwrite the user's, and what it fills is "inferred".
 */
export function applyBriefUpdate(
  brief: CampaignBrief,
  sources: Partial<Record<BriefKey, BriefSource>>,
  updates: Record<string, unknown>,
  phase: BriefPhase
): { brief: CampaignBrief; sources: Partial<Record<BriefKey, BriefSource>>; changed: BriefKey[] } {
  const next = { ...brief }
  const nextSources = { ...sources }
  const changed: BriefKey[] = []
  for (const [k, raw] of Object.entries(updates ?? {})) {
    if (!(k in EMPTY_BRIEF)) continue
    const key = k as BriefKey
    const value = coerce(key, raw)
    if (value === undefined) continue
    if (phase === 'plan' && nextSources[key] === 'user' && !isEmpty(next[key])) continue
    if (JSON.stringify(next[key]) === JSON.stringify(value)) continue
    ;(next as Record<BriefKey, unknown>)[key] = value
    if (isEmpty(value)) delete nextSources[key]
    else nextSources[key] = phase === 'plan' ? 'inferred' : 'user'
    changed.push(key)
  }
  return { brief: next, sources: nextSources, changed }
}

/** The brief in the context-box format every drafting prompt already reads. */
export function briefContextText(brief: CampaignBrief): string {
  const a = brief.actions
  return composeCampaignContext({
    goal: [brief.goal, brief.audience && `Audience: ${brief.audience}`].filter(Boolean).join('\n'),
    toneBrief: brief.tone,
    pitch: { brief: brief.offer, proof: brief.proof, avoid: brief.avoid, ask: brief.ask },
    likeCriteria: a?.likes ? brief.likeCriteria : '',
    commentCriteria: a?.comments ? brief.commentCriteria : '',
    commentGoal: a?.comments ? brief.commentStyle : ''
  })
}
