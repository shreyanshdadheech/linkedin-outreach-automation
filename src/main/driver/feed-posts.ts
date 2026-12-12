// Reading LinkedIn post cards — in the home feed or on a post's own page — into structured posts:
// author, their profile link, the post text, reaction / comment / repost counts, and the comments
// LinkedIn shows under it.
//
// Self-contained and serialised into the page with `toString()`, like `people-search.ts`, so the
// identical source is tested against jsdom (tests/feed-posts.test.ts). Nothing outside the function
// body may be referenced: in the page no module-level name exists.
//
// Cards are found from structure first — every feed post carries an activity URN on its container
// (`data-urn` / `data-id`) — and class names only help pick the parts out of a card when present.
// A count LinkedIn doesn't show reads as null, never 0: "no number" and "nobody liked it" differ.
//
// NOT YET VERIFIED against the live feed. If a page reads nothing, the caller logs a description.

export interface PostCard {
  /** urn:li:activity:… (or ugcPost/share), '' when the card carries none */
  urn: string
  /** The post's own page, built from the URN. '' when there is no URN */
  url: string
  authorName: string
  /** The author's profile (/in/…) or company page (/company/…), without tracking parameters */
  authorUrl: string
  authorHeadline: string
  text: string
  likes: number | null
  comments: number | null
  reposts: number | null
  visibleComments: Array<{ author: string; text: string }>
  /** LinkedIn's own age label ("3d", "2w"), '' when not found */
  age: string
  /** A sponsored post: never worth saving as an example */
  promoted: boolean
}

export function readPostCards(root: { querySelectorAll(selector: string): ArrayLike<Element> }, maxComments: number): PostCard[] {
  const clean = (s: string | null | undefined): string => (s || '').replace(/\s+/g, ' ').trim()
  // "1,234" → 1234, "1.2K" → 1200, "3M" → 3000000. Null when there is no number.
  const count = (s: string): number | null => {
    const m = s.replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*([KkMm])?/)
    if (!m) return null
    const n = Number(m[1]) * (m[2] ? (/k/i.test(m[2]) ? 1000 : 1000000) : 1)
    return Number.isFinite(n) ? Math.round(n) : null
  }
  const profileLink = (href: string): string => {
    const m = href.match(/linkedin\.com\/(in|company)\/([^/?#]+)/i) || href.match(/^\/(in|company)\/([^/?#]+)/i)
    return m && m[1] && m[2] ? 'https://www.linkedin.com/' + m[1].toLowerCase() + '/' + decodeURIComponent(m[2]) + '/' : ''
  }
  const out: PostCard[] = []
  const seen: Record<string, boolean> = {}

  // A card is the outermost element carrying an activity URN that isn't inside another such card.
  const hosts = Array.from(root.querySelectorAll('[data-urn*="urn:li:activity"], [data-id*="urn:li:activity"], [data-urn*="urn:li:ugcPost"], [data-id*="urn:li:ugcPost"], [data-urn*="urn:li:share"]'))
  const cards = hosts.filter((el) => {
    let p = el.parentElement
    while (p) {
      const v = (p.getAttribute('data-urn') || '') + (p.getAttribute('data-id') || '')
      if (/urn:li:(activity|ugcPost|share)/.test(v)) return false
      p = p.parentElement
    }
    return true
  })

  for (const card of cards) {
    const urn = ((card.getAttribute('data-urn') || card.getAttribute('data-id') || '').match(/urn:li:(?:activity|ugcPost|share):\d+/) || [''])[0]
    if (urn && seen[urn]) continue

    // the comments area is read separately and must not leak into the post's own text or counts
    const allComments = Array.from(card.querySelectorAll('article[class*="comment"], [class*="comments-comment-item"], [class*="comments-comment-entity"]'))
    // nested comment parts count once: keep the outermost of each
    const commentEls = allComments.filter((el) => !allComments.some((o) => o !== el && o.contains(el)))
    const inComments = (el: Element): boolean => commentEls.some((c) => c === el || c.contains(el))

    // author: the first profile or company link outside the comments
    let authorName = ''
    let authorUrl = ''
    for (const a of Array.from(card.querySelectorAll('a[href*="/in/"], a[href*="/company/"]'))) {
      if (inComments(a)) continue
      const url = profileLink(a.getAttribute('href') || '')
      if (!url) continue
      const name = clean((a.querySelector('span[aria-hidden="true"]') || a).textContent)
      if (!name || name.length > 80) continue
      authorName = name.replace(/\s*•.*$/, '').replace(/^View\s+/i, '').replace(/['’]s\s+profile.*$/i, '')
      authorUrl = url
      break
    }
    const pick = (sel: string): Element | null => {
      for (const el of Array.from(card.querySelectorAll(sel))) if (!inComments(el)) return el
      return null
    }
    const authorHeadline = clean((pick('[class*="actor__description"], [class*="actor__subtitle"], [class*="actor-description"]') || { textContent: '' }).textContent)

    // the post's own words: LinkedIn's commentary block, else the longest text block in the card
    let textEl = pick('[class*="update-components-text"], [class*="feed-shared-inline-show-more-text"], [class*="feed-shared-text"], [data-test-id*="commentary"], [class*="commentary"]')
    if (!textEl) {
      let best: Element | null = null
      for (const el of Array.from(card.querySelectorAll('p, span[dir="ltr"], div[dir="ltr"]'))) {
        if (inComments(el)) continue
        if (!best || clean(el.textContent).length > clean(best.textContent).length) best = el
      }
      textEl = best
    }
    const text = clean(textEl ? textEl.textContent : '').replace(/\s*…\s*(see|show) more$/i, '').replace(/\s*(see|show) more$/i, '')
    if (text.length < 20) continue

    // counts: from the social bar, read as labels ("1,234 reactions", "56 comments", "7 reposts")
    let likes: number | null = null
    let comments: number | null = null
    let reposts: number | null = null
    for (const el of Array.from(card.querySelectorAll('button, span, a, li'))) {
      if (inComments(el)) continue
      const label = clean((el.getAttribute('aria-label') || '') + ' ' + (el.children.length === 0 ? el.textContent : ''))
      if (!label || label.length > 80) continue
      if (likes === null && /\breactions?\b|\blikes?\b/i.test(label) && /\d/.test(label) && !/reaction button state/i.test(label)) likes = count(label)
      else if (comments === null && /\bcomments?\b/i.test(label) && /\d/.test(label)) comments = count(label)
      else if (reposts === null && /\breposts?\b/i.test(label) && /\d/.test(label)) reposts = count(label)
    }
    // LinkedIn often shows the reaction total as a bare number beside the faces
    if (likes === null) {
      const bare = pick('[class*="social-counts__reactions-count"], [class*="reactions-count"]')
      if (bare) likes = count(clean(bare.textContent))
    }

    // the comments LinkedIn shows under the post, as many as asked for
    const visibleComments: Array<{ author: string; text: string }> = []
    for (const c of commentEls) {
      if (visibleComments.length >= maxComments) break
      const who = c.querySelector('a[href*="/in/"] span[aria-hidden="true"], [class*="comment-item__name"], [class*="commenter"], a[href*="/in/"]')
      const body = c.querySelector('[class*="main-content"], [class*="comment-item-content-body"], [class*="comment-body"], span[dir="ltr"]')
      const t = clean(body ? body.textContent : '')
      if (t) visibleComments.push({ author: clean(who ? who.textContent : ''), text: t.slice(0, 600) })
    }

    const head = clean(card.textContent).slice(0, 400)
    const ageMatch = head.match(/\b(\d+\s*(?:mo|min|[smhdwy]))\s*•/) || head.match(/\b(\d+\s*(?:mo|min|[hdwy]))\b/)
    const promoted = /\bPromoted\b/.test(head)

    if (urn) seen[urn] = true
    out.push({
      urn,
      url: urn ? 'https://www.linkedin.com/feed/update/' + urn + '/' : '',
      authorName,
      authorUrl,
      authorHeadline: authorHeadline.slice(0, 200),
      text: text.slice(0, 5000),
      likes,
      comments,
      reposts,
      visibleComments,
      age: ageMatch && ageMatch[1] ? ageMatch[1].replace(/\s+/g, '') : '',
      promoted
    })
  }
  return out
}

/** The exact script the driver injects. Built here so tests run the very same text in a page. */
export function postCardsScript(maxComments = 2): string {
  return `(${readPostCards.toString()})(document, ${Math.max(0, Math.min(5, Math.round(maxComments)))})`
}
