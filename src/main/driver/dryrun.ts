// Dry-run mode is a product feature, not a test fixture (soul.md, non-negotiable #6).
//
// It satisfies the same Driver interface as the real thing, so a dry run exercises the
// entire pipeline for real — every Claude call, every validator, every governor
// decision, the full state machine — and takes exactly zero LinkedIn actions. Run your
// first campaign this way. You will find out what you would have sent, to whom, in what
// order, before a single stranger sees any of it.

import type { ProspectPost, ProspectState } from '../../shared/types.js'
import type { Driver, SendResult, ThreadMessage } from './driver.js'

export class DryRunDriver implements Driver {
  private readonly log: (msg: string) => void

  constructor(log: (msg: string) => void) {
    this.log = log
  }

  setAbortSignal(): void {
    // No-op: the dry-run driver never waits, so there's nothing to interrupt.
  }

  setEngagementPermission(): void {
    // No-op: the dry-run driver never touches a real post.
  }

  setComposeContext(): void {
    // No-op: the dry-run driver never pauses.
  }

  /**
   * Deterministic per-URL, not random: the same prospect gets the same simulated state
   * on every dry run, so re-running a campaign gives you a stable preview to compare
   * against instead of a different story each time.
   */
  async getProspectState(url: string, _opts: { forMessaging?: boolean; fromPost?: string } = {}): Promise<ProspectState> {
    const states: ProspectState[] = [
      'not-connected',
      'not-connected',
      'not-connected',
      'connected-no-thread',
      'connected-with-thread'
    ]
    let hash = 0
    for (const ch of url) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
    const state = states[hash % states.length] ?? 'not-connected'
    this.log(`[DRY RUN — SIMULATED, no LinkedIn window opens] would visit ${url} → ${state} (made-up status)`)
    return state
  }

  async readThread(url: string): Promise<ThreadMessage[]> {
    this.log(`[DRY RUN — SIMULATED] would read the conversation with ${url}`)
    return [
      { fromThem: false, text: 'Great speaking today — I will send over what we discussed.' },
      { fromThem: true, text: 'Thanks! Looking forward to it.' }
    ]
  }

  async sendConnectionRequest(url: string, note: string | null): Promise<SendResult> {
    this.log(
      `[dry run] would send a connection request to ${url}` +
        (note ? ` with note (${note.length} chars): "${note}"` : ' with no note')
    )
    return { ok: true }
  }

  async sendMessage(url: string, text: string, expectedName?: string): Promise<SendResult> {
    this.log(`[dry run] would message ${expectedName ?? url}: "${text}"`)
    return { ok: true }
  }

  /**
   * Deterministic simulated posts, so a dry run previews the WHOLE engagement path — the safety
   * gate, the comment draft, the validators — without touching LinkedIn. Includes a sensitive
   * post on purpose, so a dry run demonstrates that the gate actually refuses one.
   */
  async readProfileHighlights(): Promise<string> {
    this.log('[DRY RUN — SIMULATED] would read the profile for personalization')
    return 'Headline: Head of Support at Acme\n\nAbout: Building a support org that scales without losing the human bit.'
  }

  /**
   * Deterministic per-URL, so a dry-run sweep gives a stable preview rather than a different
   * answer each time. Roughly half the simulated profiles mention Salesforce, which is enough to
   * exercise both the matched and unmatched paths without pretending to be real data.
   */
  async readProfileSections(url: string): Promise<{ ok: boolean; text: string; reason?: string }> {
    this.log(`[DRY RUN — SIMULATED, no LinkedIn window opens] would open ${url} and read it for keywords`)
    let hash = 0
    for (const ch of url) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
    const salesforce = hash % 2 === 0
    const text = [
      `Headline: Head of ${salesforce ? 'Salesforce Delivery' : 'Support'} at Acme (made-up)`,
      'About: Building a team that scales without losing the human bit. (made-up)',
      `Experience: ${salesforce ? 'Salesforce Marketing Cloud implementation lead, 2019–present. ' : ''}Acme, 2019–present. (made-up)`,
      `Skills: ${salesforce ? 'Salesforce, Data Cloud, SQL' : 'SQL, Zendesk'} (made-up)`
    ].join('\n\n')
    return { ok: true, text }
  }

  async readRecentConnections(): Promise<
    Array<{ name: string; url: string; headline: string; connectedText: string; connectedAt: number | null }>
  > {
    this.log('[DRY RUN — SIMULATED] would read your connections list')
    return []
  }

  async readRecentPosts(url: string, max: number): Promise<ProspectPost[]> {
    let hash = 0
    for (const ch of url) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
    const pool: ProspectPost[] = [
      {
        id: `urn:li:activity:${1000 + (hash % 900)}`,
        text: '[SAMPLE POST — invented for the dry run, this person did not write it] Excited to share that I have joined Acme as Head of Support. Huge thanks to the team that got me here, and looking forward to building something great.',
        age: '3d',
        repost: false,
        alreadyLiked: false
      },
      {
        id: `urn:li:activity:${2000 + (hash % 900)}`,
        text: '[SAMPLE POST — invented for the dry run, this person did not write it] We spent the last quarter rebuilding how our support team handles escalations. The biggest surprise: most of the delay was not triage, it was ownership being unclear once a ticket crossed teams. Writing up what worked.',
        age: '1w',
        repost: false,
        alreadyLiked: false
      },
      {
        id: `urn:li:activity:${3000 + (hash % 900)}`,
        text: '[SAMPLE POST — invented for the dry run] Sad news to share, our founder passed away last week. Please keep the family in your thoughts.',
        age: '2w',
        repost: false,
        alreadyLiked: false
      }
    ]
    const posts = pool.slice(0, Math.max(1, Math.min(pool.length, max)))
    this.log(`[DRY RUN — SIMULATED] would read ${posts.length} recent post(s) from ${url}`)
    return posts
  }

  async returnToProfile(): Promise<void> {
    // No-op: the dry-run driver never navigates.
  }

  async likePost(url: string, postId: string, permalink?: string): Promise<SendResult> {
    this.log(`[dry run] would LIKE post ${postId} on ${permalink || url}`)
    return { ok: true }
  }

  async commentOnPost(url: string, postId: string, text: string, permalink?: string): Promise<SendResult> {
    this.log(`[dry run] would COMMENT on post ${postId} (${permalink || url}): "${text}"`)
    return { ok: true }
  }

  async doNoiseAction(): Promise<void> {
    this.log('[dry run] would browse the feed for a bit')
  }
}
