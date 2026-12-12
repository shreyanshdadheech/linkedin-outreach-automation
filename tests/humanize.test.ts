// The humanize layer is statistical, so we test its distributions, not exact values.
// The load-bearing property is that action delays are bursty and heavy-tailed — a flat
// uniform distribution is itself a detection signal, so we assert the shape isn't flat.

import { describe, expect, it } from 'vitest'
import { bezierPath, gaussian, nextActionDelayMs, planScroll, planTyping } from '../src/main/humanize.js'

describe('gaussian', () => {
  it('stays within the requested range', () => {
    for (let i = 0; i < 1000; i++) {
      const v = gaussian(10, 20)
      expect(v).toBeGreaterThanOrEqual(10)
      expect(v).toBeLessThanOrEqual(20)
    }
  })

  it('clusters around the mean rather than spreading uniformly', () => {
    const samples = Array.from({ length: 5000 }, () => gaussian(0, 100))
    const nearMean = samples.filter((v) => v > 40 && v < 60).length
    const nearEdges = samples.filter((v) => v < 10 || v > 90).length
    // A gaussian puts far more mass in the middle fifth than in the two outer tenths.
    expect(nearMean).toBeGreaterThan(nearEdges)
  })
})

describe('nextActionDelayMs', () => {
  it('produces a heavy tail — some delays are much longer than the base range', () => {
    const samples = Array.from({ length: 3000 }, () => nextActionDelayMs('action'))
    // The base range tops out at 150s; the long-pause branch reaches up to 900s. A
    // meaningful fraction should exceed the base ceiling, proving the tail exists.
    const longOnes = samples.filter((v) => v > 200_000).length
    expect(longOnes).toBeGreaterThan(50) // ~17% long-pause chance over 3000 samples
  })

  it('makes invites wait longer on average than ordinary actions', () => {
    const avg = (kind: 'action' | 'invite') =>
      Array.from({ length: 2000 }, () => nextActionDelayMs(kind)).reduce((a, b) => a + b, 0) / 2000
    expect(avg('invite')).toBeGreaterThan(avg('action'))
  })
})

describe('bezierPath', () => {
  it('starts at the origin and ends at the target', () => {
    const path = bezierPath({ x: 0, y: 0 }, { x: 300, y: 200 }, 20)
    expect(path[0]).toEqual({ x: 0, y: 0 })
    const last = path[path.length - 1]!
    expect(Math.round(last.x)).toBe(300)
    expect(Math.round(last.y)).toBe(200)
  })

  it('curves off the straight line rather than travelling directly', () => {
    const from = { x: 0, y: 0 }
    const to = { x: 400, y: 0 }
    const path = bezierPath(from, to, 30)
    // A straight horizontal move would keep y at 0. The sway should push it off-axis.
    const maxDeviation = Math.max(...path.map((p) => Math.abs(p.y)))
    expect(maxDeviation).toBeGreaterThan(1)
  })
})

describe('planTyping', () => {
  it('produces a keystroke for every character, plus corrections', () => {
    const plan = planTyping('hello world', 0) // no typos
    const chars = plan.filter((k) => k.char !== '\b')
    expect(chars.map((k) => k.char).join('')).toBe('hello world')
  })

  it('inserts backspace corrections when typos are enabled', () => {
    // Force a high typo rate so at least one correction appears.
    const plan = planTyping('aaaaaaaaaaaaaaaaaaaa', 1)
    expect(plan.some((k) => k.char === '\b')).toBe(true)
  })

  it('pauses longer after punctuation than after letters', () => {
    // Statistical: average the post-punctuation delays vs letter delays over many runs.
    let punctSum = 0
    let punctN = 0
    let letterSum = 0
    let letterN = 0
    for (let i = 0; i < 200; i++) {
      for (const k of planTyping('a. b', 0)) {
        if (k.char === '.') {
          punctSum += k.delayMs
          punctN++
        } else if (k.char === 'a' || k.char === 'b') {
          letterSum += k.delayMs
          letterN++
        }
      }
    }
    expect(punctSum / punctN).toBeGreaterThan(letterSum / letterN)
  })
})

describe('planScroll', () => {
  it('covers at least the requested distance every time', () => {
    for (let i = 0; i < 200; i++) {
      const steps = planScroll(1500)
      const down = steps.filter((s) => s.deltaY > 0).reduce((a, s) => a + s.deltaY, 0)
      expect(down).toBeGreaterThanOrEqual(1500)
    }
  })

  it('produces read pauses and scroll-backs across runs (not a pure forward crawl)', () => {
    // Each pause (22%) and scroll-back (18%) is probabilistic per step, so assert over
    // many runs rather than requiring one in a single short scroll.
    let sawNonForward = 0
    for (let i = 0; i < 200; i++) {
      if (planScroll(1500).some((s) => s.deltaY <= 0)) sawNonForward++
    }
    // The vast majority of runs include a pause or scroll-back. A pure-forward crawl
    // would score 0, so a comfortably-above-half threshold proves the behavior without
    // being flaky on the random tail.
    expect(sawNonForward).toBeGreaterThan(150)
  })
})
