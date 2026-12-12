// Reading the conversation list on LinkedIn's /messaging/ page.
//
// One page view shows who has written recently, which is far cheaper than visiting every
// prospect's profile to look for a reply. Only the list is read here: names, the preview line,
// and whether a conversation is unread. Nothing is clicked, so nothing is marked read.
//
// Self-contained and serialised into the page with `toString()`, like `load-more.ts`, so the
// identical source is tested against jsdom. It leans on structure, not class names alone: every
// conversation links to `/messaging/thread/…`, so the list is found from those links, and the class
// names are only used to pick the name and preview out of each row when they are present.
//
// NOT YET VERIFIED against the live page. If it reads nothing, the scanner logs a description of
// the page instead of guessing, so the markup can be inspected and the selectors fixed.

export interface ConversationRow {
  name: string
  preview: string
  unread: boolean
  threadUrl: string
}

/** Minimal DOM surface, satisfied by the real page and by jsdom. */
interface Node0 {
  textContent: string | null
  getAttribute(name: string): string | null
  closest(selector: string): Node0 | null
  querySelector(selector: string): Node0 | null
  querySelectorAll(selector: string): ArrayLike<Node0>
  className?: unknown
}

export function readConversationList(root: { querySelectorAll(selector: string): ArrayLike<Node0> }): ConversationRow[] {
  // Everything declared inside: this runs in the page, where no module-level name exists.
  const clean = (s: string | null | undefined): string => (s || '').replace(/\s+/g, ' ').trim()
  const cls = (el: Node0 | null): string => (el && typeof el.className === 'string' ? el.className : '')
  const rows: ConversationRow[] = []
  const seen: Record<string, boolean> = {}
  for (const a of Array.from(root.querySelectorAll('a[href*="/messaging/thread/"]'))) {
    const href = a.getAttribute('href') || ''
    const m = href.match(/\/messaging\/thread\/[^/?#]+/)
    if (!m) continue
    const threadUrl = 'https://www.linkedin.com' + m[0] + '/'
    if (seen[threadUrl]) continue
    const row = a.closest('li') || a
    const nameEl = row.querySelector(
      '.msg-conversation-listitem__participant-names, .msg-conversation-card__participant-names, [class*="participant-names"], h3'
    )
    const img = row.querySelector('img[alt]')
    let name = clean(nameEl && nameEl.textContent)
    if (!name && img) name = clean(img.getAttribute('alt')).replace(/['’]s? (profile )?(picture|photo).*$/i, '')
    if (!name) continue
    const previewEl = row.querySelector(
      '.msg-conversation-card__message-snippet, .msg-conversation-listitem__message-snippet, [class*="message-snippet"], p'
    )
    const preview = clean(previewEl && previewEl.textContent)
    // Unread shows up as a class on the row or a badge inside it, or in its accessible label.
    let unread = /unread/i.test(cls(row)) || /unread/i.test(row.getAttribute('aria-label') || '')
    if (!unread) {
      for (const el of Array.from(row.querySelectorAll('*'))) {
        if (/unread|notification-badge--show/i.test(cls(el)) || /unread/i.test(el.getAttribute('aria-label') || '')) {
          unread = true
          break
        }
      }
    }
    seen[threadUrl] = true
    rows.push({ name, preview, unread, threadUrl })
  }
  return rows
}

/** The exact script the driver injects. Built here so tests run the very same text in a page. */
export function conversationListScript(): string {
  return `(${readConversationList.toString()})(document)`
}
