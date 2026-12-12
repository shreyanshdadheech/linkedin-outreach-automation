// The post-card reader, run exactly as injected: its source is evaluated in a jsdom page (a separate
// realm), so a reference to anything outside the function fails here as it would on LinkedIn.

import { describe, expect, it } from 'vitest'
import { JSDOM } from 'jsdom'
import { postCardsScript, type PostCard } from '../src/main/driver/feed-posts.js'

function read(body: string, maxComments = 2): PostCard[] {
  const dom = new JSDOM(`<!doctype html><html><body><main>${body}</main></body></html>`, { runScripts: 'outside-only' })
  return (dom.window as unknown as { eval: (s: string) => PostCard[] }).eval(postCardsScript(maxComments))
}

// shaped like LinkedIn's feed markup (class names as LinkedIn renders them today)
const card = (o: { urn: string; name: string; slug: string; headline?: string; text: string; reactions?: string; comments?: string; reposts?: string; promoted?: boolean; replies?: Array<[string, string]> }) => `
  <div class="feed-shared-update-v2" data-urn="${o.urn}">
    <div class="update-components-actor">
      <a class="update-components-actor__meta-link" href="https://www.linkedin.com/in/${o.slug}?miniProfileUrn=x">
        <span class="update-components-actor__name"><span aria-hidden="true">${o.name}</span><span class="visually-hidden">View ${o.name}’s profile</span></span>
      </a>
      <span class="update-components-actor__description">${o.headline ?? ''}</span>
      <span class="update-components-actor__sub-description">3d • ${o.promoted ? 'Promoted' : 'Edited'}</span>
    </div>
    <div class="feed-shared-inline-show-more-text"><span class="update-components-text"><span dir="ltr">${o.text}</span></span>…see more</div>
    <div class="social-details-social-counts">
      ${o.reactions ? `<span class="social-details-social-counts__reactions-count">${o.reactions}</span>` : ''}
      ${o.comments ? `<button aria-label="${o.comments} comments on ${o.name}’s post"><span>${o.comments} comments</span></button>` : ''}
      ${o.reposts ? `<button aria-label="${o.reposts} reposts of ${o.name}’s post"><span>${o.reposts} reposts</span></button>` : ''}
    </div>
    <button aria-label="Reaction button state: no reaction">Like</button>
    <div class="comments-comments-list">
      ${(o.replies ?? []).map(([who, what]) => `
        <article class="comments-comment-entity">
          <a href="/in/${who.toLowerCase().replace(/ /g, '-')}"><span aria-hidden="true">${who}</span></a>
          <span class="comments-comment-item__main-content"><span dir="ltr">${what}</span></span>
          <button aria-label="Reply to ${who}’s comment">Reply</button>
          <span>12 reactions</span>
        </article>`).join('')}
    </div>
  </div>`

describe('reading post cards', () => {
  it('reads author, link, text, counts and the visible comments', () => {
    const [p] = read(card({
      urn: 'urn:li:activity:7381234567890123456', name: 'Jane Doe', slug: 'jane-doe', headline: 'Head of Delivery at Acme',
      text: 'Why most Salesforce partners lose margin on delivery, and the three things we changed to fix it.',
      reactions: '1,234', comments: '56', reposts: '7',
      replies: [['Sam Reed', 'The second point is the one nobody talks about.'], ['Ana Lim', 'We saw the same thing last year.'], ['Third Person', 'Not shown when two are asked for.']],
    }))
    expect(p).toMatchObject({
      urn: 'urn:li:activity:7381234567890123456',
      url: 'https://www.linkedin.com/feed/update/urn:li:activity:7381234567890123456/',
      authorName: 'Jane Doe', authorUrl: 'https://www.linkedin.com/in/jane-doe/', authorHeadline: 'Head of Delivery at Acme',
      text: 'Why most Salesforce partners lose margin on delivery, and the three things we changed to fix it.',
      likes: 1234, comments: 56, reposts: 7, age: '3d', promoted: false,
    })
    expect(p!.visibleComments).toEqual([
      { author: 'Sam Reed', text: 'The second point is the one nobody talks about.' },
      { author: 'Ana Lim', text: 'We saw the same thing last year.' },
    ])
  })

  it('reads "1.2K" style counts, and leaves a count LinkedIn does not show as unknown, not zero', () => {
    const cards = read(
      card({ urn: 'urn:li:activity:1', name: 'A Person', slug: 'a-person', text: 'A post long enough to be worth reading as a post.', reactions: '1.2K', comments: '3' }) +
      card({ urn: 'urn:li:activity:2', name: 'B Person', slug: 'b-person', text: 'Another post with no social counts on it at all yet.' })
    )
    expect(cards.map((c) => [c.likes, c.comments, c.reposts])).toEqual([[1200, 3, null], [null, null, null]])
  })

  it('marks sponsored posts, and reads a card once even when posts are nested', () => {
    const cards = read(
      card({ urn: 'urn:li:activity:3', name: 'Brand Inc', slug: 'brand', text: 'Buy our thing, it is a sponsored post in your feed.', promoted: true }) +
      `<div data-urn="urn:li:activity:4">${card({ urn: 'urn:li:activity:5', name: 'Inner Person', slug: 'inner', text: 'The reshared post inside an outer card, read as one card.' })}</div>`
    )
    expect(cards.map((c) => [c.urn, c.promoted])).toEqual([['urn:li:activity:3', true], ['urn:li:activity:4', false]])
  })

  it('a comment author is never mistaken for the post author', () => {
    const [p] = read(card({ urn: 'urn:li:activity:6', name: 'Real Author', slug: 'real-author', text: 'The post text that the real author wrote here.', replies: [['Commenter One', 'A comment.']] }))
    expect([p!.authorName, p!.authorUrl]).toEqual(['Real Author', 'https://www.linkedin.com/in/real-author/'])
    expect(p!.likes).toBeNull() // "12 reactions" on a comment is the comment's, not the post's
  })
})
