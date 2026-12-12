import { useCallback, useEffect, useState } from 'react'
import { bridge } from './bridge.js'
import { fmtTokens } from './format.js'
import { Gauges } from './components/Gauges.js'
import { Setup } from './components/Setup.js'
import { NewCampaign } from './components/NewCampaign.js'
import { Dashboard } from './components/Dashboard.js'
import { Activity } from './components/Activity.js'
import { Tools } from './components/Tools.js'
import { Inbox } from './components/Inbox.js'
import { Memory } from './components/Memory.js'
import { Posts } from './components/Posts.js'
import { CampaignStudio } from './components/CampaignStudio.js'
import {
  IconLogo,
  IconSetup,
  IconNew,
  IconCampaigns,
  IconDashboard,
  IconActivity,
  IconTools,
  IconWindow,
  IconInbox,
  IconMemory,
  IconPosts
} from './components/Icons.js'
import type { AppState } from '../shared/ipc.js'
import type { AiUsageLive, AuthState, Campaign, LimitUsage, LogEntry, Prospect } from '../shared/types.js'

type Screen = 'setup' | 'new' | 'form' | 'campaigns' | 'dashboard' | 'inbox' | 'posts' | 'memory' | 'activity' | 'tools'

export function App(): JSX.Element {
  const [app, setApp] = useState<AppState | null>(null)
  const [auth, setAuth] = useState<AuthState | null>(null)
  const [screen, setScreen] = useState<Screen>('setup')

  const [campaigns, setCampaigns] = useState<Campaign[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [prospects, setProspects] = useState<Prospect[]>([])
  const [usage, setUsage] = useState<LimitUsage | null>(null)
  /** Replies waiting for you in the Inbox, for the nav badge. */
  const [inboxWaiting, setInboxWaiting] = useState(0)
  /** Live AI spend for the rail counter — pushed from main after every Claude call. */
  const [aiLive, setAiLive] = useState<AiUsageLive | null>(null)
  /** Which build is installed — shown in the rail so an update is verifiable at a glance. */
  const [appVersion, setAppVersion] = useState('')
  const [progress, setProgress] = useState<{ done: number; total: number; waitingUntil: number | null; note: string } | null>(null)
  const [running, setRunning] = useState(false)
  const [logs, setLogs] = useState<LogEntry[]>([])
  const [notice, setNotice] = useState<{ title: string; message: string } | null>(null)
  const [liWindowOpen, setLiWindowOpen] = useState(false)

  async function toggleLinkedInWindow(): Promise<void> {
    setLiWindowOpen(await bridge.invoke('toggleLinkedInWindow'))
  }

  const refreshAppState = useCallback(async () => {
    const state = await bridge.invoke('getAppState')
    setApp(state)
    setAuth(state.auth)
    setAppVersion(state.appVersion)
    setUsage(await bridge.invoke('getUsage'))
  }, [])

  const refreshCampaigns = useCallback(async () => {
    setCampaigns(await bridge.invoke('listCampaigns'))
  }, [])

  const refreshActive = useCallback(async () => {
    if (!activeId) return
    setProspects(await bridge.invoke('getProspects', activeId))
    setCampaigns(await bridge.invoke('listCampaigns'))
    setUsage(await bridge.invoke('getUsage'))
  }, [activeId])

  // Initial load.
  useEffect(() => {
    void (async () => {
      await refreshAppState()
      await refreshCampaigns()
      setLogs(await bridge.invoke('getLogs'))
      const state = await bridge.invoke('getAppState')
      void bridge.invoke('getInbox').then((v) => setInboxWaiting(v.items.filter((i) => i.status === 'review').length))
      // the cost counter shows today's spend from the start, not only after the next AI call
      void bridge.invoke('getAiUsageLive').then(setAiLive)
      // Land on the most useful first screen: setup if not ready, else campaigns.
      setScreen(state.claudeCliAvailable && state.auth.loggedIn ? 'campaigns' : 'setup')
    })()
  }, [refreshAppState, refreshCampaigns])

  // Live event subscriptions — the main process pushes as the runner works.
  useEffect(() => {
    const offs = [
      bridge.on('prospect:update', (p) => {
        setProspects((prev) => {
          const idx = prev.findIndex((x) => x.id === p.id)
          if (idx === -1) return prev
          const next = [...prev]
          next[idx] = p
          return next
        })
      }),
      bridge.on('campaign:progress', (info) => {
        setProgress(info)
        setRunning(true)
      }),
      bridge.on('usage:update', (u) => setUsage(u)),
      bridge.on('inbox:update', (u) => setInboxWaiting(u.waiting)),
      bridge.on('ai:usage', (u) => setAiLive(u)),
      bridge.on('auth:update', (a) => setAuth(a)),
      bridge.on('campaign:notice', (n) => {
        setNotice(n)
        setRunning(false)
        void refreshCampaigns()
      }),
      bridge.on('log', (entry) => {
        setLogs((prev) => [...prev.slice(-400), entry])
        // The runner ending is inferred from its final log line.
        if (/paused|stopped|halted|done|crashed/.test(entry.message)) setRunning(false)
        // The tool resumed a campaign, or lined one up to resume: show the new state.
        if (/by itself/.test(entry.message)) void refreshCampaigns()
      })
    ]
    return () => offs.forEach((off) => off())
  }, [])

  useEffect(() => {
    void refreshActive()
  }, [activeId, refreshActive])

  function openCampaign(id: string): void {
    setActiveId(id)
    setScreen('dashboard')
  }

  async function deleteCampaign(id: string): Promise<void> {
    if (!window.confirm('Delete this campaign and all of its prospects? This cannot be undone.')) return
    await bridge.invoke('deleteCampaign', id)
    if (activeId === id) {
      setActiveId(null)
      setScreen('campaigns')
    }
    await refreshCampaigns()
  }

  const active = campaigns.find((c) => c.id === activeId) ?? null
  const ready = Boolean(app?.claudeCliAvailable && auth?.loggedIn)
  const reviewCount = prospects.filter((p) => p.status === 'needs-review').length

  return (
    <div className="shell">
      <nav className="rail">
        <div className="brand">
          <div className="brand-mark">
            <IconLogo size={13} />
          </div>
          <div className="rail-text">
            <div className="brand-name">LinkedIn Outreach Automation</div>
            <div className="brand-sub">HUMAN-PACED</div>
          </div>
        </div>

        <div className="nav">
          <NavItem
            label="Setup"
            icon={<IconSetup />}
            active={screen === 'setup'}
            onClick={() => setScreen('setup')}
          />
          <NavItem
            label="New campaign"
            icon={<IconNew />}
            active={screen === 'new' || screen === 'form'}
            disabled={!ready}
            onClick={() => setScreen('new')}
          />
          <NavItem
            label="Campaigns"
            icon={<IconCampaigns />}
            active={screen === 'campaigns'}
            disabled={!ready}
            onClick={() => {
              void refreshCampaigns()
              setScreen('campaigns')
            }}
          />
          {active && (
            <NavItem
              label={active.config.name}
              icon={<IconDashboard />}
              active={screen === 'dashboard'}
              badge={reviewCount > 0 ? reviewCount : undefined}
              onClick={() => setScreen('dashboard')}
            />
          )}
          <NavItem
            label="Inbox"
            icon={<IconInbox />}
            active={screen === 'inbox'}
            badge={inboxWaiting > 0 ? inboxWaiting : undefined}
            onClick={() => setScreen('inbox')}
          />
          <NavItem
            label="Posts"
            icon={<IconPosts />}
            active={screen === 'posts'}
            onClick={() => setScreen('posts')}
          />
          <NavItem
            label="Memory"
            icon={<IconMemory />}
            active={screen === 'memory'}
            onClick={() => setScreen('memory')}
          />
          <NavItem
            label="Activity"
            icon={<IconActivity />}
            active={screen === 'activity'}
            onClick={() => setScreen('activity')}
          />
          <NavItem
            label="Tools"
            icon={<IconTools />}
            active={screen === 'tools'}
            onClick={() => setScreen('tools')}
          />
        </div>

        <div className="rail-gauges">
          <Gauges usage={usage} />
        </div>

        {/* Live AI spend. In the rail because it is the number you want visible while a campaign
            runs, not something to go hunting for on a dashboard. */}
        <div className="rail-cost" title="Tokens used by Claude drafting, this session and for the running campaign.">
          <div className="rail-cost-row">
            <span className="rail-cost-label rail-text">Session</span>
            <span className="rail-cost-val">
              {aiLive ? fmtTokens(aiLive.session.tokens) : '—'}
              <span className="rail-cost-sub rail-text">{aiLive ? ` · ${aiLive.session.calls} calls` : ''}</span>
            </span>
          </div>
          {aiLive?.campaign && (
            <div className="rail-cost-row">
              <span className="rail-cost-label rail-text" title={aiLive.campaign.name}>
                {aiLive.campaign.name.length > 14 ? `${aiLive.campaign.name.slice(0, 14)}…` : aiLive.campaign.name}
              </span>
              <span className="rail-cost-val">
                {fmtTokens(aiLive.campaign.tokens)}
                <span className="rail-cost-sub rail-text">{` · ${aiLive.campaign.calls} calls`}</span>
              </span>
            </div>
          )}
        </div>

        <div className="rail-foot">
          {/* Always-available toggle for the LinkedIn browser window, so you can pull it up to
              watch, or tuck it away, at any time — running or not. */}
          <button
            className="rail-li-btn"
            onClick={() => void toggleLinkedInWindow()}
            title={liWindowOpen ? 'Hide the LinkedIn window' : 'Show the LinkedIn window'}
          >
            <span className="rail-li-ico">
              <IconWindow />
            </span>
            <span className="rail-text">{liWindowOpen ? 'Hide LinkedIn' : 'Show LinkedIn'}</span>
          </button>
          <div className="status-line">
            <span
              className={`status-led ${
                usage?.halted ? 'led-halt' : auth?.loggedIn ? 'led-on' : 'led-off'
              }`}
            />
            <span className="rail-text">
              {usage?.halted ? 'HALTED' : auth?.loggedIn ? `${auth.tier.toUpperCase()}` : 'OFFLINE'}
              {appVersion && <span className="rail-version"> · v{appVersion}</span>}
            </span>
          </div>
          {app?.claudeAccount?.email && (
            <div
              className="rail-text rail-account"
              title={`Drafting runs under ${app.claudeAccount.email}${app.claudeAccount.plan ? ' · ' + app.claudeAccount.plan : ''}`}
            >
              ✦ {app.claudeAccount.email}
            </div>
          )}
        </div>
      </nav>

      <main className="main">
        {screen === 'dashboard' ? (
          <div>
            {active && (
              <Dashboard
                campaign={active}
                prospects={prospects}
                usage={usage}
                progress={progress}
                // This campaign's own activity only.
                logs={logs.filter((l) => l.campaignId === active.id)}
                // Only the campaign whose own status is 'running' shows live controls —
                // otherwise every campaign in the list looked like the running one.
                running={running && active.status === 'running'}
                onRefresh={refreshActive}
                timeZone={app?.schedule.timeZone}
              />
            )}
          </div>
        ) : (
          <div style={{ maxWidth: screen === 'new' ? 1240 : 760, margin: '0 auto' }}>
            {screen === 'setup' && app && auth && (
              <Setup app={app} auth={auth} onChanged={refreshAppState} onNext={() => setScreen('new')} />
            )}
            {screen === 'new' && app && (
              <CampaignStudio
                app={app}
                onCreated={(id) => {
                  void refreshCampaigns()
                  openCampaign(id)
                }}
                onOpenForm={() => setScreen('form')}
              />
            )}
            {screen === 'form' && (
              <NewCampaign
                onCreated={(id) => {
                  void refreshCampaigns()
                  openCampaign(id)
                }}
              />
            )}
            {screen === 'campaigns' && (
              <CampaignsList
                campaigns={campaigns}
                logs={logs}
                onOpen={openCampaign}
                onNew={() => setScreen('new')}
                onDelete={deleteCampaign}
              />
            )}
            {screen === 'inbox' && <Inbox />}
            {screen === 'posts' && <Posts />}
            {screen === 'memory' && <Memory />}
            {screen === 'activity' && <Activity logs={logs} />}
            {screen === 'tools' && auth && <Tools auth={auth} />}
          </div>
        )}
      </main>

      {/* Floating shortcut back to the active campaign — shown whenever one is running, paused,
          or still being set up (a draft), and you're not already looking at it. */}
      {(() => {
        const live =
          campaigns.find((c) => c.status === 'running') ||
          campaigns.find((c) => c.status === 'paused') ||
          campaigns.find((c) => c.status === 'draft')
        if (!live) return null
        if (screen === 'dashboard' && activeId === live.id) return null
        const label = live.status === 'running' ? 'Running' : live.status === 'paused' ? 'Paused' : 'In setup'
        return (
          <button className="campaign-fab" onClick={() => openCampaign(live.id)} title="Open the active campaign">
            <span className={`fab-led ${live.status === 'running' ? 'fab-led-on' : ''}`} />
            <span className="fab-text">
              <span className="fab-label">{label}</span>
              <span className="fab-name">{live.config.name}</span>
            </span>
          </button>
        )
      })()}

      {notice && (
        <div className="modal-backdrop" onClick={() => setNotice(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2 className="modal-title">{notice.title}</h2>
            <p className="modal-body">{notice.message}</p>
            <div className="btn-row" style={{ justifyContent: 'flex-end' }}>
              <button className="btn btn-primary" onClick={() => setNotice(null)}>
                Got it
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function NavItem(props: {
  label: string
  active: boolean
  icon?: JSX.Element
  disabled?: boolean
  badge?: number
  onClick: () => void
}): JSX.Element {
  return (
    <button
      className="nav-item"
      aria-current={props.active}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      {/* Two markers occupy the same slot: the line icon shows while the rail is collapsed (so
          each step is identifiable at a glance), and it swaps to the small dot once the rail
          expands and the label is readable. CSS toggles which one is displayed. */}
      <span className="nav-marker">
        {props.icon && <span className="nav-ico">{props.icon}</span>}
        <span className="nav-dot" />
      </span>
      <span className="rail-text" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {props.label}
      </span>
      {props.badge !== undefined && <span className="nav-badge rail-text">{props.badge}</span>}
    </button>
  )
}

function CampaignsList(props: {
  campaigns: Campaign[]
  logs: LogEntry[]
  onOpen: (id: string) => void
  onNew: () => void
  onDelete: (id: string) => void
}): JSX.Element {
  const nameById = new Map(props.campaigns.map((c) => [c.id, c.config.name]))
  return (
    <>
      <div className="page-head">
        <div className="eyebrow">Campaigns</div>
        <h1>Your campaigns</h1>
        <p className="page-sub">Open one to watch it run, review held-back drafts, or resume where it paused.</p>
      </div>

      <div className="btn-row" style={{ marginBottom: 18 }}>
        <button className="btn btn-primary" onClick={props.onNew}>
          New campaign
        </button>
      </div>

      {props.campaigns.length === 0 ? (
        <div className="card">
          <div className="empty">
            <div className="empty-title">No campaigns yet</div>
            Create one to get started. Your first run should be a dry run.
          </div>
        </div>
      ) : (
        <div className="card">
          <div className="rows">
            {props.campaigns.map((c) => (
              <div key={c.id} className="row" style={{ borderBottom: '1px solid var(--line-soft)' }}>
                <button
                  className="row-open"
                  style={{ background: 'none', border: 'none', cursor: 'pointer', textAlign: 'left', padding: 0 }}
                  onClick={() => props.onOpen(c.id)}
                >
                  <div className="row-name">{c.config.name}</div>
                  <div className="row-sub">
                    {c.config.type} · {c.config.dryRun ? 'dry run' : 'live'}
                  </div>
                </button>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span
                    className={`tag ${
                      c.status === 'done'
                        ? 'tag-sent'
                        : c.status === 'halted'
                          ? 'tag-failed'
                          : c.status === 'running'
                            ? 'tag-sending'
                            : c.status === 'stopped'
                              ? 'tag-failed'
                              : 'tag-pending'
                    }`}
                  >
                    {c.status}
                  </span>
                  <button
                    className="btn btn-ghost btn-sm"
                    title="Delete this campaign and all its prospects"
                    onClick={() => props.onDelete(c.id)}
                  >
                    Remove
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* The FULL activity log — every line across all campaigns, newest first. Per-campaign logs
          live on each campaign's own dashboard; this is the "everything that happened" view. */}
      <div style={{ marginTop: 28 }}>
        <Activity logs={props.logs} nameById={nameById} title="Full activity — all campaigns" />
      </div>
    </>
  )
}
