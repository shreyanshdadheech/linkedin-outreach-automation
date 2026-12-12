// The activity log — a terminal-style readout of everything the runner and governor
// have done. During a dry run this is the whole point: it shows exactly what would have
// been sent, to whom, in what order, without a single LinkedIn action taken.

import { useState } from 'react'
import { bridge } from '../bridge.js'
import { logTime } from '../format.js'
import type { LogEntry } from '../../shared/types.js'


/** The whole log as plain text, oldest first — the natural order for pasting somewhere else. */
export function formatLogText(logs: LogEntry[], nameById?: Map<string, string>): string {
  return logs
    .map((e) => {
      const label = nameById && e.campaignId ? nameById.get(e.campaignId) : undefined
      return `${logTime(e.at)}  ${e.level.toUpperCase().padEnd(5)} ${label ? `[${label}] ` : ''}${e.message}`
    })
    .join('\n')
}

export function Activity(props: {
  logs: LogEntry[]
  /** When given, a full multi-campaign view labels each line with its campaign name. */
  nameById?: Map<string, string>
  title?: string
  /** When set, "Reveal debug log" exports THIS campaign's log; otherwise the full one. */
  campaignId?: string
}): JSX.Element {
  const logs = [...props.logs].reverse()
  const [copied, setCopied] = useState(false)
  const [inspecting, setInspecting] = useState(false)
  const [preview, setPreview] = useState<string | null>(null)

  async function copyAll(): Promise<void> {
    await navigator.clipboard.writeText(formatLogText(props.logs, props.nameById))
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  /** Show exactly what the tool would use to personalize a message for the profile currently
   * open in the LinkedIn window. Read-only — this is how you check the profile-derived
   * personalization on real people without running a campaign. */
  async function previewPersonalization(): Promise<void> {
    setPreview('Reading…')
    const res = await bridge.invoke('previewPersonalization')
    setPreview(res.ok ? res.text ?? '' : res.reason ?? 'Could not read the profile.')
  }

  /** Read whatever page is open in the LinkedIn window and write it into the log. Read-only:
   * it navigates nothing and clicks nothing — you drive the browser, it just looks. */
  async function inspect(): Promise<void> {
    setInspecting(true)
    try {
      // Pass the campaign so the inspection is written into THIS campaign's activity log (not only
      // the global one) — it's most useful right next to the run you're debugging.
      const report = await bridge.invoke('inspectCurrentPage', props.campaignId)
      await navigator.clipboard.writeText(report).catch(() => undefined)
    } finally {
      setInspecting(false)
    }
  }

  return (
    <>
      <div className="page-head" style={{ position: 'relative' }}>
        <div className="eyebrow">Activity</div>
        <h1>{props.title ?? 'What the tool is doing'}</h1>
        <p className="page-sub">
          Every action, decision, and safety check, newest first. On a dry run, this is your preview of
          exactly what a live campaign would send.
        </p>
        <div style={{ position: 'absolute', top: 0, right: 0, display: 'flex', gap: 8 }}>
          <button
            className="btn btn-sm"
            onClick={() => void previewPersonalization()}
            title="Show what the tool would use to personalize a message, from the LinkedIn profile you currently have open. Read-only."
          >
            Preview personalization
          </button>
          <button
            className="btn btn-sm"
            onClick={() => void inspect()}
            disabled={inspecting}
            title="Read whatever page is currently open in the LinkedIn window and write what it finds into this log. Read-only — it does not navigate or click anything."
          >
            {inspecting ? 'Reading…' : 'Inspect current page'}
          </button>
          <button
            className="btn btn-sm"
            onClick={() => void copyAll()}
            disabled={props.logs.length === 0}
            title="Copy the entire activity log to the clipboard"
          >
            {copied ? 'Copied ✓' : 'Copy log'}
          </button>
          <button
            className="btn btn-sm"
            onClick={() => void bridge.invoke('revealLogs', props.campaignId)}
            title={
              props.campaignId
                ? "Open this campaign's debug log on disk — you can send it over when something goes wrong"
                : 'Open the full cross-campaign debug log on disk'
            }
          >
            Reveal debug log
          </button>
        </div>
      </div>

      {preview !== null && (
        <div className="notice" style={{ marginBottom: 14, whiteSpace: 'pre-wrap', fontSize: 13 }}>
          <strong>What the tool would personalize with:</strong>
          <div style={{ marginTop: 8 }}>{preview}</div>
          <button className="btn btn-ghost btn-sm" style={{ marginTop: 10 }} onClick={() => setPreview(null)}>
            Close
          </button>
        </div>
      )}

      <div className="log">
        {logs.length === 0 ? (
          <div className="log-line">
            <span className="log-time">--:--:--</span>
            <span className="log-info">Nothing yet.</span>
          </div>
        ) : (
          logs.map((entry, i) => {
            const label = props.nameById && entry.campaignId ? props.nameById.get(entry.campaignId) : undefined
            return (
              <div className={`log-line${entry.segment ? ' log-segment' : ''}`} key={i}>
                <span className="log-time">{logTime(entry.at)}</span>
                <span className={`log-${entry.level}`}>
                  {label && <span className="log-campaign">{label}</span>}
                  {entry.message}
                </span>
              </div>
            )
          })
        )}
      </div>
    </>
  )
}
