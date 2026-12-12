// Finding the Sent page's "Load more" button.
//
// LinkedIn replaced infinite scroll on the Sent-invitations page with a "Load more" button. The
// withdrawal routine only scrolled, saw no new cards, and stopped after the first page — the page
// of NEWEST invitations, the opposite of the stale ones it exists to withdraw.
//
// The part worth pinning is which button gets pressed. A card can carry its own "…see more" to
// expand a long invitation note; pressing that expands one card and loads nothing, and the routine
// would conclude the list had ended.

import { describe, expect, it } from 'vitest'
import { JSDOM } from 'jsdom'
import { findLoadMoreButton, type LoadMoreRoot } from '../src/main/driver/load-more.js'

const visible = (): boolean => true
const doc = (body: string): LoadMoreRoot =>
  new JSDOM(`<!doctype html><html><body>${body}</body></html>`).window.document as unknown as LoadMoreRoot

/** The Sent page as it renders now: a list of cards, then a page-level button. */
const SENT_PAGE = (button: string): string => `
  <main>
    <ul>
      <li><span>Priya Nair</span><span>Sent 3 months ago</span>
        <p>Hi Priya, loved your talk… <button>see more</button></p>
        <a aria-label="Withdraw invitation sent to Priya Nair">Withdraw</a></li>
      <li><span>Rahul Menon</span><span>Sent 2 months ago</span>
        <a aria-label="Withdraw invitation sent to Rahul Menon">Withdraw</a></li>
    </ul>
    ${button}
  </main>`

describe('findLoadMoreButton', () => {
  it('finds the page-level "Load more" button', () => {
    const d = doc(SENT_PAGE('<button id="lm">Load more</button>'))
    expect((findLoadMoreButton(d, visible) as unknown as { id: string })?.id).toBe('lm')
  })

  it('matches regardless of case and surrounding whitespace', () => {
    const d = doc(SENT_PAGE('<button id="lm">\n   Load More  \n</button>'))
    expect((findLoadMoreButton(d, visible) as unknown as { id: string })?.id).toBe('lm')
  })

  it('also recognises "Show more" and an aria-label-only button', () => {
    expect((findLoadMoreButton(doc(SENT_PAGE('<button id="lm">Show more results</button>')), visible) as unknown as { id: string })?.id).toBe('lm')
    expect((findLoadMoreButton(doc(SENT_PAGE('<button id="lm" aria-label="Load more"><svg></svg></button>')), visible) as unknown as { id: string })?.id).toBe('lm')
  })

  it("never presses a card's own \"see more\"", () => {
    // That would expand one invitation's note, load nothing, and end the run early.
    expect(findLoadMoreButton(doc(SENT_PAGE('')), visible)).toBeNull()
  })

  it('ignores labels that merely contain the words', () => {
    expect(findLoadMoreButton(doc(SENT_PAGE('<button>Show more options</button>')), visible)).toBeNull()
  })

  it('ignores a disabled button', () => {
    expect(findLoadMoreButton(doc(SENT_PAGE('<button disabled>Load more</button>')), visible)).toBeNull()
    expect(findLoadMoreButton(doc(SENT_PAGE('<button aria-disabled="true">Load more</button>')), visible)).toBeNull()
  })

  it('ignores one inside a dialog', () => {
    expect(findLoadMoreButton(doc(SENT_PAGE('<div role="dialog"><button>Load more</button></div>')), visible)).toBeNull()
  })

  it('respects the visibility check the page supplies', () => {
    expect(findLoadMoreButton(doc(SENT_PAGE('<button>Load more</button>')), () => false)).toBeNull()
  })

  it('picks the last one when there are several', () => {
    const d = doc(SENT_PAGE('<button id="a">Load more</button><section><button id="b">Load more</button></section>'))
    expect((findLoadMoreButton(d, visible) as unknown as { id: string })?.id).toBe('b')
  })

  it('returns null at the end of the list, where there is no button', () => {
    expect(findLoadMoreButton(doc('<main><ul><li>Only card</li></ul></main>'), visible)).toBeNull()
  })

  it('finds a button rendered inside a shadow root', () => {
    const { window } = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>')
    const host = window.document.getElementById('host')!
    host.attachShadow({ mode: 'open' }).innerHTML = '<button id="lm">Load more</button>'
    const found = findLoadMoreButton(window.document as unknown as LoadMoreRoot, visible) as unknown as { id: string }
    expect(found?.id).toBe('lm')
  })
})
