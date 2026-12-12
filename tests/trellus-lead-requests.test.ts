import { describe, expect, it } from 'vitest'
import { TrellusClient, headlineNamesCompany, leadSearchQuery, profileUrl } from '../src/main/trellus'

describe('Trellus lead requests', () => {
  it('builds one LinkedIn search per company, titles OR-ed in quotes', () => {
    expect(leadSearchQuery('alphaleo', 'Head of Delivery, Director of Partnerships')).toBe('alphaleo ("Head of Delivery" OR "Director of Partnerships")')
    expect(leadSearchQuery('Acme "Labs"', '')).toBe('Acme Labs')
  })

  it('counts a result only when its headline names the company', () => {
    expect(headlineNamesCompany('Senior Director - Delivery at Alpha Leo', 'alphaleo')).toBe(true)
    expect(headlineNamesCompany('Head of Delivery | Acme Pty Ltd', 'Acme')).toBe(true)
    expect(headlineNamesCompany('Head of Delivery at Globex', 'Acme')).toBe(false)     // a past or unrelated job
    expect(headlineNamesCompany('Climbing coach', 'IBM')).toBe(false)                // short names never match inside a word
    expect(headlineNamesCompany('Partner at IBM Consulting', 'IBM')).toBe(true)
  })

  it('treats Apollo and LinkedIn links to one profile as the same person', () => {
    expect(profileUrl('http://www.linkedin.com/in/Rhonda-Bowen-9020a42b')).toBe('https://www.linkedin.com/in/rhonda-bowen-9020a42b/')
    expect(profileUrl('https://linkedin.com/company/acme')).toBe('')
  })

  it('reads waiting requests and marks one picked up', async () => {
    const calls: Array<{ url: string; method: string; auth: string }> = []
    const fake = (async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET', auth: String((init?.headers as Record<string, string>).Authorization) })
      const body = url.includes('taken=') ? { ok: true } : { ok: true, requests: [{ id: 'r1', createdAt: 1, companies: [{ name: 'alphaleo', website: '', linkedin: '' }], keywords: 'CTO', instructions: 'Senior only', people: [] }] }
      return new Response(JSON.stringify(body), { status: 200 })
    }) as typeof fetch
    const client = new TrellusClient({ url: 'https://trellus.example', key: 'k'.repeat(43) }, fake)
    const list = await client.leadRequests()
    expect(list.map((r) => r.id)).toEqual(['r1'])
    await client.takeLeadRequest('r1')
    expect(calls).toEqual([
      { url: 'https://trellus.example/api/connector?requests=1', method: 'GET', auth: `Bearer ${'k'.repeat(43)}` },
      { url: 'https://trellus.example/api/connector?requests=1&taken=r1', method: 'POST', auth: `Bearer ${'k'.repeat(43)}` },
    ])
  })
})

describe('the people a lead request yields', () => {
  it('puts Apollo finds first, keeps only results naming the company, and lists each profile once', async () => {
    const { leadRequestRows } = await import('../src/main/trellus')
    const { rows, offTarget } = leadRequestRows(
      { people: [{ name: 'Sangeeta Mishra', title: 'Sr. Director', company: 'alphaleo', linkedin: 'http://www.linkedin.com/in/sangeeta' }] },
      [{ company: 'alphaleo', rows: [
        { name: 'Sangeeta Mishra', url: 'https://www.linkedin.com/in/sangeeta/', headline: 'Sr. Director at AlphaLeo', location: '' },
        { name: 'Soujanya Vuyyuru', url: 'https://www.linkedin.com/in/soujanya/', headline: 'Senior Director - Delivery at Alpha Leo', location: 'Sydney' },
        { name: 'Someone Else', url: 'https://www.linkedin.com/in/else/', headline: 'Ex-AlphaBeta, now at Globex', location: '' },
      ] }],
    )
    expect(rows.map((r) => [r.name, r.company])).toEqual([['Sangeeta Mishra', 'alphaleo'], ['Soujanya Vuyyuru', 'alphaleo']])
    expect(rows[0]?.transcript).toMatch(/found in Apollo/)
    expect(offTarget).toBe(1)
  })
})
