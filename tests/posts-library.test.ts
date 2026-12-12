import { describe, expect, it } from 'vitest'
import { examplePosts, parsePasted, postKey, postUrl } from '../src/shared/posts.js'
import type { SavedPost } from '../src/shared/types.js'

describe('post links', () => {
  it('reads both link shapes LinkedIn hands out into one canonical form', () => {
    expect(postUrl('https://www.linkedin.com/feed/update/urn:li:activity:7381234567890123456/?utm=x')).toBe('https://www.linkedin.com/feed/update/urn:li:activity:7381234567890123456/')
    expect(postUrl('https://www.linkedin.com/posts/jane-doe_salesforce-delivery-activity-7381234567890123456-AbCd?utm_source=share')).toBe('https://www.linkedin.com/feed/update/urn:li:activity:7381234567890123456/')
    expect(postUrl('https://www.linkedin.com/in/jane-doe/')).toBe('')
    expect(postUrl('https://example.com/post/1')).toBe('')
  })
  it('keys a post by its URN, and a pasted one by its text', () => {
    expect(postKey({ url: 'https://www.linkedin.com/feed/update/urn:li:activity:42/', text: 'x' })).toBe('urn:li:activity:42')
    expect(postKey({ text: 'Same  words here' })).toBe(postKey({ text: 'same words here' }))
  })
})

describe('what was pasted into Add posts', () => {
  it('separates links from snippets, and reads author and counts out of a copied post', () => {
    const got = parsePasted(`https://www.linkedin.com/posts/jane_x-activity-7381234567890123456-AbCd
Jane Doe
• 2nd
Head of Delivery at Acme
3d •
Most partners lose margin on delivery. Here are the three things we changed.
…more
1,234 reactions
56 comments
Like
Comment
Repost
---
A second post someone pasted, with no author line and no counts at all on it.`)
    expect(got.links).toEqual(['https://www.linkedin.com/feed/update/urn:li:activity:7381234567890123456/'])
    expect(got.snippets).toHaveLength(2)
    expect(got.snippets[0]).toMatchObject({ authorName: 'Jane Doe', authorHeadline: 'Head of Delivery at Acme', likes: 1234, comments: 56, reposts: null })
    expect(got.snippets[0]!.text).toBe('Most partners lose margin on delivery. Here are the three things we changed.')
    expect(got.snippets[1]).toMatchObject({ authorName: '', likes: null, comments: null })
  })
  it('keeps the same link once, and ignores bits too short to be a post', () => {
    const got = parsePasted('https://www.linkedin.com/feed/update/urn:li:activity:1234567890123/ https://www.linkedin.com/feed/update/urn:li:activity:1234567890123/\n\n\nok')
    expect(got.links).toHaveLength(1)
    expect(got.snippets).toEqual([])
  })
})

describe('examples for the writer', () => {
  it('ranks by engagement, comments weighing more than likes', () => {
    const p = (id: string, likes: number | null, comments: number | null): SavedPost => ({ id, url: '', authorName: '', authorUrl: '', authorHeadline: '', text: id, likes, comments, reposts: null, visibleComments: [], age: '', source: 'pasted', why: '', research: '', savedAt: 0 })
    expect(examplePosts([p('a', 100, 0), p('b', 10, 40), p('c', null, null)], 2).map((x) => x.id)).toEqual(['b', 'a'])
  })
})
