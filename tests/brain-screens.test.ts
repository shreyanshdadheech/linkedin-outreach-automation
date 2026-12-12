// @vitest-environment jsdom
//
// The three new screens, rendered for real in a page with a fake bridge, and clicked through. Unit
// tests on the main process can't show that a screen mounts at all or calls the right action; this
// does, without LinkedIn or Claude.

import { describe, expect, it, beforeAll, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

type Handler = (...args: unknown[]) => unknown
const calls: Array<{ method: string; args: unknown[] }> = []
const responses: Record<string, Handler> = {}

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  ;(window as unknown as { bridge: unknown }).bridge = {
    invoke: (method: string, ...args: unknown[]) => {
      calls.push({ method, args })
      const r = responses[method]
      return Promise.resolve(r ? r(...args) : undefined)
    },
    on: () => () => {}
  }
})

async function render(el: ReturnType<typeof createElement>): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    createRoot(host).render(el)
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
  return host
}

async function click(host: HTMLElement, label: RegExp): Promise<void> {
  const btn = [...host.querySelectorAll('button')].find((b) => label.test(b.textContent ?? ''))
  if (!btn) throw new Error(`no button ${label}; buttons: ${[...host.querySelectorAll('button')].map((b) => b.textContent).join(' | ')}`)
  await act(async () => {
    btn.click()
    await new Promise((r) => setTimeout(r, 0))
  })
}

async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('the Inbox screen', () => {
  it('shows a reply with its draft and approves the edited answer', async () => {
    responses.getInbox = () => ({
      items: [
        {
          id: 'i1', prospectId: 'p', campaignId: 'c', name: 'Priya Nair', linkedinUrl: 'https://www.linkedin.com/in/priya/',
          messages: ['Tell me more?'], key: 'k', detectedAt: 1, status: 'review', category: 'interested', reason: 'Asked a question',
          draft: 'Happy to, Priya.', warnings: ['"crucial" reads as AI-written.']
        }
      ],
      doNotContact: [{ linkedinUrl: 'u', name: 'Rahul Menon', reason: 'said they were not interested', at: 1 }],
      lastScanAt: null,
      nextScanAt: null,
      scanEnabled: true
    })
    responses.approveInboxReply = () => ({ ok: true, sendAfter: 2 })
    const { Inbox } = await import('../src/renderer/components/Inbox.js')
    const host = await render(createElement(Inbox))
    expect(host.textContent).toContain('Tell me more?')
    expect(host.textContent).toContain('INTERESTED OR ASKED SOMETHING')
    expect(host.textContent).toContain('reads as AI-written')
    expect(host.textContent).toContain('Rahul Menon')
    await type(host.querySelector('textarea')!, 'Happy to, Priya. Thursday?')
    await click(host, /Approve answer/)
    expect(calls.find((c) => c.method === 'approveInboxReply')?.args).toEqual(['i1', 'Happy to, Priya. Thursday?'])
  })
})

describe('the Memory screen', () => {
  it('shows the company, personas with outcomes, and saves the profile', async () => {
    responses.getMemory = () => ({
      company: { website: 'genetrix.tech', websiteSummary: 'Salesforce delivery.', notes: 'Never Accenture.', updatedAt: 1 },
      personas: [{ id: 'x', name: 'Partner directors', who: 'SA partners', whyTheyCare: '', angle: 'capacity', filters: {}, createdAt: 1 }],
      intelligence: [],
      outcomes: [{ persona: 'Partner directors', sent: 4, accepted: 0, replied: 1, interested: 1, notInterested: 0, tooEarly: true }]
    })
    responses.saveCompanyProfile = (p) => p
    const { Memory } = await import('../src/renderer/components/Memory.js')
    const host = await render(createElement(Memory))
    expect(host.textContent).toContain('too early to tell')
    expect((host.querySelector('input[type="text"]') as HTMLInputElement).value).toBe('genetrix.tech')
    await click(host, /^Save$/)
    expect(calls.find((c) => c.method === 'saveCompanyProfile')?.args[0]).toEqual({
      website: 'genetrix.tech',
      websiteSummary: 'Salesforce delivery.',
      notes: 'Never Accenture.'
    })
  })
})

describe('the New campaign chat', () => {
  it('turns a description into a brief, plans the rest, loads people and builds', async () => {
    const full = {
      name: 'Dreamforce reconnect', type: 'pitch', audience: 'People we called last month', goal: 'Restart conversations', offer: 'Salesforce delivery capacity',
      proof: '', avoid: 'pricing', ask: 'A short call this week?', tone: 'Plain', actions: { connect: true, message: true, likes: false, comments: false },
      likeCriteria: '', commentCriteria: '', commentStyle: '', connectTemplate: '', messageTemplate: ''
    }
    let turn = 0
    responses.briefTurn = (input) => {
      turn++
      const i = input as { phase: string; brief: Record<string, unknown> }
      if (turn === 1) {
        return { ok: true, reply: 'Got it. 1. What do you offer them? 2. What should they do?', brief: { ...i.brief, audience: 'People we called last month', goal: 'Restart conversations' }, sources: { audience: 'user', goal: 'user' }, phase: 'collect', changed: [] }
      }
      return { ok: true, reply: 'This campaign will reach the people we called last month…', brief: full, sources: { audience: 'user', goal: 'user', offer: 'inferred', ask: 'inferred', name: 'inferred', type: 'inferred', tone: 'inferred', avoid: 'inferred', actions: 'inferred' }, phase: 'refine', changed: [] }
    }
    responses.searchLinkedInPeople = () => ({ ok: true, pagesRead: 1, rows: [{ name: 'Ana Souza', title: 'Partner Director', company: '', linkedinUrl: 'https://www.linkedin.com/in/ana/', transcript: '', contextKind: 'pointers' }] })
    responses.preparePeople = (rows) => ({ accepted: rows, duplicates: 0, trellus: { matched: 1, withCalls: 1 } })
    responses.buildCampaignFromBrief = () => ({ id: 'new-campaign' })
    const onCreated = vi.fn()
    const app = { auth: { senderName: 'Shreyansh', senderRole: 'Partnerships', senderCompany: 'Genetrix' }, trellusConnected: true }
    const { CampaignStudio } = await import('../src/renderer/components/CampaignStudio.js')
    const host = await render(createElement(CampaignStudio, { app: app as never, onCreated, onOpenForm: () => {} }))

    expect(host.textContent).toContain('Tell me about the campaign')
    await type(host.querySelector('.chat-input textarea')!, 'Reconnect with the people we called last month')
    await click(host, /^Send$/)
    expect(host.textContent).toContain('What do you offer them?')
    expect(host.textContent).toContain('MISSING')
    const build = () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Build campaign')!
    expect(build().disabled).toBe(true)

    await click(host, /^Plan the rest$/)
    expect((calls.filter((c) => c.method === 'briefTurn').pop()!.args[0] as { phase: string }).phase).toBe('plan')
    expect(host.textContent).toContain('This campaign will reach')
    expect(host.textContent).toContain('inferred')
    expect(host.textContent).toContain('READY')

    await click(host, /^LinkedIn search$/)
    await type(host.querySelector('input[placeholder^="Salesforce partner"]') as HTMLInputElement, 'partner director')
    await click(host, /^Search$/)
    expect(host.textContent).toContain('Trellus knew 1; 1 have a call on record')

    expect(build().disabled).toBe(false)
    await click(host, /^Build campaign$/)
    const built = calls.find((c) => c.method === 'buildCampaignFromBrief')!.args[0] as { config: { name: string; type: string; dryRun: boolean; pitch: { brief: string; ask: string } }; prospects: unknown[]; source: string }
    expect(built.config).toMatchObject({ name: 'Dreamforce reconnect', type: 'pitch', dryRun: true })
    expect(built.config.pitch).toMatchObject({ brief: 'Salesforce delivery capacity', ask: 'A short call this week?' })
    expect(built.prospects).toHaveLength(1)
    expect(built.source).toBe('linkedin')
    expect(onCreated).toHaveBeenCalledWith('new-campaign')
  })
})
