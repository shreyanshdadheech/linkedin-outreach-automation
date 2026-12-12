// Replies from campaign prospects, sorted by the reply planner, waiting for you.
//
// Nothing here sends straight away: an approved answer goes out hours later, inside working hours,
// through the same guarded send as every campaign message.

import { useEffect, useState } from 'react'
import { bridge } from '../bridge.js'
import type { InboxView } from '../../shared/ipc.js'
import type { InboxItem, ReplyCategory } from '../../shared/types.js'

const CATEGORY_LABEL: Record<ReplyCategory, string> = {
  interested: 'Interested or asked something',
  'not-now': 'Not now',
  'not-interested': 'Not interested',
  'out-of-office': 'Out of office',
  'wrong-person': 'Wrong person or referral'
}

const when = (t?: number | null): string => (t ? new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '')

export function Inbox(): JSX.Element {
  const [view, setView] = useState<InboxView | null>(null)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [scanning, setScanning] = useState(false)
  const [showDone, setShowDone] = useState(false)

  const load = async (): Promise<void> => setView(await bridge.invoke('getInbox'))
  useEffect(() => {
    void load()
    return bridge.on('inbox:update', () => void load())
  }, [])

  async function scan(): Promise<void> {
    setScanning(true)
    setMsg({ ok: true, text: 'Checking your LinkedIn inbox…' })
    try {
      const res = await bridge.invoke('scanInboxNow')
      setMsg(
        res.ok
          ? { ok: true, text: `Done. ${res.newReplies ?? 0} new repl${res.newReplies === 1 ? 'y' : 'ies'} from campaign prospects.` }
          : { ok: false, text: res.reason ?? 'Could not check the inbox.' }
      )
    } finally {
      setScanning(false)
      void load()
    }
  }

  if (!view) return <div className="page-head"><h1>Inbox</h1></div>

  const open = view.items.filter((i) => i.status === 'review')
  const lined = view.items.filter((i) => i.status === 'scheduled' || i.status === 'waiting')
  const done = view.items.filter((i) => i.status === 'sent' || i.status === 'closed' || i.status === 'failed')

  return (
    <>
      <div className="page-head">
        <div className="eyebrow">Inbox</div>
        <h1>Replies from your prospects</h1>
        <p className="page-sub">
          Only people a campaign contacted. Each reply is sorted and, where it deserves one, answered in a
          draft for you to check. Approved answers go out hours later, never straight after theirs.
        </p>
      </div>

      <div className="card">
        <div className="btn-row" style={{ marginTop: 0, alignItems: 'center', flexWrap: 'wrap' }}>
          <button className="btn btn-primary" onClick={() => void scan()} disabled={scanning}>
            {scanning ? 'Checking…' : 'Check inbox now'}
          </button>
          <span className="field-hint" style={{ margin: 0 }}>
            {view.scanEnabled
              ? `Checked automatically a few times a day.${view.lastScanAt ? ` Last check ${when(view.lastScanAt)}.` : ''}${view.nextScanAt ? ` Next around ${when(view.nextScanAt)}.` : ''}`
              : 'Automatic checks are off (Setup → Inbox and Apollo).'}
          </span>
        </div>
        {msg && <div className={`notice ${msg.ok ? 'notice-ok' : 'notice-err'}`} style={{ marginTop: 10 }}>{msg.text}</div>}
      </div>

      {open.length === 0 && lined.length === 0 && (
        <div className="card"><p className="field-hint" style={{ margin: 0 }}>Nothing waiting for you.</p></div>
      )}
      {open.map((item) => <ReplyCard key={item.id} item={item} onChanged={load} />)}

      {lined.length > 0 && (
        <div className="card">
          <div className="card-head"><span className="card-title">Lined up</span><span className="card-num">{lined.length}</span></div>
          {lined.map((i) => (
            <p key={i.id} className="field-hint" style={{ margin: '6px 0' }}>
              <strong>{i.name}</strong> —{' '}
              {i.status === 'scheduled' ? `your answer goes out around ${when(i.sendAfter)}.` : `follow-up drafted around ${when(i.followUpAt)} (${CATEGORY_LABEL[i.category ?? 'not-now'].toLowerCase()}).`}{' '}
              <button className="btn btn-ghost btn-sm" onClick={() => void bridge.invoke('dismissInboxItem', i.id).then(load)}>Cancel</button>
            </p>
          ))}
        </div>
      )}

      <div className="card">
        <div className="card-head"><span className="card-title">Do not contact</span><span className="card-num">{view.doNotContact.length}</span></div>
        <p className="field-hint" style={{ marginTop: 0 }}>No campaign will ever contact these people again.</p>
        {view.doNotContact.map((d) => (
          <p key={d.linkedinUrl} className="field-hint" style={{ margin: '6px 0' }}>
            <strong>{d.name}</strong> — {d.reason}, {when(d.at)}{' '}
            <button className="btn btn-ghost btn-sm" onClick={() => void bridge.invoke('removeDoNotContact', d.linkedinUrl).then(load)}>Remove</button>
          </p>
        ))}
      </div>

      {done.length > 0 && (
        <div className="card">
          <button className="btn btn-ghost btn-sm" onClick={() => setShowDone(!showDone)}>
            {showDone ? 'Hide' : 'Show'} finished ({done.length})
          </button>
          {showDone &&
            done.map((i) => (
              <p key={i.id} className="field-hint" style={{ margin: '6px 0' }}>
                <strong>{i.name}</strong> — {i.status === 'sent' ? `answer sent ${when(i.sentAt)}` : i.status === 'failed' ? `not sent: ${i.note}` : i.note ?? 'closed'}
              </p>
            ))}
        </div>
      )}
    </>
  )
}

function ReplyCard(props: { item: InboxItem; onChanged: () => Promise<void> }): JSX.Element {
  const { item } = props
  const [text, setText] = useState(item.draft)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => setText(item.draft), [item.draft])

  async function approve(): Promise<void> {
    const res = await bridge.invoke('approveInboxReply', item.id, text)
    if (!res.ok) setErr(res.reason ?? 'Could not approve.')
    else await props.onChanged()
  }

  return (
    <div className="card">
      <div className="card-head">
        <span className="card-title">{item.name}</span>
        <span className="card-num">{item.category ? CATEGORY_LABEL[item.category].toUpperCase() : 'NOT SORTED'}</span>
      </div>
      {item.note && <div className="notice notice-warn" style={{ marginBottom: 10 }}>{item.note}</div>}
      <div className="field-label">They wrote</div>
      {item.messages.map((m, i) => (
        <p key={i} style={{ whiteSpace: 'pre-wrap', margin: '4px 0 10px' }}>{m}</p>
      ))}
      {item.reason && <p className="field-hint" style={{ marginTop: 0 }}>{item.reason}</p>}

      {item.category !== 'not-interested' && (
        <label className="field">
          <span className="field-label">Your answer</span>
          <textarea value={text} rows={4} onChange={(e) => setText(e.target.value)} placeholder="No answer was drafted. Write one, or dismiss." />
        </label>
      )}
      {item.warnings.length > 0 && (
        <div className="notice notice-warn" style={{ marginTop: 8 }}>
          {item.warnings.map((w, i) => <div key={i}>{w}</div>)}
        </div>
      )}
      {err && <div className="notice notice-err" style={{ marginTop: 8 }}>{err}</div>}

      <div className="btn-row" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
        <button className="btn btn-primary" onClick={() => void approve()} disabled={!text.trim()}>Approve answer</button>
        <button className="btn" onClick={() => void bridge.invoke('dismissInboxItem', item.id).then(props.onChanged)}>Dismiss</button>
        <select
          value={item.category ?? ''}
          onChange={(e) => void bridge.invoke('setInboxCategory', item.id, e.target.value as ReplyCategory).then(props.onChanged)}
        >
          <option value="" disabled>Sort it as…</option>
          {(Object.keys(CATEGORY_LABEL) as ReplyCategory[]).map((c) => (
            <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>
          ))}
        </select>
        <button className="btn btn-ghost btn-sm" onClick={() => void bridge.invoke('openExternal', item.linkedinUrl)}>Open profile</button>
      </div>
    </div>
  )
}
