// Finding LinkedIn's "Load more" button on a list that no longer loads itself.
//
// The Sent-invitations page used to load older invitations as you scrolled. LinkedIn changed it:
// scrolling now reaches a "Load more" button and stops. The withdrawal routine only ever scrolled,
// so it saw no new cards appear, concluded it had reached the bottom, and gave up after the first
// page — which is exactly where the OLD invitations are not, since the list is newest-first.
//
// Self-contained and serialised into the page with `toString()`, like `click-target.ts`, so the
// identical source is tested against jsdom. The choice of WHICH button matters: an invitation card
// can carry its own "…see more" to expand a long note, and clicking that would expand one card and
// load nothing.

/** The slice of the DOM this needs. Satisfied by a real page and by jsdom. */
export interface LoadMoreNode {
  textContent: string | null
  getAttribute(name: string): string | null
  closest(selector: string): LoadMoreNode | null
  querySelectorAll(selector: string): ArrayLike<LoadMoreNode>
  shadowRoot?: LoadMoreRoot | null
  disabled?: boolean
}
export interface LoadMoreRoot {
  querySelectorAll(selector: string): ArrayLike<LoadMoreNode>
}

/**
 * The list-level "Load more" control, or null when the list has none (the end of the list, or an
 * account still on infinite scroll).
 *
 * Preference order, and why:
 *  - Exact label only. "Show more" is the button; "Show more options" or a card's "…see more" are
 *    not, and the second one would expand a single invitation's note while loading nothing.
 *  - Not inside a list item. Per-card controls live in the card; the page-level button sits after
 *    the list, outside any `li`.
 *  - Not inside a dialog, which would belong to some other flow entirely.
 *  - Not disabled, and visible according to the caller's check — jsdom has no layout, so the page
 *    passes a real geometric check and the tests pass a permissive one.
 *  - Of what remains, the LAST in document order: the button that fetches the next page is at the
 *    bottom of the list it extends.
 */
export function findLoadMoreButton(root: LoadMoreRoot, isVisible: (el: LoadMoreNode) => boolean): LoadMoreNode | null {
  // Declared INSIDE the function, never at module level. This function is injected into the
  // LinkedIn page as text via `toString()`, and the page has none of this module's other names.
  // The first version kept this regex as a module constant: it worked in every test (which ran
  // the function in Node, where the constant exists) and threw a ReferenceError in the page, which
  // stopped every withdrawal at its first step with "Script failed to execute".
  const LOAD_MORE_LABEL = /^(load|show|see) more( results| invitations| people)?$/i
  const candidates: LoadMoreNode[] = []
  const scan = (node: LoadMoreRoot): void => {
    for (const el of Array.from(node.querySelectorAll('button, [role="button"], a'))) {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim()
      const aria = (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()
      if (!LOAD_MORE_LABEL.test(text) && !LOAD_MORE_LABEL.test(aria)) continue
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue
      if (el.closest('li')) continue
      if (el.closest('[role="dialog"], .artdeco-modal')) continue
      if (!isVisible(el)) continue
      candidates.push(el)
    }
    for (const el of Array.from(node.querySelectorAll('*'))) {
      if (el.shadowRoot) scan(el.shadowRoot)
    }
  }
  scan(root)
  return candidates.length ? candidates[candidates.length - 1]! : null
}

/**
 * The exact script the driver injects to find the button, evaluating to the element or null.
 *
 * Built here rather than in the driver so `tests/injected-scripts.test.ts` can run the very same
 * text in an isolated page. Running the function directly in Node is not the same test: Node has
 * this module's other names in scope and the page does not, which is how a module-level constant
 * reached production as a ReferenceError.
 */
export function loadMoreFinderScript(): string {
  return `(${findLoadMoreButton.toString()})(document, (el) => {
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    return !!r && r.width >= 2 && r.height >= 2;
  })`
}
