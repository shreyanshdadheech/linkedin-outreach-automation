// Setup + login. Both God-rule-2 login paths live here (cookie import and email +
// password), plus the API key, the browser-the-cookies-came-from question (God rule 4),
// and the account age that drives the warm-up ramp.

import { useEffect, useState } from 'react'
import { bridge } from '../bridge.js'
import type { AppState } from '../../shared/ipc.js'
import { AI_PROVIDER_LABELS } from '../../shared/types.js'
import type { AiProvider, AuthState, BrowserProfile } from '../../shared/types.js'
import { zoneLabel } from '../../shared/schedule.js'

/** The zones most people here work in, offered first so nobody scrolls through 400 names. */
const COMMON_ZONES: Array<{ tz: string; label: string }> = [
  { tz: 'America/New_York', label: 'US Eastern (New York)' },
  { tz: 'America/Chicago', label: 'US Central (Chicago)' },
  { tz: 'America/Denver', label: 'US Mountain (Denver)' },
  { tz: 'America/Los_Angeles', label: 'US Pacific (Los Angeles)' },
  { tz: 'Europe/London', label: 'UK (London)' },
  { tz: 'Asia/Kolkata', label: 'India (Kolkata)' }
]

function allZones(): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] }
  try {
    return intl.supportedValuesOf?.('timeZone') ?? []
  } catch {
    return []
  }
}

function hourOption(h: number): string {
  if (h === 0) return '12 AM (midnight)'
  if (h === 24) return '12 AM (end of day)'
  if (h === 12) return '12 PM (noon)'
  return h < 12 ? `${h} AM` : `${h - 12} PM`
}

type LoginTab = 'password' | 'cookies'

export function Setup(props: {
  app: AppState
  auth: AuthState
  onChanged: () => void
  /** Advance to the campaign screen. Unlocks once LinkedIn login has happened. */
  onNext: () => void
}): JSX.Element {
  const { app, auth } = props
  const [cliMsg, setCliMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const [tab, setTab] = useState<LoginTab>('password')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [cookieJson, setCookieJson] = useState('')
  const [loginMsg, setLoginMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [senderName, setSenderNameLocal] = useState(auth.senderName ?? '')
  const [scheduleMsg, setScheduleMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const sched = app.schedule
  const zoneChoices = [
    ...COMMON_ZONES,
    // The laptop's own zone and the saved one always appear, even if they aren't in the short list.
    ...[sched.systemTimeZone, sched.timeZone]
      .filter((tz, i, arr) => arr.indexOf(tz) === i && !COMMON_ZONES.some((z) => z.tz === tz))
      .map((tz) => ({ tz, label: `${zoneLabel(tz)} (${tz})` }))
  ]
  const nowThere = new Intl.DateTimeFormat('en-US', {
    timeZone: sched.timeZone,
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit'
  }).format(new Date())

  async function saveSchedule(patch: Partial<typeof sched>): Promise<void> {
    const next = { timeZone: sched.timeZone, startHour: sched.startHour, endHour: sched.endHour, ...patch }
    const res = await bridge.invoke('setSchedule', next)
    setScheduleMsg(res.ok ? null : { ok: false, text: res.reason ?? 'Could not save the working hours.' })
    props.onChanged()
  }

  /** Switch which CLI drafts, and immediately report whether the new one actually works — a
   * silent switch to an assistant that isn't installed would only surface mid-campaign. */
  async function switchProvider(provider: AiProvider): Promise<void> {
    if (provider === app.aiProvider) return
    setBusy('cli')
    setCliMsg(null)
    try {
      const res = await bridge.invoke('setAiProvider', provider)
      setCliMsg({
        ok: res.ok,
        text: res.ok
          ? `${AI_PROVIDER_LABELS[provider]} is ready (v${res.version}). Messages will be drafted through it.`
          : res.reason ?? 'Check failed.'
      })
    } catch (err) {
      setCliMsg({ ok: false, text: err instanceof Error ? err.message : 'Could not switch.' })
    } finally {
      setBusy(null)
      props.onChanged()
    }
  }

  async function checkCli(): Promise<void> {
    setBusy('cli')
    setCliMsg(null)
    try {
      const res = await bridge.invoke('checkClaudeCli')
      setCliMsg({
        ok: res.ok,
        text: res.ok
          ? `${app.aiProviderLabel} is ready (v${res.version}). Messages will be drafted through it.`
          : res.reason ?? 'Check failed.'
      })
    } catch (err) {
      setCliMsg({ ok: false, text: err instanceof Error ? err.message : 'Check failed unexpectedly.' })
    } finally {
      setBusy(null)
      props.onChanged()
    }
  }

  async function setBrowser(profile: BrowserProfile): Promise<void> {
    await bridge.invoke('setBrowserProfile', profile)
    props.onChanged()
  }

  async function setAge(days: number): Promise<void> {
    await bridge.invoke('setAccountAge', days)
    props.onChanged()
  }

  async function saveSenderName(): Promise<void> {
    await bridge.invoke('setSenderName', senderName.trim())
    props.onChanged()
  }

  // Every login action wraps the IPC call in try/finally so the button ALWAYS resets,
  // even if the main process rejects — otherwise a backend error leaves it stuck spinning.
  async function doPasswordLogin(): Promise<void> {
    setBusy('login')
    setLoginMsg(null)
    try {
      const res = await bridge.invoke('loginWithPassword', email.trim(), password)
      setLoginMsg({ ok: res.ok, text: res.ok ? 'Logged in.' : res.reason ?? 'Login failed.' })
    } catch (err) {
      setLoginMsg({ ok: false, text: err instanceof Error ? err.message : 'Login failed unexpectedly.' })
    } finally {
      setBusy(null)
      props.onChanged()
    }
  }

  async function doCookieImport(): Promise<void> {
    setBusy('cookies')
    setLoginMsg(null)
    try {
      const res = await bridge.invoke('importCookies', cookieJson.trim())
      setLoginMsg({
        ok: res.ok,
        text: res.ok ? `Cookies accepted — logged in.${res.reason ? ' ' + res.reason : ''}` : res.reason ?? 'Import failed.'
      })
    } catch (err) {
      setLoginMsg({ ok: false, text: err instanceof Error ? err.message : 'Import failed unexpectedly.' })
    } finally {
      setBusy(null)
      props.onChanged()
    }
  }

  async function openWindow(): Promise<void> {
    try {
      await bridge.invoke('openLoginWindow')
    } catch {
      /* opening the window is best-effort */
    }
  }

  async function confirmManual(): Promise<void> {
    setBusy('confirm')
    try {
      const res = await bridge.invoke('confirmManualLogin')
      setLoginMsg({ ok: res.ok, text: res.ok ? 'Confirmed — logged in.' : res.reason ?? 'Still logged out.' })
    } catch (err) {
      setLoginMsg({ ok: false, text: err instanceof Error ? err.message : 'Could not confirm login.' })
    } finally {
      setBusy(null)
      props.onChanged()
    }
  }

  return (
    <>
      <div className="page-head">
        <div className="eyebrow">Setup</div>
        <h1>Get connected</h1>
        <p className="page-sub">
          Two things before your first campaign: a command-line assistant to draft your messages, and a
          LinkedIn login. No API key either way — drafting runs through a CLI you're already logged into.
        </p>
      </div>

      {!app.encryptionAvailable && (
        <div className="notice notice-warn">
          Your OS keychain isn't available, so secrets can't be encrypted at rest. They'll be stored in
          plain text in the app's data folder. On macOS and Windows this normally shouldn't happen.
        </div>
      )}

      {/* --- the drafting CLI --- */}
      <div className="card">
        <div className="card-head">
          <span className="card-title">Who writes the messages</span>
          <span className="card-num">
            {app.claudeCliAvailable ? `FOUND · v${app.claudeCliVersion}` : 'NOT FOUND'}
          </span>
        </div>
        <p className="field-hint" style={{ marginTop: 0 }}>
          Drafting runs a CLI on your own machine, on your own subscription. Pick whichever you're
          signed into — everything else about the tool is identical either way: the same prompts, the
          same validators, the same sending limits.
        </p>
        <div className="seg" style={{ marginBottom: 12 }}>
          <button
            className="seg-opt"
            aria-pressed={app.aiProvider === 'claude'}
            onClick={() => void switchProvider('claude')}
            disabled={busy === 'cli'}
          >
            <div className="seg-opt-title">Claude Code</div>
            <div className="seg-opt-desc">
              Runs <span className="mono">claude -p</span>. Needs Claude Code installed and logged in.
            </div>
          </button>
          <button
            className="seg-opt"
            aria-pressed={app.aiProvider === 'codex'}
            onClick={() => void switchProvider('codex')}
            disabled={busy === 'cli'}
          >
            <div className="seg-opt-title">ChatGPT (Codex CLI)</div>
            <div className="seg-opt-desc">
              Runs <span className="mono">codex exec</span>. Needs <span className="mono">codex login</span>{' '}
              done once.
            </div>
          </button>
        </div>
        <p className="field-hint" style={{ marginTop: 0 }}>
          {app.aiProvider === 'codex' ? (
            <>
              Install with <span className="mono">npm i -g @openai/codex</span>, then run{' '}
              <span className="mono">codex login</span> once. If <span className="mono">codex</span> isn't
              found, set <span className="mono">CODEX_CLI_PATH</span> to its full path. Codex is run
              read-only, in a temp folder, so a drafting call can never touch your files. It doesn't
              report token counts, so the AI usage card will show calls but not tokens.
            </>
          ) : (
            <>
              If <span className="mono">claude</span> isn't found, set{' '}
              <span className="mono">CLAUDE_CLI_PATH</span> to its full path.
            </>
          )}
        </p>
        {app.claudeAccount && (app.claudeAccount.email || app.claudeAccount.displayName || app.claudeAccount.plan) && (
          <div className="notice notice-ok" style={{ marginTop: 0 }}>
            Signed in as{' '}
            <strong>{app.claudeAccount.email ?? app.claudeAccount.displayName ?? app.claudeAccount.plan}</strong>
            {app.claudeAccount.plan && (app.claudeAccount.email || app.claudeAccount.displayName)
              ? ` · ${app.claudeAccount.plan}`
              : ''}
            . Drafting uses this account's subscription.
          </div>
        )}
        {cliMsg && <div className={`notice ${cliMsg.ok ? 'notice-ok' : 'notice-err'}`}>{cliMsg.text}</div>}
        <button className="btn btn-primary" onClick={checkCli} disabled={busy === 'cli'}>
          {busy === 'cli' ? 'Checking…' : `Check ${app.aiProviderLabel}`}
        </button>
      </div>

      {/* --- environment --- */}
      <div className="card">
        <div className="card-head">
          <span className="card-title">Environment</span>
          <span className="card-num">SAFETY</span>
        </div>

        <label className="field">
          <span className="field-label">Your name (the person these messages are sent from)</span>
          <input
            className="input"
            type="text"
            placeholder="e.g. Shreyansh Saha"
            value={senderName}
            onChange={(e) => setSenderNameLocal(e.target.value)}
            onBlur={() => void saveSenderName()}
          />
          <span className="field-hint">
            This is who the AI writes as — it introduces and signs messages with this name, so it
            never invents one. Use the name on the LinkedIn account you're sending from.
          </span>
        </label>

        <label className="field">
          <span className="field-label">Which browser did you take your LinkedIn cookies from?</span>
          <div className="seg">
            {(['chrome', 'brave'] as BrowserProfile[]).map((b) => (
              <button
                key={b}
                className="seg-opt"
                aria-pressed={auth.browserProfile === b}
                onClick={() => setBrowser(b)}
              >
                <div className="seg-opt-title" style={{ textTransform: 'capitalize' }}>
                  {b}
                </div>
              </button>
            ))}
          </div>
          <span className="field-hint">
            The tool runs in its own Chromium engine (Electron), so this only sets the user-agent it
            presents — matched to the (Chromium) browser you exported cookies from, to keep the
            session consistent. Chrome and Brave are the consistent choices.
          </span>
        </label>

        <label className="field">
          <span className="field-label">Roughly how old is this LinkedIn account?</span>
          <div className="seg">
            {[
              { label: 'Under 3 months', days: 30 },
              { label: '3–12 months', days: 180 },
              { label: 'Over a year', days: 400 }
            ].map((opt) => (
              <button
                key={opt.days}
                className="seg-opt"
                aria-pressed={auth.accountAgeDays === opt.days}
                onClick={() => setAge(opt.days)}
              >
                <div className="seg-opt-title">{opt.label}</div>
              </button>
            ))}
          </div>
          <span className="field-hint">
            New accounts ramp up slowly (5 → 10 → 14 → 16 invites/day over the first weeks) instead of
            starting at the full limit. Getting this wrong is the difference between warming up and getting
            flagged.
          </span>
        </label>
      </div>

      {/* --- schedule --- */}
      <div className="card">
        <div className="card-head">
          <span className="card-title">Working hours</span>
          <span className="card-num">SCHEDULE</span>
        </div>

        <label className="field">
          <span className="field-label">Your time zone</span>
          <select
            value={sched.timeZone}
            onChange={(e) => void saveSchedule({ timeZone: e.target.value })}
            style={{ maxWidth: 340 }}
          >
            <optgroup label="Common">
              {zoneChoices.map((z) => (
                <option key={z.tz} value={z.tz}>
                  {z.label}
                  {z.tz === sched.systemTimeZone ? ' · this laptop' : ''}
                </option>
              ))}
            </optgroup>
            <optgroup label="All time zones">
              {allZones()
                .filter((tz) => !zoneChoices.some((z) => z.tz === tz))
                .map((tz) => (
                  <option key={tz} value={tz}>
                    {tz.replace(/_/g, ' ')}
                  </option>
                ))}
            </optgroup>
          </select>
          <span className="field-hint">
            The zone you work in, which doesn't have to be the laptop's. It's {nowThere} there now.
          </span>
        </label>

        <label className="field">
          <span className="field-label">Hours the tool may act</span>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <select
              value={sched.startHour}
              onChange={(e) => void saveSchedule({ startHour: Number(e.target.value) })}
              style={{ maxWidth: 170 }}
            >
              {Array.from({ length: 24 }, (_, h) => (
                <option key={h} value={h}>
                  {hourOption(h)}
                </option>
              ))}
            </select>
            <span>to</span>
            <select
              value={sched.endHour}
              onChange={(e) => void saveSchedule({ endHour: Number(e.target.value) })}
              style={{ maxWidth: 170 }}
            >
              {Array.from({ length: 24 }, (_, i) => i + 1).map((h) => (
                <option key={h} value={h}>
                  {hourOption(h)}
                </option>
              ))}
            </select>
          </div>
          <span className="field-hint">
            Outside these hours the tool does nothing on LinkedIn, and daily limits reset at midnight
            in the zone above. 12 AM to 12 AM means all day. If campaigns run while you're away from
            the laptop, keep this to your normal working day (9 AM to 6 PM, say): activity at 3 AM
            looks like a bot.
          </span>
          {scheduleMsg && <div className="notice notice-err" style={{ marginTop: 8 }}>{scheduleMsg.text}</div>}
        </label>

        <label className="check">
          <input
            type="checkbox"
            checked={app.autoResumeEnabled}
            onChange={(e) => void bridge.invoke('setAutoResumeEnabled', e.target.checked).then(props.onChanged)}
          />
          <span>Resume campaigns by themselves</span>
        </label>
        <span className="field-hint">
          A campaign the tool paused carries on without you: a minute or two after you open the lid, a
          few minutes after the app reopens, when working hours start, and the morning after a daily
          limit. A campaign you pause or stop yourself stays that way, and a safety stop (a CAPTCHA, a
          LinkedIn warning) always waits for you. The laptop has to be on and awake: a closed lid means
          sleep, and nothing runs while it sleeps.
        </span>

        <label className="check" style={{ marginTop: 12 }}>
          <input
            type="checkbox"
            checked={app.openAtLogin}
            disabled={!app.canOpenAtLogin}
            onChange={(e) => void bridge.invoke('setOpenAtLogin', e.target.checked).then(props.onChanged)}
          />
          <span>Open this app when I log in to the Mac</span>
        </label>
        <span className="field-hint">
          {app.canOpenAtLogin
            ? 'So a restart doesn\'t leave campaigns waiting until you remember to open it. macOS may ask you to allow it under System Settings → General → Login Items.'
            : 'Available in the installed app, not in a development build.'}
        </span>
      </div>

      {/* --- inbox and Apollo (Campaign brain) --- */}
      <BrainSettings app={app} onChanged={props.onChanged} />

      {/* --- login --- */}
      <div className="card">
        <div className="card-head">
          <span className="card-title">LinkedIn login</span>
          <span className="card-num">{auth.loggedIn ? `LOGGED IN · ${auth.tier.toUpperCase()}` : 'LOGGED OUT'}</span>
        </div>

        {auth.loggedIn ? (
          <>
            <div className="notice notice-ok">
              Logged in. Plan: <strong>{auth.tier}</strong>
              {app.accountTierOverride === 'auto' ? ' (auto-detected)' : ' (set by you)'}.
            </div>

            <label className="field" style={{ marginTop: 12 }}>
              <span className="field-label">Your LinkedIn plan</span>
              <select
                value={app.accountTierOverride}
                onChange={(e) => void bridge.invoke('setAccountTier', e.target.value as never).then(props.onChanged)}
                style={{ maxWidth: 340 }}
              >
                <option value="auto">Auto-detect</option>
                <option value="free">Free</option>
                <option value="premium">Premium / Business</option>
                <option value="sales-navigator">Sales Navigator</option>
              </select>
              <span className="field-hint" style={{ marginTop: 6 }}>
                Auto-detect reads a small badge in LinkedIn's nav, which LinkedIn changes often — so a
                Premium/Business account can read as Free. If the plan above is wrong, set it here. This
                only affects what's shown and (for Sales Navigator) how many profiles it reads per day —
                invite limits are the same on every plan, and personalized notes are added whenever the
                invite dialog allows, regardless of this setting.
              </span>
            </label>

            <button className="btn" style={{ marginTop: 12 }} onClick={() => bridge.invoke('logout').then(props.onChanged)}>
              Log out
            </button>
          </>
        ) : (
          <>
            <div className="seg" style={{ marginBottom: 16 }}>
              <button className="seg-opt" aria-pressed={tab === 'password'} onClick={() => setTab('password')}>
                <div className="seg-opt-title">Email &amp; password</div>
                <div className="seg-opt-desc">Recommended — the session is minted here, on your machine.</div>
              </button>
              <button className="seg-opt" aria-pressed={tab === 'cookies'} onClick={() => setTab('cookies')}>
                <div className="seg-opt-title">Import cookies</div>
                <div className="seg-opt-desc">Paste an Edit This Cookie export.</div>
              </button>
            </div>

            {tab === 'password' ? (
              <>
                <label className="field">
                  <span className="field-label">LinkedIn email</span>
                  <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
                </label>
                <label className="field">
                  <span className="field-label">Password</span>
                  <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
                  <span className="field-hint">
                    Stored in your OS keychain, used only to log in. LinkedIn often asks for a code on a new
                    device — if it does, finish that in the LinkedIn window, then press “I've finished”.
                  </span>
                </label>
                <div className="btn-row">
                  <button className="btn btn-primary" onClick={doPasswordLogin} disabled={!email.trim() || !password || busy === 'login'}>
                    {busy === 'login' ? 'Logging in…' : 'Log in'}
                  </button>
                  <button className="btn btn-ghost" onClick={confirmManual} disabled={busy === 'confirm'}>
                    I've finished logging in
                  </button>
                </div>
              </>
            ) : (
              <>
                <ol className="step-list" style={{ marginBottom: 14, color: 'var(--muted)', fontSize: 12.5, paddingLeft: 2 }}>
                  <li>In Chrome, open LinkedIn while logged in.</li>
                  <li>
                    Open the <span className="kbd">Edit This Cookie</span> extension and click the export
                    (copy) button.
                  </li>
                  <li>Paste the JSON it copied below. It must include both <span className="mono">li_at</span> and <span className="mono">JSESSIONID</span>.</li>
                </ol>
                <label className="field">
                  <textarea
                    value={cookieJson}
                    onChange={(e) => setCookieJson(e.target.value)}
                    placeholder='[{"name":"li_at","value":"...","domain":".linkedin.com"}, ...]'
                    style={{ minHeight: 130, fontFamily: 'var(--mono)', fontSize: 12 }}
                  />
                </label>
                <button className="btn btn-primary" onClick={doCookieImport} disabled={!cookieJson.trim() || busy === 'cookies'}>
                  {busy === 'cookies' ? 'Importing…' : 'Import cookies'}
                </button>
              </>
            )}

            <div className="divider" />
            <div className="btn-row">
              <button className="btn btn-ghost" onClick={openWindow}>
                Open the LinkedIn window
              </button>
              <span className="field-hint" style={{ margin: 0 }}>
                Opens the browser we drive, so you can watch or log in by hand.
              </span>
            </div>

            {loginMsg && <div className={`notice ${loginMsg.ok ? 'notice-ok' : 'notice-err'}`} style={{ marginTop: 14, marginBottom: 0 }}>{loginMsg.text}</div>}
          </>
        )}
      </div>

      {/* --- next --- : unlocks once LinkedIn login has happened */}
      <div className="card">
        <div className="card-head">
          <span className="card-title">Ready to go</span>
          <span className="card-num">{auth.loggedIn ? 'SETUP COMPLETE' : 'FINISH LOGIN'}</span>
        </div>
        <div className="btn-row">
          <button className="btn btn-primary" onClick={props.onNext} disabled={!auth.loggedIn}>
            Next: create a campaign →
          </button>
          {!auth.loggedIn ? (
            <span className="field-hint" style={{ margin: 0 }}>
              Log in to LinkedIn above to unlock this.
            </span>
          ) : !app.claudeCliAvailable ? (
            <span className="field-hint" style={{ margin: 0 }}>
              You're logged in. Check the drafting CLI above too so drafting works.
            </span>
          ) : (
            <span className="field-hint" style={{ margin: 0 }}>
              You're all set.
            </span>
          )}
        </div>
      </div>
    </>
  )
}

/** Inbox checking, and the Trellus connector. */
function BrainSettings(props: { app: AppState; onChanged: () => void }): JSX.Element {
  const { app } = props
  const [code, setCode] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [status, setStatus] = useState<Awaited<ReturnType<typeof bridge.invoke<'trellusStatus'>>> | null>(null)
  const check = async (): Promise<void> => setStatus(await bridge.invoke('trellusStatus'))
  useEffect(() => {
    if (app.trellusConnected) void check()
  }, [app.trellusConnected])
  async function save(value: string): Promise<void> {
    const res = await bridge.invoke('setTrellusConnection', value)
    setMsg(res.ok ? { ok: true, text: value ? 'Connected to Trellus.' : 'Disconnected.' } : { ok: false, text: res.reason ?? 'Could not connect.' })
    if (res.ok) setCode('')
    props.onChanged()
    if (res.ok && value) void check()
  }
  return (
    <div className="card">
      <div className="card-head">
        <span className="card-title">Inbox and Trellus</span>
        <span className="card-num">{app.trellusConnected ? 'TRELLUS CONNECTED' : 'TRELLUS NOT CONNECTED'}</span>
      </div>
      <label className="check">
        <input
          type="checkbox"
          checked={app.inboxScanEnabled}
          onChange={(e) => void bridge.invoke('setInboxScanEnabled', e.target.checked).then(props.onChanged)}
        />
        <span>Check my LinkedIn inbox for replies a few times a day</span>
      </label>
      <span className="field-hint">
        Inside working hours, about every 3 to 5 hours. Only conversations with people a campaign contacted
        are opened, so everyone else&apos;s messages stay unread. Each reply is sorted and, where it deserves one,
        an answer is drafted for you to approve in the Inbox.
      </span>

      <label className="field" style={{ marginTop: 14 }}>
        <span className="field-label">Trellus connection code</span>
        <div className="btn-row" style={{ marginTop: 0 }}>
          <input type="password" value={code} placeholder={app.trellusConnected ? 'Connected. Paste a new code to replace it.' : 'trellus-connect:…'} onChange={(e) => setCode(e.target.value)} style={{ flex: 1 }} />
          {code.trim() ? (
            <button className="btn btn-primary" onClick={() => void save(code)}>Connect</button>
          ) : (
            app.trellusConnected && <button className="btn" onClick={() => void save('')}>Disconnect</button>
          )}
        </div>
        <span className="field-hint">
          In Trellus Call Analyzer: Share → LinkedIn tool → Create connection code, then paste it here. With it,
          every list is matched against Trellus, and each person&apos;s calls, dispositions and latest notes help
          plan the campaign and personalise their message. You can revoke the code in Trellus at any time.
        </span>
        {status?.connected && (
          <div className={`notice ${status.ok ? 'notice-ok' : 'notice-err'}`} style={{ marginTop: 8 }}>
            {status.ok
              ? `Trellus has ${status.people ?? 0} people, ${status.withLinkedin ?? 0} with a LinkedIn profile.${status.updatedAt ? ` Last published ${new Date(status.updatedAt).toLocaleString()}.` : ''}`
              : status.reason}
          </div>
        )}
        {msg && <div className={`notice ${msg.ok ? 'notice-ok' : 'notice-err'}`} style={{ marginTop: 8 }}>{msg.text}</div>}
      </label>
    </div>
  )
}
