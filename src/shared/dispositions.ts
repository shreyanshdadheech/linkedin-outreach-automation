// Dispositions as an "emotion card".
//
// A dial/CRM sheet tags each prospect with the OUTCOME of the last contact — "bad time short",
// "bad time long", "interested", "follow up required", "not interested", "wrong number removed".
// That tag tells the drafter WHERE the person stands emotionally; the transcript is the CONTENT of
// that emotion. The two together shape the tone and the ask of the message / connection note.
//
// `impliesCall` matters for the fabrication guard: most dispositions mean a real conversation
// happened (so the message may reference it), but "wrong number" means we never actually reached
// them, and an unknown tag is treated conservatively as "no proof of a call".
//
// Pure + unit-tested.

export interface DispositionCard {
  /** A clean label for display and logs. */
  label: string
  /** The instruction injected into the drafting prompt. */
  guidance: string
  /** Does this outcome mean an actual conversation took place? (Drives whether the message may
   * reference a call at all — the one error we must never make is inventing a conversation.) */
  impliesCall: boolean
}

function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Map a disposition string to guidance for the drafter, or null when there's nothing usable.
 * Order matters: qualified/negative forms are checked before the plain ones.
 */
export function dispositionCard(raw: string | undefined | null): DispositionCard | null {
  const original = (raw ?? '').trim()
  if (!original) return null
  const k = norm(original)

  // They have MOVED ON from the company on the list. Referencing the old role (or the prior
  // conversation about it) is the most embarrassing mistake available here, so this is checked
  // first and never claims a call.
  if (/\bleft company\b|\bno longer (?:at|with)\b|\bmoved on\b|\bchanged (?:company|job)/.test(k)) {
    return {
      label: 'Left the company',
      impliesCall: false,
      guidance:
        "Your records say this person has LEFT the company you originally reached out about. Do NOT reference that company, the old role, or any earlier discussion tied to it — that context is stale and mentioning it looks careless. Treat this as a fresh, genuine first touch about what they do NOW, or keep it to a simple, warm connection with no pitch."
    }
  }
  // Nobody ever picked up — there was NO conversation, only attempts. Must never imply a call.
  if (/\bno answer\b|\bvoice ?mail\b|\bvm\b|\bno response\b|\bnot reachable\b|\bunanswered\b/.test(k)) {
    return {
      label: 'No answer (never reached)',
      impliesCall: false,
      guidance:
        "You tried to reach this person by phone but never actually spoke — there was NO conversation. Do NOT mention the call attempts, voicemails, or the phone at all; referencing them reads as pressure. Use LinkedIn to open the conversation for the first time, warmly and briefly."
    }
  }
  // Spoken to, but they cut it short without engaging. Lightest possible touch.
  if (/\bbrush ?off\b|\bnot now\b|\bgatekeep/.test(k)) {
    return {
      label: 'Brushed off',
      impliesCall: true,
      guidance:
        "When you reached them they ended the conversation quickly without engaging. Keep this very short and completely no-pressure: no pitch, no ask for a meeting. One friendly line that leaves the door open is enough, and it is fine if they never reply."
    }
  }
  // Explicitly judged a non-fit. Never pitch again.
  if (/\bdisqualif/.test(k)) {
    return {
      label: 'Disqualified (not a fit)',
      impliesCall: true,
      guidance:
        "This person was judged NOT a fit after you spoke — usually because the decision or the need sits elsewhere. Do NOT pitch, and do not ask for a meeting. If anything is worth sending at all, make it a brief, gracious note that keeps the relationship cordial. A low confidence score is the right answer here."
    }
  }
  if (/\bnot interested\b|\bnot intrested\b|\bnot keen\b|\bdeclin/.test(k)) {
    return {
      label: 'Not interested',
      impliesCall: true,
      guidance:
        "When you last spoke they weren't sold, or it may simply not have been the right time. Do NOT push or assume interest. Keep it warm and genuinely low-pressure: in one light line, reintroduce what you/your company does and the value it could bring them, then leave the door open. No hard ask, no chasing."
    }
  }
  if (/\bfollow ?up\b|\bfollowup\b|\bcall back later\b/.test(k)) {
    return {
      label: 'Follow-up required',
      impliesCall: true,
      guidance:
        "They were interested but did not have time to get into it and asked you to follow up later. Warmly pick the conversation back up, reference what had interested them, and offer to continue whenever suits them — an easy, no-pressure next step."
    }
  }
  if (/\bwrong number\b|\bwrong no\b|\bwrong ph|\bincorrect number\b|\bno longer at\b/.test(k)) {
    return {
      label: 'Wrong number (reach on LinkedIn)',
      impliesCall: false,
      guidance:
        "You had this person on a call list but the phone number was wrong, so you never actually reached them — there was NO conversation. Use LinkedIn to open the conversation for the first time. Do NOT reference any prior call, meeting or chat, and do NOT mention the phone or that the number was wrong. Keep it a warm, genuine first touch."
    }
  }
  if (/\bbad time\b|\bbadtime\b|\bbusy\b|\bcall ?back\b|\bcallback\b|\bnot a good time\b/.test(k)) {
    const longRe = /\blong\b|\bnext week\b|\bnext month\b|\bweeks?\b|\bmonths?\b|\blater\b/
    const shortRe = /\bshort\b|\bsoon\b|\bfew days\b|\bcouple of days\b|\btomorrow\b|\bthis week\b/
    if (longRe.test(k) && !shortRe.test(k)) {
      return {
        label: 'Bad time (reconnect later)',
        impliesCall: true,
        guidance:
          "It was a bad time when you spoke and they asked you to circle back later (a week or more out). Keep it patient and no-pressure: a friendly re-touch that respects they wanted some space, gently reopening the door for when it suits them. Do not imply urgency or that they are overdue."
      }
    }
    return {
      label: 'Bad time (reconnect soon)',
      impliesCall: true,
      guidance:
        "It was a bad time when you spoke and they asked you to reconnect soon (within a few days). Treat this as a warm, expected follow-up: pick up where you left off, note lightly that now might be a better moment, and make a low-friction ask to continue."
    }
  }
  if (/\binterested\b|\bkeen\b|\bwarm lead\b|\bpositive\b/.test(k)) {
    return {
      label: 'Interested',
      impliesCall: true,
      guidance:
        "They were genuinely interested in what you discussed. Re-engage confidently on that specific interest and move it forward with a concrete, easy next step (a quick call, or continuing here). Match their warmth without overselling."
    }
  }

  // Unknown tag: hand it to the model rather than ignore it, but claim NO call (safe default).
  return {
    label: original,
    impliesCall: false,
    guidance: `Their disposition from your records is "${original}". Read what that implies about where they stand and let it shape the tone and the ask. Do not contradict it, and take every specific fact only from the context you are given (do not invent a conversation).`
  }
}
