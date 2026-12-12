// Choosing which command-line assistant drafts the messages.
//
// The point of the backend split is that NOTHING else changes: the same prompts, the same
// validators, the same limits. So what is worth testing here is the seam — that each backend
// identifies itself correctly, that Codex's output is reduced to the JSON our prompts ask for, and
// that a CLI which doesn't report tokens says so rather than reporting zero as if it were measured.

import { describe, expect, it } from 'vitest'
import { ClaudeBackend, CodexBackend, makeBackend, stripCodexChrome } from '../src/main/claude/backends.js'
import { AI_PROVIDER_LABELS } from '../src/shared/types.js'

describe('backend selection', () => {
  it('maps each provider to its own CLI', () => {
    expect(makeBackend('claude')).toBeInstanceOf(ClaudeBackend)
    expect(makeBackend('codex')).toBeInstanceOf(CodexBackend)
    expect(makeBackend('claude').command).toBe('claude')
    expect(makeBackend('codex').command).toBe('codex')
  })

  it('reports token usage for Claude and NOT for Codex', () => {
    // Codex's non-interactive mode prints the answer and nothing about tokens. Claiming zero would
    // be a measurement we never made.
    expect(makeBackend('claude').reportsUsage).toBe(true)
    expect(makeBackend('codex').reportsUsage).toBe(false)
  })

  it('names each CLI the same way in the backend and in the shared label map', () => {
    expect(makeBackend('claude').label).toBe(AI_PROVIDER_LABELS.claude)
    expect(makeBackend('codex').label).toBe(AI_PROVIDER_LABELS.codex)
  })

  it('tells the user how to fix each CLI in that CLI\'s own terms', () => {
    expect(makeBackend('claude').notFoundHint()).toMatch(/CLAUDE_CLI_PATH/)
    expect(makeBackend('codex').notFoundHint()).toMatch(/codex login/)
    expect(makeBackend('codex').notFoundHint()).toMatch(/@openai\/codex/)
    expect(makeBackend('codex').authHint('401')).toMatch(/codex login/)
  })
})

describe('stripCodexChrome', () => {
  it('takes the JSON object out of surrounding progress output', () => {
    const stdout = [
      'Reading prompt from stdin...',
      'thinking',
      '{"message": "Hi Mark", "confidence": 0.9, "concern": ""}',
      'tokens used: whatever'
    ].join('\n')
    expect(JSON.parse(stripCodexChrome(stdout))).toEqual({ message: 'Hi Mark', confidence: 0.9, concern: '' })
  })

  it('unwraps a fenced block', () => {
    const stdout = 'Here you go:\n```json\n{"message": "Hi Mark"}\n```\n'
    expect(JSON.parse(stripCodexChrome(stdout))).toEqual({ message: 'Hi Mark' })
  })

  it('keeps a plain answer that has no JSON in it (the CLI health check)', () => {
    expect(stripCodexChrome('  ok  ')).toBe('ok')
  })

  it('returns empty for empty output rather than inventing something', () => {
    expect(stripCodexChrome('')).toBe('')
    expect(stripCodexChrome('   \n ')).toBe('')
  })
})
