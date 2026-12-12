// The live sending dashboard: run/stop controls, the halt banner (must be cleared by a
// human), progress, the prospect roster, and the inline review queue for drafts that
// were held back. This is where a running campaign is watched.

import { useEffect, useState, type CSSProperties } from 'react'
import { bridge } from '../bridge.js'
import { noteLimitFor } from '../../shared/types.js'
import { downloadCsv, safeName, toCsv } from '../download.js'
import { fmtTokens, logTime } from '../format.js'
import { Activity, formatLogText } from './Activity.js'
import { groupedOrder, matchesFilter, rosterCounts, rowDetailFor, type RosterFilter } from '../../shared/roster.js'
import { campaignActionsOf, CONNECTION_NOTE_LIMIT_LINKEDIN_MAX } from '../../shared/types.js'
import {
  CONTEXT_SECTIONS,
  buildContextPrompt,
  composeCampaignContext,
  contextToConfig,
  looksLikeThePrompt,
  parseCampaignContext
} from '../../shared/campaign-context.js'
import { dispositionCard } from '../../shared/dispositions.js'
import type { AiUsageSummary, Campaign, LimitUsage, LogEntry, Prospect } from '../../shared/types.js'
import { formatResumeTime } from '../../shared/schedule.js'

/** Every possible filter tab. `needs` marks which campaign action a tab is relevant to, so a
 * likes-only campaign never shows "Invites sent" and a messaging-only one never shows "Liked". */
const TAB_DEFS: Array<{ key: RosterFilter; label: string; needs?: 'connect' | 'message' | 'likes' | 'comments' }> = [
  { key: 'all', label: 'All' },
  { key: 'invites', label: 'Invites sent', needs: 'connect' },
  { key: 'messages', label: 'Messages sent', needs: 'message' },
  { key: 'liked', label: 'Liked', needs: 'likes' },
  { key: 'commented', label: 'Commented', needs: 'comments' },
  { key: 'queued', label: 'Queued' },
  { key: 'review', label: 'Review' },
  { key: 'skipped', label: 'Skipped' },
  { key: 'failed', label: 'Failed' },
  { key: 'blocked', label: 'Blocked' }
]

/** Columns the user can pick from when exporting the prospect results. */
const EXPORT_COLUMNS: Array<{ key: string; label: string; get: (p: Prospect) => string }> = [
  { key: 'name', label: 'Name', get: (p) => p.name },
  { key: 'title', label: 'Title', get: (p) => p.title },
  { key: 'company', label: 'Company', get: (p) => p.company },
  { key: 'linkedinUrl', label: 'LinkedIn URL', get: (p) => p.linkedinUrl },
  { key: 'status', label: 'Status', get: (p) => p.status },
  { key: 'state', label: 'Connection state', get: (p) => p.state },
  {
    key: 'message',
    label: 'Message',
    get: (p) => (p.state === 'not-connected' ? p.connectionNote : p.directMessage) ?? ''
  },
  { key: 'confidence', label: 'Confidence', get: (p) => (p.confidence != null ? String(p.confidence) : '') },
  { key: 'reviewReason', label: 'Note / reason', get: (p) => p.reviewReason ?? '' },
  { key: 'sentAt', label: 'Sent at', get: (p) => (p.sentAt ? new Date(p.sentAt).toLocaleString() : '') }
]

interface Progress {
  done: number
  total: number
  waitingUntil: number | null
  note: string
}

const STATUS_TAG: Record<Prospect['status'], string> = {
  pending: 'tag-pending',
  'needs-review': 'tag-review',
  sending: 'tag-sending',
  sent: 'tag-sent',
  skipped: 'tag-skipped',
  failed: 'tag-failed',
  blocked: 'tag-skipped'
}

const STATUS_LABEL: Record<Prospect['status'], string> = {
  pending: 'queued',
  'needs-review': 'review',
  sending: 'working',
  sent: 'sent',
  skipped: 'skipped',
  failed: 'failed',
  blocked: 'recently cancelled'
}

export function Dashboard(props: {
  campaign: Campaign
  prospects: Prospect[]
  usage: LimitUsage | null
  progress: Progress | null
  running: boolean
  logs: LogEntry[]
  onRefresh: () => void
  /** The working-hours zone, so an automatic resume time reads in the user's own clock. */
  timeZone?: string
}): JSX.Element {
  const { campaign, prospects, usage, progress, running, logs } = props
  const [msg, setMsg] = useState<string | null>(null)
  const [flash, setFlash] = useState<string | null>(null)
  const [modal, setModal] = useState<'export' | 'activity' | null>(null)
  const [filter, setFilter] = useState<RosterFilter>('all')
  const [showSent, setShowSent] = useState(false)
  const [copiedLog, setCopiedLog] = useState(false)
  /** Open the settings editor. Only offered while the campaign is not sending. */
  const [editing, setEditing] = useState(false)

  const rc = rosterCounts(prospects)
  const actions = campaignActionsOf(campaign.config)
  // A generic campaign's note is the user's own template, so LinkedIn's real 300 applies. Anything
  // the model writes stays on the tighter target it is prompted to.
  const noteMax = noteLimitFor(campaign.config)
  // Anyone needing a human: a held message draft, OR a held public comment.
  const reviewQueue = prospects.filter((p) => p.status === 'needs-review' || !!p.pendingComment)
  const halted = usage?.halted ?? false

  // The roster in display order: review first, then the one being worked, then the queue.
  const ordered = groupedOrder(prospects)
  const sentRows = ordered.filter((p) => p.status === 'sent')
  const visible =
    filter === 'all' ? ordered.filter((p) => p.status !== 'sent') : ordered.filter((p) => matchesFilter(p, filter))
  // ↑/↓ reorder applies to the still-queued rows only; first/last is judged within that group.
  // Must match store.moveProspect's own notion of "queued" (pending OR sending), or an arrow can
  // look enabled and then do nothing visible.
  const queueIds = ordered.filter((p) => p.status === 'pending' || p.status === 'sending').map((p) => p.id)

  async function copyLog(): Promise<void> {
    await navigator.clipboard.writeText(formatLogText(logs))
    setCopiedLog(true)
    setTimeout(() => setCopiedLog(false), 2000)
  }

  // Tick once a second while the runner is waiting, so the "next in ~Ns" countdown
  // actually counts down live instead of only updating on Refresh.
  const [, forceTick] = useState(0)
  const waitingUntil = progress?.waitingUntil ?? null
  useEffect(() => {
    if (!running || !waitingUntil || waitingUntil <= Date.now()) return
    const id = setInterval(() => forceTick((t) => t + 1), 1000)
    return () => clearInterval(id)
  }, [running, waitingUntil])

  // A transient state between clicking Start and the runner's first progress event, so the
  // button gives immediate feedback instead of looking dead while the campaign spins up.
  const [starting, setStarting] = useState(false)
  useEffect(() => {
    if (running) {
      setStarting(false)
      return
    }
    if (!starting) return
    // Safety net: never let the button get stuck on "Starting…" if no progress arrives.
    const id = setTimeout(() => setStarting(false), 10_000)
    return () => clearTimeout(id)
  }, [running, starting])

  async function start(): Promise<void> {
    setMsg(null)
    setFlash(null)
    setStarting(true)
    const res = await bridge.invoke('startCampaign', campaign.id)
    if (!res.ok) {
      setMsg(res.reason ?? 'Could not start.')
      setStarting(false)
    }
    props.onRefresh()
  }

  async function pause(): Promise<void> {
    await bridge.invoke('pauseCampaign', campaign.id)
    setStarting(false)
    setFlash('Campaign paused — you can resume it any time.')
    props.onRefresh()
  }

  async function stopFully(): Promise<void> {
    await bridge.invoke('stopCampaignFully', campaign.id)
    setStarting(false)
    setFlash('Campaign stopped.')
    props.onRefresh()
  }

  async function restart(): Promise<void> {
    setMsg(null)
    setFlash(null)
    setStarting(true)
    const res = await bridge.invoke('restartCampaign', campaign.id)
    if (!res.ok) {
      setMsg(res.reason ?? 'Could not restart.')
      setStarting(false)
    } else {
      setFlash('Campaign restarted — picking up where it left off.')
    }
    props.onRefresh()
  }

  async function clearHalt(): Promise<void> {
    await bridge.invoke('clearHalt')
    props.onRefresh()
  }

  async function openLinkedIn(): Promise<void> {
    await bridge.invoke('showLinkedInWindow')
  }

  return (
    <>
      <div className="page-head" style={{ position: 'relative' }}>
        <div className="eyebrow">
          Campaign ·{' '}
          {campaign.config.type === 'transcript'
            ? 'transcript-contextual'
            : campaign.config.type === 'pitch'
              ? 'product pitch'
              : 'generic'}
          {campaign.config.dryRun ? ' · DRY RUN' : ''}
        </div>
        <h1>{campaign.config.name}</h1>
        <p className="page-sub">{campaign.config.goal}</p>
        {/* What this campaign is set up to do, so it's clear at a glance. */}
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
          {actions.connect && <span className="tag tag-sent">Connection requests</span>}
          {actions.message && <span className="tag tag-sent">Messages</span>}
          {actions.likes && <span className="tag tag-pending">Likes</span>}
          {actions.comments && <span className="tag tag-review">Comments</span>}
        </div>
        <button
          className="btn btn-sm"
          onClick={() => setModal('export')}
          style={{ position: 'absolute', top: 0, right: 0 }}
          title="Export the prospect list as a CSV"
        >
          ⬇ Export
        </button>
      </div>

      {/* A DRY RUN LOOKS EXACTLY LIKE A REAL ONE on this page — rows go to "sent", counts climb,
          the activity log fills up. It has now been mistaken for a live run twice, so it says so
          plainly rather than as a suffix in the header. */}
      {campaign.config.dryRun && (
        <div className="notice" style={{ background: 'var(--panel)', border: '1px solid var(--amber-dim)' }}>
          <strong>Dry run — nothing is being sent.</strong> No LinkedIn window opens and no
          connection request, message, like or comment reaches anyone. Rows still move to "sent" so
          you can see what the campaign would do. Pause it and use <em>Edit settings</em> above to
          turn <em>Dry run</em> off and run this same campaign for real.
        </div>
      )}

      {/* WHY IT STOPPED. A paused campaign used to show only Resume/Stop, so a run that ended for a
          perfectly good reason — the daily invite cap, a usage limit, the connection dropping — was
          indistinguishable from one that had simply died. The reason is stored on the campaign;
          this shows it. */}
      {!halted && campaign.status === 'paused' && (campaign.haltReason || campaign.autoResume) && (
        <div className="notice notice-warn">
          <strong>Paused.</strong> {campaign.haltReason}
          {campaign.autoResume && (
            <>
              {' '}
              Resumes by itself{' '}
              {formatResumeTime(campaign.autoResume.at, props.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, Date.now())}.
            </>
          )}
        </div>
      )}

      {halted && (
        <div className="notice notice-err">
          <strong>Safety stop active.</strong> {usage?.haltReason}
          <div style={{ marginTop: 10, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn btn-sm" onClick={openLinkedIn}>
              Open LinkedIn window
            </button>
            <button className="btn btn-sm" onClick={clearHalt}>
              I've addressed it — clear the stop
            </button>
            <button className="btn btn-sm btn-danger" onClick={stopFully}>
              Stop campaign
            </button>
          </div>
        </div>
      )}

      {campaign.config.dryRun && (
        <div className="notice notice-warn">
          Dry run: this executes everything and sends nothing. Watch the activity log to see exactly what it
          would do, then create a live campaign when you're happy.
        </div>
      )}

      <div className="card">
        <div className="card-head">
          <span className="card-title">Controls</span>
          <span className="card-num">
            {[
              actions.connect && `${rc.invites} INVITES`,
              actions.message && `${rc.messages} MESSAGES`,
              actions.likes && `${rc.liked} LIKED`,
              actions.comments && `${rc.commented} COMMENTED`,
              `${rc.queued} QUEUED`,
              `${rc.all} TOTAL`
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </div>

        <div className="btn-row">
          {running ? (
            // Pause = stop after the current prospect, keep it resumable.
            <button className="btn btn-warn" onClick={pause}>
              Pause
            </button>
          ) : starting ? (
            <button className="btn btn-primary" disabled>
              Starting campaign…
            </button>
          ) : campaign.status === 'stopped' || campaign.status === 'done' ? (
            // A stopped/finished campaign can be brought back to life in place — same prospects,
            // failed ones re-queued, nobody messaged twice.
            <button className="btn btn-primary" onClick={restart} disabled={halted}>
              Restart campaign
            </button>
          ) : (
            <button className="btn btn-primary" onClick={start} disabled={halted}>
              {campaign.status === 'paused' || rc.invites + rc.messages > 0 ? 'Resume campaign' : 'Start campaign'}
            </button>
          )}
          {/* The tool paused it and will pick it back up; this makes it a pause of your own instead,
              which waits for you. */}
          {!running && campaign.status === 'paused' && campaign.autoResume && (
            <button className="btn" onClick={() => void bridge.invoke('pauseCampaign', campaign.id).then(props.onRefresh)}>
              Keep paused
            </button>
          )}
          {/* Stop for good — available whenever the campaign is running, paused, or halted. */}
          {(running || campaign.status === 'running' || campaign.status === 'paused' || campaign.status === 'halted') && (
            <button className="btn btn-danger" onClick={stopFully}>
              Stop campaign
            </button>
          )}
          {/* Change how the campaign writes without rebuilding it. Hidden while it is sending:
              the runner reads the config per prospect, so a mid-run edit would split one run
              across two briefs. */}
          {!running && campaign.status !== 'running' && (
            <button className="btn" onClick={() => setEditing((v) => !v)}>
              {editing ? 'Close settings' : 'Edit settings'}
            </button>
          )}
          <button
            className="btn btn-ghost"
            onClick={() => {
              props.onRefresh()
              setFlash('Refreshed — prospect statuses and limits are up to date.')
            }}
          >
            Refresh
          </button>
        </div>

        {flash && <div className="notice notice-ok" style={{ marginTop: 14, marginBottom: 0 }}>{flash}</div>}
        {msg && <div className="notice notice-err" style={{ marginTop: 14, marginBottom: 0 }}>{msg}</div>}

        {running && progress && (
          <div style={{ marginTop: 16 }}>
            <div className="progress-note">
              <span className="spin" />
              {progress.note || 'Working…'}
              {progress.waitingUntil && progress.waitingUntil > Date.now() && (
                <span style={{ color: 'var(--muted-dim)' }}>
                  · next in ~{Math.max(0, Math.round((progress.waitingUntil - Date.now()) / 1000))}s
                </span>
              )}
            </div>
          </div>
        )}
      </div>

      {editing && !running && campaign.status !== 'running' && (
        <EditCampaign
          campaign={campaign}
          onCancel={() => setEditing(false)}
          onSaved={(stale) => {
            setEditing(false)
            props.onRefresh()
            setFlash(
              'Settings saved. They apply to everyone still queued.' +
                (stale > 0
                  ? ` ${stale} draft${stale === 1 ? '' : 's'} already written predate the change — each offers "Update with new instructions" in the review queue.`
                  : '')
            )
          }}
        />
      )}

      {reviewQueue.length > 0 && (
        <div className="card" style={{ borderColor: 'var(--amber-dim)' }}>
          <div className="card-head">
            <span className="card-title">Review queue</span>
            <span className="card-num">{reviewQueue.length} HELD</span>
          </div>
          <p className="field-hint" style={{ marginTop: 0 }}>
            These drafts were held back — a check flagged them, or the model wasn't confident. Edit if needed,
            then approve or skip. Nothing here was sent.
          </p>
          {reviewQueue.map((p) =>
            p.pendingComment ? (
              <CommentReviewItem key={p.id} prospect={p} onDone={props.onRefresh} />
            ) : (
              <ReviewItem key={p.id} prospect={p} noteMax={noteMax} onDone={props.onRefresh} />
            )
          )}
        </div>
      )}

      <div className="card">
        <div className="card-head">
          <span className="card-title">Prospects</span>
          <span className="card-num">{prospects.length}</span>
        </div>
        {!running && (
          <p className="field-hint" style={{ marginTop: 0 }}>
            Reorder the queue, remove anyone you don't want, edit a drafted message, or add extra context
            for the AI. Editing is available while the campaign is stopped.
          </p>
        )}
        {prospects.length > 0 && (
          <div className="seg" style={{ flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
            {/* 'Blocked' is a rare state, so it only appears when it has rows — but never yank it
                out from under the user while they're standing on it (that would leave an empty
                list with no tab selected). */}
            {TAB_DEFS.filter((t) => {
              // Only show a tab whose action this campaign actually does.
              if (t.needs && !actions[t.needs]) return false
              // 'Blocked' is rare — hide until it has rows (unless the user is standing on it).
              if (t.key === 'blocked' && rc.blocked === 0 && filter !== 'blocked') return false
              return true
            }).map((t) => (
              <button
                key={t.key}
                className="seg-opt"
                aria-pressed={filter === t.key}
                onClick={() => setFilter(t.key)}
                style={{ flex: '0 0 auto', minWidth: 0, padding: '6px 10px' }}
                title={`Show only: ${t.label.toLowerCase()}`}
              >
                <div className="seg-opt-title" style={{ margin: 0, fontSize: 12 }}>
                  {t.label} · {rc[t.key]}
                </div>
              </button>
            ))}
          </div>
        )}
        {prospects.length === 0 ? (
          <div className="empty">No prospects in this campaign.</div>
        ) : visible.length === 0 && (filter !== 'all' || sentRows.length === 0) ? (
          <div className="empty">Nothing here for this filter yet.</div>
        ) : (
          // A long roster gets its OWN scroll area so you don't have to scroll past hundreds of
          // people to reach the Activity/usage sections below — the list scrolls inside this box,
          // the page scrolls everywhere else. Short lists stay inline (no awkward mini-scrollbar).
          <div
            className="rows"
            style={
              visible.length > 8
                ? { maxHeight: '60vh', overflowY: 'auto', paddingRight: 6, overscrollBehavior: 'contain' }
                : undefined
            }
          >
            {visible.map((p) => (
              <ProspectRow
                key={p.id}
                prospect={p}
                noteMax={noteMax}
                filter={filter}
                editable={!running}
                isFirst={queueIds[0] === p.id}
                isLast={queueIds[queueIds.length - 1] === p.id}
                onRefresh={props.onRefresh}
              />
            ))}
          </div>
        )}
        {/* The sent pile, tucked away: done is done — the working view stays focused on what's
            live. Expand it (or use the Invites/Messages tabs) to look back at what went out. */}
        {filter === 'all' && sentRows.length > 0 && (
          <div style={{ marginTop: visible.length > 0 ? 12 : 0 }}>
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => setShowSent((v) => !v)}
              title={showSent ? 'Collapse the sent list' : 'Show everyone who has been sent to'}
            >
              {showSent ? '▾' : '▸'} Sent · {sentRows.length}
            </button>
            {showSent && (
              <div className="rows" style={{ marginTop: 8 }}>
                {sentRows.map((p) => (
                  <ProspectRow
                    noteMax={noteMax}
                    filter={filter}
                    key={p.id}
                    prospect={p}
                    editable={!running}
                    isFirst
                    isLast
                    onRefresh={props.onRefresh}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <AiUsageCard campaignId={campaign.id} refreshKey={prospects.length + rc.invites + rc.messages} />

      {/* Activity preview — a compact window into the log; click to open it full-screen. */}
      <div className="card">
        <div className="card-head">
          <span className="card-title">Activity</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => void copyLog()}
              disabled={logs.length === 0}
              title="Copy the entire activity log to the clipboard"
            >
              {copiedLog ? 'Copied ✓' : 'Copy'}
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => setModal('activity')}>
              Open full log ↗
            </button>
          </div>
        </div>
        <div className="log log-preview" onClick={() => setModal('activity')} style={{ cursor: 'pointer' }}>
          {logs.length === 0 ? (
            <div className="log-line">
              <span className="log-time">--:--:--</span>
              <span className="log-info">Nothing yet.</span>
            </div>
          ) : (
            [...logs]
              .slice(-6)
              .reverse()
              .map((entry, i) => (
                <div className={`log-line${entry.segment ? ' log-segment' : ''}`} key={i}>
                  <span className="log-time">{logTime(entry.at)}</span>
                  <span className={`log-${entry.level}`}>{entry.message}</span>
                </div>
              ))
          )}
        </div>
      </div>

      {modal === 'export' && (
        <div className="modal-backdrop" onClick={() => setModal(null)}>
          <div className="modal modal-wide" style={{ position: 'relative' }} onClick={(e) => e.stopPropagation()}>
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => setModal(null)}
              title="Close"
              style={{ position: 'absolute', top: 14, right: 14, zIndex: 2 }}
            >
              ✕
            </button>
            <ExportCard campaign={campaign} prospects={prospects} />
          </div>
        </div>
      )}

      {modal === 'activity' && (
        <div className="modal-backdrop" onClick={() => setModal(null)}>
          <div className="modal modal-full" onClick={(e) => e.stopPropagation()}>
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => setModal(null)}
              title="Close"
              style={{ position: 'absolute', top: 12, right: 12, zIndex: 2 }}
            >
              ✕
            </button>
            <Activity logs={logs} campaignId={campaign.id} />
          </div>
        </div>
      )}
    </>
  )
}

/** Compact token counts: 1234 → "1.2k", 1234567 → "1.23M". */
const KIND_LABEL: Record<string, string> = {
  'draft-note': 'Connection notes',
  'draft-message': 'Messages',
  'draft-reply': 'Thread replies',
  'draft-comment': 'Post comments',
  'judge-posts': 'Judging posts',
  other: 'Other'
}

/**
 * What this campaign has cost in AI tokens, per call type and per lead. The numbers come verbatim
 * from the drafting CLI's own reporting — nothing here is estimated. The Codex CLI does not report
 * token counts at all, so rather than showing a zero as if it had been measured, the card says the
 * counts are unavailable and reports calls only.
 */
function AiUsageCard(props: { campaignId: string; refreshKey: number }): JSX.Element | null {
  const [usage, setUsage] = useState<AiUsageSummary | null>(null)
  const [reportsUsage, setReportsUsage] = useState(true)
  const [providerLabel, setProviderLabel] = useState('the drafting CLI')
  const [open, setOpen] = useState(false)

  useEffect(() => {
    void bridge.invoke('getAiUsage', props.campaignId).then(setUsage)
  }, [props.campaignId, props.refreshKey])

  useEffect(() => {
    void bridge.invoke('getAppState').then((state) => {
      setReportsUsage(state.aiReportsUsage)
      setProviderLabel(state.aiProviderLabel)
    })
  }, [])

  if (!usage || usage.totalCalls === 0) return null
  const total = usage.inputTokens + usage.outputTokens

  if (!reportsUsage) {
    return (
      <div className="card">
        <div className="card-head">
          <span className="card-title">AI usage</span>
          <span className="card-num">{usage.totalCalls} CALLS</span>
        </div>
        <p className="field-hint" style={{ margin: 0 }}>
          {providerLabel} doesn't report token counts, so there is nothing to show beyond the number of
          calls. Nothing here is estimated.
        </p>
      </div>
    )
  }

  return (
    <div className="card">
      <div className="card-head">
        <span className="card-title">AI usage</span>
        <span className="card-num">
          {fmtTokens(total)} TOKENS · {usage.totalCalls} CALLS
        </span>
      </div>

      <div className="rows">
        <div className="row" style={{ display: 'flex', gap: 18, flexWrap: 'wrap', fontSize: 13 }}>
          <span>
            <strong>{fmtTokens(usage.inputTokens)}</strong> <span className="row-sub">in</span>
          </span>
          <span>
            <strong>{fmtTokens(usage.outputTokens)}</strong> <span className="row-sub">out</span>
          </span>
          <span>
            <strong>{fmtTokens(usage.cacheReadTokens)}</strong> <span className="row-sub">cached</span>
          </span>
          <span className="row-sub">
            {(total / Math.max(1, usage.byProspect.length)).toFixed(0)} tokens per lead avg
          </span>
        </div>
      </div>

      {usage.byKind.length > 0 && (
        <div style={{ marginTop: 10, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {usage.byKind.map((k) => (
            <span key={k.kind} className="tag tag-pending" title={`${k.calls} call${k.calls === 1 ? '' : 's'}`}>
              {KIND_LABEL[k.kind] ?? k.kind}: {fmtTokens(k.inputTokens + k.outputTokens)}
            </span>
          ))}
        </div>
      )}

      <div style={{ marginTop: 12 }}>
        <button className="btn btn-ghost btn-sm" onClick={() => setOpen((v) => !v)}>
          {open ? '▾' : '▸'} Per lead · {usage.byProspect.length}
        </button>
        {open && (
          <div className="rows" style={{ marginTop: 8 }}>
            {usage.byProspect.map((p) => (
              <div key={p.prospectId} className="row" style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                <span style={{ minWidth: 0 }}>
                  <span className="row-name">{p.name}</span>
                  <span className="row-sub"> · {p.calls} call{p.calls === 1 ? '' : 's'}</span>
                </span>
                <span className="row-sub" style={{ flex: 'none', fontVariantNumeric: 'tabular-nums' }}>
                  {fmtTokens(p.inputTokens)} in · {fmtTokens(p.outputTokens)} out
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}


function ProspectRow(props: {
  prospect: Prospect
  editable: boolean
  isFirst: boolean
  isLast: boolean
  /** LinkedIn's real 300 on a generic campaign (the note is the user's own text); the tighter
   * AI writing target otherwise. */
  noteMax: number
  /** Which tab this row is being shown under. A row that appears in Liked, Commented AND Invites
   * used to render all three every time, so the tabs looked identical — the filter chose WHO to
   * show and then the row showed everything anyway. Now it also decides WHAT to show. */
  filter: RosterFilter
  onRefresh: () => void
}): JSX.Element {
  const { prospect: p, editable, noteMax, filter } = props
  // What this tab is about — see `rowDetailFor`.
  const detail = rowDetailFor(filter)
  const engagementsShown = (p.engagements ?? []).filter(
    (e) => detail.engagements === 'all' || detail.engagements === e.kind
  )
  const [editingInfo, setEditingInfo] = useState(false)
  const [infoText, setInfoText] = useState(p.extraInfo ?? '')
  const [showMsg, setShowMsg] = useState(false)
  // Which reference panel is open (transcript / phones / emails), and a brief "copied!" flash.
  const [panel, setPanel] = useState<null | 'transcript' | 'phones' | 'emails'>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const togglePanel = (which: 'transcript' | 'phones' | 'emails'): void => setPanel((cur) => (cur === which ? null : which))
  async function copyText(text: string): Promise<void> {
    await navigator.clipboard.writeText(text).catch(() => undefined)
    setCopied(text)
    setTimeout(() => setCopied((c) => (c === text ? null : c)), 1200)
  }
  const phones = p.phones ?? []
  const emails = p.emails ?? []
  const hasTranscript = !!p.transcript?.trim()
  const [editingDraft, setEditingDraft] = useState(false)
  const [draftText, setDraftText] = useState('')
  // The exact text that was (or will be) sent — a connection note if not connected, else a message.
  const connecting = p.state === 'not-connected'
  const sentText = (connecting ? p.connectionNote : p.directMessage) ?? p.directMessage ?? p.connectionNote ?? ''

  async function remove(): Promise<void> {
    if (!window.confirm(`Remove ${p.name} from this campaign?`)) return
    await bridge.invoke('removeProspect', p.id)
    props.onRefresh()
  }
  async function move(direction: 'up' | 'down'): Promise<void> {
    await bridge.invoke('moveProspect', p.id, direction)
    props.onRefresh()
  }
  async function saveInfo(): Promise<void> {
    await bridge.invoke('setProspectExtraInfo', p.id, infoText)
    setEditingInfo(false)
    props.onRefresh()
  }
  async function requeue(): Promise<void> {
    await bridge.invoke('requeueProspect', p.id)
    props.onRefresh()
  }
  async function saveDraft(): Promise<void> {
    await bridge.invoke('editProspectDraft', p.id, draftText.trim())
    setEditingDraft(false)
    props.onRefresh()
  }
  const canRequeue = p.status === 'skipped' || p.status === 'failed' || p.status === 'blocked'
  // Draft editing: available while the campaign isn't running, for anyone still in (or headed
  // back to) the queue whose message has already been drafted. This is the "pause, fix the wrong
  // company name, resume" flow — the saved text is sent verbatim, no re-draft.
  const canEditDraft =
    editable && !!sentText && (p.status === 'pending' || p.status === 'sending' || p.status === 'failed')
  // Reordering only means something for people still waiting their turn.
  const canReorder = editable && p.status === 'pending'
  const draftOver = connecting && draftText.length > noteMax

  return (
    <div className="row" style={{ display: 'block' }}>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 12, alignItems: 'start' }}>
        <div style={{ minWidth: 0 }}>
          <div className="row-name">
            {p.name}
            {p.disposition && (
              <span
                className="tag tag-pending"
                style={{ marginLeft: 8, fontWeight: 400 }}
                title={`Disposition from your sheet — shapes the message tone (${dispositionCard(p.disposition)?.label ?? 'as written'})`}
              >
                {p.disposition}
              </span>
            )}
          </div>
          <div className="row-sub">
            {p.reviewReason ? p.reviewReason : p.linkedinUrl.replace('https://www.linkedin.com', '')}
          </div>
          {p.extraInfo && !editingInfo && (
            <div className="row-sub" style={{ color: 'var(--amber)' }}>ℹ︎ note: {p.extraInfo}</div>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 'none', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {hasTranscript && (
            <button
              className="btn btn-ghost btn-sm"
              aria-pressed={panel === 'transcript'}
              onClick={() => togglePanel('transcript')}
              title="Read this person's call transcript / pointers"
            >
              📄 Transcript
            </button>
          )}
          {phones.length > 0 && (
            <button
              className="btn btn-ghost btn-sm"
              aria-pressed={panel === 'phones'}
              onClick={() => togglePanel('phones')}
              title="Phone number(s) — click one to copy"
            >
              ☎ {phones.length}
            </button>
          )}
          {emails.length > 0 && (
            <button
              className="btn btn-ghost btn-sm"
              aria-pressed={panel === 'emails'}
              onClick={() => togglePanel('emails')}
              title="Email(s) — click one to copy"
            >
              ✉ {emails.length}
            </button>
          )}
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => void bridge.invoke('openExternal', p.linkedinUrl)}
            title="Open this profile in your default browser"
          >
            LinkedIn ↗
          </button>
          {canRequeue && (
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => void requeue()}
              title="Put this person back in the queue and try again"
            >
              ↻ Re-queue
            </button>
          )}
          {sentText && detail.sentText && (
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => setShowMsg((v) => !v)}
              title={p.status === 'sent' ? 'Show the exact message that was sent' : 'Show the drafted message'}
            >
              {showMsg || detail.sentTextExpanded ? 'Hide' : connecting ? 'View note' : 'View message'}
            </button>
          )}
          <span className={`tag ${STATUS_TAG[p.status]}`}>{STATUS_LABEL[p.status]}</span>
        </div>
      </div>

      {(showMsg || detail.sentTextExpanded) && sentText && (
        <div
          className="msg-shown"
          style={{
            marginTop: 8,
            padding: '10px 12px',
            background: 'var(--panel)',
            border: '1px solid var(--line-soft)',
            borderRadius: 8,
            fontSize: 13.5,
            whiteSpace: 'pre-wrap'
          }}
        >
          {sentText}
          <div className="row-sub" style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span>
              {sentText.length} characters · {connecting ? 'connection note' : 'message'}
              {p.status === 'sent' ? ' · sent' : ''}
            </span>
            {/* Selecting the text works now, but a button is what people actually reach for when
                they want to paste what went out into a chat with a colleague. */}
            <button className="btn btn-ghost btn-sm" onClick={() => void copyText(sentText)}>
              {copied === sentText ? '✓ Copied' : '⧉ Copy'}
            </button>
          </div>
        </div>
      )}

      {/* Transcript reader — the person's own call transcript / pointers. */}
      {panel === 'transcript' && hasTranscript && (
        <div
          style={{
            marginTop: 8,
            padding: '10px 12px',
            background: 'var(--panel)',
            border: '1px solid var(--line-soft)',
            borderRadius: 8,
            fontSize: 13,
            whiteSpace: 'pre-wrap',
            maxHeight: '40vh',
            overflowY: 'auto'
          }}
        >
          <div className="row-sub" style={{ marginBottom: 4 }}>
            {p.contextKind === 'pointers' ? 'Personalization pointers' : 'Call transcript'} for {p.name}
          </div>
          {p.transcript}
        </div>
      )}

      {/* Phones / emails — click any value to copy it. */}
      {(panel === 'phones' || panel === 'emails') && (
        <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          <span className="row-sub" style={{ marginRight: 2 }}>
            {panel === 'phones' ? 'Phone:' : 'Email:'}
          </span>
          {(panel === 'phones' ? phones : emails).map((v) => (
            <button
              key={v}
              className="btn btn-sm"
              onClick={() => void copyText(v)}
              title="Click to copy"
              style={{ border: '1px solid var(--line-soft)', background: 'var(--bg)', fontFamily: 'var(--mono)', fontSize: 12.5 }}
            >
              {v} {copied === v ? '✓ copied' : '⧉'}
            </button>
          ))}
        </div>
      )}

      {/* Engagement — the like/comment actions on this person's posts, with a link to each post.
          Narrowed to the active tab so "Liked" shows likes and "Commented" shows comments. */}
      {engagementsShown.length > 0 && (
        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
          {engagementsShown.map((e, i) => (
            <div
              key={i}
              style={{
                fontSize: 12.5,
                padding: '8px 10px',
                background: 'var(--panel)',
                border: '1px solid var(--line-soft)',
                borderRadius: 8
              }}
            >
              <span className="tag tag-pending" style={{ marginRight: 6 }}>
                {e.kind === 'like' ? '👍 liked' : '💬 commented'}
                {e.simulated ? ' (dry run)' : ''}
              </span>
              {e.url && (
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() => void bridge.invoke('openExternal', e.url!)}
                  title="Open the post this was on"
                >
                  View post ↗
                </button>
              )}
              {e.postExcerpt && <div className="row-sub" style={{ marginTop: 4 }}>on: “{e.postExcerpt}…”</div>}
              {e.kind === 'comment' && e.text && (
                <div style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{e.text}</div>
              )}
            </div>
          ))}
        </div>
      )}

      {p.pendingComment && detail.pendingComment && (
        <div className="row-sub" style={{ marginTop: 8, color: 'var(--amber)' }}>
          ✎ A comment is drafted for one of their posts, waiting in the review queue above.
        </div>
      )}

      {editable && (
        <div className="btn-row" style={{ marginTop: 8, gap: 6 }}>
          {canReorder && (
            <>
              <button className="btn btn-ghost btn-sm" onClick={() => move('up')} disabled={props.isFirst} title="Move up the queue">
                ↑
              </button>
              <button className="btn btn-ghost btn-sm" onClick={() => move('down')} disabled={props.isLast} title="Move down the queue">
                ↓
              </button>
            </>
          )}
          {canEditDraft && (
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setDraftText(sentText)
                setEditingDraft((v) => !v)
              }}
              title="Rewrite the drafted text — exactly what you save is what gets sent on resume"
            >
              {editingDraft ? 'Cancel edit' : 'Edit draft'}
            </button>
          )}
          <button className="btn btn-ghost btn-sm" onClick={() => setEditingInfo((v) => !v)}>
            {p.extraInfo ? 'Edit info' : 'Add info'}
          </button>
          <button className="btn btn-danger btn-sm" onClick={remove}>
            Remove
          </button>
        </div>
      )}

      {editable && editingDraft && (
        <div style={{ marginTop: 8 }}>
          <textarea
            className="input"
            rows={4}
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            style={{ width: '100%', resize: 'vertical' }}
          />
          {connecting && (
            <div className={`charcount ${draftOver ? 'over' : ''}`}>
              {draftText.length} / {noteMax} characters
              {draftOver && ' — too long, LinkedIn would reject it'}
            </div>
          )}
          <div className="btn-row" style={{ marginTop: 6, gap: 6 }}>
            <button className="btn btn-primary btn-sm" onClick={saveDraft} disabled={draftOver || !draftText.trim()}>
              Save — send exactly this
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => setEditingDraft(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {editable && editingInfo && (
        <div style={{ marginTop: 8 }}>
          <textarea
            className="input"
            rows={3}
            placeholder="Extra context for the AI — e.g. 'mention we met at Dreamforce', 'they prefer WhatsApp', a detail to reference…"
            value={infoText}
            onChange={(e) => setInfoText(e.target.value)}
            style={{ width: '100%', resize: 'vertical' }}
          />
          <div className="btn-row" style={{ marginTop: 6, gap: 6 }}>
            <button className="btn btn-primary btn-sm" onClick={saveInfo}>
              Save note
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => { setInfoText(p.extraInfo ?? ''); setEditingInfo(false) }}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function ExportCard(props: { campaign: Campaign; prospects: Prospect[] }): JSX.Element {
  const { campaign, prospects } = props
  const [selected, setSelected] = useState<Set<string>>(() => new Set<string>())
  const [withdrawnCount, setWithdrawnCount] = useState(0)

  useEffect(() => {
    void bridge.invoke('getWithdrawnInvites', campaign.id).then((list) => setWithdrawnCount(list.length))
  }, [campaign.id])

  function toggle(key: string): void {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  function exportProspects(): void {
    const cols = EXPORT_COLUMNS.filter((c) => selected.has(c.key))
    if (cols.length === 0 || prospects.length === 0) return
    const rows = [cols.map((c) => c.label), ...prospects.map((p) => cols.map((c) => c.get(p)))]
    downloadCsv(`${safeName(campaign.config.name)}-prospects.csv`, toCsv(rows))
  }

  async function exportWithdrawn(): Promise<void> {
    const list = await bridge.invoke('getWithdrawnInvites', campaign.id)
    if (list.length === 0) return
    const rows = [
      ['Name', 'Sent (ago)', 'Age (days)', 'Withdrawn at', 'Withdrawn'],
      ...list.map((w) => [
        w.name,
        w.sentAgo,
        String(w.ageDays),
        w.simulated ? '' : new Date(w.withdrawnAt).toLocaleString(),
        w.simulated ? 'no (dry run)' : 'yes'
      ])
    ]
    downloadCsv(`${safeName(campaign.config.name)}-withdrawn-invites.csv`, toCsv(rows))
  }

  return (
    <div className="card">
      <div className="card-head">
        <span className="card-title">Export prospects</span>
      </div>

      <p className="field-hint" style={{ marginTop: 0 }}>
        Pick the columns you want, then download the prospect list as a CSV.
      </p>
      <div className="seg" style={{ flexWrap: 'wrap', gap: 8 }}>
        {EXPORT_COLUMNS.map((c) => (
          <button
            key={c.key}
            className="seg-opt"
            aria-pressed={selected.has(c.key)}
            onClick={() => toggle(c.key)}
            style={{ flex: '0 0 auto', minWidth: 0, padding: '7px 12px' }}
          >
            <div className="seg-opt-title" style={{ margin: 0, fontSize: 12.5 }}>
              {selected.has(c.key) ? '✓ ' : ''}
              {c.label}
            </div>
          </button>
        ))}
      </div>

      <div className="btn-row" style={{ marginTop: 14 }}>
        <button className="btn btn-primary btn-sm" onClick={exportProspects} disabled={prospects.length === 0 || selected.size === 0}>
          Export prospects ({prospects.length})
        </button>
        {campaign.config.withdrawStaleInvites && (
          <button className="btn btn-sm" onClick={exportWithdrawn} disabled={withdrawnCount === 0}>
            Download withdrawn invites ({withdrawnCount})
          </button>
        )}
      </div>
    </div>
  )
}

/**
 * A public comment waiting for approval. Deliberately separate from the message reviewer: it shows
 * the POST being replied to, because a comment can only be judged against what it is answering.
 */
function CommentReviewItem(props: { prospect: Prospect; onDone: () => void }): JSX.Element {
  const { prospect } = props
  const pending = prospect.pendingComment!
  const [text, setText] = useState(pending.text)
  const [rationale, setRationale] = useState(pending.rationale ?? '')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [regenNote, setRegenNote] = useState('')
  const [regenerating, setRegenerating] = useState(false)

  async function post(): Promise<void> {
    setBusy(true)
    setMsg(null)
    try {
      const res = await bridge.invoke('approveComment', prospect.id, text)
      if (!res.ok) setMsg(res.reason ?? 'Could not post it.')
      else props.onDone()
    } finally {
      setBusy(false)
    }
  }
  async function skip(): Promise<void> {
    await bridge.invoke('skipComment', prospect.id)
    props.onDone()
  }
  async function regenerate(scope: 'global' | 'one'): Promise<void> {
    const note = regenNote.trim()
    if (!note) return
    setRegenerating(true)
    setMsg(null)
    try {
      const res = await bridge.invoke('redraftComment', prospect.id, note, scope)
      if (!res.ok) setMsg(res.reason ?? 'Could not rewrite it.')
      else {
        setText(res.text ?? text)
        if (res.rationale) setRationale(res.rationale)
        setRegenNote('')
        setMsg(
          scope === 'global'
            ? 'Rewritten, and saved as a standing instruction. Other comments waiting for review now offer an Update button.'
            : 'Rewritten for this comment only.'
        )
      }
    } finally {
      setRegenerating(false)
    }
  }

  /** Bring this comment up to date with instructions saved while reviewing another one. */
  async function applyInstructions(): Promise<void> {
    setRegenerating(true)
    setMsg(null)
    try {
      const res = await bridge.invoke('applyNewInstructions', prospect.id)
      if (!res.ok) setMsg(res.reason ?? 'Could not update it.')
      else {
        setText(res.text ?? text)
        setMsg('Updated with your latest instructions. Read it before posting.')
        props.onDone()
      }
    } finally {
      setRegenerating(false)
    }
  }

  const cardStyle: CSSProperties = {
    padding: '10px 12px',
    background: 'var(--panel)',
    border: '1px solid var(--line-soft)',
    borderRadius: 8,
    fontSize: 13,
    whiteSpace: 'pre-wrap',
    marginBottom: 10
  }

  return (
    <div className="review">
      <div className="review-head">
        <span className="row-name">{prospect.name}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {pending.url && (
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => void bridge.invoke('openExternal', pending.url!)}
              title="Open the exact post this comment would reply to"
            >
              View the post ↗
            </button>
          )}
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => void bridge.invoke('openExternal', prospect.linkedinUrl)}
            title="Open this person's profile"
          >
            Open profile ↗
          </button>
          <span className="tag tag-review">public comment</span>
        </div>
      </div>
      <div className="review-reason">This would be posted publicly under your name. Here's the gist, then the comment.</div>

      {/* 1) A quick read of what their post is about. Full post is one click away ("View the post"). */}
      <div style={cardStyle}>
        <div className="row-sub" style={{ marginBottom: 4 }}>What their post says</div>
        {pending.postSummary?.trim() ? pending.postSummary : pending.postText}
      </div>

      {/* 2) What this comment is trying to do. */}
      {rationale.trim() && (
        <div style={{ ...cardStyle, background: 'transparent', border: 'none', padding: '0 2px', marginBottom: 8 }}>
          <span className="row-sub">Why this comment:</span> {rationale}
        </div>
      )}

      {/* 3) The comment itself — editable. */}
      <div className="row-sub" style={{ margin: '2px 2px 4px' }}>The comment</div>
      <textarea value={text} onChange={(e) => setText(e.target.value)} style={{ minHeight: 70 }} />
      <div className="charcount">{text.length} characters</div>

      {/* 4) Ask for a change and regenerate. */}
      <label className="field" style={{ marginTop: 12 }}>
        <span className="field-label">Want it changed? Tell the AI, then Regenerate</span>
        <textarea
          value={regenNote}
          onChange={(e) => setRegenNote(e.target.value)}
          placeholder={'e.g. "mention the sandbox gap too", "make it a little longer", "less formal"'}
          style={{ minHeight: 46 }}
        />
      </label>

      {/* A comment is public and permanent, so posting must be visually unmistakable next to the
          two ways of NOT posting. Same three colours as the message review card. */}
      <div className="btn-row" style={{ marginTop: 12 }}>
        <button className="btn btn-approve" onClick={() => void post()} disabled={busy || regenerating || !text.trim()}>
          {busy ? 'Posting…' : '✓ Post this comment'}
        </button>
        <button
          className="btn btn-rewrite"
          onClick={() => void regenerate('global')}
          disabled={regenerating || busy || !regenNote.trim()}
          title="Save your note as a standing rule for every future comment, and offer it to the ones already waiting"
        >
          {regenerating ? 'Working…' : '★ Update instructions globally'}
        </button>
        <button
          className="btn"
          onClick={() => void regenerate('one')}
          disabled={regenerating || busy || !regenNote.trim()}
          title="Rewrite only this comment"
        >
          {regenerating ? 'Working…' : '↻ Rewrite this one only'}
        </button>
        <button className="btn btn-skip" onClick={() => void skip()} disabled={busy || regenerating}>
          ✕ Don't post it
        </button>
      </div>
      <span className="field-hint" style={{ display: 'block', marginTop: 6 }}>
        <strong>Globally</strong> — saved as a standing rule for every future comment, and the ones
        already waiting get an <em>Update</em> button. <strong>This one only</strong> — nothing else
        changes.
      </span>

      {prospect.instructionsStale && (
        <div className="notice" style={{ marginTop: 10, background: 'var(--panel)', border: '1px solid var(--amber-dim)' }}>
          <strong>Written before your latest instruction.</strong> You told the AI something new
          while reviewing another one; this comment still uses the old wording.
          <div className="btn-row" style={{ marginTop: 8 }}>
            <button className="btn btn-rewrite btn-sm" onClick={() => void applyInstructions()} disabled={regenerating || busy}>
              {regenerating ? 'Updating…' : '↻ Update with new instructions'}
            </button>
          </div>
        </div>
      )}
      {msg && <div className="field-hint" style={{ marginTop: 8, display: 'block' }}>{msg}</div>}
    </div>
  )
}

function ReviewItem(props: { prospect: Prospect; noteMax: number; onDone: () => void }): JSX.Element {
  const { prospect, noteMax } = props
  const connecting = prospect.state === 'not-connected'
  const initial = (connecting ? prospect.connectionNote : prospect.directMessage) ?? ''
  const [text, setText] = useState(initial)
  const over = connecting && text.length > noteMax
  const [noteOpen, setNoteOpen] = useState(false)
  const [note, setNote] = useState(prospect.revisionNote ?? '')
  const [redrafting, setRedrafting] = useState(false)
  const [redraftMsg, setRedraftMsg] = useState<string | null>(null)

  async function approve(): Promise<void> {
    await bridge.invoke('approveProspect', prospect.id, text)
    props.onDone()
  }
  async function skip(): Promise<void> {
    await bridge.invoke('skipProspect', prospect.id)
    props.onDone()
  }
  /** Tell Claude what is wrong and have it rewrite. Faster than editing by hand when the whole
   * angle is off rather than a word or two. */
  async function redraft(scope: 'global' | 'one'): Promise<void> {
    setRedrafting(true)
    setRedraftMsg(null)
    try {
      const res = await bridge.invoke('redraftProspect', prospect.id, note, scope)
      if (!res.ok) {
        setRedraftMsg(res.reason ?? 'Could not rewrite it.')
        return
      }
      if (res.text) setText(res.text)
      setRedraftMsg(
        scope === 'global'
          ? 'Rewritten, and saved as a standing instruction. Other drafts waiting for review now offer an Update button.'
          : 'Rewritten for this person only. Read it before approving.'
      )
      props.onDone()
    } finally {
      setRedrafting(false)
    }
  }

  /** Bring this draft up to date with instructions saved while reviewing someone else. */
  async function applyInstructions(): Promise<void> {
    setRedrafting(true)
    setRedraftMsg(null)
    try {
      const res = await bridge.invoke('applyNewInstructions', prospect.id)
      if (!res.ok) {
        setRedraftMsg(res.reason ?? 'Could not update it.')
        return
      }
      if (res.text) setText(res.text)
      setRedraftMsg('Updated with your latest instructions. Read it before approving.')
      props.onDone()
    } finally {
      setRedrafting(false)
    }
  }

  return (
    <div className="review">
      <div className="review-head">
        <span className="row-name">{prospect.name}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => void bridge.invoke('openExternal', prospect.linkedinUrl)}
            title="Open this profile in your browser to check the conversation"
          >
            Open on LinkedIn ↗
          </button>
          <span className={`tag ${connecting ? 'tag-pending' : 'tag-sent'}`}>
            {connecting ? 'connection request' : 'message'}
          </span>
        </div>
      </div>
      {prospect.reviewReason && <div className="review-reason">{prospect.reviewReason}</div>}
      <textarea value={text} onChange={(e) => setText(e.target.value)} style={{ minHeight: 80 }} />
      {connecting && (
        <div className={`charcount ${over ? 'over' : ''}`}>
          {text.length} / {noteMax} characters
          {over && ' — too long, LinkedIn would reject it'}
        </div>
      )}
      {/* Three decisions, three colours. Approving sends real text to a real person, so it must
          never be a misclick away from Skip. */}
      <div className="btn-row" style={{ marginTop: 12 }}>
        <button className="btn btn-approve" onClick={approve} disabled={over || !text.trim()}>
          ✓ Approve &amp; queue
        </button>
        <button className="btn btn-rewrite" onClick={() => setNoteOpen((v) => !v)}>
          {noteOpen ? 'Cancel rewrite' : '✎ Rewrite'}
        </button>
        <button className="btn btn-skip" onClick={skip}>
          ✕ Skip this person
        </button>
      </div>

      {/* This draft predates a standing instruction saved on someone else's card. Offered, never
          applied silently — a draft you have already read should not change under you. */}
      {prospect.instructionsStale && !noteOpen && (
        <div className="notice" style={{ marginTop: 10, background: 'var(--panel)', border: '1px solid var(--amber-dim)' }}>
          <strong>Written before your latest instruction.</strong> You told the AI something new
          while reviewing another draft; this one still uses the old wording.
          <div className="btn-row" style={{ marginTop: 8 }}>
            <button className="btn btn-rewrite btn-sm" onClick={() => void applyInstructions()} disabled={redrafting}>
              {redrafting ? 'Updating…' : '↻ Update with new instructions'}
            </button>
          </div>
        </div>
      )}

      {noteOpen && (
        <div style={{ marginTop: 10 }}>
          <textarea
            className="input"
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="What's wrong with it? e.g. 'reads like you scraped my profile — make it about why you're actually writing', 'too long', 'drop the compliment', 'lead with the ask'"
            style={{ width: '100%', resize: 'vertical' }}
          />
          {/* Two scopes, because they are genuinely different asks. "Drop the compliment" is how
              you want EVERY message written; "mention the sandbox gap" is about this one person.
              Every rewrite used to be treated as global, and the drafts already waiting never saw
              the change either way. */}
          <div className="btn-row" style={{ marginTop: 6, gap: 6 }}>
            <button
              className="btn btn-rewrite btn-sm"
              onClick={() => void redraft('global')}
              disabled={redrafting || !note.trim()}
              title="Save this as a standing rule for every future draft, and offer it to the ones already waiting"
            >
              {redrafting ? 'Working…' : '★ Update instructions globally'}
            </button>
            <button
              className="btn btn-sm"
              onClick={() => void redraft('one')}
              disabled={redrafting || !note.trim()}
              title="Change only this draft"
            >
              {redrafting ? 'Working…' : 'Rewrite this one only'}
            </button>
          </div>
          <span className="field-hint" style={{ display: 'block', marginTop: 6 }}>
            <strong>Globally</strong> — saved as a standing rule for every future draft, and the
            drafts already waiting get an <em>Update</em> button. <strong>This one only</strong> —
            remembered for this person, nothing else changes.
          </span>
          {redraftMsg && (
            <div className="field-hint" style={{ marginTop: 6, display: 'block' }}>
              {redraftMsg}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Edit a campaign's settings after it has started.
 *
 * The gap this fills: everything about HOW a campaign writes was decided once, in the builder, and
 * the only way to change your mind was to abandon the campaign and rebuild it against the same
 * list. So a message with no line breaks, or a goal that turned out wrong, meant starting over —
 * and starting over means re-importing people some of whom have already been contacted.
 *
 * Only reachable while the campaign is NOT sending. Editing underneath a live run would split one
 * run across two briefs, with nothing recording where the change took effect.
 *
 * What is deliberately not here: the campaign's name, its type, and the per-disposition action map.
 * Those describe the list that was imported and what it was drafted against, and changing them
 * after the fact leaves a campaign whose people no longer match what it says it is.
 */
function EditCampaign(props: {
  campaign: Campaign
  onSaved: (staleDrafts: number) => void
  onCancel: () => void
}): JSX.Element {
  const c = props.campaign.config
  const acts = campaignActionsOf(c)
  // The same single context box as the builder. A campaign made before the box has its context
  // spread across separate fields, so it is rebuilt from them here — opening the editor must never
  // show an empty box that would wipe everything the campaign already knew on Save.
  const [contextText, setContextText] = useState(() => composeCampaignContext(c))
  const [promptCopied, setPromptCopied] = useState(false)
  const [sender, setSender] = useState<{ name?: string; role?: string; company?: string; about?: string }>({})
  const [genericTemplate, setGenericTemplate] = useState(c.genericTemplate ?? '')
  const [genericMessageTemplate, setGenericMessageTemplate] = useState(c.genericMessageTemplate ?? '')
  const [senderContext, setSenderContext] = useState(c.senderContext ?? '')
  const [connect, setConnect] = useState(acts.connect)
  const [message, setMessage] = useState(acts.message)
  const [likes, setLikes] = useState(acts.likes)
  const [comments, setComments] = useState(acts.comments)
  const [autoSendSafeComments, setAutoSendSafeComments] = useState(c.autoSendSafeComments ?? false)
  const [dryRun, setDryRun] = useState(c.dryRun)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    void bridge.invoke('getAppState').then((st) =>
      setSender({
        name: st.auth.senderName ?? undefined,
        role: st.auth.senderRole ?? undefined,
        company: st.auth.senderCompany ?? undefined,
        about: st.auth.senderAbout ?? undefined
      })
    )
  }, [])

  const parsed = parseCampaignContext(contextText)
  const pastedThePrompt = looksLikeThePrompt(contextText)

  async function copyPrompt(): Promise<void> {
    const text = buildContextPrompt({
      campaignName: c.name,
      type: c.type,
      actions: { connect, message, likes, comments },
      sender
    })
    await navigator.clipboard.writeText(text).catch(() => undefined)
    setPromptCopied(true)
    setTimeout(() => setPromptCopied(false), 2500)
  }

  const noteLen = genericTemplate
    .replace(/\{\{\s*firstName\s*\}\}/gi, 'Bhupendra')
    .replace(/\{\{\s*name\s*\}\}/gi, 'Bhupendra Singh').length

  async function save(): Promise<void> {
    setSaving(true)
    setErr(null)
    if (pastedThePrompt) {
      setSaving(false)
      setErr('The context box holds the prompt itself, not an answer. Paste it into ChatGPT or Claude and paste back what it writes.')
      return
    }
    const derived = contextToConfig(contextText, c.type)
    if (c.type === 'pitch' && (connect || message) && !derived.pitch?.brief?.trim()) {
      setSaving(false)
      setErr('A pitch campaign needs a WHAT WE OFFER section in its context — without one there is nothing to pitch.')
      return
    }
    const res = await bridge.invoke('updateCampaignConfig', props.campaign.id, {
      ...derived,
      likeCriteria: likes ? derived.likeCriteria : '',
      commentCriteria: comments ? derived.commentCriteria : '',
      commentGoal: comments ? derived.commentGoal : '',
      genericTemplate: genericTemplate.trim(),
      genericMessageTemplate: genericMessageTemplate.trim(),
      senderContext: senderContext.trim(),
      actions: { connect, message, likes, comments },
      autoSendSafeComments,
      dryRun
    })
    setSaving(false)
    if (!res.ok) {
      setErr(res.reason ?? 'Could not save.')
      return
    }
    props.onSaved(res.staleDrafts ?? 0)
  }

  return (
    <div className="card" style={{ borderColor: 'var(--amber)' }}>
      <div className="card-head">
        <span className="card-title">Edit campaign settings</span>
        <span className="card-num">PAUSED</span>
      </div>
      <p className="field-hint" style={{ marginTop: 0 }}>
        Changes apply to everyone still queued. Anyone already contacted is untouched, and drafts
        already written are flagged so you can rewrite them from the review queue rather than having
        them change under you. The campaign's name, type and prospect list stay as they are.
      </p>

      <label className="field">
        <span className="field-label">Campaign context</span>
        <div className="btn-row" style={{ margin: '4px 0 8px' }}>
          <button className="btn btn-sm" onClick={() => void copyPrompt()}>
            {promptCopied ? '✓ Prompt copied' : 'Copy the prompt for ChatGPT / Claude'}
          </button>
        </div>
        <textarea value={contextText} onChange={(e) => setContextText(e.target.value)} rows={12} />
        <span className="field-hint">
          Goal, offer, allowed claims, never-say, the ask, tone and format, and which posts to engage
          with — all in this one box. To change how messages are shaped (line breaks, length), edit
          TONE AND FORMAT.{' '}
          {parsed.freeform && contextText.trim()
            ? 'No headings found, so the whole box is read as the campaign goal.'
            : parsed.recognized.length > 0
              ? `Read: ${parsed.recognized
                  .map((k) => CONTEXT_SECTIONS.find((sec) => sec.key === k)?.label ?? k)
                  .join(', ')}.`
              : ''}
        </span>
        {pastedThePrompt && (
          <div className="notice notice-warn" style={{ marginTop: 8, marginBottom: 0 }}>
            This looks like the prompt itself rather than the assistant's answer.
          </div>
        )}
      </label>

      {c.type === 'generic' && connect && (
        <label className="field">
          <span className="field-label">The note sent with every connection request</span>
          <textarea value={genericTemplate} onChange={(e) => setGenericTemplate(e.target.value)} rows={4} />
          <span className="field-hint">
            <span
              style={{
                color: noteLen > CONNECTION_NOTE_LIMIT_LINKEDIN_MAX ? 'var(--red, #c0392b)' : undefined,
                fontWeight: noteLen > CONNECTION_NOTE_LIMIT_LINKEDIN_MAX ? 600 : undefined
              }}
            >
              {noteLen} / {CONNECTION_NOTE_LIMIT_LINKEDIN_MAX} characters
            </span>{' '}
            — sent exactly as written. Use <span className="mono">{'{{firstName}}'}</span> or{' '}
            <span className="mono">{'{{name}}'}</span>.
          </span>
        </label>
      )}

      {c.type === 'generic' && message && (
        <label className="field">
          <span className="field-label">The message sent to people you are already connected to</span>
          <textarea
            value={genericMessageTemplate}
            onChange={(e) => setGenericMessageTemplate(e.target.value)}
            rows={5}
          />
          <span className="field-hint">
            Sent exactly as written, line breaks and all — press Enter here and the message carries
            that break. No 300-character limit; that one belongs to connection notes.
          </span>
        </label>
      )}

      <label className="field">
        <span className="field-label">Actions</span>
        <div className="seg" style={{ marginTop: 8 }}>
          <button className="seg-opt" aria-pressed={connect} onClick={() => setConnect((v) => !v)}>
            <div className="seg-opt-title">{connect ? '✓ ' : ''}Connection requests</div>
          </button>
          <button className="seg-opt" aria-pressed={message} onClick={() => setMessage((v) => !v)}>
            <div className="seg-opt-title">{message ? '✓ ' : ''}Messages</div>
          </button>
          <button className="seg-opt" aria-pressed={likes} onClick={() => setLikes((v) => !v)}>
            <div className="seg-opt-title">{likes ? '✓ ' : ''}Like posts</div>
          </button>
          <button className="seg-opt" aria-pressed={comments} onClick={() => setComments((v) => !v)}>
            <div className="seg-opt-title">{comments ? '✓ ' : ''}Comment on posts</div>
          </button>
        </div>
        {!connect && !message && !likes && !comments && (
          <span className="field-hint" style={{ color: 'var(--red, #c0392b)' }}>
            With nothing on, the campaign has nothing left to do.
          </span>
        )}
      </label>

      {comments && (
        <label className="check" style={{ marginBottom: 14 }}>
          <input
            type="checkbox"
            checked={autoSendSafeComments}
            onChange={(e) => setAutoSendSafeComments(e.target.checked)}
          />
          <span>Let short congratulations post without review</span>
        </label>
      )}

      <label className="field">
        <span className="field-label">One line about what you do (for comments)</span>
        <input type="text" value={senderContext} onChange={(e) => setSenderContext(e.target.value)} />
      </label>

      <label className="check" style={{ marginBottom: 14 }}>
        <input type="checkbox" checked={dryRun} onChange={(e) => setDryRun(e.target.checked)} />
        <span>
          Dry run — take no LinkedIn actions at all.{' '}
          {c.dryRun && !dryRun && (
            <strong style={{ color: 'var(--red, #c0392b)' }}>
              Turning this off makes the next resume send for real.
            </strong>
          )}
        </span>
      </label>

      {err && (
        <div className="notice notice-warn" style={{ marginBottom: 12 }}>
          {err}
        </div>
      )}

      <div className="btn-row">
        <button className="btn btn-primary" onClick={save} disabled={saving}>
          {saving ? 'Saving…' : 'Save settings'}
        </button>
        <button className="btn" onClick={props.onCancel} disabled={saving}>
          Cancel
        </button>
      </div>
    </div>
  )
}
