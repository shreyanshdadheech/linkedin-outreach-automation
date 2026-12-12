// "If I press here, what gets pressed?" — answered correctly through shadow DOM.
//
// The previous version asked `document.elementFromPoint`, which stops at a shadow HOST: for a
// button rendered inside a shadow root it returns the host element, never the button. LinkedIn's
// composer is inside exactly such a root (`#interop-outlet`), so the guard concluded on every run
// that "something else is on top of" the Send button, refused to click, and fell through to the
// Enter key — which on this account inserts a newline rather than sending. The button was found,
// on screen, and clickable the whole time. The diagnostic that finally revealed this printed the
// shadow host's own id as the thing "on top".
//
// Self-contained and serialised into the page with `toString()`, the same way as `thread-scan.ts`,
// so the identical source runs in the LinkedIn window and against jsdom in the tests.

export interface Rect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

/** The slice of the DOM this needs. Satisfied by a real page and by jsdom. */
export interface HitNode {
  parentElement: HitNode | null
  shadowRoot?: HitRoot | null
  getRootNode?(): { host?: HitNode | null } | null
  getBoundingClientRect?(): Rect
  scrollIntoView?(opts?: unknown): void
  tagName?: string
  id?: string
  className?: unknown
}
export interface HitRoot {
  elementFromPoint(x: number, y: number): HitNode | null
}

/**
 * `elementFromPoint` that keeps descending through shadow roots until it reaches the element a
 * real pointer event would be delivered to.
 */
export function deepElementFromPoint(doc: HitRoot, x: number, y: number): HitNode | null {
  let el = doc.elementFromPoint(x, y)
  for (let guard = 0; el && el.shadowRoot && guard < 25; guard++) {
    const inner = el.shadowRoot.elementFromPoint(x, y)
    if (!inner || inner === el) break
    el = inner
  }
  return el
}

/**
 * Is `node` the target, or inside it — crossing shadow boundaries on the way up?
 *
 * A plain `parentElement` walk ends at a shadow root's top, never reaching the host, so a child of
 * the button inside a shadow tree would fail to be recognised as "within" that button's ancestors.
 * When the walk runs out of parents it steps to the root's host and carries on.
 */
export function isWithin(node: HitNode | null, target: HitNode): boolean {
  let cur = node
  for (let guard = 0; cur && guard < 400; guard++) {
    if (cur === target) return true
    if (cur.parentElement) {
      cur = cur.parentElement
      continue
    }
    const root = cur.getRootNode ? cur.getRootNode() : null
    cur = root && root.host ? root.host : null
  }
  return false
}

/**
 * The helpers, passed in rather than referenced, because these functions are serialised into the
 * page with `toString()`: a free variable inside the body would be whatever name the bundler gave
 * it, and would not exist in the page. Tests and in-page callers both pass them explicitly.
 */
export interface HitHelpers {
  deepElementFromPoint: typeof deepElementFromPoint
  isWithin: typeof isWithin
}

/**
 * A point at which a click verifiably lands on `el`, or null.
 *
 * Uses the part of the element that is actually on screen — the composer sits at the bottom of the
 * viewport and its Send button is routinely a few pixels past the fold — while never returning the
 * centre of a clipped element, which can be a coordinate outside the window. Candidates step
 * inward from the visible centre, because a button's exact centre may be covered by its own label
 * or icon, and those still count since they are inside the button.
 */
export function verifiedClickPoint(
  doc: HitRoot,
  el: HitNode,
  vw: number,
  vh: number,
  h: HitHelpers
): { x: number; y: number } | null {
  if (!el.getBoundingClientRect) return null
  try {
    if (el.scrollIntoView) el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
  } catch {
    /* a fixed-position overlay ignores this; harmless */
  }
  const r = el.getBoundingClientRect()
  if (r.width < 2 || r.height < 2) return null

  const left = Math.max(r.left, 0)
  const top = Math.max(r.top, 0)
  const right = Math.min(r.right, vw)
  const bottom = Math.min(r.bottom, vh)
  if (right - left < 2 || bottom - top < 2) return null // nothing of it is reachable

  const hits = (x: number, y: number): boolean => {
    if (x < 0 || y < 0 || x > vw || y > vh) return false
    return h.isWithin(h.deepElementFromPoint(doc, x, y), el)
  }
  const cx = (left + right) / 2
  const cy = (top + bottom) / 2
  const candidates: Array<[number, number]> = [
    [cx, cy],
    [left + (right - left) * 0.35, cy],
    [left + (right - left) * 0.65, cy],
    [cx, top + (bottom - top) * 0.35],
    [cx, top + (bottom - top) * 0.65]
  ]
  for (const [x, y] of candidates) if (hits(x, y)) return { x, y }
  return null
}

/** Why `verifiedClickPoint` said no, as facts: geometry, and what is really under the point. */
export function describeClickTarget(doc: HitRoot, el: HitNode | null, vw: number, vh: number, h: HitHelpers): string {
  if (!el) return 'no element matched the finder at all.'
  if (!el.getBoundingClientRect) return 'the element cannot be measured.'
  const r = el.getBoundingClientRect()
  const box =
    'rect ' + Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height) +
    ' in a ' + vw + 'x' + vh + ' viewport'
  if (r.width < 2 || r.height < 2) return 'it has no size (' + box + ').'
  if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) {
    return 'it is entirely outside the window (' + box + ').'
  }
  const cx = Math.min(Math.max((Math.max(r.left, 0) + Math.min(r.right, vw)) / 2, 0), vw - 1)
  const cy = Math.min(Math.max((Math.max(r.top, 0) + Math.min(r.bottom, vh)) / 2, 0), vh - 1)
  const on = h.deepElementFromPoint(doc, cx, cy)
  const name = (n: HitNode | null): string => {
    if (!n) return 'nothing'
    const cls = typeof n.className === 'string' ? n.className.trim().split(/\s+/).slice(0, 2).join('.') : ''
    return (n.tagName || '?').toLowerCase() + (n.id ? '#' + n.id : '') + (cls ? '.' + cls : '')
  }
  return 'something else is on top of it: ' + name(on) + ' (' + box + ').'
}

/** The helpers object, as page source. Every helper is serialised in, so nothing is a free name. */
function helpersSource(): string {
  return `{ deepElementFromPoint: ${deepElementFromPoint.toString()}, isWithin: ${isWithin.toString()} }`
}

/**
 * The exact script the driver injects to get a verified click point for whatever `finderJs`
 * resolves to. `finderJs` is a JS expression evaluating to an element or null.
 */
export function verifiedPointScript(finderJs: string): string {
  return `(() => {
    const helpers = ${helpersSource()};
    const el = (${finderJs});
    if (!el) return null;
    return (${verifiedClickPoint.toString()})(document, el, window.innerWidth, window.innerHeight, helpers);
  })()`
}

/** The exact script the driver injects to explain why a click target was refused. */
export function describeTargetScript(finderJs: string): string {
  return `(() => {
    const helpers = ${helpersSource()};
    const el = (${finderJs});
    return (${describeClickTarget.toString()})(document, el, window.innerWidth, window.innerHeight, helpers);
  })()`
}
