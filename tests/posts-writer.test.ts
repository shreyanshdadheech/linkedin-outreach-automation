// The Posts library store and the two AI steps (writing a post, picking feed posts that fit),
// behind a scripted fake CLI.

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fake = vi.hoisted(() => ({ prompts: [] as string[], replies: [] as Array<string | Error> }))

vi.mock('../src/main/claude/backends.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/claude/backends.js')>()
  return {
    ...actual,
    makeBackend: () => ({
      id: 'claude', label: 'Claude Code', command: 'claude', reportsUsage: true, bin: 'claude',
      version: async () => '1.0.0',
      generate: async ({ prompt }: { prompt: string }) => {
        fake.prompts.push(prompt)
        const next = fake.replies.shift()
        if (next === undefined) throw new Error('auth error: the test ran out of scripted replies')
        if (next instanceof Error) throw next
        return { text: next, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 } }
      },
      account: () => null, notFoundHint: () => '', authHint: (m: string) => m
    })
  }
})

import { AiCli } from '../src/main/claude/cli.js'
import { Store } from '../src/main/store.js'
import type { SavedPost } from '../src/shared/types.js'

const post = (o: Partial<SavedPost>): Omit<SavedPost, 'id' | 'savedAt'> => ({
  url: '', authorName: 'A', authorUrl: '', authorHeadline: '', text: 'A post long enough to save.', likes: null, comments: null, reposts: null,
  visibleComments: [], age: '', source: 'pasted', why: '', research: '', ...o
})

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'posts-')); fake.prompts = []; fake.replies = [] })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('the posts library', () => {
  it('saves a post once, whether it comes back by link or by the same text', () => {
    const store = new Store(dir)
    const link = 'https://www.linkedin.com/feed/update/urn:li:activity:1234567890123/'
    expect(store.addSavedPosts([post({ url: link, text: 'First read.' }), post({ text: 'Pasted words here.' })])).toHaveLength(2)
    expect(store.addSavedPosts([post({ url: link, text: 'Read again, slightly different.' }), post({ text: '  pasted WORDS here. ' })])).toHaveLength(0)
    store.removeSavedPost('urn:li:activity:1234567890123')
    expect(store.listSavedPosts().map((p) => p.text)).toEqual(['Pasted words here.'])
    store.flushNow()
    expect(new Store(dir).listSavedPosts()).toHaveLength(1) // survives a restart
  })

  it('keeps the last 20 written posts, newest first', () => {
    const store = new Store(dir)
    for (let i = 0; i < 25; i++) store.addWrittenPost({ instructions: `#${i}`, text: 'x', usedAboutMe: false, usedSaved: false })
    expect(store.writtenPosts()).toHaveLength(20)
    expect(store.writtenPosts()[0]!.instructions).toBe('#24')
  })
})

describe('writing a post', () => {
  it('passes the instructions, what it knows about me and the examples, and strips dashes', async () => {
    fake.replies.push(JSON.stringify({ message: 'Margins leak in delivery — here is where.\n\nThree fixes.' }))
    const text = await new AiCli().writePost({
      instructions: 'Why partners lose margin on delivery',
      aboutMe: 'OUR COMPANY: we deliver Marketing Cloud for partners',
      examples: [{ ...post({ authorName: 'Jane Doe', text: 'An example that did well.', likes: 900 }), id: 'x', savedAt: 1 }],
      sender: { name: 'Sam', company: 'Genetrix' }
    })
    expect(text).not.toMatch(/[—–]/)
    expect(text).toContain('Three fixes.')
    const p = fake.prompts[0]!
    expect(p).toContain('Why partners lose margin on delivery')
    expect(p).toContain('we deliver Marketing Cloud for partners')
    expect(p).toContain('Jane Doe, 900 reactions')
    expect(p).toContain('Company: Genetrix')
  })

  it('a redraft carries the previous text and the change asked for', async () => {
    fake.replies.push(JSON.stringify({ message: 'Shorter.' }))
    await new AiCli().writePost({ instructions: 'x', previous: 'The long one.', revisionNote: 'make it shorter' })
    expect(fake.prompts[0]).toContain('The long one.')
    expect(fake.prompts[0]).toContain('make it shorter')
  })
})

describe('picking feed posts that fit', () => {
  it('maps each batch back to the right post, drops bad indexes, and survives a failed batch', async () => {
    const posts = Array.from({ length: 30 }, (_, i) => ({ authorName: `P${i}`, authorHeadline: '', text: `post ${i}`, likes: i, comments: 0 }))
    fake.replies.push(JSON.stringify({ matches: [{ index: 2, why: 'about delivery' }, { index: 99, why: 'out of range' }] }))
    fake.replies.push(JSON.stringify({ matches: [{ index: 3, why: 'about margins' }] }))
    expect(await new AiCli().matchPosts('delivery', posts)).toEqual([{ index: 2, why: 'about delivery' }, { index: 28, why: 'about margins' }])

    fake.replies.push(new Error('auth error: failed'), JSON.stringify({ matches: [{ index: 0, why: 'fits' }] }))
    expect(await new AiCli().matchPosts('delivery', posts)).toEqual([{ index: 25, why: 'fits' }])
  })
})
