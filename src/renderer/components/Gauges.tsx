// The signature element: an always-on gauge cluster showing where the account stands
// against every researched limit. The whole point of the product is that these numbers
// are never off-screen — so this is sticky, and it reads like an instrument panel.

import type { LimitUsage } from '../../shared/types.js'

function fillClass(value: number, cap: number): string {
  const ratio = cap > 0 ? value / cap : 0
  if (ratio >= 0.85) return 'fill-hot'
  if (ratio >= 0.6) return 'fill-warn'
  return 'fill-ok'
}

function Gauge(props: { label: string; value: number; cap: number }): JSX.Element {
  const { label, value, cap } = props
  const pct = cap > 0 ? Math.min(100, (value / cap) * 100) : 0
  return (
    <div className="gauge">
      <div className="gauge-top">
        <span className="gauge-label">{label}</span>
        <span className="gauge-read">
          {value}
          <span className="cap"> / {cap}</span>
        </span>
      </div>
      <div className="gauge-track">
        <div className={`gauge-fill ${fillClass(value, cap)}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}

export function Gauges(props: { usage: LimitUsage | null }): JSX.Element {
  const u = props.usage
  return (
    <aside className="gauges">
      <div className="gauges-head">
        <span className="status-led led-on" />
        <span className="gauges-title">Account limits</span>
      </div>

      {u ? (
        <>
          <Gauge label="Invites · today" value={u.invitesToday} cap={u.inviteCapToday} />
          <Gauge label="Invites · 7-day" value={u.invitesThisWeek} cap={u.weeklyInviteCap} />
          <Gauge label="Messages · today" value={u.messagesToday} cap={u.messageCapToday} />
          <Gauge label="Profile views · today" value={u.profileViewsToday} cap={u.profileViewCapToday} />

          <div className="gauge-meta">
            <span>
              {u.acceptanceRate === null ? 'ACCEPT —' : `ACCEPT ${Math.round(u.acceptanceRate * 100)}%`}
            </span>
            <span>{u.withinWorkingHours ? 'IN HOURS' : 'OFF HOURS'}</span>
          </div>
        </>
      ) : (
        <div className="gauge-label">Loading…</div>
      )}
    </aside>
  )
}
