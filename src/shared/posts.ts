// The Posts library's pure helpers: keys, links, pasted snippets, and which saved posts make the
// best examples for the writer. No I/O — shared by the main process and tested directly.

import type { SavedPost } from './types.js'

/** A short stable hash (djb2), for keying a post that has no URN. */
function hash(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

/** The dedupe key: the activity URN when there is one, otherwise the text itself. */
export function postKey(p: { url?: string; text: string }): string {
  const urn = (p.url ?? '').match(/urn:li:(?:activity|ugcPost|share):\d+/)?.[0]
  if (urn) return urn
  return 'text:' + hash(p.text.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 400))
}

/**
 * A LinkedIn post link in its one canonical form, or '' when it isn't one. Both shapes LinkedIn
 * hands out work: /feed/update/urn:li:activity:N and /posts/<slug>-activity-N-xxxx.
 */
export function postUrl(link: string): string {
  const s = link.trim()
  if (!/linkedin\.com\//i.test(s)) return ''
  const act = s.match(/[-_]activity[-_:](\d{10,})/i)
  const urn = s.match(/urn:li:(?:activity|ugcPost|share):\d+/)?.[0] ?? (act ? `urn:li:activity:${act[1]}` : '')
  return urn ? `https://www.linkedin.com/feed/update/${urn}/` : ''
}

/** LinkedIn's interface words that come along when a post is copied, never part of the post. */
const NOISE = /^(like|comment|repost|send|share|follow|following|connect|reply|see more|…\s*more|more|\.\.\.more|see translation|view profile|\d+(st|nd|rd|th)\+?|•.*|edited|promoted|\d+\s*(m|h|d|w|mo|y)\s*•?.*)$/i

const countIn = (line: string, word: RegExp): number | null => {
  if (!word.test(line)) return null
  const m = line.replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*([KkMm])?/)
  if (!m) return null
  return Math.round(Number(m[1]) * (m[2] ? (/k/i.test(m[2]) ? 1000 : 1_000_000) : 1))
}

export interface PastedItems {
  links: string[]
  snippets: Array<Pick<SavedPost, 'authorName' | 'authorUrl' | 'authorHeadline' | 'text' | 'likes' | 'comments' | 'reposts'>>
}

/**
 * What was pasted into Add posts: post links (to be opened and read), and snippets of copied post
 * text, split on a line of "---" or a blank gap of two lines. In a snippet a short first line is
 * taken as the author, "1,234 reactions" / "56 comments" lines as counts, and LinkedIn's button
 * words are dropped. Anything not found stays blank.
 */
export function parsePasted(input: string): PastedItems {
  const links: string[] = []
  let rest = input.replace(/https?:\/\/[^\s<>"']+/g, (u) => {
    const p = postUrl(u)
    if (p) { if (!links.includes(p)) links.push(p); return '' }
    return u
  })
  rest = rest.replace(/\r/g, '')
  const blocks = rest.split(/\n\s*-{3,}\s*\n|\n\s*\n\s*\n/).map((b) => b.trim()).filter(Boolean)
  const snippets: PastedItems['snippets'] = []
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean)
    let likes: number | null = null
    let comments: number | null = null
    let reposts: number | null = null
    let authorUrl = ''
    const body: string[] = []
    for (const line of lines) {
      const prof = line.match(/https?:\/\/(?:www\.)?linkedin\.com\/(in|company)\/([^/?#\s]+)/i)
      if (prof) { authorUrl = `https://www.linkedin.com/${prof[1]!.toLowerCase()}/${prof[2]}/`; continue }
      const l = countIn(line, /\breactions?\b|\blikes?\b/i)
      const c = countIn(line, /\bcomments?\b/i)
      const r = countIn(line, /\breposts?\b/i)
      if ((l !== null || c !== null || r !== null) && line.length < 60) {
        likes = l ?? likes; comments = c ?? comments; reposts = r ?? reposts
        continue
      }
      if (NOISE.test(line)) continue
      body.push(line)
    }
    // a short first line followed by the post is the author's name
    let authorName = ''
    if (body.length > 1 && body[0]!.length <= 60 && !/[.!?:]$/.test(body[0]!) && body[0]!.split(' ').length <= 6) authorName = body.shift()!
    // and a short job-title line right after it ("Head of Delivery at Acme | Speaker") is their headline
    let authorHeadline = ''
    if (authorName && body.length > 1 && body[0]!.length <= 120 && /\bat\b|\||@|·/.test(body[0]!) && !/[.!?]$/.test(body[0]!)) authorHeadline = body.shift()!
    const text = body.join('\n').trim()
    if (text.length < 20) continue
    snippets.push({ authorName, authorUrl, authorHeadline, text, likes, comments, reposts })
  }
  return { links, snippets }
}

/** How much a post was engaged with, for ranking examples. Comments weigh more than likes. */
export const engagement = (p: Pick<SavedPost, 'likes' | 'comments' | 'reposts'>): number =>
  (p.likes ?? 0) + 3 * (p.comments ?? 0) + 2 * (p.reposts ?? 0)

/** The saved posts to show the writer as examples: most engaged first, trimmed to fit a prompt. */
export function examplePosts(posts: SavedPost[], n = 8): SavedPost[] {
  return [...posts].sort((a, b) => engagement(b) - engagement(a) || b.savedAt - a.savedAt).slice(0, n)
}
