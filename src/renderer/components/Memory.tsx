// What the tool remembers between campaigns: your company, saved personas, past plans and how each
// persona did. All of it is viewable, editable and deletable here. Planning calls get a short
// summary of only the relevant parts, and suggestions from it are always shown, never applied.

import { useEffect, useState } from 'react'
import { bridge } from '../bridge.js'
import type { MemoryView } from '../../shared/ipc.js'
import { describeOutcome } from '../../shared/memory.js'

const SOURCE_LABEL: Record<string, string> = {
  csv: 'a file',
  linkedin: 'a LinkedIn search',
  connections: 'your connections',
  'sales-nav': 'a Sales Navigator list',
  trellus: 'Trellus'
}

export function Memory(): JSX.Element {
  const [view, setView] = useState<MemoryView | null>(null)
  const [website, setWebsite] = useState('')
  const [summary, setSummary] = useState('')
  const [notes, setNotes] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [reading, setReading] = useState(false)

  const load = async (): Promise<void> => {
    const v = await bridge.invoke('getMemory')
    setView(v)
    setWebsite(v.company?.website ?? '')
    setSummary(v.company?.websiteSummary ?? '')
    setNotes(v.company?.notes ?? '')
  }
  useEffect(() => void load(), [])

  async function readSite(): Promise<void> {
    setReading(true)
    setMsg({ ok: true, text: 'Reading the website…' })
    try {
      const res = await bridge.invoke('readCompanyWebsite', website)
      if (res.ok && res.summary) {
        setSummary(res.summary)
        setMsg({ ok: true, text: 'Read. Check the summary, fix anything wrong, then save.' })
      } else setMsg({ ok: false, text: res.reason ?? 'Could not read the website.' })
    } finally {
      setReading(false)
    }
  }

  async function saveCompany(): Promise<void> {
    await bridge.invoke('saveCompanyProfile', { website: website.trim(), websiteSummary: summary.trim(), notes: notes.trim() })
    setMsg({ ok: true, text: 'Saved. Every campaign plan starts from this.' })
    void load()
  }

  if (!view) return <div className="page-head"><h1>Memory</h1></div>

  return (
    <>
      <div className="page-head">
        <div className="eyebrow">Memory</div>
        <h1>What the tool remembers</h1>
        <p className="page-sub">
          The campaign chat plans from this. It only ever sees the parts relevant to the request, and it
          suggests changes from past results rather than applying them.
        </p>
      </div>

      <div className="card">
        <div className="card-head"><span className="card-title">Your company</span><span className="card-num">01</span></div>
        <label className="field">
          <span className="field-label">Website</span>
          <div className="btn-row" style={{ marginTop: 0 }}>
            <input type="text" value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="genetrix.tech" style={{ flex: 1 }} />
            <button className="btn" onClick={() => void readSite()} disabled={!website.trim() || reading}>
              {reading ? 'Reading…' : 'Read website'}
            </button>
          </div>
        </label>
        <label className="field">
          <span className="field-label">What the website says</span>
          <textarea rows={5} value={summary} onChange={(e) => setSummary(e.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">Your notes</span>
          <textarea
            rows={5}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="What we sell, to whom, proof points we can claim, who we never approach (competitors, current clients and partners)."
          />
        </label>
        {msg && <div className={`notice ${msg.ok ? 'notice-ok' : 'notice-err'}`} style={{ marginTop: 8 }}>{msg.text}</div>}
        <div className="btn-row"><button className="btn btn-primary" onClick={() => void saveCompany()}>Save</button></div>
      </div>

      <div className="card">
        <div className="card-head"><span className="card-title">Personas</span><span className="card-num">{view.personas.length}</span></div>
        {view.personas.length === 0 && <p className="field-hint" style={{ margin: 0 }}>Personas from approved campaign plans are saved here.</p>}
        {view.personas.map((p) => {
          const o = view.outcomes.find((x) => x.persona === p.name)
          return (
            <div key={p.id} style={{ marginBottom: 12 }}>
              <strong>{p.name}</strong>
              <div className="field-hint" style={{ margin: '2px 0' }}>{p.who}</div>
              {p.angle && <div className="field-hint" style={{ margin: '2px 0' }}>Angle: {p.angle}</div>}
              <div className="field-hint" style={{ margin: '2px 0' }}>{o ? describeOutcome(o) : 'Not used in a campaign yet.'}</div>
              <button className="btn btn-ghost btn-sm" onClick={() => void bridge.invoke('deletePersona', p.id).then(load)}>Delete</button>
            </div>
          )
        })}
      </div>

      <div className="card">
        <div className="card-head"><span className="card-title">Past campaign plans</span><span className="card-num">{view.intelligence.length}</span></div>
        {view.intelligence.length === 0 && <p className="field-hint" style={{ margin: 0 }}>Each plan from the campaign chat is kept here: the request, your answers and the personas.</p>}
        {view.intelligence.map((i) => (
          <div key={i.id} style={{ marginBottom: 12 }}>
            <strong>{i.campaignName ?? 'Not turned into a campaign yet'}</strong>
            <span className="field-hint"> · {new Date(i.createdAt).toLocaleDateString()} · from {SOURCE_LABEL[i.source] ?? 'a list'}</span>
            <div className="field-hint" style={{ margin: '2px 0' }}>{i.request}</div>
            {i.questions.map((q) => (
              <div key={q.id} className="field-hint" style={{ margin: '2px 0' }}>{q.question} → {q.answer}</div>
            ))}
            <div className="field-hint" style={{ margin: '2px 0' }}>Personas: {i.personas.map((p) => p.name).join(', ') || 'none'}</div>
            <button className="btn btn-ghost btn-sm" onClick={() => void bridge.invoke('deleteIntelligence', i.id).then(load)}>Delete</button>
          </div>
        ))}
      </div>
    </>
  )
}
