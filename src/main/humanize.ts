// The behavior layer. God rule 4: "LinkedIn should think that you are a human."
//
// The single most important idea here: a *uniformly random* delay is itself a
// detection signal. Real humans are bursty — they fire off three actions quickly, then
// stop for eleven minutes. Everything below is shaped to look like that, not like a
// well-behaved random number generator.
//
// This module is pure timing/geometry maths with no Electron dependency, so it can be
// tested statistically.

import { PACING } from './limits.js'

export interface Point {
  x: number
  y: number
}

/**
 * Box-Muller. A normal distribution clamped to a range, so values cluster around the
 * middle and rarely sit at the extremes — unlike Math.random(), which is flat.
 */
export function gaussian(min: number, max: number): number {
  const mean = (min + max) / 2
  const stdDev = (max - min) / 6 // ~99.7% of the mass lands inside [min, max]
  let u = 0
  let v = 0
  while (u === 0) u = Math.random()
  while (v === 0) v = Math.random()
  const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
  return Math.min(max, Math.max(min, mean + z * stdDev))
}

/**
 * The delay between two real actions. Mostly a clustered gaussian, but with a real
 * chance of a long "walked away from the desk" pause. That bimodality is the point:
 * it produces the heavy tail that a flat random range never will.
 */
export function nextActionDelayMs(
  kind: 'action' | 'invite' | 'message' | 'like' | 'comment' = 'action'
): number {
  let ms: number
  // Engagement is quick, low-risk browsing behaviour: a person reacts to a post in seconds.
  // Padding it out to invite-length gaps (or letting it draw the long "stepped away" pause)
  // would read as LESS human, not more, so those skip the long-pause roll entirely.
  if (kind === 'like' || kind === 'comment') {
    const range = kind === 'like' ? PACING.likeDelayMs : PACING.commentDelayMs
    return Math.round(Math.min(gaussian(range.min, range.max), PACING.maxStepMs))
  }
  if (Math.random() < PACING.longPauseChance) {
    ms = gaussian(PACING.longPauseMs.min, PACING.longPauseMs.max)
  } else {
    const range =
      kind === 'invite'
        ? PACING.inviteDelayMs
        : kind === 'message'
          ? PACING.messageDelayMs
          : PACING.actionDelayMs
    ms = gaussian(range.min, range.max)
  }
  // Hard ceiling: no single wait ever exceeds the cap (5 min), so a step never stalls the run.
  return Math.round(Math.min(ms, PACING.maxStepMs))
}

/** Cubic Bezier. A straight line from A to B is the most robot-looking thing possible. */
export function bezierPath(from: Point, to: Point, steps = 25): Point[] {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const dist = Math.hypot(dx, dy) || 1

  // Control points pushed off the straight line, perpendicular to it, by an amount
  // that scales with distance — a long drag curves more than a short nudge.
  const sway = Math.min(120, dist * 0.28)
  const perpX = -dy / dist
  const perpY = dx / dist
  const s1 = (Math.random() - 0.5) * 2 * sway
  const s2 = (Math.random() - 0.5) * 2 * sway

  const c1: Point = { x: from.x + dx * 0.3 + perpX * s1, y: from.y + dy * 0.3 + perpY * s1 }
  const c2: Point = { x: from.x + dx * 0.7 + perpX * s2, y: from.y + dy * 0.7 + perpY * s2 }

  const points: Point[] = []
  for (let i = 0; i <= steps; i++) {
    // Ease in/out: the cursor accelerates away and decelerates into the target,
    // rather than travelling at a constant robotic speed.
    const t = easeInOutQuad(i / steps)
    const u = 1 - t
    points.push({
      x: u ** 3 * from.x + 3 * u ** 2 * t * c1.x + 3 * u * t ** 2 * c2.x + t ** 3 * to.x,
      y: u ** 3 * from.y + 3 * u ** 2 * t * c1.y + 3 * u * t ** 2 * c2.y + t ** 3 * to.y
    })
  }
  return points
}

function easeInOutQuad(t: number): number {
  return t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2
}

export interface Keystroke {
  char: string
  delayMs: number
  /** A deliberate typo that the next keystroke will backspace over. */
  isTypo: boolean
  /**
   * How this keystroke has to be delivered.
   *
   *  - 'char'      — an ordinary character.
   *  - 'backspace' — the correction after a typo.
   *  - 'newline'   — a line break, which MUST be sent as Shift+Enter.
   *
   * The distinction is not cosmetic. A bare Enter in LinkedIn's message composer SENDS the
   * message; it does not insert a line break. Typing a template's newline as a plain Enter
   * therefore fired the message off mid-sentence, cleared the box, and left the rest of the text
   * being typed into an empty composer — which is why formatted templates arrived with no line
   * breaks, went out in fragments, and were then reported as sent. Shift+Enter is the newline.
   */
  kind: 'char' | 'backspace' | 'newline'
}

const NEIGHBOURS: Record<string, string> = {
  a: 's', s: 'd', d: 'f', e: 'r', r: 't', t: 'y', o: 'i', i: 'o', n: 'm', m: 'n', l: 'k', c: 'v'
}

/**
 * Turns text into a keystroke plan. Humans type in bursts, pause longer after
 * punctuation and spaces, and occasionally fat-finger a key and correct it.
 */
export function planTyping(text: string, typoRate = 0.02): Keystroke[] {
  const out: Keystroke[] = []
  // Normalise Windows line endings first, so a pasted template does not produce a stray carriage
  // return that would be typed as a second, separate Enter.
  for (const char of text.replace(/\r\n?/g, '\n')) {
    if (char === '\n') {
      // A line break is a deliberate act, and a real person pauses at the end of a line — but it
      // never attracts a typo, because there is no neighbouring key to mistype it as.
      out.push({ char: '\n', delayMs: Math.round(gaussian(220, 560)), isTypo: false, kind: 'newline' })
      continue
    }
    if (typoRate > 0 && Math.random() < typoRate) {
      const wrong = NEIGHBOURS[char.toLowerCase()]
      if (wrong) {
        out.push({ char: wrong, delayMs: Math.round(gaussian(60, 160)), isTypo: true, kind: 'char' })
        // The pause before noticing the mistake, then the backspace.
        out.push({ char: '\b', delayMs: Math.round(gaussian(180, 420)), isTypo: false, kind: 'backspace' })
      }
    }
    let delay = gaussian(55, 165)
    if (char === ' ') delay = gaussian(80, 220)
    if ('.,!?'.includes(char)) delay = gaussian(180, 480) // a beat of thought
    out.push({ char, delayMs: Math.round(delay), isTypo: false, kind: 'char' })
  }
  return out
}

export interface ScrollStep {
  deltaY: number
  delayMs: number
}

/**
 * A read-through scroll: several downward flicks with pauses to "read", and — because
 * people genuinely do this — an occasional scroll back up to re-read something.
 */
export function planScroll(distance = 1400): ScrollStep[] {
  const steps: ScrollStep[] = []
  let travelled = 0
  while (travelled < distance) {
    const delta = Math.round(gaussian(90, 320))
    steps.push({ deltaY: delta, delayMs: Math.round(gaussian(180, 700)) })
    travelled += delta

    if (Math.random() < 0.18) {
      // Scrolled past something; come back to it.
      steps.push({ deltaY: -Math.round(gaussian(60, 180)), delayMs: Math.round(gaussian(400, 1100)) })
    }
    if (Math.random() < 0.22) {
      // Stopped to actually read.
      steps.push({ deltaY: 0, delayMs: Math.round(gaussian(900, 2600)) })
    }
  }
  return steps
}

/** How long to sit on a profile looking at it before doing anything. */
export function dwellMs(): number {
  return Math.round(gaussian(2500, 9000))
}

export function shouldDoNoiseAction(): boolean {
  return Math.random() < PACING.noiseActionChance
}

/** The aimless things a human does between purposeful ones (God rule 4). */
export type NoiseAction = 'feed-scroll' | 'notifications' | 'my-network' | 'own-profile'

export function pickNoiseAction(): NoiseAction {
  const actions: NoiseAction[] = ['feed-scroll', 'notifications', 'my-network', 'own-profile']
  // Weighted toward the feed, which is what people actually open LinkedIn to do.
  const weights = [0.55, 0.2, 0.15, 0.1]
  let r = Math.random()
  for (let i = 0; i < actions.length; i++) {
    r -= weights[i] ?? 0
    if (r <= 0) return actions[i] ?? 'feed-scroll'
  }
  return 'feed-scroll'
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'))
    const t = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t)
        reject(new Error('aborted'))
      },
      { once: true }
    )
  })
}
