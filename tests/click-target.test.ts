// "If I press here, what gets pressed?" — through shadow DOM.
//
// The defect this pins was found by the tool's own diagnostic, in a real run:
//
//   Could not get a clear click on the Send button — something else is on top of it:
//   div#interop-outlet.theme--light (rect 842,1344 58x24 in a 1280x1382 viewport)
//
// The Send button was found, on screen, and clickable. `#interop-outlet` was not on top of it: it
// is the shadow HOST the composer is rendered inside. `document.elementFromPoint` stops at a
// shadow host, so the guard saw the host, concluded the button was covered, refused every click
// on every run, and fell through to the Enter key — which on this account edits the draft instead
// of sending it.
//
// The fixture below is that exact scenario, built with a real shadow root in jsdom. jsdom has no
// layout, so `elementFromPoint` and `getBoundingClientRect` are stubbed to return what the page
// returned that day.

import { describe, expect, it } from 'vitest'
import { JSDOM } from 'jsdom'
import {
  deepElementFromPoint,
  describeClickTarget,
  isWithin,
  verifiedClickPoint,
  type HitHelpers,
  type HitNode,
  type HitRoot,
  type Rect
} from '../src/main/driver/click-target.js'

const helpers: HitHelpers = { deepElementFromPoint, isWithin }

/** The old, non-piercing behaviour, kept only to prove the tests can tell the difference. */
const naive: HitHelpers = {
  deepElementFromPoint: (doc, x, y) => doc.elementFromPoint(x, y),
  isWithin: (node, target) => {
    let cur = node
    while (cur) {
      if (cur === target) return true
      cur = cur.parentElement
    }
    return false
  }
}

const rect = (left: number, top: number, width: number, height: number): Rect => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height
})

/**
 * The page from the log: a shadow host `#interop-outlet` in the document, and inside its shadow
 * root a Send button whose label span is what a pointer would actually land on.
 */
function pageFromTheLog(): { doc: HitRoot; host: Element; button: Element; label: Element } {
  const { window } = new JSDOM('<!doctype html><html><body><div id="interop-outlet" class="theme--light"></div></body></html>')
  const document = window.document
  const host = document.getElementById('interop-outlet')!
  const shadow = host.attachShadow({ mode: 'open' })
  shadow.innerHTML = '<form class="msg-form"><button class="msg-form__send-button"><span>Send</span></button></form>'
  const button = shadow.querySelector('button')!
  const label = shadow.querySelector('span')!

  // What the real page reported: the button at 842,1344, 58x24, in a 1280x1382 viewport.
  ;(button as unknown as HitNode).getBoundingClientRect = () => rect(842, 1344, 58, 24)
  ;(button as unknown as HitNode).scrollIntoView = () => undefined

  const inside = (x: number, y: number): boolean => x >= 842 && x <= 900 && y >= 1344 && y <= 1368
  // The document sees only the shadow host at that point…
  ;(document as unknown as HitRoot).elementFromPoint = (x, y) => (inside(x, y) ? (host as unknown as HitNode) : null)
  // …and the shadow root sees the label inside the button.
  ;(shadow as unknown as HitRoot).elementFromPoint = (x, y) => (inside(x, y) ? (label as unknown as HitNode) : null)

  return { doc: document as unknown as HitRoot, host, button, label }
}

describe('isWithin', () => {
  it('walks up through a shadow boundary to the host and beyond', () => {
    const { host, button, label } = pageFromTheLog()
    const H = (n: Element): HitNode => n as unknown as HitNode
    expect(isWithin(H(label), H(button))).toBe(true) // inside the button
    expect(isWithin(H(label), H(host))).toBe(true) // and, crossing the boundary, inside the host
    expect(isWithin(H(button), H(label))).toBe(false) // never downwards
  })

  it('is false for an unrelated element', () => {
    const { window } = new JSDOM('<div id="a"></div><div id="b"></div>')
    const a = window.document.getElementById('a') as unknown as HitNode
    const b = window.document.getElementById('b') as unknown as HitNode
    expect(isWithin(a, b)).toBe(false)
    expect(isWithin(null, b)).toBe(false)
  })
})

describe('deepElementFromPoint', () => {
  it('descends through the shadow host to the element a pointer would hit', () => {
    const { doc, host, label } = pageFromTheLog()
    expect(deepElementFromPoint(doc, 871, 1356)).toBe(label as unknown as HitNode)
    // The naive version is what the tool used to ask, and it stops at the host.
    expect(naive.deepElementFromPoint(doc, 871, 1356)).toBe(host as unknown as HitNode)
  })

  it('stops when a shadow root reports its own host, rather than looping', () => {
    const { window } = new JSDOM('<div id="h"></div>')
    const host = window.document.getElementById('h')!
    const shadow = host.attachShadow({ mode: 'open' })
    ;(window.document as unknown as HitRoot).elementFromPoint = () => host as unknown as HitNode
    ;(shadow as unknown as HitRoot).elementFromPoint = () => host as unknown as HitNode
    expect(deepElementFromPoint(window.document as unknown as HitRoot, 1, 1)).toBe(host as unknown as HitNode)
  })

  it('returns null where there is nothing', () => {
    const { doc } = pageFromTheLog()
    expect(deepElementFromPoint(doc, 5, 5)).toBeNull()
  })
})

describe('verifiedClickPoint — the scenario from the log', () => {
  it('finds a point on the Send button inside the shadow root', () => {
    const { doc, button } = pageFromTheLog()
    const p = verifiedClickPoint(doc, button as unknown as HitNode, 1280, 1382, helpers)
    expect(p).not.toBeNull()
    // Somewhere on the button, not off in the page.
    expect(p!.x).toBeGreaterThanOrEqual(842)
    expect(p!.x).toBeLessThanOrEqual(900)
    expect(p!.y).toBeGreaterThanOrEqual(1344)
    expect(p!.y).toBeLessThanOrEqual(1368)
  })

  it('is exactly the case the old hit-test refused', () => {
    // Same page, same button, same viewport — with the non-piercing helpers the answer is null.
    // This is the assertion that would have failed for every run in the log.
    const { doc, button } = pageFromTheLog()
    expect(verifiedClickPoint(doc, button as unknown as HitNode, 1280, 1382, naive)).toBeNull()
  })

  it('clicks within the visible part of a button hanging past the fold', () => {
    const { doc, button } = pageFromTheLog()
    // Viewport ends at y=1360: the bottom 8px of the button are clipped.
    const p = verifiedClickPoint(doc, button as unknown as HitNode, 1280, 1360, helpers)
    expect(p).not.toBeNull()
    expect(p!.y).toBeLessThanOrEqual(1360)
    expect(p!.y).toBeGreaterThanOrEqual(1344)
  })

  it('refuses a button that is entirely off screen', () => {
    const { doc, button } = pageFromTheLog()
    expect(verifiedClickPoint(doc, button as unknown as HitNode, 1280, 1300, helpers)).toBeNull()
  })

  it('refuses when something genuinely IS on top', () => {
    // A real overlay: elementFromPoint returns an element with no shadow root and no relation to
    // the button. This must still be refused — the shadow fix must not make the guard credulous.
    const { doc, button } = pageFromTheLog()
    const { window } = new JSDOM('<div id="modal-backdrop"></div>')
    const backdrop = window.document.getElementById('modal-backdrop') as unknown as HitNode
    const covered: HitRoot = { elementFromPoint: () => backdrop }
    expect(verifiedClickPoint(covered, button as unknown as HitNode, 1280, 1382, helpers)).toBeNull()
    void doc
  })

  it('refuses an element with no size', () => {
    const { doc, button } = pageFromTheLog()
    ;(button as unknown as HitNode).getBoundingClientRect = () => rect(842, 1344, 0, 0)
    expect(verifiedClickPoint(doc, button as unknown as HitNode, 1280, 1382, helpers)).toBeNull()
  })
})

describe('describeClickTarget', () => {
  it('no longer blames the shadow host for covering its own button', () => {
    const { doc, button } = pageFromTheLog()
    const why = describeClickTarget(doc, button as unknown as HitNode, 1280, 1382, helpers)
    // With the piercing helper the thing under the point is the label inside the button — so the
    // report names a span, not div#interop-outlet.
    expect(why).toContain('span')
    expect(why).not.toContain('interop-outlet')
    expect(why).toContain('rect 842,1344 58x24 in a 1280x1382 viewport')
  })

  it('reproduces the log line with the old helpers', () => {
    const { doc, button } = pageFromTheLog()
    const why = describeClickTarget(doc, button as unknown as HitNode, 1280, 1382, naive)
    expect(why).toBe('something else is on top of it: div#interop-outlet.theme--light (rect 842,1344 58x24 in a 1280x1382 viewport).')
  })

  it('names the other cases in facts', () => {
    const { doc, button } = pageFromTheLog()
    expect(describeClickTarget(doc, null, 1280, 1382, helpers)).toBe('no element matched the finder at all.')
    expect(describeClickTarget(doc, button as unknown as HitNode, 1280, 1300, helpers)).toContain('entirely outside the window')
  })
})
