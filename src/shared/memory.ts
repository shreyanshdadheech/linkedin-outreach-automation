// Tool memory: what past campaign plans decided and how each persona did, turned into the short
// summary a planning call receives. Pure and tested.
//
// Two rules from the plan: a planning call gets only the RELEVANT entries (so prompts stay small),
// and a result from fewer than ~20 sends is labelled "too early to tell", never stated as a finding.

import type { CampaignIntelligence, CompanyProfile, InboxItem, Persona, PersonaOutcome, Prospect } from './types.js'

/** Below this many sends, a persona's result is not evidence of anything. */
const MIN_SENDS_FOR_FINDING = 20

export function personaOutcomes(
  prospects: Prospect[],
  inbox: InboxItem[],
  invites: Array<{ prospectId: string; accepted: boolean }>
): PersonaOutcome[] {
  const accepted = new Set(invites.filter((i) => i.accepted).map((i) => i.prospectId))
  const byPersona = new Map<string, PersonaOutcome>()
  for (const p of prospects) {
    if (!p.persona) continue
    const o = byPersona.get(p.persona) ?? {
      persona: p.persona,
      sent: 0,
      accepted: 0,
      replied: 0,
      interested: 0,
      notInterested: 0,
      tooEarly: true
    }
    if (p.sentAt) o.sent++
    if (accepted.has(p.id)) o.accepted++
    const replies = inbox.filter((i) => i.prospectId === p.id)
    if (replies.length > 0) o.replied++
    if (replies.some((i) => i.category === 'interested')) o.interested++
    if (replies.some((i) => i.category === 'not-interested')) o.notInterested++
    byPersona.set(p.persona, o)
  }
  return [...byPersona.values()].map((o) => ({ ...o, tooEarly: o.sent < MIN_SENDS_FOR_FINDING }))
}

/** One line per persona, worded so a small sample can't be mistaken for a result. */
export function describeOutcome(o: PersonaOutcome): string {
  if (o.tooEarly) return `${o.persona}: ${o.sent} sent so far — too early to tell.`
  // acceptances are only seen when a campaign next visits the person, so that number is a floor
  return `${o.persona}: ${o.sent} sent, at least ${o.accepted} accepted, ${o.replied} replied, ${o.interested} interested, ${o.notInterested} not interested.`
}

const words = (s: string): Set<string> =>
  new Set(
    s
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 4)
  )

function overlap(a: Set<string>, text: string): number {
  let n = 0
  for (const w of words(text)) if (a.has(w)) n++
  return n
}

/**
 * The compact memory a planning call starts from: the company profile, then only the past plans,
 * personas and outcomes that share words with this request. Capped, so it never grows with history.
 */
export function memorySummary(
  input: {
    company: CompanyProfile | null
    personas: Persona[]
    intelligence: CampaignIntelligence[]
    outcomes: PersonaOutcome[]
  },
  request: string,
  maxChars = 3500
): string {
  const req = words(request)
  const parts: string[] = []
  const c = input.company
  if (c && (c.notes.trim() || c.websiteSummary.trim())) {
    parts.push(
      `OUR COMPANY${c.website ? ` (${c.website})` : ''}:\n${[c.notes.trim(), c.websiteSummary.trim()].filter(Boolean).join('\n').slice(0, 1400)}`
    )
  }
  const plans = input.intelligence
    .map((i) => ({ i, score: overlap(req, `${i.request} ${i.personas.map((p) => `${p.name} ${p.who}`).join(' ')}`) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
  if (plans.length > 0) {
    parts.push(
      'RELEVANT PAST PLANS:\n' +
        plans
          .map(({ i }) => {
            const answers = i.questions.map((q) => `${q.question} → ${q.answer}`).join('; ')
            return `- "${i.request.slice(0, 160)}"${i.campaignName ? ` (campaign: ${i.campaignName})` : ''}. Answers: ${answers || 'none'}. Personas: ${i.personas.map((p) => p.name).join(', ') || 'none'}.`
          })
          .join('\n')
    )
  }
  const personas = input.personas
    .map((p) => ({ p, score: overlap(req, `${p.name} ${p.who} ${p.angle}`) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
  if (personas.length > 0) {
    parts.push('SAVED PERSONAS THAT MAY FIT:\n' + personas.map(({ p }) => `- ${p.name}: ${p.who}. Angle: ${p.angle}`).join('\n'))
  }
  const names = new Set([...personas.map((x) => x.p.name), ...plans.flatMap((x) => x.i.personas.map((p) => p.name))])
  const outcomes = input.outcomes.filter((o) => names.has(o.persona))
  if (outcomes.length > 0) {
    parts.push(
      'HOW THOSE PERSONAS DID (suggest changes from this, never apply them silently):\n' +
        outcomes.map((o) => `- ${describeOutcome(o)}`).join('\n')
    )
  }
  return parts.join('\n\n').slice(0, maxChars)
}
