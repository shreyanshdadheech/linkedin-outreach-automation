// "Has the message we typed actually been posted to the conversation?"
//
// This decides whether a person is recorded as messaged. Getting it wrong in the permissive
// direction is the worst failure this tool has: a prospect marked messaged is never retried, so a
// send that never happened becomes invisible forever. It has now been wrong twice — once by
// treating a vanished compose box as proof, and once by matching the composer's own wrapper
// elements, which meant every message was "sent" the instant it was typed.
//
// So it lives here, as a self-contained function that runs in the page but can be executed against
// a fake DOM in a test. It closes over nothing: `driver.ts` serialises it with `toString()` and
// evaluates it in the LinkedIn window, and the tests run the identical source against jsdom. One
// implementation, checkable.

/**
 * The slice of the DOM this needs, declared locally.
 *
 * The main process has no DOM, and its tsconfig deliberately does not load the DOM lib — pulling
 * it in so one file can compile would hand every other main-process module a `document` global
 * that does not exist at runtime. These structural types are satisfied by both a real page and by
 * jsdom, which is all this function requires.
 */
export interface ScanElement {
  textContent: string | null
  isContentEditable?: boolean
  shadowRoot?: ScanRoot | null
  closest(selector: string): ScanElement | null
  querySelector(selector: string): ScanElement | null
  querySelectorAll(selector: string): ArrayLike<ScanElement>
}
export interface ScanRoot {
  querySelectorAll(selector: string): ArrayLike<ScanElement>
}

/**
 * True when `needle` appears in a POSTED message in the conversation.
 *
 * `needle` must already be lower-cased and whitespace-collapsed; the caller derives it from the
 * text it typed, using the same normalisation applied to each candidate element.
 *
 * The rule that makes this correct: anything that contains the composer is disqualified. The typed
 * text lives inside the composer, so every ancestor of it — the form, the bubble, the overlay —
 * also contains that text. Excluding only the editable element itself (and its descendants) leaves
 * all of those wrappers matching a draft that has not been sent.
 */
export function threadHasMessage(root: ScanRoot, needle: string, rowSelectors: string[]): boolean {
  if (!needle) return false

  const isDraftish = (el: ScanElement): boolean => {
    // The composer itself, or anything inside it.
    if (el.isContentEditable) return true
    if (el.closest('[contenteditable="true"], [contenteditable=""], [data-lo-compose]')) return true
    // Anything that WRAPS the composer. This is the case that was missed.
    if (el.querySelector('[contenteditable="true"], [contenteditable=""], [data-lo-compose], textarea')) return true
    return false
  }

  const hit = (el: ScanElement): boolean => {
    if (isDraftish(el)) return false
    const t = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase()
    return t.includes(needle)
  }

  const scan = (node: ScanRoot): boolean => {
    // A posted message becomes a real row in the message list.
    for (const sel of rowSelectors) {
      try {
        for (const el of Array.from(node.querySelectorAll(sel))) if (hit(el)) return true
      } catch {
        /* an unsupported selector is not a reason to fail the whole scan */
      }
    }
    // Some layouts render a just-sent bubble outside those classes. Accept a LIST ITEM inside a
    // messaging container — deliberately list items and bubbles only, never arbitrary divs, since
    // scanning every div is what let the composer's own wrapper count as a sent message.
    const containers = node.querySelectorAll(
      '[class*="msg-s-message-list"], [class*="msg-overlay-conversation"], [class*="message-list"], [id*="msg-overlay"]'
    )
    for (const c of Array.from(containers)) {
      for (const el of Array.from(c.querySelectorAll('li, [class*="event-listitem"], [class*="message-bubble"]'))) {
        if (hit(el)) return true
      }
    }
    // Shadow roots (LinkedIn puts parts of the overlay in one).
    for (const el of Array.from(node.querySelectorAll('*'))) {
      const sr = el.shadowRoot
      if (sr && scan(sr)) return true
    }
    return false
  }

  return scan(root)
}

/** The exact script the driver injects; see `loadMoreFinderScript` for why it lives here. */
export function threadHasMessageScript(marker: string, rowSelectors: string[]): string {
  return `(${threadHasMessage.toString()})(document, ${JSON.stringify(marker)}, ${JSON.stringify(rowSelectors)})`
}
