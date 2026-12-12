// Drafting calls run with none of the user's interactive Claude Code setup.
//
// Every draft, post check and comment is its own short `claude -p` session. Left to defaults, each
// one loaded the user's plugins, global skills, MCP servers and connectors, hooks and the global
// CLAUDE.md. Measured on the user's machine: 15,669 full-price input tokens per draft with plugins
// on, 943 isolated — and plugin instructions ("check your skills before answering") competing with
// the drafting prompt.
//
// The isolation must not quietly change WHO writes the message: excluding user settings would also
// drop the user's model and effort, so those three keys are carried across and nothing else is.

import { describe, expect, it } from 'vitest'
import { isolatedDraftArgs } from '../src/main/claude/backends.js'

const flagValue = (args: string[], flag: string): string | undefined => {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : undefined
}

describe('isolatedDraftArgs', () => {
  it('excludes user-level settings, MCP servers and skills', () => {
    const args = isolatedDraftArgs(null)
    // The user source is what carries user-scope plugins, global hooks and ~/.claude/CLAUDE.md.
    expect(flagValue(args, '--setting-sources')).toBe('project,local')
    expect(args).toContain('--strict-mcp-config')
    expect(args).toContain('--disable-slash-commands')
  })

  it('carries the model, effort and per-model settings so drafts keep the same writer', () => {
    const user = {
      model: 'opus',
      effortLevel: 'xhigh',
      modelSettings: { 'claude-opus-5-5': { effortLevel: 'high' } }
    }
    const carried = JSON.parse(flagValue(isolatedDraftArgs(user), '--settings') ?? '{}')
    expect(carried).toEqual(user)
  })

  it('carries nothing else — not plugins, hooks, marketplaces or permissions', () => {
    const user = {
      model: 'opus',
      enabledPlugins: { 'ponytail@ponytail': true },
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] },
      extraKnownMarketplaces: { ponytail: {} },
      permissions: { allow: ['Bash(*)'] },
      theme: 'dark'
    }
    const carried = JSON.parse(flagValue(isolatedDraftArgs(user), '--settings') ?? '{}')
    expect(Object.keys(carried)).toEqual(['model'])
  })

  it('omits --settings entirely when there is nothing worth carrying', () => {
    expect(isolatedDraftArgs({})).not.toContain('--settings')
    expect(isolatedDraftArgs({ model: '   ', effortLevel: '' })).not.toContain('--settings')
    expect(isolatedDraftArgs('not an object')).not.toContain('--settings')
  })

  it('still isolates when the user settings file is missing or unreadable', () => {
    // readUserSettings returns null on any failure; isolation must not depend on the file existing.
    expect(flagValue(isolatedDraftArgs(null), '--setting-sources')).toBe('project,local')
  })
})
