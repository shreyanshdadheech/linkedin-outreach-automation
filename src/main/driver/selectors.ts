// LinkedIn's DOM is not a public API. It changes, and it A/B tests, so every selector
// here is a list of candidates tried in order rather than a single brittle string.
//
// When all candidates for a required element miss, the driver does NOT guess and does
// NOT retry — it screenshots, halts, and asks a human. A missing button almost always
// means LinkedIn changed under us, not that the click was flaky, and blindly retrying
// into a changed page is how you end up clicking the wrong thing.

/**
 * Is this messaging URL tied to a SPECIFIC person/conversation?
 *
 * This exists because of a real incident: the driver fell back to a "conversation" link that was
 * just LinkedIn's GENERIC composer (`/messaging/compose/`, no recipient). Navigating there opens the
 * messaging app on whatever LinkedIn feels like — in practice a blank "New message" or an unrelated
 * chat — so the tool ended up staring at a *different person's* message box while processing someone
 * else. Everything downstream then misread that page (its InMail-style Subject line even flipped a
 * genuine 1st-degree connection to "not connected").
 *
 * So: only a thread id or an explicit recipient counts. A bare compose/inbox URL is refused.
 */
export function isSpecificConversationUrl(href: string): boolean {
  const url = (href || '').trim()
  if (!url) return false
  if (/\/sales\//i.test(url)) return false // never Sales Navigator
  // /messaging/thread/<id>/ — an id of real length, not a placeholder.
  if (/\/messaging\/thread\/[A-Za-z0-9._%-]{6,}/i.test(url)) return true
  // /messaging/compose/?recipient=<id> (or connectionOf/profileUrn) — addressed to someone.
  if (/\/messaging\/compose\//i.test(url)) {
    return /[?&](recipient|recipients|connectionOf|profileUrn|threadId)=[^&\s]+/i.test(url)
  }
  return false
}

export const SELECTORS = {
  /** Present on the feed only when a session is genuinely authenticated. */
  loggedIn: [
    '.global-nav__me',
    'button.global-nav__primary-link-me-menu-trigger',
    'img.global-nav__me-photo',
    '[data-control-name="identity_welcome_message"]'
  ],

  loginEmail: ['#username', 'input[name="session_key"]'],
  loginPassword: ['#password', 'input[name="session_password"]'],
  loginSubmit: ['button[type="submit"]', '.btn__primary--large'],

  /** Any of these means LinkedIn is challenging us. Never automate through one. */
  challenge: [
    '#captcha-internal',
    '.challenge-dialog',
    'iframe[title*="challenge" i]',
    'iframe[src*="captcha" i]',
    '[data-test-id="checkpoint-challenge"]',
    'input[name="pin"]'
  ],

  /** LinkedIn telling us we've been throttled or restricted. Halt immediately. Kept
   * specific to genuine restriction/checkpoint UI — a generic inline form error is NOT a
   * restriction and must not trip a false "security challenge" halt. */
  warningBanner: [
    '[data-test-id="restriction-banner"]',
    '.member-restriction',
    '.checkpoint-error',
    '[class*="restriction" i]'
  ],

  // Account tier — detection is best-effort (LinkedIn changes this nav markup often, so a
  // Premium/Business account can read as Free); the user can override it in Setup. These target the
  // gold premium BADGE specifically (not a "Try Premium" upsell link, which free accounts also have,
  // so they don't false-positive). Sales-nav detection is kept narrow on purpose — it's the only
  // tier that raises a cap (profile views), so a false positive there would over-read.
  premiumBadge: [
    '.premium-icon',
    '[data-test-icon="premium-chip"]',
    '[data-test-icon*="premium"]',
    '[class*="premium-icon"]',
    '.global-nav__premium-icon'
  ],
  salesNavLink: ['a[href*="/sales/"]', '[data-control-name="nav_sales_navigator"]'],

  // --- profile page ---------------------------------------------------------------

  profileTopCard: ['.pv-top-card', 'section.artdeco-card:first-of-type', 'main section:first-child'],
  profileName: [
    'h1.text-heading-xlarge',
    'main h1',
    '.pv-text-details__left-panel h1',
    '.artdeco-entity-lockup__title',
    'section h1',
    'h1'
  ],

  /** "1st" / "2nd" / "3rd" degree marker — the cheapest read of connection state. */
  degreeBadge: ['.dist-value', '.pv-top-card__distance-badge', 'span.distance-badge .dist-value'],

  /** Connect is often hidden behind the "More" overflow menu on 2nd/3rd degree profiles. */
  moreButton: ['main button[aria-label="More actions" i]', 'main button[aria-label="More" i]'],

  // --- invite modal ---------------------------------------------------------------

  // NB: no `:has-text()` here — that's a Playwright-ism our helpers strip, so it never matched.
  // The visible-text path (clickButtonByText(['add a note'])) covers the text case instead.
  addNoteButton: ['button[aria-label="Add a note"]', 'button[aria-label*="add a note" i]'],
  noteTextarea: [
    '#custom-message',
    'textarea[name="message"]',
    'textarea[id*="custom-message" i]',
    'textarea[id*="message" i]',
    '[role="dialog"] textarea',
    '.artdeco-modal textarea',
    '[class*="artdeco-modal"] textarea'
  ],
  // "Send now" is LinkedIn's current label; "Send invitation" is the older one. Both kept.
  /** Free accounts that have burned their noted-invite quota get this instead. */
  noteQuotaWarning: ['.ip-fuse-limit-alert', '[data-test-id="invite-limit"]'],

  // --- messaging ------------------------------------------------------------------

  // The message composer. Several variants because LinkedIn's markup differs between the
  // bottom-right overlay and the full messaging page, and A/B tests it. ALL of these are scoped
  // to a messaging context (a .msg-form / overlay container, or an explicit "message" label) so
  // none of them can accidentally match the feed's "Start a post" box.
  messageBox: [
    '.msg-form__contenteditable[contenteditable="true"]',
    '.msg-form__contenteditable[role="textbox"]',
    '.msg-form__contenteditable',
    '.msg-form [contenteditable="true"]',
    '[class*="msg-form"] [contenteditable="true"]',
    '[class*="msg-form"] [role="textbox"]',
    '.msg-overlay-conversation-bubble [contenteditable="true"]',
    '[class*="msg-overlay"] [contenteditable="true"]',
    'div[role="textbox"][contenteditable="true"][aria-label*="message" i]',
    '[contenteditable="true"][aria-label*="write a message" i]',
    '[role="textbox"][aria-label*="write a message" i]',
    '[contenteditable="true"][aria-label*="message" i]',
    '[contenteditable="true"][data-placeholder*="message" i]'
  ],
  /**
   * The Send button in the message composer.
   *
   * `msg-form__send-toggle` was in this list and must never be: it is the little dropdown BESIDE
   * Send that switches "press Enter to send" on and off. Clicking it opens a menu and sends
   * nothing, which is exactly the "typed the message but it did not send" failure — the text sits
   * in the box, the overlay stays open, and the attempt is wasted. A control that does not send
   * does not belong among the selectors for the thing that sends.
   */
  messageSend: [
    'button.msg-form__send-button',
    '.msg-form__send-button',
    'button.msg-form__send-btn',
    'button[type="submit"].msg-form__send-btn'
  ],
  /** Existing messages in an open thread, oldest first. */
  threadMessages: ['.msg-s-event-listitem', 'li.msg-s-message-list__event'],
  threadMessageBody: ['.msg-s-event-listitem__body', 'p.msg-s-event-listitem__body'],
  /** Distinguishes their messages from ours when reading a thread back. */
  threadMessageOutgoing: ['.msg-s-event-listitem--other'],

} as const

export const URLS = {
  feed: 'https://www.linkedin.com/feed/',
  login: 'https://www.linkedin.com/login',
  notifications: 'https://www.linkedin.com/notifications/',
  myNetwork: 'https://www.linkedin.com/mynetwork/',
  ownProfile: 'https://www.linkedin.com/in/me/',
  sentInvites: 'https://www.linkedin.com/mynetwork/invitation-manager/sent/'
} as const

/**
 * Normalize any LinkedIn profile URL to the canonical form, or reject it.
 * God rule 4: a LinkedIn URL is mandatory and the list must be validated properly,
 * so this is strict on purpose — a URL we can't parse is a row we won't process.
 */
export function normalizeProfileUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`

  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    return null
  }

  if (!/(^|\.)linkedin\.com$/i.test(url.hostname)) return null

  // /in/<slug> is a member profile. /company/, /school/, /sales/ etc. are not, and
  // silently treating them as one would produce a campaign that messages nobody.
  const match = url.pathname.match(/\/in\/([^/?#]+)/i)
  if (!match?.[1]) return null

  const slug = decodeURIComponent(match[1]).replace(/\/$/, '')
  if (!slug) return null

  return `https://www.linkedin.com/in/${slug}/`
}

/** One key per person for comparing links: LinkedIn treats /in/Jane-Doe and /in/jane-doe as the
 *  same profile. Compare with this; never store it (member-id links are case-sensitive to open). */
export function profileKey(raw: string): string {
  return (normalizeProfileUrl(raw) ?? raw.trim()).toLowerCase()
}
