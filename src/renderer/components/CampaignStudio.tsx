// New campaign, as a conversation.
//
// You describe the campaign in your own words. The AI turns that into a detailed brief and asks
// only for what is missing, without guessing. When you say "plan the rest", it fills the gaps from
// what it knows (memory, Trellus, the list) and writes the campaign back to you as a paragraph,
// marking what it inferred. You change anything in the chat. When it reads right, Build campaign.
//
// The brief on the right is the campaign: every field the drafting prompts read comes from it.

import { useEffect, useMemo, useRef, useState } from 'react'
import { bridge } from '../bridge.js'
import { BRIEF_FIELDS, briefContextText, EMPTY_BRIEF, missingFields, requiredFields, type BriefKey, type BriefPhase, type BriefSource, type CampaignBrief } from '../../shared/brief.js'
import { contextToConfig } from '../../shared/campaign-context.js'
import { campaignBlockers } from '../../shared/campaign-readiness.js'
import type { AppState } from '../../shared/ipc.js'
import type { CampaignConfig, CampaignIntelligence, CsvParseResult, TrellusLeadRequest } from '../../shared/types.js'

type Accepted = CsvParseResult['accepted']
type Msg = { role: 'user' | 'assistant'; text: string }
type Source = CampaignIntelligence['source']

interface StudioState {
  messages: Msg[]
  brief: CampaignBrief
  sources: Partial<Record<BriefKey, BriefSource>>
  phase: BriefPhase
  people: Accepted
  peopleSource: Source | null
  peopleNote: string
  dryRun: boolean
  withdrawStale: boolean
}

const GREETING: Msg = {
  role: 'assistant',
  text: 'Tell me about the campaign in a few sentences: who you want to reach, why, and what you want from them. I will turn it into a detailed brief and ask only for what is missing.'
}

const FRESH: StudioState = {
  messages: [GREETING],
  brief: EMPTY_BRIEF,
  sources: {},
  phase: 'collect',
  people: [],
  peopleSource: null,
  peopleNote: '',
  dryRun: true,
  withdrawStale: false
}

// Kept for the app session, so switching screens never loses a half-built campaign.
let saved: StudioState = FRESH

const ORDER: BriefKey[] = ['name', 'type', 'audience', 'goal', 'offer', 'proof', 'avoid', 'ask', 'tone', 'actions', 'likeCriteria', 'commentCriteria', 'commentStyle', 'connectTemplate', 'messageTemplate']
const ACTION_LABEL = { connect: 'Connection requests', message: 'Messages', likes: 'Likes', comments: 'Comments' } as const

function showValue(brief: CampaignBrief, k: BriefKey): string {
  const v = brief[k]
  if (k === 'actions') {
    const a = brief.actions
    return a ? (Object.keys(ACTION_LABEL) as Array<keyof typeof ACTION_LABEL>).filter((x) => a[x]).map((x) => ACTION_LABEL[x]).join(', ') : ''
  }
  if (k === 'type') return v === 'pitch' ? 'Product pitch' : v === 'transcript' ? 'Personalised from each person\'s context' : v === 'generic' ? 'Fixed templates' : ''
  return typeof v === 'string' ? v : ''
}

export function CampaignStudio(props: { app: AppState; onCreated: (id: string) => void; onOpenForm: () => void }): JSX.Element {
  const [st, setSt] = useState<StudioState>(saved)
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const endRef = useRef<HTMLDivElement>(null)

  const update = (patch: Partial<StudioState>): void => {
    setSt((prev) => {
      const next = { ...prev, ...patch }
      saved = next
      return next
    })
  }
  useEffect(() => endRef.current?.scrollIntoView?.({ behavior: 'smooth' }), [st.messages.length])

  const missing = useMemo(() => missingFields(st.brief), [st.brief])
  const required = useMemo(() => new Set(requiredFields(st.brief)), [st.brief])
  const auth = props.app.auth
  const senderOk = !!(auth.senderName?.trim() && auth.senderCompany?.trim())
  const blockers = campaignBlockers({
    type: st.brief.type || 'pitch',
    prospectCount: st.people.length,
    actions: st.brief.actions ?? { connect: false, message: false, likes: false, comments: false },
    senderReviewed: senderOk,
    senderName: auth.senderName ?? '',
    goal: st.brief.goal,
    deriveGoalFromName: false,
    pitchBrief: st.brief.offer
  })
  const planned = st.phase === 'refine'
  const canBuild = missing.length === 0 && blockers.length === 0 && planned

  async function turn(text: string, phase: BriefPhase = st.phase): Promise<void> {
    const messages = text ? [...st.messages, { role: 'user' as const, text }] : st.messages
    update({ messages })
    setInput('')
    setBusy(phase === 'plan' ? 'Planning the campaign…' : 'Thinking…')
    setErr(null)
    try {
      const res = await bridge.invoke('briefTurn', { messages, brief: st.brief, sources: st.sources, phase, people: st.people })
      if (!res.ok) return setErr(res.reason)
      update({ messages: [...messages, { role: 'assistant', text: res.reply || 'Done.' }], brief: res.brief, sources: res.sources, phase: res.phase })
    } finally {
      setBusy(null)
    }
  }

  async function addPeople(label: string, source: Source, load: () => Promise<{ rows: Accepted; note?: string } | { error: string }>): Promise<void> {
    setBusy(label)
    setErr(null)
    try {
      const got = await load()
      if ('error' in got) return setErr(got.error)
      const prep = await bridge.invoke('preparePeople', got.rows, { skipTrellus: source === 'trellus' })
      const t = prep.trellus
      const note =
        `${prep.accepted.length} people loaded.` +
        (got.note ? ` ${got.note}` : '') +
        (prep.duplicates ? ` ${prep.duplicates} were already in a campaign or on your do-not-contact list and were left out.` : '') +
        (t && !t.error ? ` Trellus knew ${t.matched}; ${t.withCalls} have a call on record, which the messages can use.` : '') +
        (t?.error ? ` Trellus could not be read: ${t.error}` : '')
      update({ people: prep.accepted, peopleSource: source, peopleNote: note })
    } finally {
      setBusy(null)
    }
  }

  async function build(): Promise<void> {
    const b = st.brief
    const type = b.type || 'pitch'
    const actions = b.actions ?? { connect: true, message: true, likes: false, comments: false }
    const derived = contextToConfig(briefContextText(b), type)
    const config: CampaignConfig = {
      name: b.name.trim() || 'Untitled campaign',
      type,
      ...derived,
      genericTemplate: type === 'generic' && actions.connect ? b.connectTemplate.trim() : '',
      genericMessageTemplate: type === 'generic' && actions.message ? b.messageTemplate.trim() : '',
      dryRun: st.dryRun,
      withdrawStaleInvites: st.withdrawStale,
      withdrawOlderThanDays: 30,
      actions,
      autoSendSafeComments: false,
      senderContext: ''
    }
    setBusy('Building the campaign…')
    try {
      const request = st.messages.find((m) => m.role === 'user')?.text ?? b.audience
      const campaign = await bridge.invoke('buildCampaignFromBrief', { config, prospects: st.people, brief: b, source: st.peopleSource ?? 'csv', request })
      saved = FRESH
      props.onCreated(campaign.id)
    } finally {
      setBusy(null)
    }
  }

  async function openForm(): Promise<void> {
    const b = st.brief
    await bridge.invoke('openBriefInForm', {
      draft: { name: b.name, type: b.type || 'pitch', contextText: briefContextText(b), dryRun: st.dryRun, actions: b.actions ?? undefined, genericTemplate: b.connectTemplate, genericMessageTemplate: b.messageTemplate },
      prospects: st.people
    })
    props.onOpenForm()
  }

  return (
    <div className="studio">
      <div className="studio-chat card">
        <div className="card-head">
          <span className="card-title">New campaign</span>
          <button className="btn btn-ghost btn-sm" onClick={() => { saved = FRESH; setSt(FRESH) }} disabled={!!busy}>Start over</button>
        </div>
        <div className="chat-log">
          {st.messages.map((m, i) => (
            <div key={i} className={`chat-msg chat-${m.role}`}>{m.text}</div>
          ))}
          {busy && <div className="chat-msg chat-assistant chat-busy"><span className="spin" /> {busy}</div>}
          <div ref={endRef} />
        </div>
        {err && <div className="notice notice-err" style={{ margin: '8px 0' }}>{err}</div>}
        <div className="chat-input">
          <textarea
            rows={3}
            value={input}
            placeholder={st.messages.length <= 1 ? 'e.g. Reconnect with the Dreamforce people we called last month whose calls got cut short…' : 'Answer, or tell me what to change…'}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && input.trim() && !busy) {
                e.preventDefault()
                void turn(input.trim())
              }
            }}
          />
          <div className="btn-row" style={{ marginTop: 8 }}>
            <button className="btn btn-primary" disabled={!input.trim() || !!busy} onClick={() => void turn(input.trim())}>Send</button>
            <button
              className="btn"
              disabled={!!busy || st.messages.length < 2}
              title="Fill the rest of the brief from what I know, and write the campaign back to you"
              onClick={() => void turn('', 'plan')}
            >
              {planned ? 'Re-plan the rest' : 'Plan the rest'}
            </button>
            <span className="field-hint" style={{ margin: 0 }}>Enter sends · Shift+Enter for a new line</span>
          </div>
        </div>
      </div>

      <div className="studio-side">
        <div className="card">
          <div className="card-head">
            <span className="card-title">Campaign brief</span>
            <span className="card-num">{missing.length ? `${missing.length} MISSING` : planned ? 'READY' : 'COMPLETE'}</span>
          </div>
          {ORDER.filter((k) => required.has(k) || showValue(st.brief, k)).map((k) => {
            const v = showValue(st.brief, k)
            const src = st.sources[k]
            return (
              <div key={k} className="brief-row">
                <div className="brief-label">
                  {BRIEF_FIELDS[k].label}
                  {!v && required.has(k) && <span className="tag tag-failed">missing</span>}
                  {v && src === 'inferred' && <span className="tag tag-review">inferred</span>}
                  {v && src === 'user' && <span className="tag tag-sent">you</span>}
                </div>
                {v && <div className="brief-value">{v}</div>}
              </div>
            )
          })}
        </div>

        <PeoplePicker trellusConnected={props.app.trellusConnected} disabled={!!busy} onLoad={addPeople} people={st.people} note={st.peopleNote} onInstructions={setInput} />

        <div className="card">
          <div className="card-head"><span className="card-title">Build</span></div>
          <p className="field-hint" style={{ marginTop: 0 }}>
            Sending as {senderOk ? <strong>{auth.senderName}{auth.senderRole ? `, ${auth.senderRole}` : ''} at {auth.senderCompany}</strong> : 'nobody yet: fill in your name and company in Setup'}.
          </p>
          <label className="check">
            <input type="checkbox" checked={st.dryRun} onChange={(e) => update({ dryRun: e.target.checked })} />
            <span>Dry run first (takes no LinkedIn actions)</span>
          </label>
          <label className="check">
            <input type="checkbox" checked={st.withdrawStale} onChange={(e) => update({ withdrawStale: e.target.checked })} />
            <span>Withdraw invites older than 30 days before it starts</span>
          </label>
          {!planned && missing.length === 0 && <p className="field-hint">Press <strong>Plan the rest</strong> so I can write the campaign back to you before it is built.</p>}
          {blockers.map((b) => (
            <p key={b.id} className="field-hint" style={{ color: 'var(--hold)' }}>{b.what}. {b.fix}</p>
          ))}
          <div className="btn-row">
            <button className="btn btn-primary" disabled={!canBuild || !!busy} onClick={() => void build()}>Build campaign</button>
            <button className="btn btn-ghost btn-sm" onClick={() => void openForm()} disabled={!!busy}>Open in the detailed form</button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** Where the people come from: a file, LinkedIn itself, or Trellus. */
function PeoplePicker(props: {
  trellusConnected: boolean
  disabled: boolean
  people: Accepted
  note: string
  onLoad: (label: string, source: Source, load: () => Promise<{ rows: Accepted; note?: string } | { error: string }>) => Promise<void>
  /** A Trellus lead request's instructions, put into the chat box for you to send. */
  onInstructions?: (text: string) => void
}): JSX.Element {
  const [tab, setTab] = useState<'csv' | 'search' | 'connections' | 'salesnav' | 'trellus' | 'request'>('csv')
  const [requests, setRequests] = useState<TrellusLeadRequest[] | null>(null)
  const [requestErr, setRequestErr] = useState('')
  const [perCompany, setPerCompany] = useState(1)
  const [keywords, setKeywords] = useState('')
  const [pages, setPages] = useState(3)
  const [days, setDays] = useState(90)
  const [dispos, setDispos] = useState<Array<{ name: string; count: number }>>([])
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [calledDays, setCalledDays] = useState(60)

  useEffect(() => {
    if (tab === 'request' && props.trellusConnected && requests === null) {
      void bridge.invoke('trellusLeadRequests').then((r) => (r.ok ? setRequests(r.requests) : setRequestErr(r.reason)))
    }
  }, [tab, props.trellusConnected, requests])

  useEffect(() => {
    if (tab === 'trellus' && props.trellusConnected && dispos.length === 0) {
      void bridge.invoke('trellusStatus').then((s) => setDispos(s.dispositions ?? []))
    }
  }, [tab, props.trellusConnected, dispos.length])

  const tabs: Array<[typeof tab, string]> = [
    ['csv', 'File'],
    ['search', 'LinkedIn search'],
    ['connections', 'My connections'],
    ['salesnav', 'Sales Navigator'],
    ['trellus', 'Trellus'],
    ['request', 'From Trellus request']
  ]

  return (
    <div className="card">
      <div className="card-head"><span className="card-title">People</span><span className="card-num">{props.people.length}</span></div>
      <div className="seg" style={{ flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
        {tabs.map(([k, label]) => (
          <button key={k} className="seg-opt" aria-pressed={tab === k} onClick={() => setTab(k)} style={{ flex: '0 0 auto', padding: '6px 10px' }}>
            <div className="seg-opt-title" style={{ margin: 0, fontSize: 12 }}>{label}</div>
          </button>
        ))}
      </div>

      {tab === 'csv' && (
        <input
          type="file"
          accept=".csv,text/csv"
          disabled={props.disabled}
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f)
              void props.onLoad('Reading the list…', 'csv', async () => {
                const parsed = await bridge.invoke('parseCsv', await f.text())
                return parsed.error ? { error: parsed.error } : { rows: parsed.accepted }
              })
          }}
        />
      )}

      {tab === 'search' && (
        <>
          <input type="text" value={keywords} onChange={(e) => setKeywords(e.target.value)} placeholder="Salesforce partner director Brazil" />
          <div className="btn-row" style={{ marginTop: 8 }}>
            <label className="field-hint" style={{ margin: 0 }}>Pages <input type="number" min={1} max={10} value={pages} onChange={(e) => setPages(Number(e.target.value) || 1)} style={{ width: 64 }} /></label>
            <button
              className="btn btn-sm"
              disabled={props.disabled || !keywords.trim()}
              onClick={() =>
                void props.onLoad('Searching LinkedIn…', 'linkedin', async () => {
                  const r = await bridge.invoke('searchLinkedInPeople', { keywords, pages })
                  return r.ok ? { rows: r.rows, note: r.stoppedEarly ? `Stopped early: ${r.stoppedEarly}` : undefined } : { error: r.reason }
                })
              }
            >
              Search
            </button>
          </div>
          <span className="field-hint">About 10 people a page. Each page counts as a profile view toward today&apos;s limit, and LinkedIn limits how much free accounts can search.</span>
        </>
      )}

      {tab === 'connections' && (
        <div className="btn-row">
          <label className="field-hint" style={{ margin: 0 }}>Connected in the last <input type="number" min={1} max={3650} value={days} onChange={(e) => setDays(Number(e.target.value) || 30)} style={{ width: 72 }} /> days</label>
          <button
            className="btn btn-sm"
            disabled={props.disabled}
            onClick={() =>
              void props.onLoad('Reading your connections…', 'connections', async () => {
                const r = await bridge.invoke('readConnections', { max: 500, fromMs: Date.now() - days * 86_400_000 })
                if (!r.ok) return { error: r.reason ?? 'Could not read your connections.' }
                return { rows: (r.connections ?? []).map((c) => ({ name: c.name, title: c.headline, company: '', linkedinUrl: c.url, transcript: c.headline ? `Headline: ${c.headline}` : '', contextKind: 'pointers' as const })) }
              })
            }
          >
            Read connections
          </button>
        </div>
      )}

      {tab === 'salesnav' && (
        <>
          <p className="field-hint" style={{ marginTop: 0 }}>Open the saved list in the LinkedIn window yourself (the tool never opens Sales Navigator), then:</p>
          <button
            className="btn btn-sm"
            disabled={props.disabled}
            onClick={() =>
              void props.onLoad('Reading the Sales Navigator list…', 'sales-nav', async () => {
                const r = await bridge.invoke('readSalesNavList')
                return r.ok && r.accepted ? { rows: r.accepted, note: r.listName ? `From "${r.listName}".` : undefined } : { error: r.reason ?? 'Could not read the list.' }
              })
            }
          >
            Read the open list
          </button>
        </>
      )}

      {tab === 'trellus' &&
        (!props.trellusConnected ? (
          <p className="field-hint" style={{ margin: 0 }}>Connect Trellus in Setup to pull people you have called, with their call history.</p>
        ) : (
          <>
            <label className="field-hint" style={{ margin: 0 }}>Called in the last <input type="number" min={1} max={3650} value={calledDays} onChange={(e) => setCalledDays(Number(e.target.value) || 30)} style={{ width: 72 }} /> days</label>
            <div style={{ maxHeight: 160, overflowY: 'auto', margin: '8px 0' }}>
              {dispos.map((d) => (
                <label key={d.name} className="check" style={{ margin: '2px 0' }}>
                  <input
                    type="checkbox"
                    checked={picked.has(d.name)}
                    onChange={(e) => {
                      const n = new Set(picked)
                      if (e.target.checked) n.add(d.name)
                      else n.delete(d.name)
                      setPicked(n)
                    }}
                  />
                  <span>{d.name} ({d.count})</span>
                </label>
              ))}
            </div>
            <button
              className="btn btn-sm"
              disabled={props.disabled}
              onClick={() =>
                void props.onLoad('Reading Trellus…', 'trellus', async () => {
                  const r = await bridge.invoke('trellusPeople', { dispositions: [...picked], calledFrom: Date.now() - calledDays * 86_400_000, limit: 500 })
                  return r.ok ? { rows: r.rows, note: `${r.total} matched in Trellus.` } : { error: r.reason }
                })
              }
            >
              Load from Trellus
            </button>
          </>
        ))}

      {tab === 'request' &&
        (!props.trellusConnected ? (
          <p className="field-hint" style={{ margin: 0 }}>Connect Trellus in Setup, then send a request from Trellus (Companies or Contacts → Find more people).</p>
        ) : requestErr ? (
          <p className="field-hint" style={{ margin: 0 }}>{requestErr}</p>
        ) : requests === null ? (
          <p className="field-hint" style={{ margin: 0 }}>Reading requests…</p>
        ) : requests.length === 0 ? (
          <p className="field-hint" style={{ margin: 0 }}>No requests waiting. In Trellus, filter to 100 companies or fewer and press Find more people.</p>
        ) : (
          <>
            <label className="field-hint" style={{ margin: 0 }}>Pages per company <input type="number" min={1} max={3} value={perCompany} onChange={(e) => setPerCompany(Math.max(1, Math.min(3, Number(e.target.value) || 1)))} style={{ width: 56 }} /></label>
            <div style={{ maxHeight: 220, overflowY: 'auto', margin: '8px 0' }}>
              {requests.map((r) => (
                <div key={r.id} style={{ borderTop: '1px solid var(--border, #333)', padding: '6px 0' }}>
                  <div style={{ fontSize: 13 }}>
                    <b>{r.companies.length} compan{r.companies.length === 1 ? 'y' : 'ies'}</b>{r.keywords ? ` · ${r.keywords}` : ''}{r.people.length ? ` · ${r.people.length} from Apollo` : ''}
                  </div>
                  <div className="field-hint" style={{ margin: '2px 0 6px' }}>{r.companies.slice(0, 6).map((c) => c.name).join(', ')}{r.companies.length > 6 ? ` +${r.companies.length - 6}` : ''}{r.instructions ? ` — “${r.instructions.slice(0, 140)}${r.instructions.length > 140 ? '…' : ''}”` : ''}</div>
                  <button
                    className="btn btn-sm"
                    disabled={props.disabled}
                    onClick={() =>
                      void props.onLoad(`Searching LinkedIn at ${r.companies.length} companies — about 10–20 seconds each, paced like a person…`, 'linkedin', async () => {
                        const res = await bridge.invoke('runTrellusLeadRequest', { id: r.id, pagesPerCompany: perCompany })
                        if (!res.ok) return { error: res.reason }
                        setRequests((list) => (list ?? []).filter((x) => x.id !== r.id))
                        if (res.instructions) props.onInstructions?.(`People at ${r.companies.length} companies from a Trellus request. ${res.instructions}`)
                        return {
                          rows: res.rows,
                          note: `Searched ${res.companiesSearched} of ${res.companies} companies.` +
                            (res.offTarget ? ` ${res.offTarget} results were left out because their headline didn't name the company.` : '') +
                            (res.known ? ` ${res.known} were already in Trellus and were left out.` : '') +
                            (res.stoppedEarly ? ` Stopped early: ${res.stoppedEarly} — send the rest again tomorrow.` : '')
                        }
                      })
                    }
                  >
                    Find these people
                  </button>
                </div>
              ))}
            </div>
            <span className="field-hint">Each results page counts as a profile view toward today&apos;s limit. The request&apos;s instructions go into the chat box — send them to plan the campaign.</span>
          </>
        ))}

      {props.note && <div className="notice notice-ok" style={{ marginTop: 10, marginBottom: 0 }}>{props.note}</div>}
    </div>
  )
}
