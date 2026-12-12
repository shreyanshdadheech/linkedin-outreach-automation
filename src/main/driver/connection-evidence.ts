// Deciding whether a profile belongs to someone we are connected to.
//
// Kept out of driver.ts and free of any Electron dependency so the RANKING can be tested directly.
// It is the ranking that failed in production, not the DOM reading: the signals were all collected
// correctly and then weighed in the wrong order.
//
// The order, strongest first:
//   1. "Pending" anywhere            — an invite is already out; nothing else matters.
//   2. The ⋯ menu                     — the profile's OWN menu. "Remove Connection" / "Connect".
//   3. A Connect button in the bar    — LinkedIn NEVER offers Connect to an existing connection.
//   4. The degree badge               — fragile; read from the page and demonstrably wrong when a
//                                       Connect button is present.
//   5. A Message button alone         — TENTATIVE only: an Open-Profile member shows one to anyone.

export interface ActionBarSignals {
  connect: boolean
  message: boolean
  pending: boolean
  more: boolean
}

export interface MoreMenuSignals {
  connect: boolean
  removeConnection: boolean
  pending: boolean
  opened: boolean
}

export interface ConnectionEvidence {
  /** true = connected, false = not, null = we could not tell. */
  connected: boolean | null
  /** An invite is already out. */
  pending: boolean
  /**
   * Whether "connected" is PROVEN rather than inferred. Only proof may override an InMail-looking
   * compose; a tentative read must yield to it, because messaging a stranger an unsolicited InMail
   * is the worst thing this tool can do.
   */
  degreeIsProof: boolean
  /** Why, in the words the activity log should use. */
  reason: string
}

export function resolveConnectionEvidence(input: {
  bar: ActionBarSignals
  menu: MoreMenuSignals
  degree: '1st' | '2nd' | '3rd' | null
}): ConnectionEvidence {
  const { bar, menu, degree } = input

  if (bar.pending || menu.pending) {
    return { connected: null, pending: true, degreeIsProof: false, reason: 'A connection request is already out.' }
  }

  if (menu.removeConnection) {
    return {
      connected: true,
      pending: false,
      degreeIsProof: true,
      reason: 'The ⋯ menu has "Remove Connection" → we ARE connected.'
    }
  }
  if (menu.connect) {
    return { connected: false, pending: false, degreeIsProof: false, reason: 'The ⋯ menu has "Connect" → not connected.' }
  }

  // A Connect CTA is conclusive, and it outranks the badge. This is the fix: the badge used to be
  // consulted first, and a wrong "1st" turned strangers into connections for a whole run.
  if (bar.connect) {
    return {
      connected: false,
      pending: false,
      degreeIsProof: false,
      reason:
        degree === '1st'
          ? 'The degree badge says 1st, but there is a Connect button in the action bar. LinkedIn never offers Connect to an existing connection, so the badge is wrong: treating them as NOT connected.'
          : 'A Connect button is in the action bar → not connected.'
    }
  }

  if (degree === '1st') {
    return { connected: true, pending: false, degreeIsProof: true, reason: 'The degree badge says 1st → connected.' }
  }
  if (degree) {
    return { connected: false, pending: false, degreeIsProof: false, reason: `The degree badge says ${degree} → not connected.` }
  }

  if (bar.message) {
    return {
      connected: true,
      pending: false,
      // NOT proof. An Open-Profile (Premium) member shows a Message button to anyone, so the
      // compose we open next still gets checked for InMail chrome and can reclassify them.
      degreeIsProof: false,
      reason:
        'A Message button and no Connect → tentatively connected (will verify the compose is a real DM, not an InMail).'
    }
  }

  return { connected: null, pending: false, degreeIsProof: false, reason: 'Nothing on the page settled it.' }
}
