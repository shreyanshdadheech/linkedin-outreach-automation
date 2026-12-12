// Account maintenance that belongs to YOU rather than to any one campaign: clearing out the
// pending-invite backlog, and exporting (and sweeping) your connections list.
//
// These used to sit at the bottom of Setup, which was the wrong home for them. Setup is the
// one-time "get connected" checklist you walk through once and rarely revisit; these two are
// recurring chores you come back to deliberately. Burying a job you run every few weeks under a
// screen you finished months ago means hunting for it every time.
//
// What did NOT move: the per-campaign "withdraw stale pending invites" option under Before you
// run. That one is part of a campaign's own configuration — it decides what that campaign does on
// the way in — and it stays exactly where it was.

import { useEffect, useState } from 'react'
import { bridge } from '../bridge.js'
import { downloadCsv, toCsv } from '../download.js'
import { parseKeywords, summariseHits } from '../../shared/keyword-scan.js'
import type { AuthState, Connection, ScannedConnection } from '../../shared/types.js'

/** How many invites one cleanup run works through. Mirrors the main-process cap. */
const CLEANUP_PER_RUN = 80

export function Tools(props: { auth: AuthState }): JSX.Element {
  const { auth } = props

  // --- invite cleanup ---
  const [cleanupDays, setCleanupDays] = useState(30)
  const [cleanupMsg, setCleanupMsg] = useState<string | null>(null)
  const [cleanupRunning, setCleanupRunning] = useState(false)
  const [cleanupCount, setCleanupCount] = useState(0)

  // --- connections export ---
  const [connections, setConnections] = useState<Connection[]>([])
  const [connBusy, setConnBusy] = useState(false)
  const [connMsg, setConnMsg] = useState<string | null>(null)
  const [connWanted, setConnWanted] = useState(500)
  const [connFrom, setConnFrom] = useState('')
  const [connTo, setConnTo] = useState('')

  // --- keyword sweep ---
  const [keywords, setKeywords] = useState('')
  const [scanMax, setScanMax] = useState(50)
  const [scanning, setScanning] = useState(false)
  const [scanMsg, setScanMsg] = useState<string | null>(null)
  const [scanned, setScanned] = useState<ScannedConnection[]>([])
  const [scanLine, setScanLine] = useState<string | null>(null)
  const [matchesOnly, setMatchesOnly] = useState(true)

  useEffect(() => {
    void bridge.invoke('getStandaloneWithdrawn').then((list) => setCleanupCount(list.length))
    return bridge.on('withdraw:progress', (p) => {
      setCleanupMsg(p.message)
      setCleanupRunning(p.running)
      if (!p.running && p.total > 0) setCleanupCount(p.total)
    })
  }, [])

  // Live count while the connections list is being scrolled — 500 takes a while, so show progress.
  useEffect(() => {
    return bridge.on('connections:progress', (p) => {
      setConnMsg(`Scrolling your connections list… ${p.found} of ${p.target} so far.`)
    })
  }, [])

  // Live line for the sweep. Each profile is a real visit taking ten-odd seconds, so without this
  // the screen would sit silent for many minutes and look broken.
  useEffect(() => {
    return bridge.on('connections:scan', (p) => {
      setScanLine(
        `${p.done} of ${p.total} · ${p.name} — ${p.matched ? `match (${p.where})` : 'no mention'}`
      )
    })
  }, [])

  async function previewCleanup(): Promise<void> {
    setCleanupMsg('Scanning your sent invitations…')
    const res = await bridge.invoke('previewStaleInvites', cleanupDays)
    if (!res.ok) setCleanupMsg(res.reason ?? 'Could not scan.')
  }

  async function startCleanup(): Promise<void> {
    setCleanupMsg('Starting…')
    const res = await bridge.invoke('startWithdrawInvites', cleanupDays)
    if (!res.ok) setCleanupMsg(res.reason ?? 'Could not start.')
  }

  async function stopCleanup(): Promise<void> {
    await bridge.invoke('stopWithdrawInvites')
  }

  async function downloadCleanup(): Promise<void> {
    const list = await bridge.invoke('getStandaloneWithdrawn')
    if (list.length === 0) return
    const rows = [
      ['Name', 'Sent (ago)', 'Age (days)', 'Withdrawn at', 'Withdrawn'],
      ...list.map((w) => [
        w.name,
        w.sentAgo,
        String(w.ageDays),
        w.simulated ? '' : new Date(w.withdrawnAt).toLocaleString(),
        w.simulated ? 'no (preview)' : 'yes'
      ])
    ]
    downloadCsv('withdrawn-invites.csv', toCsv(rows))
  }

  /** Pull people from the connections list — name, headline, when you connected, profile link. */
  async function readConnections(): Promise<void> {
    setConnBusy(true)
    setConnections([])
    setScanned([]) // a fresh list invalidates any sweep of the previous one
    setConnMsg('Opening your connections list…')
    try {
      const fromMs = connFrom ? new Date(`${connFrom}T00:00:00`).getTime() : undefined
      // "To" is inclusive of the whole day, so run it to the last millisecond.
      const toMs = connTo ? new Date(`${connTo}T23:59:59.999`).getTime() : undefined
      const res = await bridge.invoke('readConnections', { max: connWanted, fromMs, toMs })
      if (!res.ok) {
        setConnMsg(res.reason ?? 'Could not read your connections.')
        return
      }
      const list = res.connections ?? []
      setConnections(list)
      const undated = res.undated ?? 0
      const filtered = !!(fromMs || toMs)
      setConnMsg(
        `Read ${list.length} connection${list.length === 1 ? '' : 's'}${filtered ? ' in that date range' : ''}.` +
          (undated > 0
            ? ` ${undated} were left out because LinkedIn did not show a connection date for them.`
            : '') +
          (!filtered && list.length < connWanted ? ' That appears to be everyone LinkedIn would load.' : '')
      )
    } finally {
      setConnBusy(false)
    }
  }

  async function downloadConnections(): Promise<void> {
    if (connections.length === 0) return
    const rows = [
      ['Name', 'Connected', 'Connected (date)', 'LinkedIn URL', 'Headline'],
      ...connections.map((c) => [
        c.name,
        c.connectedText,
        c.connectedAt ? new Date(c.connectedAt).toLocaleDateString() : '',
        c.url,
        c.headline
      ])
    ]
    downloadCsv('linkedin-connections.csv', toCsv(rows))
  }

  async function runScan(): Promise<void> {
    setScanning(true)
    setScanned([])
    setScanLine(null)
    setScanMsg('Opening the first profile…')
    try {
      const res = await bridge.invoke('scanConnectionsForKeywords', {
        connections,
        keywords,
        max: scanMax
      })
      if (!res.ok) {
        setScanMsg(res.reason ?? 'Could not run the sweep.')
        return
      }
      const list = res.results ?? []
      setScanned(list)
      const matched = list.filter((r) => r.hits.length > 0).length
      const unread = list.filter((r) => r.unread).length
      setScanMsg(
        `Opened ${res.visited ?? list.length} profile${(res.visited ?? 0) === 1 ? '' : 's'}. ` +
          `${matched} mentioned ${parseKeywords(keywords).join(' / ') || 'your keywords'}.` +
          (unread > 0 ? ` ${unread} could not be read and are marked in the CSV.` : '') +
          (res.stoppedEarly ? ` Stopped early: ${res.stoppedEarly}` : '')
      )
    } finally {
      setScanning(false)
      setScanLine(null)
    }
  }

  function downloadScan(): void {
    const rows = matchesOnly ? scanned.filter((r) => r.hits.length > 0) : scanned
    if (rows.length === 0) return
    const csv = [
      ['Name', 'Connected', 'LinkedIn URL', 'Headline', 'Matched', 'Keywords found', 'Where found', 'What it says'],
      ...rows.map((r) => [
        r.name,
        r.connectedText,
        r.url,
        r.headline,
        r.unread ? `could not read — ${r.unreadReason ?? 'unknown'}` : r.hits.length > 0 ? 'yes' : 'no',
        [...new Set(r.hits.map((h) => h.keyword))].join(', '),
        summariseHits(r.hits),
        r.hits.map((h) => `[${h.section}] ${h.snippet}`).join('\n')
      ])
    ]
    downloadCsv(matchesOnly ? 'connections-keyword-matches.csv' : 'connections-keyword-scan.csv', toCsv(csv))
  }

  const terms = parseKeywords(keywords)
  const matchCount = scanned.filter((r) => r.hits.length > 0).length
  const scanTarget = Math.min(connections.length, scanMax)

  if (!auth.loggedIn) {
    return (
      <>
        <div className="page-head">
          <div className="eyebrow">Tools</div>
          <h1>Account maintenance</h1>
        </div>
        <div className="card">
          <p className="field-hint" style={{ marginTop: 0 }}>
            These tools act on your own LinkedIn account, so they need you logged in. Finish the
            LinkedIn login on the Setup screen and come back.
          </p>
        </div>
      </>
    )
  }

  return (
    <>
      <div className="page-head">
        <div className="eyebrow">Tools</div>
        <h1>Account maintenance</h1>
        <p className="page-sub">
          Jobs you run on your own account, outside any campaign. Nothing here sends a message or a
          connection request.
        </p>
      </div>

      {/* --- invite cleanup --------------------------------------------------------------- */}
      <div className="card">
        <div className="card-head">
          <span className="card-title">Clean up pending invitations</span>
          <span className="card-num">01</span>
        </div>
        <p className="field-hint" style={{ marginTop: 0 }}>
          Withdraw old pending connection requests in one go — no campaign needed. A big pending
          backlog is itself a LinkedIn risk, so clearing it is good hygiene. Withdrawals are paced
          haphazardly, like a person scanning their list. It processes up to {CLEANUP_PER_RUN} per
          run, so run it again if you have more. Preview first to see what would go.
        </p>

        <label className="field">
          <span className="field-label">Withdraw invites this old or older</span>
          <div className="seg" style={{ flexWrap: 'wrap', gap: 8 }}>
            {[
              { label: '1 week+', days: 7 },
              { label: '2 weeks+', days: 14 },
              { label: '1 month+', days: 30 },
              { label: '2 months+', days: 60 },
              { label: '3 months+', days: 90 }
            ].map((s) => (
              <button
                key={s.days}
                className="seg-opt"
                aria-pressed={cleanupDays === s.days}
                onClick={() => setCleanupDays(s.days)}
                disabled={cleanupRunning}
                style={{ flex: '0 0 auto', minWidth: 0, padding: '8px 14px' }}
              >
                <div className="seg-opt-title" style={{ margin: 0, fontSize: 12.5 }}>
                  {cleanupDays === s.days ? '✓ ' : ''}
                  {s.label}
                </div>
              </button>
            ))}
          </div>
          <span className="field-hint">
            Each option withdraws that age <em>and older</em> — e.g. "1 month+" pulls invites sent a
            month ago, two months ago, three months ago, and so on.
          </span>
        </label>

        {cleanupMsg && (
          <div className={`notice ${cleanupRunning ? 'notice-warn' : 'notice-ok'}`} style={{ marginBottom: 12 }}>
            {cleanupRunning && <span className="spin" style={{ marginRight: 8, display: 'inline-block' }} />}
            {cleanupMsg}
          </div>
        )}

        <div className="btn-row">
          {cleanupRunning ? (
            <button className="btn btn-danger" onClick={stopCleanup}>
              Stop
            </button>
          ) : (
            <>
              <button className="btn" onClick={previewCleanup}>
                Preview (don't withdraw)
              </button>
              <button className="btn btn-primary" onClick={startCleanup}>
                Withdraw stale invites
              </button>
            </>
          )}
          {cleanupCount > 0 && (
            <button className="btn btn-ghost btn-sm" onClick={downloadCleanup}>
              Download list ({cleanupCount})
            </button>
          )}
        </div>
      </div>

      {/* --- connections export ----------------------------------------------------------- */}
      <div className="card">
        <div className="card-head">
          <span className="card-title">Export your connections</span>
          <span className="card-num">02</span>
        </div>
        <p className="field-hint" style={{ marginTop: 0 }}>
          Opens your LinkedIn connections list (newest first) and takes each person's name, headline,
          when you connected, and their profile link. It scrolls one page and visits nobody's profile.
        </p>
        <div className="btn-row" style={{ marginTop: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <label className="field-hint" style={{ margin: 0 }}>
            Connected from
            <input
              className="input"
              type="date"
              value={connFrom}
              onChange={(e) => setConnFrom(e.target.value)}
              style={{ marginLeft: 8, padding: '6px 8px' }}
            />
          </label>
          <label className="field-hint" style={{ margin: 0 }}>
            to
            <input
              className="input"
              type="date"
              value={connTo}
              onChange={(e) => setConnTo(e.target.value)}
              style={{ marginLeft: 8, padding: '6px 8px' }}
            />
          </label>
          <label className="field-hint" style={{ margin: 0 }}>
            Max
            <input
              className="input"
              type="number"
              min={1}
              max={2000}
              value={connWanted}
              onChange={(e) => setConnWanted(Math.max(1, Math.min(2000, Number(e.target.value) || 1)))}
              style={{ width: 90, marginLeft: 8, padding: '6px 8px' }}
            />
          </label>
          <button className="btn btn-primary" onClick={readConnections} disabled={connBusy || scanning}>
            {connBusy ? 'Reading…' : connFrom || connTo ? 'Get connections in range' : `Get last ${connWanted}`}
          </button>
          {connBusy && (
            <button className="btn btn-sm" onClick={() => void bridge.invoke('stopReadConnections')}>
              Stop
            </button>
          )}
          {connections.length > 0 && !connBusy && (
            <button className="btn btn-ghost btn-sm" onClick={downloadConnections}>
              Download CSV ({connections.length})
            </button>
          )}
        </div>
        {(connFrom || connTo) && (
          <span className="field-hint" style={{ display: 'block', marginTop: 8 }}>
            Uses the exact "Connected on …" date LinkedIn shows for each person. Anyone whose card
            shows no date is left out of a filtered export and reported separately.
          </span>
        )}
        {connMsg && (
          <div className="notice notice-ok" style={{ marginTop: 12, marginBottom: 0 }}>
            {connMsg}
          </div>
        )}
        {connections.length > 0 && scanned.length === 0 && (
          <div className="rows" style={{ marginTop: 12, maxHeight: 280, overflowY: 'auto' }}>
            {connections.slice(0, 25).map((c) => (
              <div
                key={c.url}
                className="row"
                style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'baseline' }}
              >
                <span style={{ minWidth: 0 }}>
                  <span className="row-name">{c.name}</span>
                  {c.connectedText && <span className="row-sub"> · {c.connectedText}</span>}
                  {c.headline && <div className="row-sub">{c.headline}</div>}
                  <div className="row-sub" style={{ wordBreak: 'break-all' }}>
                    {c.url}
                  </div>
                </span>
                <button
                  className="btn btn-ghost btn-sm"
                  style={{ flex: 'none' }}
                  onClick={() => void bridge.invoke('openExternal', c.url)}
                >
                  Open ↗
                </button>
              </div>
            ))}
            {connections.length > 25 && (
              <div className="row row-sub">…and {connections.length - 25} more in the CSV.</div>
            )}
          </div>
        )}
      </div>

      {/* --- keyword sweep ---------------------------------------------------------------- */}
      <div className="card">
        <div className="card-head">
          <span className="card-title">Find keywords in those profiles</span>
          <span className="card-num">03</span>
        </div>
        <p className="field-hint" style={{ marginTop: 0 }}>
          Opens each connection's profile one at a time, reads it, and keeps the ones that mention
          your keywords — telling you <em>where</em> each mention is, so "Salesforce in their current
          role" and "Salesforce in a 2016 certificate" don't look the same on the list.
        </p>

        <div className="notice notice-warn" style={{ marginTop: 12 }}>
          <strong>This one really visits profiles.</strong> The export above reads a single list page
          and nobody's profile. This opens one page per person, which is the most volume-sensitive
          thing the tool does, so every visit is counted against your daily profile-view budget and
          paced ten to twenty seconds apart. Fifty profiles takes roughly fifteen minutes. It stops
          on its own when the day's budget runs out and tells you how far it got.
        </div>

        <label className="field" style={{ marginTop: 14 }}>
          <span className="field-label">Keywords to look for</span>
          <textarea
            value={keywords}
            onChange={(e) => setKeywords(e.target.value)}
            rows={2}
            placeholder="Salesforce, Marketing Cloud, Data Cloud"
            disabled={scanning}
          />
          <span className="field-hint">
            Separate with commas or new lines. A space does <em>not</em> separate, so "Marketing
            Cloud" stays one phrase rather than matching every profile that says "cloud". Matching
            ignores case and only counts whole words, so "SAP" will not match "sapphire".
            {terms.length > 0 && (
              <>
                <br />
                Looking for: <strong>{terms.join(' · ')}</strong>
              </>
            )}
          </span>
        </label>

        <div className="btn-row" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
          <label className="field-hint" style={{ margin: 0 }}>
            Open at most
            <input
              className="input"
              type="number"
              min={1}
              max={2000}
              value={scanMax}
              onChange={(e) => setScanMax(Math.max(1, Math.min(2000, Number(e.target.value) || 1)))}
              style={{ width: 80, marginLeft: 8, padding: '6px 8px' }}
              disabled={scanning}
            />
            <span style={{ marginLeft: 8 }}>profiles</span>
          </label>
          <button
            className="btn btn-primary"
            onClick={runScan}
            disabled={scanning || connections.length === 0 || terms.length === 0}
          >
            {scanning ? 'Sweeping…' : `Sweep ${scanTarget} profile${scanTarget === 1 ? '' : 's'}`}
          </button>
          {scanning && (
            <button className="btn btn-danger btn-sm" onClick={() => void bridge.invoke('stopScanConnections')}>
              Stop
            </button>
          )}
          {scanned.length > 0 && !scanning && (
            <>
              <label className="check" style={{ margin: 0 }}>
                <input
                  type="checkbox"
                  checked={matchesOnly}
                  onChange={(e) => setMatchesOnly(e.target.checked)}
                />
                <span>Matches only</span>
              </label>
              <button className="btn btn-ghost btn-sm" onClick={downloadScan}>
                Download CSV ({matchesOnly ? matchCount : scanned.length})
              </button>
            </>
          )}
        </div>

        {connections.length === 0 && (
          <span className="field-hint" style={{ display: 'block' }}>
            Read your connections above first — this sweeps that list.
          </span>
        )}

        {scanning && scanLine && (
          <div className="notice notice-warn" style={{ marginTop: 12, marginBottom: 0 }}>
            <span className="spin" style={{ marginRight: 8, display: 'inline-block' }} />
            {scanLine}
          </div>
        )}
        {scanMsg && !scanning && (
          <div className="notice notice-ok" style={{ marginTop: 12, marginBottom: 0 }}>
            {scanMsg}
          </div>
        )}

        {scanned.length > 0 && (
          <div className="rows" style={{ marginTop: 12, maxHeight: 420, overflowY: 'auto' }}>
            {scanned
              .filter((r) => (matchesOnly ? r.hits.length > 0 : true))
              .slice(0, 40)
              .map((r) => (
                <div key={r.url} className="row" style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <span style={{ minWidth: 0 }}>
                    <span className="row-name">{r.name}</span>
                    {r.unread ? (
                      <span className="row-sub"> · could not read ({r.unreadReason})</span>
                    ) : r.hits.length === 0 ? (
                      <span className="row-sub"> · no mention</span>
                    ) : null}
                    {r.headline && <div className="row-sub">{r.headline}</div>}
                    {r.hits.map((h, i) => (
                      <div key={`${h.keyword}-${h.section}-${i}`} className="row-sub" style={{ marginTop: 3 }}>
                        <strong style={{ color: 'var(--amber)' }}>{h.section}</strong> — {h.snippet}
                      </div>
                    ))}
                  </span>
                  <button
                    className="btn btn-ghost btn-sm"
                    style={{ flex: 'none' }}
                    onClick={() => void bridge.invoke('openExternal', r.url)}
                  >
                    Open ↗
                  </button>
                </div>
              ))}
            {scanned.filter((r) => (matchesOnly ? r.hits.length > 0 : true)).length > 40 && (
              <div className="row row-sub">…and more in the CSV.</div>
            )}
          </div>
        )}
      </div>
    </>
  )
}
