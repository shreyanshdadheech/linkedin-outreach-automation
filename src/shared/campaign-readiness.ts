// What is standing between the campaign builder and a campaign.
//
// This lives outside the component, and returns REASONS rather than a boolean, because of how it
// failed in practice: `ready` was one boolean behind a disabled button, and the only explanation
// was a six-word hint with two branches. When the pitch campaign type was added the hint was not
// extended with it, so a pitch campaign with an empty brief greyed the button out and told the user
// "Add a goal and a valid list to continue" — while their goal and their list were both fine.
//
// A disabled button that swallows the click cannot explain itself, and a hint that has to be kept
// in sync by hand will drift again. So: every gate names itself here, in one list, and the caller
// renders whatever comes back.

import type { CampaignType } from './types.js'

export interface ReadinessInput {
  type: CampaignType
  /** How many prospects were accepted from the CSV / Sales Navigator import. */
  prospectCount: number
  /** The parse error, when the file was rejected outright. */
  parseError?: string | null
  actions: { connect: boolean; message: boolean; likes: boolean; comments: boolean }
  /** The sender identity has been explicitly confirmed by the user. */
  senderReviewed: boolean
  senderName: string
  goal: string
  deriveGoalFromName: boolean
  pitchBrief: string
}

export interface Blocker {
  /** Stable key, for React lists and for tests. */
  id: 'list' | 'actions' | 'sender' | 'pitch' | 'goal'
  /** The problem, in a few words. */
  what: string
  /** What to do about it. */
  fix: string
  /** DOM id of the field to scroll to. */
  anchor: string
}

/**
 * Every reason this campaign cannot be created yet, in the order the user should deal with them.
 * An empty array means it is ready.
 */
export function campaignBlockers(input: ReadinessInput): Blocker[] {
  const blockers: Blocker[] = []
  // A goal / pitch brief is only needed when the campaign actually writes to someone.
  const messaging = input.actions.connect || input.actions.message
  const hasPitchBrief = Boolean(input.pitchBrief.trim())

  if (input.prospectCount === 0) {
    blockers.push({
      id: 'list',
      what: 'No prospects loaded',
      fix: input.parseError
        ? `The file was rejected: ${input.parseError}`
        : 'Upload a CSV, or import a Sales Navigator list, so there is someone to contact.',
      anchor: 'blk-list'
    })
  }

  if (!messaging && !input.actions.likes && !input.actions.comments) {
    blockers.push({
      id: 'actions',
      what: 'No actions chosen',
      fix: 'Turn on at least one of Connect requests, Messages, Likes, or Comments — otherwise the campaign would do nothing.',
      anchor: 'blk-actions'
    })
  }

  if (!input.senderReviewed) {
    blockers.push({
      id: 'sender',
      what: 'Sender details not confirmed',
      fix: input.senderName.trim()
        ? 'Press "These are correct" under Who is sending these messages. Whatever is there goes into every message, so it is confirmed once rather than assumed.'
        : 'Fill in at least your name under Who is sending these messages, then press "These are correct".',
      anchor: 'blk-sender'
    })
  }

  // Only relevant when the campaign actually messages: a likes/comments-only run needs neither a
  // pitch brief nor a message goal. Both now come from the one Campaign context box, so both
  // point at it.
  if (messaging) {
    if (input.type === 'pitch' && !hasPitchBrief) {
      blockers.push({
        id: 'pitch',
        what: 'The pitch has no offer',
        fix: 'Paste a campaign context that includes a WHAT WE OFFER section. On a pitch campaign the offer IS the message.',
        anchor: 'blk-context'
      })
    } else if (!input.deriveGoalFromName && !input.goal.trim() && !hasPitchBrief) {
      // An offer alone is enough on any campaign type: the system prompt frames the goal around it.
      blockers.push({
        id: 'goal',
        what: 'No campaign context',
        fix: 'Copy the prompt in the Campaign context card into ChatGPT or Claude, add your notes, and paste the answer into the box.',
        anchor: 'blk-context'
      })
    }
  }

  return blockers
}
