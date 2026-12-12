// Every script the driver injects into the LinkedIn page, run as the page runs it.
//
// The driver injects some logic by turning a function's source into text with `toString()`. The
// text runs inside the LinkedIn page, where NONE of the module's other names exist. A function that
// leans on anything outside its own body — a module-level constant, a helper, an import — works in
// Node and throws a ReferenceError in the page.
//
// That reached production. `findLoadMoreButton` used a module-level regex; its own tests called the
// function directly in Node, where the regex was in scope, and passed. In the page it threw, Electron
// reported "Script failed to execute", and every invitation withdrawal stopped at its first step.
//
// So these tests do not call the functions. They take the exact strings the driver injects — built
// by the same exported builders the driver uses — and evaluate them with `window.eval` inside a
// jsdom page: a separate realm, where a free variable fails exactly as it does on LinkedIn.

import { describe, expect, it } from 'vitest'
import { JSDOM } from 'jsdom'
import { loadMoreFinderScript } from '../src/main/driver/load-more.js'
import { threadHasMessageScript } from '../src/main/driver/thread-scan.js'
import { describeTargetScript, verifiedPointScript } from '../src/main/driver/click-target.js'
import { SELECTORS } from '../src/main/driver/selectors.js'

type Win = JSDOM['window'] & { eval: (src: string) => unknown }

function page(body: string): Win {
  const dom = new JSDOM(`<!doctype html><html><body>${body}</body></html>`, { runScripts: 'outside-only' })
  return dom.window as Win
}

/** jsdom has no layout. Give elements a real box so geometric checks behave like a browser. */
function giveLayout(win: Win, box = { left: 100, top: 100, width: 80, height: 24 }): void {
  const proto = win.HTMLElement.prototype as unknown as { getBoundingClientRect: () => unknown }
  proto.getBoundingClientRect = () => ({ ...box, right: box.left + box.width, bottom: box.top + box.height, x: box.left, y: box.top })
}

describe('the Load more finder, as injected', () => {
  it('runs in the page without referring to anything outside itself', () => {
    // The exact regression: this threw "LOAD_MORE_LABEL is not defined".
    const win = page('<ul><li>card</li></ul><button id="lm">Load more</button>')
    giveLayout(win)
    const found = win.eval(loadMoreFinderScript()) as { id: string } | null
    expect(found?.id).toBe('lm')
  })

  it('evaluates to null, not an error, when there is no button', () => {
    const win = page('<ul><li>only card</li></ul>')
    giveLayout(win)
    expect(win.eval(loadMoreFinderScript())).toBeNull()
  })

  it('works as the driver composes it into a larger expression', () => {
    // The driver wraps the finder: `!!(finder)` to test existence, and inside the page diagnostic.
    const win = page('<button>Load more</button>')
    giveLayout(win)
    expect(win.eval(`!!(${loadMoreFinderScript()})`)).toBe(true)
  })
})

describe('the sent-message check, as injected', () => {
  const rows = [...SELECTORS.threadMessages]

  it('runs in the page and finds a posted message', () => {
    const win = page('<ul><li class="msg-s-message-list__event"><p>Hi Igor, will you be at Dreamforce?</p></li></ul>')
    expect(win.eval(threadHasMessageScript('hi igor, will you be at dreamforce', rows))).toBe(true)
  })

  it('runs in the page and refuses a draft still in the composer', () => {
    const win = page(
      '<div id="msg-overlay"><ul><li><form><div contenteditable="true"><p>Hi Igor, will you be at Dreamforce?</p></div></form></li></ul></div>'
    )
    expect(win.eval(threadHasMessageScript('hi igor, will you be at dreamforce', rows))).toBe(false)
  })

  it('survives quotes and backslashes in the marker', () => {
    // The marker is the user's own words, embedded into the script as a literal.
    const win = page('<ul><li class="msg-s-message-list__event"><p>It\'s "great" \\ really</p></li></ul>')
    expect(win.eval(threadHasMessageScript('it\'s "great" \\ really', rows))).toBe(true)
  })
})

describe('the click guard, as injected', () => {
  const finder = `document.querySelector('#target')`

  it('runs in the page and returns a point on the element', () => {
    const win = page('<button id="target">Send</button>')
    giveLayout(win)
    const target = win.document.getElementById('target')!
    ;(win.document as unknown as { elementFromPoint: () => unknown }).elementFromPoint = () => target
    const p = win.eval(verifiedPointScript(finder)) as { x: number; y: number } | null
    expect(p).not.toBeNull()
    expect(p!.x).toBeGreaterThanOrEqual(100)
    expect(p!.x).toBeLessThanOrEqual(180)
  })

  it('pierces a shadow root in the page, using only the helpers it carries with it', () => {
    const win = page('<div id="host"></div>')
    giveLayout(win)
    const host = win.document.getElementById('host')!
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML = '<button id="target"><span>Send</span></button>'
    const label = shadow.querySelector('span')!
    ;(win.document as unknown as { elementFromPoint: () => unknown }).elementFromPoint = () => host
    ;(shadow as unknown as { elementFromPoint: () => unknown }).elementFromPoint = () => label
    const shadowFinder = `document.getElementById('host').shadowRoot.querySelector('#target')`
    expect(win.eval(verifiedPointScript(shadowFinder))).not.toBeNull()
  })

  it('evaluates to null when the finder matches nothing', () => {
    const win = page('<p>nothing here</p>')
    expect(win.eval(verifiedPointScript(finder))).toBeNull()
  })

  it('explains a refusal in the page', () => {
    const win = page('<button id="target">Send</button><div id="cover"></div>')
    giveLayout(win)
    const cover = win.document.getElementById('cover')!
    ;(win.document as unknown as { elementFromPoint: () => unknown }).elementFromPoint = () => cover
    expect(win.eval(describeTargetScript(finder))).toMatch(/something else is on top of it: div#cover/)
    expect(win.eval(describeTargetScript(`null`))).toBe('no element matched the finder at all.')
  })
})
