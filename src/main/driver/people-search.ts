// Reading one page of LinkedIn people-search results: name, profile link, headline, location.
//
// Self-contained and serialised into the page with `toString()`, like `inbox-list.ts`, so the
// identical source is tested against jsdom. Results are found from structure rather than class
// names alone: every result links to a profile (`/in/<slug>`), so rows are found from those links,
// and class names only help pick the headline and location out of a row when they are present.
//
// NOT YET VERIFIED against the live page. If a page reads nothing, the caller logs a description of
// the page instead of guessing.

export interface SearchResultRow {
  name: string
  url: string
  headline: string
  location: string
}

interface Node0 {
  textContent: string | null
  getAttribute(name: string): string | null
  closest(selector: string): Node0 | null
  querySelector(selector: string): Node0 | null
  querySelectorAll(selector: string): ArrayLike<Node0>
}

export function readPeopleResults(root: { querySelectorAll(selector: string): ArrayLike<Node0> }): SearchResultRow[] {
  // Everything declared inside: this runs in the page, where no module-level name exists.
  const clean = (s: string | null | undefined): string => (s || '').replace(/\s+/g, ' ').trim()
  const rows: SearchResultRow[] = []
  const seen: Record<string, boolean> = {}
  for (const a of Array.from(root.querySelectorAll('main a[href*="/in/"], [role="main"] a[href*="/in/"]'))) {
    const m = (a.getAttribute('href') || '').match(/\/in\/([^/?#]+)/)
    if (!m || !m[1]) continue
    const slug = decodeURIComponent(m[1])
    const url = 'https://www.linkedin.com/in/' + slug + '/'
    if (seen[url]) continue
    const row = a.closest('li') || a
    // The visible name is the aria-hidden span inside the link; the rest is "View X's profile".
    let name = clean((a.querySelector('span[aria-hidden="true"]') || a).textContent)
    name = name.replace(/^View\s+/i, '').replace(/['’]s\s+profile.*$/i, '').replace(/\s*•.*$/, '')
    if (!name || /^linkedin member$/i.test(name) || name.length > 80) continue
    const pick = (sel: string): string => clean((row.querySelector(sel) || { textContent: '' }).textContent)
    const headline = pick('.entity-result__primary-subtitle, [class*="primary-subtitle"]')
    const location = pick('.entity-result__secondary-subtitle, [class*="secondary-subtitle"]')
    seen[url] = true
    rows.push({ name, url, headline, location })
  }
  return rows
}

/** The exact script the driver injects. Built here so tests run the very same text in a page. */
export function peopleResultsScript(): string {
  return `(${readPeopleResults.toString()})(document)`
}

/** The search URL for one page of people results. `network` narrows by degree (F, S, O). */
export function peopleSearchUrl(keywords: string, page: number, network?: Array<'F' | 'S' | 'O'>): string {
  const q = new URLSearchParams({ keywords: keywords.trim(), origin: 'GLOBAL_SEARCH_HEADER' })
  if (network?.length) q.set('network', JSON.stringify(network))
  if (page > 1) q.set('page', String(page))
  return `https://www.linkedin.com/search/results/people/?${q.toString()}`
}
