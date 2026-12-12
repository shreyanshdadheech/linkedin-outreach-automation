// Main-process entry point. Wires the modules together, registers the single IPC
// handler, and owns the application window. All the real logic lives in the modules this
// imports; this file is glue.

import { app, BrowserWindow, ipcMain, shell, net, Notification, powerMonitor, powerSaveBlocker, screen } from 'electron'
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Store } from './store.js'
import { Secrets } from './secrets.js'
import { Governor } from './governor.js'
import { LinkedInDriver, type EtcCookie } from './driver/driver.js'
import { DryRunDriver } from './driver/dryrun.js'
import { AiCli } from './claude/cli.js'
import { makeBackend } from './claude/backends.js'
import { CampaignRunner, type PauseKind } from './runner.js'
import { wordingSources, validateDraft, summarize } from './claude/validators.js'
import { validateComment } from './claude/engagement.js'
import { CONNECTION_NOTE_MAX_CHARS, PACING } from './limits.js'
import { formatResumeTime, isValidTimeZone, systemTimeZone, zoneLabel } from '../shared/schedule.js'
import { parseCsv, deriveNameFromUrl, resolveWithReferenceSheet } from './csv.js'
import { GoogleSession } from './google.js'
import { CHANNELS, type Api, type AppState, type Events } from '../shared/ipc.js'
import type { AccountTier, AiProvider, AuthState, AutoResume, AutoResumeWhy, BrowserProfile, Campaign, CampaignConfig, CsvParseResult, Prospect, SavedPost, ScannedConnection, ScheduleSettings, SenderProfile, TrellusLeadRequest } from '../shared/types.js'
import { noteLimitFor, pitchBriefIsUsable } from '../shared/types.js'
import { findKeywords, parseKeywords, summariseHits } from '../shared/keyword-scan.js'
import { sleep } from './humanize.js'
import { CampaignBrain } from './brain.js'
import { TrellusClient, parseConnectionCode, leadSearchQuery, leadRequestRows } from './trellus.js'
import type { SearchResultRow } from './driver/people-search.js'
import type { PostCard } from './driver/feed-posts.js'
import { examplePosts, parsePasted, postKey } from '../shared/posts.js'

// Pin the app's internal name so `userData` is ALWAYS ".../linkedin-outreach", independent of the
// packaged display name ("LinkedIn Outreach"). Without this, the packaged build would derive its
// name from productName and use a DIFFERENT userData folder — silently orphaning the user's existing
// campaigns, LinkedIn session, and settings, and losing them again on every renamed release. Must be
// set before anything reads app.getPath('userData'). Keep this string stable across all versions.
app.setName('linkedin-outreach')

/**
 * The parse result as the RENDERER should see it: everything except `pending` (an internal list of
 * rows awaiting Google-Sheet resolution, which the UI has no use for).
 *
 * This exists because the IPC handlers used to hand-build `{accepted, rejected, duplicatesRemoved}`
 * and silently DROPPED the rest — so the upload preview always showed "0 with call transcripts, 0
 * with pointers" even on a file full of transcripts, and (later) never saw the detected-columns
 * report either. Spreading the whole result keeps new fields working automatically.
 */
function publicParse(parsed: CsvParseResult & { pending?: unknown }): CsvParseResult {
  const { pending: _pending, ...rest } = parsed
  return rest as CsvParseResult
}

// Keep the LinkedIn window's renderer FULLY ACTIVE even when it's hidden, unfocused, or occluded
// behind the app window — which is the normal state during background automation. Without these,
// Chromium throttles/suspends layout and rendering for a backgrounded/occluded window, and
// LinkedIn's message composer (and other lazily-laid-out UI) ends up rendered at 0x0, so we can't
// click or type into it. These MUST be set before the app is ready. (CalculateNativeWinOcclusion
// is the macOS/Windows occlusion detector that marks a covered window "hidden".)
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')

// OPT-IN developer switch: expose Chrome DevTools Protocol so the live LinkedIn DOM can be
// inspected while the app runs. This is how the connection-request bug was finally solved —
// reading the real markup instead of guessing at selectors from screenshots.
//
// Deliberately OFF unless LI_DEBUG_PORT is set: an open debugging port lets ANY local process
// drive this window, and this window is signed into the user's LinkedIn account. It is a
// debugging tool, never a default.
const debugPort = (process.env.LI_DEBUG_PORT ?? '').trim()
if (/^\d+$/.test(debugPort)) {
  app.commandLine.appendSwitch('remote-debugging-port', debugPort)
  app.commandLine.appendSwitch('remote-allow-origins', `http://127.0.0.1:${debugPort}`)
}

const isDev = !!process.env.ELECTRON_RENDERER_URL

/** How often to look for a tool-made pause that is due to resume. */
const AUTO_RESUME_TICK_MS = 60_000
/** Automatic retries into the same AI usage limit before the tool stops and leaves it to you. */
const AI_LIMIT_MAX_RETRIES = 3

function randomBetween(min: number, max: number): number {
  return min + Math.random() * (max - min)
}

/** "9 AM", "12 PM", "midnight" — for log lines about working hours. */
function hourLabel(h: number): string {
  if (h === 0 || h === 24) return 'midnight'
  if (h === 12) return 'noon'
  return h < 12 ? `${h} AM` : `${h - 12} PM`
}

/** Why a campaign is resuming by itself, worded for the activity log. Deliberately avoids
 * "paused"/"stopped"/"done": the dashboard reads those words in a log line as "the run ended". */
const RESUME_WHY_LABEL: Record<AutoResumeWhy, string> = {
  sleep: 'the laptop woke up',
  quit: 'the app reopened',
  hours: 'working hours have started',
  'daily-limit': 'the daily limits have reset',
  'ai-limit': 'retrying after the AI usage limit'
}

/** Cap on how many invites the standalone cleanup withdraws per run. Run again for more.
 * Kept bounded so one session never looks like an unattended bulk script. */
const STANDALONE_WITHDRAW_MAX = 80

class App {
  private mainWindow: BrowserWindow | null = null
  private readonly store: Store
  private readonly secrets: Secrets
  private driver: LinkedInDriver
  private readonly claude = new AiCli()
  /** Inbox scanner, reply planner, tool memory and the campaign chat. */
  private readonly brain: CampaignBrain
  private readonly google = new GoogleSession()
  private runner: CampaignRunner | null = null
  /** The campaign whose runner is currently going — so log lines and driver diagnostics emitted
   * during the run get scoped to it. Null when no run is active. */
  private activeCampaignId: string | null = null
  /** When a run pauses because the internet dropped, we poll for the connection to come back and
   * auto-resume. This timer + id track that watch (only one campaign runs at a time). */
  private networkWatchTimer: ReturnType<typeof setInterval> | null = null
  private networkWatchCampaignId: string | null = null
  /** When this app session began — the "session" half of the live cost counter. */
  private readonly sessionStartedAt = Date.now()
  /** Consecutive auto-resumes that died again almost immediately — drives the backoff and the
   * give-up threshold, so a throttled account is never retried at indefinitely. */
  private networkResumeStreak = 0
  private lastNetworkResumeAt = 0
  /** Ticks every minute to pick up tool-made pauses (sleep, quit, off-hours, daily limits) that are
   * due to resume. */
  private autoResumeChecking = false
  /** The last automatic resume, so a run that walks straight back into the same AI usage limit
   * backs off and then gives up instead of retrying on a fixed beat. */
  private lastAutoResume: { campaignId: string; why: AutoResumeWhy; at: number; attempts: number } | null = null
  /** Power-save blocker id, active while a campaign runs so the device doesn't sleep mid-run. */
  private powerSaveBlockerId: number | null = null
  private withdrawAbort: AbortController | null = null
  /** Lets a long connections scroll be stopped from the UI. */
  private connectionsAbort: AbortController | null = null
  /** Abort handle for a keyword sweep, which is a long run of real page visits. */
  private scanAbort: AbortController | null = null
  /**
   * How many connection exports and keyword sweeps have run this session, so each one gets a
   * number in the activity log.
   *
   * These are real jobs against the account — an export scrolls the connections list, a sweep
   * opens one profile per person and spends the daily read budget — and the log previously showed
   * only loose progress lines with nothing tying them together. After three runs in an afternoon
   * there was no way to tell which numbers belonged to which, or what any of them had been asked
   * to look for.
   */
  private exportRuns = 0
  private scanRuns = 0
  private withdrawRunning = false
  private auth: AuthState = {
    loggedIn: false,
    tier: 'unknown',
    memberName: null,
    browserProfile: 'chrome',
    accountAgeDays: null,
    senderName: null,
    senderRole: null,
    senderCompany: null,
    senderAbout: null,
    aiProvider: 'claude'
  }
  /** The tier auto-detection last read from LinkedIn — kept so a manual override can be applied (or
   * cleared back to 'auto') and reflected instantly, without re-navigating LinkedIn. */
  private detectedTier: AccountTier = 'unknown'

  /** A plain-text debug log on disk — every activity line, timestamped. Lives next to the app's
   * data so the user can grab it and send it over when something goes wrong in the background. */
  private readonly debugLogPath: string

  constructor() {
    const dir = join(app.getPath('userData'), 'data')
    this.store = new Store(dir)
    this.secrets = new Secrets(dir)
    this.debugLogPath = join(dir, 'debug.log')
    // Only Chromium profiles are supported now; coerce any older stored value (firefox/edge/safari)
    // to chrome so it stays consistent with Electron's actual engine.
    const storedProfile = this.secrets.get('browserProfile')
    this.auth.browserProfile = storedProfile === 'chrome' || storedProfile === 'brave' ? storedProfile : 'chrome'
    this.auth.accountAgeDays = this.secrets.get('accountAgeDays') ?? null
    this.auth.senderName = this.secrets.get('senderName') ?? null
    this.auth.senderRole = this.secrets.get('senderRole') ?? null
    this.auth.senderCompany = this.secrets.get('senderCompany') ?? null
    this.auth.senderAbout = this.secrets.get('senderAbout') ?? null
    // Which CLI drafts. Older installs have nothing stored and stay on Claude, which is what they
    // were using — the setting can never silently switch someone's assistant.
    const storedProvider = this.secrets.get('aiProvider')
    this.auth.aiProvider = storedProvider === 'codex' ? 'codex' : 'claude'
    this.claude.setProvider(this.auth.aiProvider)
    // Standing corrections from past rewrites apply to every draft from launch onwards.
    this.claude.setWritingLessons(this.store.writingLessons())
    this.driver = new LinkedInDriver(this.auth.browserProfile)
    this.driver.onSafetyStop = (reason) => { this.store.halt(reason); this.pushUsage() }
    // Surface the driver's connection-check steps in the activity log so the flow is visible.
    this.driver.onDiag = (m) => this.log('info', m)
    this.brain = new CampaignBrain({
      store: this.store,
      // A getter: the driver is replaced when the browser profile changes.
      driver: {
        readInboxList: () => this.driver.readInboxList(),
        readThreadFresh: (url) => this.driver.readThreadFresh(url),
        sendMessage: (url, text, name) => this.driver.sendMessage(url, text, name)
      },
      claude: this.claude,
      governor: () => this.governorFor(false),
      trellus: () => this.secrets.get('trellusConnection') ?? null,
      inboxScanEnabled: () => this.secrets.get('inboxScan') !== false,
      linkedinFree: () =>
        !this.windowBusy({ inbox: false }) && !this.autoResumeChecking,
      sender: () => this.senderProfile(),
      log: (level, msg) => this.log(level, msg),
      notify: (title, body) => {
        try {
          if (Notification.isSupported()) new Notification({ title, body }).show()
        } catch {
          /* a notification is a convenience; never let it break the scan */
        }
      },
      changed: () => this.emit('inbox:update', { waiting: this.store.listInbox().filter((i) => i.status === 'review').length }),
      sleep: (ms) => sleep(ms)
    })
  }

  /**
   * Nothing can be running at launch. A campaign still marked 'running' was cut off by a quit, a
   * crash or a shutdown, not stopped by the user, so it is parked to resume. Any campaign waiting to
   * resume after a sleep or a quit waits a few minutes more: nobody fires off connection requests
   * the second their laptop starts.
   */
  private recoverInterruptedRuns(): void {
    const settleAt = Date.now() + randomBetween(120_000, 240_000)
    for (const c of this.store.listCampaigns()) {
      if (c.status === 'running') {
        this.store.setCampaignStatus(c.id, 'paused', c.haltReason)
        if (!c.autoResume && this.autoResumeEnabled()) {
          this.store.setCampaignAutoResume(c.id, { at: settleAt, why: 'quit', attempts: 0 })
        }
      }
      const ar = this.store.getCampaign(c.id)?.autoResume
      if (ar && (ar.why === 'quit' || ar.why === 'sleep') && ar.at < settleAt) {
        this.store.setCampaignAutoResume(c.id, { ...ar, at: settleAt })
      }
    }
  }

  // --- schedule & automatic resume ---------------------------------------------------

  /** The user's working hours and zone, falling back to the laptop's zone and limits.ts. */
  private schedule(): ScheduleSettings {
    const tz = this.secrets.get('scheduleTimeZone')
    return {
      timeZone: tz && isValidTimeZone(tz) ? tz : systemTimeZone(),
      startHour: this.secrets.get('workingStartHour') ?? PACING.workingHours.startHour,
      endHour: this.secrets.get('workingEndHour') ?? PACING.workingHours.endHour
    }
  }

  private autoResumeEnabled(): boolean {
    return this.secrets.get('autoResume') !== false
  }

  /** Login items only mean something for the installed app; in development they would register the
   * bare Electron binary. */
  private canOpenAtLogin(): boolean {
    return app.isPackaged && process.platform === 'darwin'
  }

  /**
   * When a campaign the tool paused should pick itself back up, or null when it shouldn't (auto
   * resume is off, the network watch already owns it, or the AI limit has been retried enough).
   */
  private plannedResume(campaign: Campaign, kind: PauseKind): AutoResume | null {
    if (!this.autoResumeEnabled() || kind === 'network') return null
    const gov = this.governorFor(campaign.config.dryRun)
    if (kind === 'hours') return { at: gov.resumeTime('now'), why: 'hours', attempts: 0 }
    if (kind === 'daily-limit') return { at: gov.resumeTime('daily-limit'), why: 'daily-limit', attempts: 0 }
    // An AI usage limit: back off 1h, 2h, 4h, counting only retries that hit the limit again soon
    // after resuming. Then stop and leave it to the user.
    const prev = this.lastAutoResume
    const again = !!prev && prev.campaignId === campaign.id && prev.why === 'ai-limit' && Date.now() - prev.at < 30 * 60_000
    const attempts = again && prev ? prev.attempts + 1 : 0
    if (attempts >= AI_LIMIT_MAX_RETRIES) return null
    return { at: gov.resumeTime('now', Date.now() + 60 * 60_000 * 2 ** attempts), why: 'ai-limit', attempts }
  }

  /** The sentence that replaces "resume it later" in a pause notice, when the app will do it. */
  private describeAutoResume(campaign: Campaign, kind: PauseKind): string | null {
    if (!this.autoResumeEnabled() || kind === 'network') return null
    const plan = this.plannedResume(campaign, kind)
    if (!plan) {
      return kind === 'ai-limit'
        ? 'It has run into this limit several times in a row, so it will not retry by itself. Resume it when you are ready.'
        : null
    }
    return `It will resume by itself ${formatResumeTime(plan.at, this.schedule().timeZone, Date.now())}.`
  }

  /** After a run ends: if it paused by itself on something that clears with time, schedule the
   * resume. A pause somebody asked for never reaches here (`pauseKind()` is null then). */
  private afterRun(campaignId: string, runner: CampaignRunner): void {
    if (this.runner !== runner) return // a newer run has taken over
    const c = this.store.getCampaign(campaignId)
    if (!c || c.status !== 'paused') return
    const kind = runner.pauseKind()
    if (!kind) return
    const plan = this.plannedResume(c, kind)
    if (!plan) {
      if (kind === 'ai-limit' && this.autoResumeEnabled()) {
        this.log('warn', 'The AI usage limit was hit again right after resuming. Not retrying by itself any more — resume it when you are ready.', { campaignId })
      }
      return
    }
    this.store.setCampaignAutoResume(c.id, plan)
    this.log('info', `Will resume by itself ${formatResumeTime(plan.at, this.schedule().timeZone, Date.now())}.`, { campaignId })
  }

  /** Re-time pending resumes after the working hours or zone change, so a new window takes effect
   * straight away instead of at the old time. */
  private rescheduleAutoResumes(): void {
    for (const c of this.store.listCampaigns()) {
      const ar = c.autoResume
      if (c.status !== 'paused' || !ar) continue
      const gov = this.governorFor(c.config.dryRun)
      if (ar.why === 'hours') this.store.setCampaignAutoResume(c.id, { ...ar, at: gov.resumeTime('now') })
      else if (ar.why === 'daily-limit') this.store.setCampaignAutoResume(c.id, { ...ar, at: gov.resumeTime('daily-limit') })
    }
  }

  /** Start watching for sleep/wake and for pauses that are due to resume. Needs the app ready
   * (powerMonitor is unavailable before). */
  startBackgroundResume(): void {
    // Here, not in the constructor: the constructor also runs in a second copy of the app that is
    // about to quit, and that copy must never write to the store the first copy is using.
    this.recoverInterruptedRuns()
    powerMonitor.on('suspend', () => this.onSystemSuspend())
    powerMonitor.on('resume', () => this.onSystemResume())
    setInterval(() => void this.checkAutoResume(), AUTO_RESUME_TICK_MS)
  }

  /**
   * The lid closed (or the Mac is going to sleep for any reason). Stop at the next safe checkpoint
   * rather than freezing mid-step, and remember to carry on after the wake. The idle-sleep case is
   * already prevented by the power-save blocker; this is the sleep nothing can prevent.
   */
  private onSystemSuspend(): void {
    const id = this.activeCampaignId
    if (!id || !this.runner?.isRunning()) return
    const auto = this.autoResumeEnabled()
    if (auto) this.store.setCampaignAutoResume(id, { at: Date.now(), why: 'sleep', attempts: 0 })
    this.log(
      'info',
      auto
        ? 'The laptop is going to sleep, so the campaign is pausing. It carries on by itself a minute or two after the laptop wakes.'
        : 'The laptop is going to sleep, so the campaign is pausing. Resume it when you are back.',
      { campaignId: id }
    )
    this.runner.stop()
    this.store.flushNow()
  }

  /** Give Wi-Fi a minute or two to come back before touching LinkedIn after a wake. */
  private onSystemResume(): void {
    const settleAt = Date.now() + randomBetween(60_000, 150_000)
    for (const c of this.store.listCampaigns()) {
      const ar = c.autoResume
      if (ar && ar.why === 'sleep' && ar.at < settleAt) this.store.setCampaignAutoResume(c.id, { ...ar, at: settleAt })
    }
  }

  /**
   * The Campaign brain's own work, once a minute when nothing else holds the LinkedIn window:
   * follow-ups that are due, one approved inbox answer, and the inbox check a few times a day.
   * During a run the same work happens between prospects instead (see launchRunner).
   */
  private brainTicking = false
  private async brainTick(): Promise<void> {
    if (this.brainTicking || this.autoResumeChecking || this.networkWatchTimer || this.windowBusy()) return
    if (!this.auth.loggedIn || this.store.haltState().halted) return
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return
    this.brainTicking = true
    try {
      await this.brain.tick()
    } catch (err) {
      this.log('warn', `Inbox work stopped: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      this.brainTicking = false
    }
  }

  /**
   * Resume the earliest campaign whose tool-made pause is due. One at a time, like every run. Never
   * through a safety stop, never without a login or a working AI CLI, never outside working hours
   * (a due resume that lands outside them is re-timed to the next opening), and never while
   * anything else owns the LinkedIn window.
   */
  private async checkAutoResume(): Promise<void> {
    // One thing at a time in the LinkedIn window: the brain's work first, then any resume.
    await this.brainTick()
    if (this.brainTicking || this.brain.isBusy()) return
    if (this.autoResumeChecking || !this.autoResumeEnabled()) return
    if (this.networkWatchTimer || this.windowBusy()) return
    if (!this.auth.loggedIn || this.store.haltState().halted) return
    // With every window closed the user has put the app away; wait until it is opened again.
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return
    const now = Date.now()
    const due = this.store
      .listCampaigns()
      .filter((c) => c.status === 'paused' && c.autoResume && c.autoResume.at <= now)
      .sort((a, b) => (a.autoResume?.at ?? 0) - (b.autoResume?.at ?? 0))[0]
    const ar = due?.autoResume
    if (!due || !ar) return

    this.autoResumeChecking = true
    try {
      if (!due.config.dryRun) {
        const window = this.governorFor(false).withinWorkingWindow()
        if (!window.ok && window.retryAt) {
          this.store.setCampaignAutoResume(due.id, { ...ar, at: window.retryAt })
          return
        }
      }
      // Quietly try again next tick if the connection or the CLI isn't back yet.
      if (!(await this.hasInternet())) return
      if ((await this.claude.version()) === null) return
      if (this.windowBusy() || this.store.getCampaign(due.id)?.status !== 'paused') return
      this.lastAutoResume = { campaignId: due.id, why: ar.why, at: Date.now(), attempts: ar.attempts }
      this.log('info', `Resuming "${due.config.name}" by itself (${RESUME_WHY_LABEL[ar.why]}).`, { campaignId: due.id })
      this.launchRunner(due)
    } finally {
      this.autoResumeChecking = false
    }
  }

  createWindow(): void {
    this.mainWindow = new BrowserWindow({
      width: 1180,
      height: 820,
      minWidth: 900,
      minHeight: 640,
      title: 'LinkedIn Outreach',
      // The theme's page colour, so the window never flashes white before the UI paints.
      backgroundColor: '#07090d',
      // Start hidden and reveal on ready-to-show, so the window appears fully painted
      // and can be pulled to the foreground (a shell-launched app on macOS otherwise
      // opens behind everything, or not visibly at all).
      show: false,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false // preload uses ipcRenderer; the renderer itself stays sandboxed of Node
      }
    })

    const reveal = (from: string): void => {
      if (process.env.ELECTRON_SMOKE) return // stay headless for the boot smoke test
      const win = this.mainWindow
      if (!win || win.isDestroyed()) return
      win.show()
      win.focus()
      win.moveTop()
      // Briefly pin above everything so it can't open behind the current app, then relax.
      win.setAlwaysOnTop(true, 'floating')
      setTimeout(() => {
        if (!win.isDestroyed()) win.setAlwaysOnTop(false)
      }, 600)
      app.focus({ steal: true }) // bring the app to the front on macOS
      console.log(`window revealed (${from})`)
    }

    // Reveal on whichever fires first — ready-to-show is normal, did-finish-load is a
    // fallback in case the former doesn't fire in this launch environment.
    this.mainWindow.once('ready-to-show', () => reveal('ready-to-show'))
    this.mainWindow.webContents.once('did-finish-load', () => reveal('did-finish-load'))

    if (process.env.ELECTRON_RENDERER_URL) {
      void this.mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
    } else {
      void this.mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
    }

    // Boot smoke test (CI): with ELECTRON_SMOKE=1, verify the renderer mounted and the
    // preload bridge is exposed, print the result, and exit. No effect in normal use.
    if (process.env.ELECTRON_SMOKE) {
      this.mainWindow.webContents.once('did-finish-load', () => {
        void this.runSmokeTest()
      })
    }
  }

  private async runSmokeTest(): Promise<void> {
    try {
      await new Promise((r) => setTimeout(r, 1200))
      const result = await this.mainWindow!.webContents.executeJavaScript(
        `({
          hasBridge: typeof window.bridge === 'object' && typeof window.bridge.invoke === 'function',
          mounted: (document.getElementById('root')?.children.length ?? 0) > 0,
          brand: document.querySelector('.brand-name')?.textContent ?? null,
          heading: document.querySelector('h1')?.textContent ?? null,
          navItems: document.querySelectorAll('.nav-item').length
        })`
      )
      const ok = result.hasBridge && result.mounted && result.navItems > 0
      console.log(`SMOKE ${ok ? 'PASS' : 'FAIL'} ${JSON.stringify(result)}`)
      app.exit(ok ? 0 : 1)
    } catch (err) {
      console.log(`SMOKE FAIL ${err instanceof Error ? err.message : String(err)}`)
      app.exit(1)
    }
  }

  private emit<K extends keyof Events>(event: K, payload: Events[K]): void {
    this.mainWindow?.webContents.send(CHANNELS.event, event, payload)
  }

  private log(
    level: 'info' | 'warn' | 'error',
    message: string,
    opts?: { campaignId?: string; segment?: boolean }
  ): void {
    // Tag with the explicit campaign if given, otherwise the campaign whose runner is currently
    // going (so the runner's own log lines and the driver's diagnostics are scoped correctly).
    const campaignId = opts?.campaignId ?? this.activeCampaignId ?? undefined
    const at = Date.now()
    this.store.log(level, message, { campaignId, segment: opts?.segment })
    this.emit('log', { at, level, message, campaignId, segment: opts?.segment })
    // Mirror to the on-disk debug log (best-effort — never let logging break the app).
    try {
      appendFileSync(this.debugLogPath, `${new Date(at).toISOString()} [${level}] ${message}\n`)
    } catch {
      /* ignore disk errors */
    }
  }

  /**
   * What holds the LinkedIn window right now, or null when it is free. One window, one mouse: two
   * jobs clicking in it land clicks on the wrong controls, so EVERY job that drives the window
   * checks this one function before it starts. `inbox: false` is for the inbox brain itself.
   */
  private windowBusy(opts: { inbox?: boolean } = {}): string | null {
    if (this.runner?.isRunning()) return 'A campaign is using the LinkedIn window. Pause it first, then try again.'
    if (this.withdrawRunning) return 'The invite cleanup is using the LinkedIn window. Let it finish (or stop it) first.'
    if (this.connectionsAbort) return 'Your connections are being read in the LinkedIn window. Let it finish first.'
    if (this.scanAbort) return 'Another job (a sweep, a search or Posts) is using the LinkedIn window. Let it finish first.'
    if (opts.inbox !== false && this.brain.isBusy()) return 'The inbox is being checked in the LinkedIn window. Try again in a minute.'
    return null
  }

  /** Why a one-off LinkedIn job can't start right now, or null when it can. */
  private searchBlocked(): string | null {
    if (!this.auth.loggedIn) return 'Log in to LinkedIn first.'
    const busy = this.windowBusy()
    if (busy) return busy
    if (this.store.haltState().halted) return 'A safety stop is active. Clear it first.'
    return null
  }

  /** Up to `pages` pages of LinkedIn people results, each one a governed profile view, paced
   *  like a person. Stops at the governor's limit and says why. */
  private async governedPeopleSearch(keywords: string, pages: number, network?: Array<'F' | 'S' | 'O'>): Promise<{ rows: SearchResultRow[]; pagesRead: number; stoppedEarly?: string }> {
    const gov = this.governorFor(false)
    const want = Math.max(1, Math.min(10, Math.round(pages)))
    const seen = new Map<string, SearchResultRow>()
    let pagesRead = 0
    let stoppedEarly: string | undefined
    this.log('info', `LinkedIn search "${keywords}": reading up to ${want} page(s) of people.`)
    for (let page = 1; page <= want; page++) {
      const gate = gov.request('profile-view')
      if (!gate.allow) {
        stoppedEarly = gate.reason
        break
      }
      const res = await this.driver.readPeopleSearchPage(keywords, page, network)
      gov.record('profile-view', null, null)
      pagesRead++
      this.pushUsage()
      if (res.rows.length === 0) {
        if (page === 1) this.log('warn', `LinkedIn search read no results. What the page showed: ${(res.diagnostic ?? '').slice(0, 600)}`)
        break
      }
      for (const r of res.rows) if (!seen.has(r.url)) seen.set(r.url, r)
      if (page < want) await sleep(7_000 + Math.round(Math.random() * 8_000))
    }
    this.log('info', `LinkedIn search "${keywords}": ${seen.size} people from ${pagesRead} page(s).${stoppedEarly ? ` Stopped early: ${stoppedEarly}` : ''}`)
    return { rows: [...seen.values()], pagesRead, stoppedEarly }
  }

  private governorFor(dryRun: boolean): Governor {
    return new Governor(this.store, {
      tier: this.auth.tier,
      accountAgeDays: this.auth.accountAgeDays,
      dryRun,
      schedule: this.schedule()
    })
  }

  private pushUsage(): void {
    this.emit('usage:update', this.governorFor(false).usage())
  }

  // The single IPC handler. Dispatches on method name; TypeScript checks the payloads
  // against the Api interface on the renderer side.
  registerIpc(): void {
    // Every Claude call reports its own token usage; persist it so cost can be attributed per
    // campaign and per prospect rather than being invisible.
    this.claude.setUsageSink((record) => {
      this.store.recordAiUsage(record)
      // Push the running totals so the rail's cost counter ticks up live rather than only
      // updating when a screen is reopened.
      this.emit('ai:usage', this.liveAiUsage())
    })

    ipcMain.handle(CHANNELS.invoke, async (_e, method: keyof Api, args: unknown[]) => {
      const handler = this.handlers[method] as ((...a: unknown[]) => unknown) | undefined
      if (!handler) throw new Error(`Unknown API method: ${String(method)}`)
      return handler(...args)
    })
  }

  private readonly handlers: { [K in keyof Api]: (...args: Parameters<Api[K]>) => ReturnType<Api[K]> } = {
    getAppState: async (): Promise<AppState> => {
      const version = await this.claude.version()
      return {
        appVersion: app.getVersion(),
        claudeCliAvailable: version !== null,
        claudeCliVersion: version,
        claudeAccount: this.claude.account(),
        aiProvider: this.claude.provider,
        aiProviderLabel: this.claude.providerLabel,
        aiReportsUsage: this.claude.reportsUsage,
        accountTierOverride: this.tierOverride(),
        encryptionAvailable: this.secrets.encryptionAvailable(),
        auth: this.auth,
        schedule: { ...this.schedule(), systemTimeZone: systemTimeZone() },
        autoResumeEnabled: this.autoResumeEnabled(),
        openAtLogin: this.canOpenAtLogin() ? app.getLoginItemSettings().openAtLogin : false,
        canOpenAtLogin: this.canOpenAtLogin(),
        trellusConnected: !!this.secrets.get('trellusConnection'),
        inboxScanEnabled: this.secrets.get('inboxScan') !== false
      }
    },

    setSchedule: async (next) => {
      const startHour = Math.trunc(next.startHour)
      const endHour = Math.trunc(next.endHour)
      if (!isValidTimeZone(next.timeZone)) {
        return { ok: false, reason: `"${next.timeZone}" is not a time zone this computer recognises.` }
      }
      if (!(startHour >= 0 && startHour <= 23 && endHour >= 1 && endHour <= 24) || startHour === endHour) {
        return { ok: false, reason: 'Pick a start hour and an end hour that are different.' }
      }
      this.secrets.set('scheduleTimeZone', next.timeZone)
      this.secrets.set('workingStartHour', startHour)
      this.secrets.set('workingEndHour', endHour)
      this.rescheduleAutoResumes()
      this.pushUsage()
      const allDay = startHour === 0 && endHour === 24
      this.log(
        'info',
        `Working hours set to ${allDay ? 'all day' : `${hourLabel(startHour)} to ${hourLabel(endHour)}`}, ${zoneLabel(next.timeZone)} time (${next.timeZone}).`
      )
      return { ok: true }
    },

    setAutoResumeEnabled: async (on) => {
      this.secrets.set('autoResume', on)
      this.log('info', on ? 'Campaigns the tool pauses will now resume by themselves.' : 'Automatic resume is off — paused campaigns wait for you.')
    },

    setOpenAtLogin: async (on) => {
      if (!this.canOpenAtLogin()) return { ok: false, reason: 'Only the installed app can open at login.' }
      try {
        app.setLoginItemSettings({ openAtLogin: on })
        return { ok: true }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },

    checkClaudeCli: async () => {
      const label = this.claude.providerLabel
      const result = await this.claude.check()
      this.log(
        result.ok ? 'info' : 'warn',
        result.ok ? `${label} ready (v${result.version}).` : `${label} check failed: ${result.reason}`
      )
      return result
    },

    setAiProvider: async (provider) => {
      this.secrets.set('aiProvider', provider)
      this.auth.aiProvider = provider
      this.claude.setProvider(provider)
      this.emit('auth:update', this.auth)
      this.log('info', `Drafting will now run through ${this.claude.providerLabel}.`)
      return this.claude.check()
    },

    aiProviderStatus: async () => {
      // Probe both in parallel — two `--version` calls, so the builder never sits waiting on a
      // CLI that isn't installed (a missing binary resolves fast, but serially it is still twice
      // the wait for no reason).
      const probe = async (provider: AiProvider): Promise<{ available: boolean; version: string | null; hint?: string }> => {
        const backend = makeBackend(provider)
        try {
          const version = await backend.version()
          return version
            ? { available: true, version }
            : { available: false, version: null, hint: backend.notFoundHint() }
        } catch (err) {
          return {
            available: false,
            version: null,
            hint: err instanceof Error ? err.message : backend.notFoundHint()
          }
        }
      }
      const [claude, codex] = await Promise.all([probe('claude'), probe('codex')])
      return { claude, codex }
    },

    setBrowserProfile: async (profile: BrowserProfile) => {
      this.secrets.set('browserProfile', profile)
      this.auth.browserProfile = profile
      this.driver = new LinkedInDriver(profile)
      this.driver.onSafetyStop = (reason) => { this.store.halt(reason); this.pushUsage() }
      this.driver.onDiag = (m) => this.log('info', m)
      this.emit('auth:update', this.auth)
    },

    setAccountAge: async (days: number) => {
      this.secrets.set('accountAgeDays', days)
      this.auth.accountAgeDays = days
      this.emit('auth:update', this.auth)
    },

    setAccountTier: async (tier) => {
      const v = tier === 'free' || tier === 'premium' || tier === 'sales-navigator' ? tier : 'auto'
      this.secrets.set('accountTierOverride', v)
      // Reflect immediately from the last detected value — no LinkedIn navigation (which is itself a
      // session risk). If not logged in yet, it applies on the next session check.
      if (this.auth.loggedIn) {
        this.auth.tier = this.effectiveTier(this.detectedTier)
        this.log('info', `Account plan set to: ${v === 'auto' ? `auto-detect (${this.auth.tier})` : v}.`)
        this.emit('auth:update', this.auth)
      }
    },

    setSenderName: async (name: string) => {
      const clean = name.trim()
      this.secrets.set('senderName', clean)
      this.auth.senderName = clean || null
      this.emit('auth:update', this.auth)
    },

    readSenderProfile: async () => {
      // Reads YOUR OWN profile (/in/me/) and distils it into the four sender facts. Suggestion only —
      // it is returned for review and is NOT saved until the user confirms, because a wrong role here
      // would be repeated in every message.
      if (!this.auth.loggedIn) return { ok: false as const, reason: 'Log in to LinkedIn first.' }
      if (this.runner?.isRunning()) {
        return { ok: false as const, reason: 'A campaign is using the LinkedIn window. Pause it, then try again.' }
      }
      if ((await this.claude.version()) === null) {
        return { ok: false as const, reason: 'The Claude CLI is not available. Check it on the Setup screen first.' }
      }
      try {
        await this.driver.ensureVisible()
        const { name, text } = await this.driver.readOwnProfile()
        if (!name && !text) {
          return { ok: false as const, reason: "Couldn't read your profile — open LinkedIn and try again." }
        }
        this.claude.setUsageContext(null, null)
        const profile = await this.claude.distillSenderProfile({ name, profileText: text })
        this.log('info', `Read your LinkedIn profile for the sender details (${text.length} chars).`)
        this.pushUsage()
        return { ok: true as const, profile }
      } catch (err) {
        return { ok: false as const, reason: err instanceof Error ? err.message : 'Could not read your profile.' }
      }
    },

    getWritingLessons: async () => this.store.writingLessons(),

    removeWritingLesson: async (note: string) => {
      this.store.removeWritingLesson(note)
      this.claude.setWritingLessons(this.store.writingLessons())
    },

    setSenderProfile: async (profile) => {
      const clean = (v: string | undefined): string => (v ?? '').trim()
      this.secrets.set('senderName', clean(profile.name))
      this.secrets.set('senderRole', clean(profile.role))
      this.secrets.set('senderCompany', clean(profile.company))
      this.secrets.set('senderAbout', clean(profile.about))
      this.auth.senderName = clean(profile.name) || null
      this.auth.senderRole = clean(profile.role) || null
      this.auth.senderCompany = clean(profile.company) || null
      this.auth.senderAbout = clean(profile.about) || null
      this.emit('auth:update', this.auth)
    },

    openExternal: async (url) => {
      if (/^https?:\/\//i.test(url)) await shell.openExternal(url)
    },

    revealLogs: async (campaignId?: string) => {
      // Opened from a specific campaign's activity → write and reveal a log for THAT campaign only.
      // Opened from the all-campaigns activity → reveal the complete cross-campaign debug log.
      if (campaignId) {
        const campaign = this.store.getCampaign(campaignId)
        const label = campaign?.config.name ?? campaignId
        const safe = label.replace(/[^a-z0-9-_]+/gi, '_').slice(0, 40) || 'campaign'
        const path = join(app.getPath('userData'), 'data', `debug-${safe}.log`)
        const lines = this.store
          .recentLogs(2000)
          .filter((l) => l.campaignId === campaignId)
          .map((l) => `${new Date(l.at).toISOString()} [${l.level}] ${l.message}`)
        try {
          writeFileSync(path, `# Debug log — campaign "${label}"\n${lines.join('\n')}\n`)
        } catch {
          /* ignore disk errors */
        }
        shell.showItemInFolder(path)
        return path
      }
      // Full cross-campaign log (the appended file). Ensure it exists even on a fresh install.
      try {
        appendFileSync(this.debugLogPath, '')
      } catch {
        /* ignore */
      }
      shell.showItemInFolder(this.debugLogPath)
      return this.debugLogPath
    },

    openLoginWindow: async () => {
      await this.driver.open(true)
      this.driver.bringToFront() // login needs you to see and interact with the window
    },

    showLinkedInWindow: async () => {
      await this.driver.revealWindow()
    },

    toggleLinkedInWindow: async () => {
      // Show the LinkedIn window if it's hidden/closed, hide it if it's up. The campaign keeps
      // running either way (the driver drives a hidden window fine). Returns the new visibility.
      if (this.driver.isWindowVisible()) {
        this.driver.hideWindow()
        this.restoreAppWindow() // give the app the space back
        return false
      }
      await this.driver.revealWindow()
      await this.tileWithLinkedIn() // split view: app left, LinkedIn right
      return true
    },

    loginWithPassword: async (email, password) => {
      const result = await this.driver.loginWithPassword(email, password)
      if (!result.ok) return result // field error or a verification challenge
      // A single feed load confirms the login and reads the tier — no extra navigation.
      const session = await this.applyAuth()
      return session.loggedIn
        ? { ok: true }
        : { ok: false, reason: 'Login was submitted but LinkedIn did not complete it. Check the email and password, or finish any verification in the LinkedIn window and press "I have finished logging in".' }
    },

    importCookies: async (json) => {
      let cookies: EtcCookie[]
      try {
        const parsed = JSON.parse(json)
        // Edit This Cookie exports an array of {name, value, domain, ...}.
        cookies = Array.isArray(parsed) ? parsed : parsed.cookies
        if (!Array.isArray(cookies)) throw new Error('not an array')
      } catch {
        return { ok: false, reason: 'That is not a valid Edit This Cookie export. Paste the full JSON array it copies.' }
      }
      const stored = await this.driver.importCookies(cookies)
      if (!stored.ok) return stored

      const session = await this.applyAuth()
      if (session.loggedIn) {
        return {
          ok: true,
          reason: stored.jsessionMissing
            ? 'Logged in, but JSESSIONID was missing — sending messages may fail. Re-export with all cookies to be safe.'
            : undefined
        }
      }
      return {
        ok: false,
        reason:
          "Cookies were stored, but LinkedIn loaded a logged-out page — it most likely revoked the shared session, which also logs out the browser you copied from. The reliable fix is to use Email & password login here instead: that gives this tool its own separate LinkedIn session that won't clash with your browser."
      }
    },

    confirmManualLogin: async () => {
      const session = await this.applyAuth()
      return session.loggedIn
        ? { ok: true }
        : { ok: false, reason: 'LinkedIn still shows us as logged out. Finish logging in in the LinkedIn window first.' }
    },

    logout: async () => {
      this.driver.close()
      this.auth = { ...this.auth, loggedIn: false, tier: 'unknown', memberName: null }
      this.emit('auth:update', this.auth)
    },

    parseCsv: async (content, mapping) => {
      const parsed = parseCsv(content, mapping)
      if (parsed.error) return parsed

      // No Google-linked rows → nothing to resolve.
      if (parsed.pending.length === 0) return publicParse(parsed)

      // Some rows point at a private dial sheet. Tell the UI so it can prompt for the
      // dial-sheet CSV (or, as a fallback, a Google login).
      return { ...publicParse(parsed), needsGoogle: true, pendingCount: parsed.pending.length }
    },

    parseCsvWithReference: async (content, referenceCsv, mapping) => {
      const parsed = parseCsv(content, mapping)
      if (parsed.error) return parsed
      const resolved = resolveWithReferenceSheet(parsed.pending, referenceCsv)
      return this.mergeResolved(parsed, resolved, {
        source: 'the dial sheet you uploaded',
        hint: 'Check you uploaded the correct sheet tab, downloaded in full (no active filter).'
      })
    },

    connectGoogle: async () => {
      await this.google.openLogin()
    },

    resolveWithGoogle: async (content, mapping) => {
      const parsed = parseCsv(content, mapping)
      if (parsed.error) return parsed
      if (parsed.pending.length === 0) return publicParse(parsed)
      if (!(await this.google.isConnected())) {
        return { ...publicParse(parsed), needsGoogle: true, pendingCount: parsed.pending.length }
      }
      const { resolved } = await this.google.resolve(parsed.pending.map((p) => ({ key: p.key, ref: p.ref })))
      return this.mergeResolved(parsed, resolved, {
        source: 'the connected Google account',
        hint: 'The sheet may not be shared with that account.'
      })
    },

    getCampaignDraft: async () => this.store.getCampaignDraft(),

    saveCampaignDraft: async (draft) => {
      this.store.setCampaignDraft(draft)
    },

    listCampaignSetups: async () => this.store.savedSetups(),

    saveCampaignSetup: async (name, draft) => {
      const saved = this.store.saveSetup(name, draft)
      this.log('info', `Campaign setup saved as "${saved.name}".`)
      return this.store.savedSetups()
    },

    deleteCampaignSetup: async (id) => {
      this.store.deleteSetup(id)
      return this.store.savedSetups()
    },

    createCampaign: async (config: CampaignConfig, prospects) => this.createCampaignWith(config, prospects),

    listCampaigns: async () => this.store.listCampaigns(),

    getProspects: async (campaignId) => this.store.listProspects(campaignId),

    getWithdrawnInvites: async (campaignId) => this.store.getWithdrawnInvites(campaignId),

    startCampaign: async (campaignId) => {
      // If a runner is still winding down from a Pause/Stop (its current step hadn't hit an
      // abort checkpoint yet), don't reject — nudge it and wait briefly for it to finish, so
      // Resume "just works" instead of erroring with "already running".
      if (this.runner?.isRunning()) {
        this.runner.stop()
        for (let i = 0; i < 50 && this.runner?.isRunning(); i++) {
          await new Promise((r) => setTimeout(r, 100))
        }
        if (this.runner?.isRunning()) {
          return { ok: false, reason: 'The previous run is still finishing its current step — give it a few seconds and try again.' }
        }
      }
      const campaign = this.store.getCampaign(campaignId)
      if (!campaign) return { ok: false, reason: 'Campaign not found.' }
      if (!this.auth.loggedIn) return { ok: false, reason: 'Log in to LinkedIn first.' }
      const busy = this.windowBusy()
      if (busy) return { ok: false, reason: busy }

      if ((await this.claude.version()) === null) {
        return { ok: false, reason: 'The Claude CLI is not available. Check it on the Setup screen first.' }
      }

      const halt = this.store.haltState()
      if (halt.halted) {
        return { ok: false, reason: `A safety stop is active: ${halt.reason} — clear it once you've addressed it.` }
      }

      this.launchRunner(campaign)
      return { ok: true }
    },

    pauseCampaign: async (campaignId) => {
      // Abort the runner (safe — it only stops at between-prospect checkpoints, never
      // mid-send) and mark the campaign paused. Resumable later. The user paused deliberately,
      // so cancel any auto-resume-on-reconnect watch.
      this.stopNetworkWatch()
      this.runner?.stop()
      this.store.setCampaignStatus(campaignId, 'paused')
      // Paused by hand stays paused: cancel anything the tool had lined up.
      this.store.setCampaignAutoResume(campaignId, null)
      this.log('info', `Campaign paused.`, { campaignId })
    },

    stopCampaignFully: async (campaignId) => {
      // Stop for good: abort the runner and mark the campaign 'stopped'. Terminal, unlike pause.
      //
      // It deliberately does NOT clear a safety stop. It used to, and that was a hole straight
      // through the breaker: a CAPTCHA halts the campaign, the user presses the natural button
      // ("Stop for good"), the persisted breaker is silently wiped, Start re-enables, and the tool
      // walks back into the unsolved challenge. A breaker that an ordinary button clears is not a
      // breaker (soul.md non-negotiable #3 — only a human, deliberately, via the banner).
      this.stopNetworkWatch()
      this.runner?.stop()
      this.store.setCampaignStatus(campaignId, 'stopped')
      this.pushUsage()
      this.log('info', `Campaign stopped.`, { campaignId })
    },

    restartCampaign: async (campaignId) => {
      // Bring a stopped (or finished) campaign back to life, in place. Same guards as start.
      if (this.runner?.isRunning()) {
        this.runner.stop()
        for (let i = 0; i < 50 && this.runner?.isRunning(); i++) {
          await new Promise((r) => setTimeout(r, 100))
        }
        if (this.runner?.isRunning()) {
          return { ok: false, reason: 'The previous run is still finishing its current step — give it a few seconds and try again.' }
        }
      }
      const campaign = this.store.getCampaign(campaignId)
      if (!campaign) return { ok: false, reason: 'Campaign not found.' }
      if (!this.auth.loggedIn) return { ok: false, reason: 'Log in to LinkedIn first.' }
      const busy = this.windowBusy()
      if (busy) return { ok: false, reason: busy }
      if ((await this.claude.version()) === null) {
        return { ok: false, reason: 'The Claude CLI is not available. Check it on the Setup screen first.' }
      }

      // A tripped breaker blocks a restart exactly as it blocks a start. Restart used to call
      // clearHalt() here, which let a restart automate straight back into an active CAPTCHA or a
      // lost session. Clearing a safety stop is a deliberate human act, done from the banner.
      const halt = this.store.haltState()
      if (halt.halted) {
        return { ok: false, reason: `A safety stop is active: ${halt.reason} — clear it once you've addressed it.` }
      }

      // Give previously-FAILED prospects another try so a restart genuinely re-attempts them.
      // Everything else is left exactly in place: 'sent' and 'skipped' stay put (nobody is
      // messaged twice), 'needs-review' still waits for approval.
      let retried = 0
      for (const p of this.store.listProspects(campaignId)) {
        if (p.status === 'failed') {
          this.store.updateProspect(p.id, { status: 'pending', reviewReason: null })
          retried++
        }
      }
      if (retried > 0) this.log('info', `Restart: re-queued ${retried} previously-failed prospect(s).`, { campaignId })
      this.launchRunner(campaign) // sets status back to 'running'
      this.log('info', `Campaign "${campaign.config.name}" restarted.`, { campaignId })
      return { ok: true }
    },

    deleteCampaign: async (campaignId) => {
      // If it's the one currently running, stop it first, then remove everything.
      if (this.networkWatchCampaignId === campaignId) this.stopNetworkWatch()
      if (this.runner?.isRunning()) this.runner.stop()
      this.store.deleteCampaign(campaignId)
      this.log('info', `Campaign deleted.`)
    },

    approveProspect: async (prospectId, editedText) => {
      // The user edited a held-back draft and approved it. Requeue it with the edited
      // text as an override, so the runner sends exactly what they signed off on.
      const p = this.store.getProspect(prospectId)
      if (!p) return
      const connecting = p.state === 'not-connected'
      this.store.updateProspect(prospectId, {
        status: 'pending',
        approved: true, // send this exact text; don't re-draft or re-validate
        reviewReason: null,
        connectionNote: connecting ? editedText : p.connectionNote,
        directMessage: connecting ? p.directMessage : editedText,
        confidence: 1 // a human approved it
      })
      this.log('info', `${p.name}: approved for sending after review.`, { campaignId: p.campaignId })
      // If the runner is still going it will pick this up on its next pass. If it already
      // finished (everything else was held for review or done), it has stopped — so resume
      // it now, or the approval would just sit in the queue and never send.
      this.resumeCampaignIfIdle(p.campaignId)
    },

    approveComment: async (prospectId, editedText) => {
      const p = this.store.getProspect(prospectId)
      if (!p?.pendingComment) return { ok: false, reason: 'There is no comment waiting for this person.' }
      const text = (editedText ?? '').trim()
      if (!text) return { ok: false, reason: 'The comment is empty.' }
      const campaign = this.store.getCampaign(p.campaignId)
      if (!campaign) return { ok: false, reason: 'Campaign not found.' }
      if (this.store.haltState().halted) return { ok: false, reason: 'A safety stop is active. Clear it first.' }

      // If a campaign is running it owns the LinkedIn window. Rather than make the user pause and
      // resume by hand (their words: "a bother"), pause it here — the runner stops at a SAFE point,
      // never mid-send — post the comment, then resume the campaign right where it left off.
      const wasRunning = this.runner?.isRunning() ?? false
      if (wasRunning) {
        this.log('info', `${p.name}: pausing the campaign to post your approved comment…`, { campaignId: p.campaignId })
        this.runner!.stop()
        for (let i = 0; i < 150 && this.runner?.isRunning(); i++) await new Promise((r) => setTimeout(r, 200))
        if (this.runner?.isRunning()) {
          return { ok: false, reason: 'The campaign is still finishing its current step — try Post again in a moment.' }
        }
      }
      const resume = (): void => {
        if (wasRunning) this.resumeCampaignIfIdle(p.campaignId)
      }
      const busy = campaign.config.dryRun ? null : this.windowBusy()
      if (busy) return { ok: false, reason: busy }

      // Posting a comment is a real, public, governed write — same gate as everything else.
      const gov = this.governorFor(campaign.config.dryRun)
      const gate = gov.request('post-comment')
      if (!gate.allow) {
        resume()
        return { ok: false, reason: gate.reason }
      }

      const { postId, url: postUrl } = p.pendingComment
      if (campaign.config.dryRun) {
        this.log('info', `${p.name}: [dry run] would post the approved comment: "${text}"`, { campaignId: p.campaignId })
      } else {
        // The comment box only lays out in a VISIBLE window — an occluded one suspends layout and
        // every control measures 0×0, which reads as "could not find a comment box". Bring the
        // window up first (this is a manual, one-off action, so a brief appearance is expected).
        let res: Awaited<ReturnType<LinkedInDriver['commentOnPost']>>
        try {
          await this.driver.ensureVisible()
          res = await this.driver.commentOnPost(p.linkedinUrl, postId, text, postUrl)
        } catch (err) {
          // a challenge or a lost session has already set the safety stop, so the resume won't run into it
          res = { ok: false, reason: err instanceof Error ? err.message : String(err) }
        }
        if (!res.ok) {
          resume()
          return { ok: false, reason: res.reason ?? 'Could not post the comment.' }
        }
        gov.record('post-comment', p.campaignId, p.id)
      }

      this.store.updateProspect(prospectId, {
        pendingComment: null,
        engagements: [
          ...(p.engagements ?? []),
          { postId, kind: 'comment' as const, at: Date.now(), text, url: postUrl, simulated: campaign.config.dryRun }
        ],
        status: 'sent',
        sentAt: Date.now(),
        reviewReason: 'Comment posted after your approval.'
      })
      this.log('info', `${p.name}: comment posted after approval — "${text}"`, { campaignId: p.campaignId })
      this.emit('prospect:update', this.store.getProspect(prospectId)!)
      this.pushUsage()
      resume()
      return { ok: true }
    },

    redraftComment: async (prospectId, note, scope = 'global') => {
      const p = this.store.getProspect(prospectId)
      if (!p?.pendingComment) return { ok: false, reason: 'There is no comment waiting for this person.' }
      const campaign = this.store.getCampaign(p.campaignId)
      if (!campaign) return { ok: false, reason: 'Campaign not found.' }
      const instruction = (note ?? '').trim()
      if (!instruction) return { ok: false, reason: 'Write what you want changed first.' }

      // A GLOBAL note becomes a standing instruction and puts every other waiting draft out of
      // date; a one-off changes this comment and nothing else. Before this, every rewrite was
      // silently global — which was right for "stop sounding scraped" and wrong for "mention the
      // sandbox gap", and either way the items already drafted never saw the change.
      if (scope === 'global') {
        this.store.addWritingLesson(instruction)
        this.claude.setWritingLessons(this.store.writingLessons())
        const marked = this.store.markDraftsStale(p.campaignId, p.id)
        if (marked > 0) this.log('info', `Instruction saved for every future draft. ${marked} waiting draft(s) can now be updated with it.`, { campaignId: p.campaignId })
      }
      try {
        this.claude.setUsageContext(p.campaignId, p.id)
        this.claude.setModel(campaign.config.model ?? null)
        const pc = p.pendingComment
        // Reconstruct the post from what we stored — the same shape draftComment reads.
        const post = { id: pc.postId, text: pc.postText, age: '', repost: false, alreadyLiked: false, url: pc.url }
        const draft = await this.claude.draftComment({
          name: p.name,
          post,
          sender: this.senderProfile(),
          senderContext: campaign.config.senderContext,
          goal: (campaign.config.commentGoal || '').trim() || campaign.config.goal,
          revisionNote: instruction
        })
        // A rewrite is still public — it passes the same comment validator as any other.
        const check = validateComment({
          text: draft.message,
          post,
          prospectName: p.name,
          senderGrounding: `${this.auth.senderName ?? ''} ${campaign.config.senderContext ?? ''}`
        })
        if (!check.ok) return { ok: false, reason: `The rewrite was rejected as unsafe to post: ${check.problems.join(' ')}` }

        this.store.updateProspect(prospectId, {
          instructionsStale: false, // this draft is now current with the standing instructions
          pendingComment: {
            ...pc,
            text: draft.message,
            postSummary: draft.postSummary || pc.postSummary,
            rationale: draft.rationale || pc.rationale
          }
        })
        this.emit('prospect:update', this.store.getProspect(prospectId)!)
        this.pushUsage()
        this.log('info', `${p.name}: comment rewritten with your note — read it before approving.`, { campaignId: p.campaignId })
        return { ok: true, text: draft.message, rationale: draft.rationale }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : 'Could not rewrite the comment.' }
      }
    },

    skipComment: async (prospectId) => {
      const p = this.store.getProspect(prospectId)
      if (!p) return
      this.store.updateProspect(prospectId, {
        pendingComment: null,
        status: 'skipped',
        reviewReason: 'Comment skipped by you — nothing was posted.'
      })
      this.log('info', `${p.name}: held comment skipped by you.`, { campaignId: p.campaignId })
      this.emit('prospect:update', this.store.getProspect(prospectId)!)
    },

    /**
     * Bring an out-of-date draft up to the CURRENT standing instructions.
     *
     * The instructions themselves live in the system prompt (`setWritingLessons`), so this is just
     * a redraft — no new note, and deliberately no new lesson. Scoped as 'one' so re-running it on
     * ten waiting drafts cannot pile ten copies of the same instruction into the standing list.
     */
    applyNewInstructions: async (prospectId) => {
      const p = this.store.getProspect(prospectId)
      if (!p) return { ok: false, reason: 'Prospect not found.' }
      this.claude.setWritingLessons(this.store.writingLessons())
      // Their own earlier correction still applies; without one, tell the drafter to re-apply the
      // standing rules and change nothing else.
      const note =
        (p.revisionNote ?? '').trim() ||
        'Re-apply the standing instructions above. Keep everything else about this message as it is.'
      const redo = p.pendingComment ? this.handlers.redraftComment : this.handlers.redraftProspect
      const result = await redo(prospectId, note, 'one')
      if (result.ok) this.store.updateProspect(prospectId, { instructionsStale: false })
      this.emit('prospect:update', this.store.getProspect(prospectId)!)
      return { ok: result.ok, reason: result.reason, text: result.text }
    },

    redraftProspect: async (prospectId, note, scope = 'global') => {
      const p = this.store.getProspect(prospectId)
      if (!p) return { ok: false, reason: 'Prospect not found.' }
      const campaign = this.store.getCampaign(p.campaignId)
      if (!campaign) return { ok: false, reason: 'Campaign not found.' }
      const instruction = (note ?? '').trim()
      if (!instruction) return { ok: false, reason: 'Write what you want changed first.' }

      const connecting = p.state === 'not-connected'
      // GLOBAL: remember it for every later draft — the whole point of the feedback is not having
      // to repeat it — and flag the drafts already waiting, which would otherwise keep the old
      // wording forever. ONE: fix this person's draft and leave everyone else's alone.
      if (scope === 'global') {
        this.store.addWritingLesson(instruction)
        this.claude.setWritingLessons(this.store.writingLessons())
        const marked = this.store.markDraftsStale(p.campaignId, p.id)
        if (marked > 0) this.log('info', `Instruction saved for every future draft. ${marked} waiting draft(s) can now be updated with it.`, { campaignId: p.campaignId })
      }
      try {
        this.claude.setUsageContext(p.campaignId, p.id)
        const target = connecting ? ('connection-note' as const) : ('direct-message' as const)
        // A pitch campaign has to redraft through the PITCH prompt. Rewriting it from the
        // transcript prompt would quietly drop the offer brief, so the "fixed" message would be
        // about nothing — the rewrite has to know what the campaign is selling.
        const draft =
          campaign.config.type === 'pitch' && pitchBriefIsUsable(campaign.config.pitch)
            ? await this.claude.draftFromPitch({
                name: p.name,
                title: p.title,
                company: p.company,
                config: campaign.config,
                target,
                context: p.transcript,
                contextKind: p.contextKind ?? 'pointers',
                extraInfo: p.extraInfo,
                sender: this.senderProfile(),
                revisionNote: instruction,
                disposition: p.disposition
              })
            : await this.claude.draftFromTranscript({
                name: p.name,
                title: p.title,
                company: p.company,
                transcript: p.transcript,
                config: campaign.config,
                target,
                contextKind: p.contextKind ?? 'call',
                extraInfo: p.extraInfo,
                sender: this.senderProfile(),
                revisionNote: instruction,
                disposition: p.disposition
              })

        // Still deterministic: a rewrite passes the same gates as any other draft, so a fix for
        // one problem cannot smuggle in a different one.
        const validation = validateDraft({
          text: draft.message,
          kind: connecting ? 'connection-note' : 'direct-message',
          confidence: draft.confidence,
          concern: draft.concern,
          transcript: p.transcript,
          prospectName: p.name,
          contextKind: p.contextKind ?? 'call',
          extraGrounding: [
            this.auth.senderName ?? '',
            campaign.config.goal,
            campaign.config.toneBrief,
            // The offer brief is grounding too: on a pitch campaign the product's own name is the
            // point of the message, not an invention to flag.
            campaign.config.pitch?.brief ?? '',
            campaign.config.pitch?.proof ?? '',
            campaign.config.pitch?.ask ?? '',
            p.title,
            p.company
          ]
            .filter(Boolean)
            .join(' '),
          wording: wordingSources(
            {
              name: p.name,
              title: p.title,
              company: p.company,
              context: p.transcript,
              extraInfo: p.extraInfo
            },
            { goal: campaign.config.goal, pitch: campaign.config.pitch, senderName: this.senderProfile()?.name, senderCompany: this.senderProfile()?.company }
          )
        })

        this.store.updateProspect(prospectId, {
          revisionNote: instruction, // remembered, so it applies to any later redraft too
          instructionsStale: false, // this draft is now current with the standing instructions
          connectionNote: connecting ? draft.message : p.connectionNote,
          directMessage: connecting ? p.directMessage : draft.message,
          confidence: draft.confidence,
          status: 'needs-review',
          approved: false,
          reviewReason: validation.ok && !validation.flagged
            ? 'Rewritten with your note — read it before approving.'
            : summarize(validation)
        })
        this.log('info', `${p.name}: draft rewritten with your note ("${instruction.slice(0, 60)}").`, { campaignId: p.campaignId })
        this.emit('prospect:update', this.store.getProspect(prospectId)!)
        return { ok: true, text: draft.message }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        this.log('warn', `${p.name}: could not rewrite the draft — ${reason}`, { campaignId: p.campaignId })
        return { ok: false, reason }
      } finally {
        this.claude.setUsageContext(null, null)
      }
    },

    skipProspect: async (prospectId) => {
      const p = this.store.getProspect(prospectId)
      if (!p) return
      this.store.updateProspect(prospectId, { status: 'skipped', reviewReason: 'Skipped by you.' })
      this.log('info', `${p.name}: skipped by you.`, { campaignId: p.campaignId })
    },

    requeueProspect: async (prospectId) => {
      // Put a skipped/failed/blocked person back into the queue and re-process them from scratch:
      // clear the approval + review reason so they're freshly visited, drafted, and sent. If the
      // campaign already finished, resume it so the re-queued prospect actually gets picked up.
      const p = this.store.getProspect(prospectId)
      if (!p) return
      this.store.updateProspect(prospectId, { status: 'pending', approved: false, reviewReason: null })
      this.log('info', `${p.name}: re-queued by you — will be tried again.`, { campaignId: p.campaignId })
      this.emit('prospect:update', this.store.getProspect(prospectId)!)
      this.resumeCampaignIfIdle(p.campaignId)
    },

    editProspectDraft: async (prospectId, editedText) => {
      // The user rewrote a drafted message — typically after pausing mid-typing because the
      // draft was wrong (e.g. the wrong company name). Store it as an approved override: the
      // runner sends EXACTLY this text on resume, no re-draft and no re-validation, through the
      // same verbatim path as a review-queue approval. Deliberately does NOT auto-resume the
      // campaign — the user may want to edit several drafts before resuming.
      //
      // This is a trust boundary, not just a setter: it arms text to be sent VERBATIM, so it
      // re-checks everything the UI also checks. The UI's own guards can go stale (the roster is
      // a snapshot — a prospect can be sent between render and click), and stale state here would
      // mean a double-send.
      const p = this.store.getProspect(prospectId)
      if (!p) return
      const text = editedText.trim()
      if (!text) return

      // 1. NEVER re-arm someone who has already been sent to (or is terminally parked). Without
      //    this, a click on a stale row could flip 'sent' back to pending+approved and send again.
      if (p.status !== 'pending' && p.status !== 'sending' && p.status !== 'failed' && p.status !== 'needs-review') {
        this.log('warn', `${p.name}: draft not saved — they are already "${p.status}", so nothing further will be sent.`, { campaignId: p.campaignId })
        return
      }

      // 2. Store into the field the RUNNER will read on resume. For an approved prospect the
      //    runner reuses the stored state (no re-visit), so state must already be sendable —
      //    otherwise it re-visits, the state can resolve differently, and it would read the other
      //    field and find our edit missing ("Approved draft was empty").
      const sendable =
        p.state === 'not-connected' ||
        p.state === 'connected-no-thread' ||
        p.state === 'connected-with-thread' ||
        p.state === 'connected-unread'
      if (!sendable) {
        this.log('warn', `${p.name}: draft not saved — their connection status isn't resolved yet, so the text to send isn't fixed. It will be drafted fresh on resume.`, { campaignId: p.campaignId })
        return
      }
      const connecting = p.state === 'not-connected'

      // 3. A connection note over LinkedIn's limit would be rejected at the dialog. The renderer
      //    disables Save past the cap; enforce it here too so the rule holds at the boundary.
      const cfg = this.store.getCampaign(p.campaignId)?.config
      const noteMax = cfg ? noteLimitFor(cfg) : CONNECTION_NOTE_MAX_CHARS
      if (connecting && text.length > noteMax) {
        this.log('warn', `${p.name}: draft not saved — a connection note must be ${noteMax} characters or fewer (that one was ${text.length}).`, { campaignId: p.campaignId })
        return
      }

      this.store.updateProspect(prospectId, {
        status: 'pending',
        approved: true,
        reviewReason: 'Edited by you — this exact text will be sent when the campaign resumes.',
        connectionNote: connecting ? text : p.connectionNote,
        directMessage: connecting ? p.directMessage : text,
        confidence: 1 // a human wrote it
      })
      this.log('info', `${p.name}: draft edited — your text will be sent verbatim on resume.`, { campaignId: p.campaignId })
      this.emit('prospect:update', this.store.getProspect(prospectId)!)
    },

    removeProspect: async (prospectId) => {
      const p = this.store.getProspect(prospectId)
      if (!p) return
      this.store.removeProspect(prospectId)
      this.log('info', `${p.name}: removed from the campaign.`, { campaignId: p.campaignId })
    },

    moveProspect: async (prospectId, direction) => {
      this.store.moveProspect(prospectId, direction)
    },

    updateCampaignConfig: async (campaignId, patch) => {
      const campaign = this.store.getCampaign(campaignId)
      if (!campaign) return { ok: false, reason: 'That campaign no longer exists.' }
      // The runner re-reads the config for every prospect, so editing mid-run would split one
      // run across two briefs with nothing recording where the change landed.
      if (campaign.status === 'running' && this.runner?.isRunning()) {
        return { ok: false, reason: 'Pause the campaign first — settings cannot change while it is sending.' }
      }

      const updated = this.store.updateCampaignConfig(campaignId, patch)
      if (!updated) return { ok: false, reason: 'That campaign no longer exists.' }

      // Whatever is already drafted was written to the OLD settings. Flag it rather than rewriting
      // it: a draft the user has read must not change underneath them. The review card already
      // knows how to offer "update with new instructions" for a stale draft.
      const staleDrafts = this.store.markDraftsStale(campaignId, '')
      // A model change has to reach the CLI, not just the stored config.
      if (patch.model !== undefined) this.claude.setModel(patch.model || null)

      const changed = Object.keys(patch).filter((k) => k !== 'name' && k !== 'type' && k !== 'dispositionActions')
      this.log(
        'info',
        `Campaign settings updated (${changed.join(', ') || 'no changes'})` +
          (staleDrafts > 0
            ? ` — ${staleDrafts} waiting draft${staleDrafts === 1 ? '' : 's'} predate the change and can be rewritten from the review queue.`
            : '.'),
        { campaignId }
      )
      return { ok: true, campaign: updated, staleDrafts }
    },

    setProspectExtraInfo: async (prospectId, text) => {
      this.store.updateProspect(prospectId, { extraInfo: text.trim() || undefined })
    },

    // --- standalone invite cleanup ------------------------------------------------

    readConnections: async ({ max, fromMs, toMs }) => {
      const blocked = this.searchBlocked()
      if (blocked) return { ok: false, reason: blocked }

      const gov = this.governorFor(false)
      const gate = gov.request('profile-view')
      if (!gate.allow) return { ok: false, reason: gate.reason }

      const wanted = Math.max(1, Math.min(2000, Math.round(max)))
      this.connectionsAbort = new AbortController()
      try {
        const run = ++this.exportRuns
        const rangeLabel =
          fromMs !== undefined || toMs !== undefined
            ? `${fromMs !== undefined ? new Date(fromMs).toLocaleDateString() : 'any'} to ${
                toMs !== undefined ? new Date(toMs).toLocaleDateString() : 'any'
              }`
            : 'all dates'
        this.log('info', `Export ${run} — connections list, date range: ${rangeLabel}, up to ${wanted}. Reading…`)
        const all = await this.driver.readRecentConnections(wanted, {
          signal: this.connectionsAbort.signal,
          stopBeforeMs: fromMs,
          onProgress: (found) => this.emit('connections:progress', { found, target: wanted })
        })
        gov.record('profile-view', null, null)

        // Apply the window. Anyone whose "Connected …" line could not be parsed is EXCLUDED when
        // a range is set and counted separately — quietly keeping undated people would silently
        // pad a date-filtered export with rows that may not belong in it.
        const filtering = fromMs !== undefined || toMs !== undefined
        let undated = 0
        const connections = all.filter((c) => {
          if (!filtering) return true
          if (c.connectedAt === null) {
            undated++
            return false
          }
          if (fromMs !== undefined && c.connectedAt < fromMs) return false
          if (toMs !== undefined && c.connectedAt > toMs) return false
          return true
        })
        // The summary line the activity log is read for: one row per job, saying what it was
        // asked for and what it came back with.
        this.log(
          'info',
          `Export ${run} — date range: ${rangeLabel}, profiles found: ${connections.length}` +
            (all.length !== connections.length ? ` (of ${all.length} read)` : '') +
            (undated > 0 ? `, ${undated} left out with no connection date` : '') +
            '.'
        )
        return { ok: true, connections, undated }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        this.log('warn', `Could not read connections: ${reason}`)
        return { ok: false, reason }
      } finally {
        this.connectionsAbort = null
      }
    },

    stopReadConnections: async () => {
      this.connectionsAbort?.abort()
    },

    /**
     * Open each connection's profile and sweep it for keywords.
     *
     * The important difference from `readConnections`: that reads ONE list page and visits nobody.
     * This visits one real page per person, which is the single most volume-sensitive thing this
     * tool does. So every visit goes through the governor and is recorded, the run stops the moment
     * the daily profile-view budget is gone, and it paces itself between profiles like the campaign
     * runner does. Sweeping 400 people in four minutes is exactly the pattern that gets an account
     * restricted, and no export is worth that.
     */
    scanConnectionsForKeywords: async ({ connections, keywords, max }) => {
      const blocked = this.searchBlocked()
      if (blocked) return { ok: false, reason: blocked }

      const terms = parseKeywords(keywords)
      if (terms.length === 0) return { ok: false, reason: 'Type at least one keyword to look for.' }

      const queue = connections.slice(0, Math.max(1, Math.min(2000, Math.round(max))))
      if (queue.length === 0) return { ok: false, reason: 'There are no connections to scan. Read your list first.' }

      const gov = this.governorFor(false)
      this.scanAbort = new AbortController()
      const signal = this.scanAbort.signal
      const results: ScannedConnection[] = []
      let visited = 0
      let stoppedEarly: string | undefined

      const run = ++this.scanRuns
      // Dates come from the connections that were exported, so the sweep's own line can carry the
      // same range without the user having to match it up against the export line above.
      const dates = queue.map((c) => c.connectedAt).filter((d): d is number => typeof d === 'number')
      const rangeLabel = dates.length
        ? `${new Date(Math.min(...dates)).toLocaleDateString()} to ${new Date(Math.max(...dates)).toLocaleDateString()}`
        : 'no connection dates'
      this.log(
        'info',
        `Sweep ${run} — keywords: ${terms.join(', ')}, date range: ${rangeLabel}, profiles to open: ${queue.length}. Starting…`
      )
      try {
        for (const person of queue) {
          if (signal.aborted) {
            stoppedEarly = 'You stopped it.'
            break
          }
          // Ask before every single visit. A sweep is not exempt from the daily read budget just
          // because the user is standing in a different tab.
          const gate = gov.request('profile-view')
          if (!gate.allow) {
            stoppedEarly = gate.reason
            this.log('warn', `Keyword sweep stopped after ${visited} profile(s) — ${gate.reason}`)
            break
          }

          const read = await this.driver.readProfileSections(person.url)
          gov.record('profile-view', null, null)
          visited++
          this.pushUsage()

          if (!read.ok) {
            // Read it and found nothing, versus could not read it at all, are different answers.
            // Merging them would quietly shrink the list and nobody would know a name was dropped
            // because the page failed rather than because the person did not match.
            results.push({ ...person, hits: [], unread: true, unreadReason: read.reason })
            this.log('info', `${person.name}: could not read their profile — ${read.reason ?? 'no reason given'}.`)
            this.emit('connections:scan', { done: visited, total: queue.length, name: person.name, matched: false, where: '' })
          } else {
            const hits = findKeywords(read.text, terms)
            results.push({ ...person, hits })
            const where = summariseHits(hits)
            this.log(
              'info',
              hits.length > 0
                ? `${person.name}: matched — ${where}.`
                : `${person.name}: no mention of ${terms.join(' / ')}.`
            )
            this.emit('connections:scan', {
              done: visited,
              total: queue.length,
              name: person.name,
              matched: hits.length > 0,
              where
            })
          }

          // Human pace between profiles. Without this the sweep is a scraper with a nicer UI.
          if (visited < queue.length) {
            try {
              await sleep(9_000 + Math.round(Math.random() * 13_000), signal)
            } catch {
              stoppedEarly = 'You stopped it.'
              break
            }
          }
        }

        const matched = results.filter((r) => r.hits.length > 0).length
        const unread = results.filter((r) => r.unread).length
        this.log(
          'info',
          `Sweep ${run} — keywords: ${terms.join(', ')}, date range: ${rangeLabel}, profiles opened: ${visited}, ` +
            `profiles found: ${matched}` +
            (unread > 0 ? `, ${unread} could not be read` : '') +
            (stoppedEarly ? `. Stopped early: ${stoppedEarly}` : '.')
        )
        return { ok: true, results, visited, stoppedEarly }
      } catch (err) {
        // A challenge or a dead session must surface as itself. Whatever was already read is kept
        // and returned — a partial sweep is useful, and throwing it away would waste real visits
        // that have already been spent against the daily budget.
        const reason = err instanceof Error ? err.message : String(err)
        const matched = results.filter((r) => r.hits.length > 0).length
        this.log(
          'warn',
          `Sweep ${run} — keywords: ${terms.join(', ')}, profiles opened: ${visited}, profiles found: ${matched}. Stopped: ${reason}`
        )
        return { ok: true, results, visited, stoppedEarly: reason }
      } finally {
        this.scanAbort = null
      }
    },

    stopScanConnections: async () => {
      this.scanAbort?.abort()
    },

    previewStaleInvites: async (olderThanDays) => {
      const blocked = this.searchBlocked()
      if (blocked) return { ok: false, reason: blocked }
      this.withdrawRunning = true
      this.withdrawAbort = new AbortController()
      try {
        const list = await this.driver.withdrawStalePendingInvites({
          olderThanDays: Math.max(1, Math.round(olderThanDays)),
          max: 500,
          commit: false,
          signal: this.withdrawAbort.signal,
          onProgress: (m) => {
            this.log('info', m) // keep diagnostics in the Activity log
            this.emit('withdraw:progress', { message: m, running: true, total: 0 })
          }
        })
        this.store.setStandaloneWithdrawn(list)
        this.emit('withdraw:progress', {
          message: `Found ${list.length} pending invite(s) older than ${olderThanDays} days.`,
          running: false,
          total: list.length
        })
        return { ok: true, count: list.length }
      } catch (err) {
        const reason = err instanceof Error ? (err.message === 'aborted' ? 'Stopped.' : err.message) : String(err)
        this.emit('withdraw:progress', { message: reason, running: false, total: 0 })
        return { ok: false, reason }
      } finally {
        this.withdrawRunning = false
        this.withdrawAbort = null
      }
    },

    startWithdrawInvites: async (olderThanDays) => {
      // Clicks at computed screen points on the Sent page: anything else in the window at the same
      // time could turn a click into withdrawing an invitation nobody asked to withdraw.
      const blocked = this.searchBlocked()
      if (blocked) return { ok: false, reason: blocked }

      this.withdrawAbort = new AbortController()
      this.withdrawRunning = true
      this.log('info', `Withdrawing pending invites older than ${olderThanDays} days…`)

      void this.driver
        .withdrawStalePendingInvites({
          olderThanDays: Math.max(1, Math.round(olderThanDays)),
          max: STANDALONE_WITHDRAW_MAX,
          commit: true,
          signal: this.withdrawAbort.signal,
          onProgress: (m) => {
            this.log('info', m)
            this.emit('withdraw:progress', { message: m, running: true, total: 0 })
          }
        })
        .then((list) => {
          this.store.setStandaloneWithdrawn(list)
          this.log('info', `Cleanup finished: ${list.length} invite(s) withdrawn.`)
          this.emit('withdraw:progress', {
            message: `Done — withdrew ${list.length} invite(s). Run again if more remain.`,
            running: false,
            total: list.length
          })
        })
        .catch((err) => {
          const reason = err instanceof Error ? err.message : String(err)
          this.log('warn', `Cleanup stopped: ${reason}`)
          this.emit('withdraw:progress', { message: `Stopped: ${reason}`, running: false, total: 0 })
        })
        .finally(() => {
          this.withdrawRunning = false
        })

      return { ok: true }
    },

    stopWithdrawInvites: async () => {
      this.withdrawAbort?.abort()
    },

    getStandaloneWithdrawn: async () => this.store.getStandaloneWithdrawn(),

    previewPersonalization: async () => {
      try {
        await this.driver.ensureVisible()
        const text = await this.driver.readProfileHighlights()
        if (!text.trim()) {
          return {
            ok: false,
            reason:
              'Nothing usable found. Open a LinkedIn profile in the LinkedIn window (a /in/ page) and scroll down so the About section has loaded, then try again.'
          }
        }
        this.log('info', `Personalization preview:\n${text}`)
        return { ok: true, text }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },

    readSalesNavList: async () => {
      try {
        const { listName, reportedTotal, leads } = await this.driver.readSalesNavList()
        // A member id IS a valid public profile URL: /in/<id> redirects to /in/<vanity-name>.
        // That is what makes this import possible without opening a single lead page.
        const accepted = leads
          .filter((l) => l.memberId && l.name)
          .map((l) => ({
            name: l.name,
            title: l.title,
            company: l.company,
            linkedinUrl: `https://www.linkedin.com/in/${l.memberId}/`,
            transcript: '',
            // Nothing was said to these people and no research came with them, so they are
            // 'pointers' with empty context — never 'call'. A message must not imply otherwise.
            contextKind: 'pointers' as const
          }))
        this.log(
          'info',
          `Read ${accepted.length} lead(s) from the Sales Navigator list "${listName}"${
            reportedTotal ? ` (list reports ${reportedTotal} total)` : ''
          }.`
        )
        return { ok: true, listName, reportedTotal, found: leads.length, accepted }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        this.log('warn', `Could not read a Sales Navigator list: ${reason}`)
        return { ok: false, reason }
      }
    },

    inspectCurrentPage: async (campaignId?: string) => {
      // Read-only. The user navigates by hand (Sales Navigator revokes sessions when navigated
      // programmatically); the tool only reports what is already on screen.
      // Log the moment it fires (with the URL) so it's never silent — if the read then hangs on a
      // stuck page, the user still sees that the button worked and WHICH page it's looking at.
      // Tagged with the campaign (when invoked from a campaign's Activity) so it shows up there too.
      const meta = campaignId ? { campaignId } : undefined
      this.log('info', 'Inspecting the current LinkedIn page…', meta)
      try {
        // Reading needs a laid-out window: a hidden one returns a blank report even though the
        // page is fully loaded. Bring it up (without stealing focus) before looking.
        await this.driver.ensureVisible()
        const currentUrl = await this.driver.currentUrl().catch(() => '(unknown)')
        this.log('info', `Inspecting: ${currentUrl}`, meta)
        // Guard against a wedged page (a dead webContents never returns from executeJavaScript) so
        // the inspection can't hang forever with no output.
        const report = await Promise.race([
          this.driver.describeCurrentPage(),
          new Promise<string>((_, reject) => setTimeout(() => reject(new Error('the page did not respond within 20s')), 20_000))
        ])
        this.log('info', `Page inspection:\n${report}`, meta)
        return report
      } catch (err) {
        const reason = `Could not inspect the page: ${err instanceof Error ? err.message : String(err)}`
        this.log('warn', reason, meta)
        return reason
      }
    },

    getAiUsage: async (campaignId) => this.store.aiUsageForCampaign(campaignId),

    getAiUsageLive: async () => this.liveAiUsage(),

    // --- Campaign brain: inbox -----------------------------------------------------

    getInbox: async () => {
      const meta = this.store.inboxMeta()
      return {
        items: this.store.listInbox(),
        doNotContact: this.store.listDoNotContact(),
        lastScanAt: meta.lastScanAt,
        nextScanAt: meta.nextScanAt,
        scanEnabled: this.secrets.get('inboxScan') !== false
      }
    },

    scanInboxNow: async () => {
      if (!this.auth.loggedIn) return { ok: false, reason: 'Log in to LinkedIn first.' }
      if (this.runner?.isRunning()) {
        return { ok: false, reason: 'A campaign is using the LinkedIn window. The inbox is checked between its prospects, or pause it and try again.' }
      }
      const busy = this.windowBusy({ inbox: false })
      if (busy) return { ok: false, reason: busy }
      if (this.store.haltState().halted) return { ok: false, reason: 'A safety stop is active. Clear it first.' }
      try {
        return await this.brain.scanInbox('manual')
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        this.log('warn', `Inbox check stopped: ${reason}`)
        return { ok: false, reason }
      }
    },

    approveInboxReply: async (id, text) => this.brain.approve(id, text),

    dismissInboxItem: async (id) => {
      this.store.updateInboxItem(id, { status: 'closed', note: 'Dismissed by you.' })
      this.emit('inbox:update', { waiting: this.store.listInbox().filter((i) => i.status === 'review').length })
    },

    setInboxCategory: async (id, category) => this.brain.setCategory(id, category),

    setInboxScanEnabled: async (on) => this.secrets.set('inboxScan', on),

    removeDoNotContact: async (url) => this.store.removeDoNotContact(url),

    // --- Campaign brain: memory ----------------------------------------------------

    getMemory: async () => this.brain.memory(),

    saveCompanyProfile: async (profile) => this.store.setCompanyProfile(profile),

    readCompanyWebsite: async (url) => this.brain.readWebsite(url),

    deletePersona: async (id) => {
      this.store.deletePersona(id)
      return this.store.listPersonas()
    },

    deleteIntelligence: async (id) => this.store.deleteIntelligence(id),

    // --- Campaign brain: campaign chat ---------------------------------------------

    briefTurn: async (input) => this.chatStep(() => this.brain.briefTurn(input)),

    preparePeople: async (rows, opts) => this.brain.preparePeople(rows, opts),

    searchLinkedInPeople: async ({ keywords, pages, network }) => {
      const blocked = this.searchBlocked()
      if (blocked) return { ok: false as const, reason: blocked }
      if (!keywords.trim()) return { ok: false as const, reason: 'Type what to search for.' }
      this.scanAbort = new AbortController() // marks the window busy; the search is not stoppable mid-page
      try {
        const res = await this.governedPeopleSearch(keywords, pages, network)
        const rows = res.rows.map((r) => ({
          name: r.name,
          title: r.headline,
          company: '',
          linkedinUrl: r.url,
          transcript: [r.headline && `Headline: ${r.headline}`, r.location && `Location: ${r.location}`].filter(Boolean).join('. '),
          contextKind: 'pointers' as const
        }))
        return { ok: true as const, rows, pagesRead: res.pagesRead, stoppedEarly: res.stoppedEarly }
      } catch (err) {
        return { ok: false as const, reason: err instanceof Error ? err.message : String(err) }
      } finally {
        this.scanAbort = null
      }
    },

    // --- Posts --------------------------------------------------------------------

    writePost: async ({ instructions, useAboutMe, useSaved, previous, revisionNote }) => {
      if (!instructions.trim()) return { ok: false as const, reason: 'Say what the post should be about.' }
      try {
        const text = await this.claude.writePost({
          instructions,
          sender: this.senderProfile(),
          aboutMe: useAboutMe ? this.brain.memoryFor(instructions) : undefined,
          examples: useSaved ? examplePosts(this.store.listSavedPosts()) : undefined,
          previous,
          revisionNote
        })
        if (!text) return { ok: false as const, reason: 'The AI sent back an empty post. Try again.' }
        return { ok: true as const, post: this.store.addWrittenPost({ instructions, text, usedAboutMe: useAboutMe, usedSaved: useSaved }) }
      } catch (err) {
        return { ok: false as const, reason: err instanceof Error ? err.message : String(err) }
      }
    },

    writtenPosts: async () => this.store.writtenPosts(),

    listSavedPosts: async () => this.store.listSavedPosts(),

    removeSavedPost: async (id) => this.store.removeSavedPost(id),

    researchFeed: async ({ instructions, max }) => {
      const blocked = this.searchBlocked()
      if (blocked) return { ok: false as const, reason: blocked }
      if (!instructions.trim()) return { ok: false as const, reason: 'Say what kind of posts to look for.' }
      const gov = this.governorFor(false)
      const gate = gov.request('profile-view')
      if (!gate.allow) return { ok: false as const, reason: gate.reason }
      const target = Math.max(10, Math.min(300, Math.round(max)))
      this.scanAbort = new AbortController()
      const signal = this.scanAbort.signal
      try {
        this.log('info', `Feed research: reading up to ${target} posts.`)
        gov.record('profile-view', null, null) // the feed open, counted before it happens
        this.pushUsage()
        const res = await this.driver.readFeedPosts(target, {
          signal,
          onProgress: (found) => this.emit('posts:progress', { message: `Reading your feed: ${found} of ${target} posts`, found, target })
        })
        if (!res.posts.length && signal.aborted) return { ok: false as const, reason: 'Stopped before any posts were read.' }
        if (!res.posts.length) {
          this.log('warn', `Feed research read no posts. What the page showed: ${(res.diagnostic ?? '').slice(0, 600)}`)
          return { ok: false as const, reason: 'The feed showed no posts the tool could read. The Activity log has what the page showed.' }
        }
        this.emit('posts:progress', { message: `Picking the posts that fit, from ${res.posts.length} read…`, found: res.posts.length, target })
        const matches = await this.claude.matchPosts(instructions, res.posts)
        const added = this.store.addSavedPosts(matches.map((m) => ({ ...savedFrom(res.posts[m.index]!), source: 'feed' as const, why: m.why, research: instructions.trim() })))
        this.log('info', `Feed research: ${res.posts.length} posts read, ${matches.length} fit, ${added.length} new saved.${signal.aborted ? ' Stopped early.' : ''}`)
        return { ok: true as const, read: res.posts.length, matched: matches.length, saved: added.length, stopped: signal.aborted }
      } catch (err) {
        return { ok: false as const, reason: err instanceof Error ? err.message : String(err) }
      } finally {
        this.scanAbort = null
      }
    },

    addPosts: async (input) => {
      const { links, snippets } = parsePasted(input)
      if (!links.length && !snippets.length) return { ok: false as const, reason: 'Paste post links, or the text of a post.' }
      let saved = this.store.addSavedPosts(snippets.map((s) => ({ ...s, url: '', visibleComments: [], age: '', source: 'pasted' as const, why: '', research: '' }))).length
      const have = new Set(this.store.listSavedPosts().map((p) => p.id))
      const todo = links.filter((l) => !have.has(postKey({ url: l, text: '' })))
      const failed: string[] = []
      let stoppedEarly: string | undefined = todo.length ? this.searchBlocked() ?? undefined : undefined
      if (todo.length && !stoppedEarly) {
        const gov = this.governorFor(false)
        this.scanAbort = new AbortController()
        const signal = this.scanAbort.signal
        try {
          for (const [i, link] of todo.entries()) {
            if (signal.aborted) { stoppedEarly = 'You pressed Stop.'; break }
            const gate = gov.request('profile-view')
            if (!gate.allow) { stoppedEarly = gate.reason; break }
            this.emit('posts:progress', { message: `Reading post ${i + 1} of ${todo.length}`, found: i, target: todo.length })
            gov.record('profile-view', null, null)
            this.pushUsage()
            const card = await this.driver.readPostPage(link, signal)
            if (card) saved += this.store.addSavedPosts([{ ...savedFrom(card), url: card.url || link, source: 'link', why: '', research: '' }]).length
            else failed.push(link)
            if (i < todo.length - 1) await sleep(5_000 + Math.round(Math.random() * 7_000), signal)
          }
        } catch (err) {
          stoppedEarly = err instanceof Error ? (err.message === 'aborted' ? 'You pressed Stop.' : err.message) : String(err)
        } finally {
          this.scanAbort = null
        }
      }
      return { ok: true as const, saved, links: links.length, alreadySaved: links.length - todo.length, failed, stoppedEarly }
    },

    trellusLeadRequests: async () => {
      try {
        return { ok: true as const, requests: await this.brain.leadRequests() }
      } catch (err) {
        return { ok: false as const, reason: err instanceof Error ? err.message : String(err) }
      }
    },

    runTrellusLeadRequest: async ({ id, pagesPerCompany }) => {
      const blocked = this.searchBlocked()
      if (blocked) return { ok: false as const, reason: blocked }
      let req: TrellusLeadRequest | undefined
      try {
        req = (await this.brain.leadRequests()).find((r) => r.id === id)
      } catch (err) {
        return { ok: false as const, reason: err instanceof Error ? err.message : String(err) }
      }
      if (!req) return { ok: false as const, reason: 'That request is no longer waiting: it was picked up already or removed in Trellus.' }
      const results: Array<{ company: string; rows: SearchResultRow[] }> = []
      let searched = 0
      let stoppedEarly: string | undefined
      this.scanAbort = new AbortController()
      try {
        this.log('info', `Trellus lead request: searching LinkedIn at ${req.companies.length} compan${req.companies.length === 1 ? 'y' : 'ies'}.`)
        for (const co of req.companies) {
          const res = await this.governedPeopleSearch(leadSearchQuery(co.name, req.keywords), pagesPerCompany)
          if (res.pagesRead > 0) searched++
          results.push({ company: co.name, rows: res.rows })
          if (res.stoppedEarly) { stoppedEarly = res.stoppedEarly; break }
          if (co !== req.companies[req.companies.length - 1]) await sleep(7_000 + Math.round(Math.random() * 8_000))
        }
      } catch (err) {
        // keep whoever was already found: those page views were spent
        stoppedEarly = err instanceof Error ? err.message : String(err)
        if (!results.length && !req.people.length) return { ok: false as const, reason: stoppedEarly }
      } finally {
        this.scanAbort = null
      }
      const { rows: all, offTarget } = leadRequestRows(req, results)
      // people Trellus already has are not new leads
      const known = await this.brain.knownToTrellus(all.map((r) => r.linkedinUrl)).catch(() => new Set<string>())
      const rows = all.filter((r) => !known.has(r.linkedinUrl))
      if (searched > 0 || req.people.length) await this.brain.takeLeadRequest(req.id).catch(() => {})
      this.log('info', `Trellus lead request: ${rows.length} new people from ${searched} of ${req.companies.length} companies; ${offTarget} results didn't name the company; ${known.size} already in Trellus.${stoppedEarly ? ` Stopped early: ${stoppedEarly}` : ''}`)
      return { ok: true as const, rows, instructions: req.instructions, companiesSearched: searched, companies: req.companies.length, offTarget, known: known.size, stoppedEarly }
    },

    trellusPeople: async (filters) => this.chatStep(() => this.brain.trellusPeople(filters)),

    buildCampaignFromBrief: async ({ config, prospects, brief, source, request }) => {
      const { intelligenceId, persona } = this.brain.rememberBrief(brief, source, request)
      return this.createCampaignWith({ ...config, intelligenceId }, prospects.map((p) => ({ ...p, persona: p.persona ?? persona })))
    },

    openBriefInForm: async ({ draft, prospects }) => {
      this.store.setChatHandoff({ draft: { ...(this.store.getCampaignDraft() ?? {}), ...draft }, prospects })
    },

    setTrellusConnection: async (code) => {
      if (!code.trim()) {
        this.secrets.set('trellusConnection', undefined)
        return { ok: true }
      }
      const conn = parseConnectionCode(code)
      if (!conn) return { ok: false, reason: 'That is not a Trellus connection code. In Trellus, open Share → LinkedIn tool and copy the code that starts with "trellus-connect:".' }
      try {
        await new TrellusClient(conn).whoami()
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
      this.secrets.set('trellusConnection', conn)
      return { ok: true }
    },

    trellusStatus: async () => this.brain.trellusStatus(),

    takeChatHandoff: async () => this.store.takeChatHandoff(),

    getUsage: async () => this.governorFor(false).usage(),

    clearHalt: async () => {
      this.store.clearHalt()
      this.log('info', 'Safety stop cleared.')
      this.pushUsage()
    },

    getLogs: async () => this.store.recentLogs()
  }

  /** Create a campaign and its prospects. Shared by the builder form and the brief chat. */
  private createCampaignWith(config: CampaignConfig, prospects: CsvParseResult['accepted']): Campaign {
      const campaign = this.store.createCampaign({ config, status: 'draft', haltReason: null })
      this.store.addProspects(
        prospects.map((p) => ({
          campaignId: campaign.id,
          name: p.name,
          title: p.title,
          company: p.company,
          linkedinUrl: p.linkedinUrl,
          transcript: p.transcript,
          contextKind: p.contextKind,
          callDate: p.callDate,
          disposition: p.disposition,
          phones: p.phones,
          emails: p.emails,
          // A signal row's whole point. Hand-listing the fields here is how these were silently
          // dropped: the CSV read them correctly, the campaign then threw them away, and the
          // job-post flow never fired because the prospect looked like an ordinary cold lead.
          signalKind: p.signalKind,
          audience: p.audience,
          signalPostUrl: p.signalPostUrl,
          persona: p.persona,
          state: 'unknown' as const,
          status: 'pending' as const,
          connectionNote: null,
          directMessage: null,
          confidence: null,
          approved: false,
          reviewReason: null,
          sentAt: null
        }))
      )
      if (config.intelligenceId) this.store.updateIntelligence(config.intelligenceId, { campaignId: campaign.id, campaignName: config.name })
      this.log('info', `Campaign "${config.name}" created with ${prospects.length} prospects.`, { campaignId: campaign.id })
      return campaign
    }

  /** Run one campaign-chat step, turning any failure into a reason the chat can show. */
  private async chatStep<T extends object>(fn: () => Promise<T>): Promise<({ ok: true } & T) | { ok: false; reason: string }> {
    try {
      return { ok: true as const, ...(await fn()) }
    } catch (err) {
      return { ok: false as const, reason: err instanceof Error ? err.message : String(err) }
    }
  }

  /** Who messages are FROM. Handed to every draft so the AI never guesses a role or an ownership
   * claim — and never introduces itself by name, which LinkedIn already shows. */
  private senderProfile(): SenderProfile {
    return {
      name: this.auth.senderName ?? undefined,
      role: this.auth.senderRole ?? undefined,
      company: this.auth.senderCompany ?? undefined,
      about: this.auth.senderAbout ?? undefined
    }
  }

  /** The user's manual plan override, or 'auto' when unset/invalid. */
  private tierOverride(): AccountTier | 'auto' {
    const v = this.secrets.get('accountTierOverride')
    return v === 'free' || v === 'premium' || v === 'sales-navigator' ? v : 'auto'
  }

  /** The tier to SHOW and use for caps: the manual override when set, else what we detected. */
  private effectiveTier(detected: AccountTier): AccountTier {
    const o = this.tierOverride()
    return o === 'auto' ? detected : o
  }

  /**
   * Determine login + tier with a SINGLE feed load and apply it to auth state. Every
   * login path calls this exactly once, so the tool touches the LinkedIn feed the
   * minimum number of times — the fewer rapid navigations, the less likely LinkedIn is
   * to treat the session as suspicious and revoke it. Never throws.
   */
  private async applyAuth(): Promise<{ loggedIn: boolean; tier: AuthState['tier'] }> {
    let session: { loggedIn: boolean; tier: AuthState['tier'] } = { loggedIn: false, tier: 'unknown' }
    try {
      session = await this.driver.establishSession()
    } catch (err) {
      this.log('warn', `Could not confirm the LinkedIn session: ${err instanceof Error ? err.message : String(err)}`)
    }
    this.auth.loggedIn = session.loggedIn
    if (session.loggedIn) {
      this.detectedTier = session.tier
      this.auth.tier = this.effectiveTier(session.tier)
      const via = this.tierOverride() === 'auto' ? 'detected' : 'set by you'
      this.log('info', `Logged in. Account plan: ${this.auth.tier} (${via}).`)
      if (this.auth.tier === 'free') {
        this.log(
          'warn',
          'Detected a free LinkedIn plan. Personalized invite notes still work on free accounts, just capped to a handful per month — the tool adds the note whenever LinkedIn allows it and only sends note-less when it shows the monthly-limit wall. If this account is actually Premium/Business, set your plan in Setup so it shows correctly.'
        )
      }
    }
    this.emit('auth:update', this.auth)
    this.pushUsage()
    return session
  }

  /**
   * On startup, silently confirm a still-valid LinkedIn session so the UI shows "logged
   * in" instead of forcing a re-login on every launch. The session cookies persist on
   * disk; we just have to check them. Runs in a hidden window (no LinkedIn popup) and
   * only bothers if there's a stored cookie to check.
   */
  async restoreSession(): Promise<void> {
    try {
      if (!(await this.driver.hasStoredSession())) return
      const session = await this.driver.establishSession(false) // hidden check
      this.auth.loggedIn = session.loggedIn
      if (session.loggedIn) {
        this.detectedTier = session.tier
        this.auth.tier = this.effectiveTier(session.tier)
        this.log('info', `Restored LinkedIn session (plan: ${this.auth.tier}).`)
      }
      this.emit('auth:update', this.auth)
      this.pushUsage()
    } catch (err) {
      this.log('warn', `Could not restore the LinkedIn session: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** Merge resolved LinkedIn URLs (from a reference sheet or Google) into the parse result. */
  private mergeResolved(
    parsed: ReturnType<typeof parseCsv>,
    resolved: Map<string, string | null>,
    ctx: { source: string; hint: string }
  ): CsvParseResult {
    const seen = new Set(parsed.accepted.map((a) => a.linkedinUrl))
    let resolvedFromSheets = 0
    for (const p of parsed.pending) {
      const url = resolved.get(p.key) ?? null
      if (!url) {
        parsed.rejected.push({
          row: p.rowNum,
          reason: `Could not get a LinkedIn URL for row ${p.ref.row} from ${ctx.source}. ${ctx.hint}`,
          raw: {}
        })
        continue
      }
      if (seen.has(url)) {
        parsed.duplicatesRemoved++
        continue
      }
      seen.add(url)
      resolvedFromSheets++
      parsed.accepted.push({
        name: p.name || deriveNameFromUrl(url),
        title: p.title,
        company: p.company,
        linkedinUrl: url,
        transcript: p.transcript,
        contextKind: p.contextKind,
        disposition: p.disposition || undefined,
        phones: p.phones.length ? p.phones : undefined,
        emails: p.emails.length ? p.emails : undefined
      })
    }
    return {
      ...publicParse(parsed), // keeps `columns` (and anything added later) instead of dropping it
      resolvedFromSheets,
      // Recomputed: rows resolved from the dial sheet were appended above.
      withTranscript: parsed.accepted.filter((a) => a.contextKind === 'call').length,
      withPointers: parsed.accepted.filter((a) => a.contextKind === 'pointers').length
    }
  }

  /**
   * Split-screen layout: the app on the LEFT half, the LinkedIn window on the RIGHT half of the
   * display the app is on. Called when a live run starts or the user shows LinkedIn, so "watch the
   * tool work" is a clean side-by-side view. Ensures the LinkedIn window exists + is visible first.
   */
  private async tileWithLinkedIn(): Promise<void> {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return
    await this.driver.ensureVisible()
    const b = this.mainWindow.getBounds()
    const display = screen.getDisplayNearestPoint({
      x: b.x + Math.floor(b.width / 2),
      y: b.y + Math.floor(b.height / 2)
    })
    const wa = display.workArea // excludes the menu bar and Dock
    const leftW = Math.floor(wa.width / 2)
    if (this.mainWindow.isMinimized()) this.mainWindow.restore()
    this.mainWindow.setBounds({ x: wa.x, y: wa.y, width: leftW, height: wa.height })
    this.driver.setWindowBounds({ x: wa.x + leftW, y: wa.y, width: wa.width - leftW, height: wa.height })
  }

  /** Undo the split: put the app back to a comfortable centred window. Used when the user hides the
   * LinkedIn window, so the app doesn't stay stuck at half width with nothing beside it. */
  private restoreAppWindow(): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return
    const b = this.mainWindow.getBounds()
    const wa = screen.getDisplayNearestPoint({ x: b.x + Math.floor(b.width / 2), y: b.y + Math.floor(b.height / 2) }).workArea
    const w = Math.min(1200, Math.round(wa.width * 0.8))
    const h = Math.min(900, Math.round(wa.height * 0.9))
    if (this.mainWindow.isMinimized()) this.mainWindow.restore()
    this.mainWindow.setBounds({
      x: wa.x + Math.round((wa.width - w) / 2),
      y: wa.y + Math.round((wa.height - h) / 2),
      width: w,
      height: h
    })
  }

  /** Build a runner for this campaign and start it (fire-and-forget). Shared by the Start
   * button and the resume-on-approval path. */
  private launchRunner(campaign: Campaign): void {
    const dryRun = campaign.config.dryRun
    // A new run supersedes any pending "waiting for internet" watch.
    this.stopNetworkWatch()
    // Keep the device awake for the whole run (the display may still turn off).
    this.startPowerSaveBlocker()
    // Whatever resume was lined up, this run is it.
    this.store.setCampaignAutoResume(campaign.id, null)
    // Everything logged from here until the run ends belongs to THIS campaign.
    this.activeCampaignId = campaign.id
    const driver = dryRun ? new DryRunDriver((m) => this.log('info', m)) : this.driver

    // Make the LinkedIn window reappear the moment a live run starts — including a RESTART after
    // the window was closed — and tile it beside the app (left = app, right = LinkedIn) so you can
    // watch it work. Otherwise the campaign runs but the window stays hidden until the first
    // navigation (which can be minutes out because of pacing).
    if (!dryRun) void this.tileWithLinkedIn()

    // Identity for this run, so its own teardown can tell whether it is still the current one.
    let thisRunner: CampaignRunner
    this.runner = thisRunner = new CampaignRunner({
      store: this.store,
      governor: this.governorFor(dryRun),
      driver,
      // The withdrawal pass always uses the real driver (it reads the real Sent page even in
      // a dry run); only the withdraw click is gated by the dry-run flag.
      withdrawDriver: this.driver,
      claude: this.claude,
      tier: this.auth.tier,
      sender: this.senderProfile(),
      log: (level, msg, opts) => this.log(level, msg, { campaignId: campaign.id, segment: opts?.segment }),
      onProspectUpdate: (p: Prospect) => {
        this.emit('prospect:update', p)
        this.pushUsage()
      },
      onProgress: (info) => this.emit('campaign:progress', info),
      onNotice: (notice) => this.emit('campaign:notice', notice),
      onNetworkDown: () => this.handleNetworkPause(campaign.id),
      isCurrent: () => this.runner === thisRunner,
      // The inbox check and approved inbox answers still happen during a long live run.
      betweenProspects: () => this.brain.tick({ insideRun: true }),
      // Every start and resume uses the Analyzer's latest calls and notes, not those from build time.
      beforeRun: async (c) => {
        await this.brain.refreshTrellus(c.id)
      },
      describeAutoResume: (kind) => this.describeAutoResume(campaign, kind)
    })

    void this.runner
      .run(campaign)
      .catch((err) => {
        this.log('error', `Campaign crashed: ${err instanceof Error ? err.message : String(err)}`, { campaignId: campaign.id })
      })
      .finally(() => {
        // Only clean up if no newer run took over (start/restart sets it again before this fires).
        if (this.activeCampaignId === campaign.id) {
          this.activeCampaignId = null
          this.stopPowerSaveBlocker()
        }
        this.afterRun(campaign.id, thisRunner)
      })
  }

  /** Prevent the system from sleeping while a campaign runs. 'prevent-app-suspension' still lets
   * the DISPLAY turn off (so the screen can sleep), but keeps the machine from fully sleeping,
   * which would suspend the run. Idempotent. */
  private startPowerSaveBlocker(): void {
    if (this.powerSaveBlockerId !== null && powerSaveBlocker.isStarted(this.powerSaveBlockerId)) return
    try {
      this.powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension')
    } catch {
      this.powerSaveBlockerId = null
    }
  }

  private stopPowerSaveBlocker(): void {
    if (this.powerSaveBlockerId === null) return
    try {
      if (powerSaveBlocker.isStarted(this.powerSaveBlockerId)) powerSaveBlocker.stop(this.powerSaveBlockerId)
    } catch {
      /* ignore */
    }
    this.powerSaveBlockerId = null
  }

  /** Start watching for the internet to come back after a run paused because it dropped, then
   * auto-resume the campaign. Only one watch at a time (only one campaign runs). */
  private handleNetworkPause(campaignId: string): void {
    if (this.networkWatchTimer && this.networkWatchCampaignId === campaignId) return // already watching
    this.stopNetworkWatch()
    this.networkWatchCampaignId = campaignId

    // BOUND THE AUTO-RESUME. This used to be an immediate, unbounded, 15-second retry loop, and
    // "the internet dropped" is inferred from Chromium errors like ERR_CONNECTION_RESET and
    // ERR_TIMED_OUT — which is *also* exactly what a client LinkedIn is throttling sees. So a
    // rate-limited account would sit here overnight re-launching the runner every few seconds,
    // unattended, invisible to the governor's caps: the textbook "retry through a block" that
    // soul.md non-negotiable #3 exists to prevent.
    //
    // Now: a run that dies again within RESUME_PROGRESS_MS counts as a failed resume, the streak
    // backs off exponentially, and after RESUME_MAX_STREAK consecutive failures the tool stops
    // trying and asks the human.
    const RESUME_PROGRESS_MS = 5 * 60_000
    const RESUME_MAX_STREAK = 3
    const now = Date.now()
    this.networkResumeStreak = now - this.lastNetworkResumeAt < RESUME_PROGRESS_MS ? this.networkResumeStreak + 1 : 1

    if (this.networkResumeStreak > RESUME_MAX_STREAK) {
      this.store.setCampaignStatus(campaignId, 'paused')
      this.stopNetworkWatch()
      this.log(
        'warn',
        'LinkedIn could not be reached several times in a row — auto-resume stopped. This can mean the connection is down, or that LinkedIn is throttling this account. Resume manually when you are ready.',
        { campaignId }
      )
      this.emit('campaign:notice', {
        title: 'Repeated connection failures — auto-resume stopped',
        message:
          'LinkedIn could not be reached several times in a row, so the tool has stopped retrying on its own. That can just be your connection, but it can also mean LinkedIn is throttling the account. Check the connection, and if it looks fine, leave it a while before resuming rather than retrying immediately.'
      })
      return
    }

    this.emit('campaign:notice', {
      title: 'Internet disconnected — campaign paused',
      message:
        'The tool lost its internet connection and paused. It will check again shortly and resume automatically once the connection is back.'
    })

    // Two consecutive good probes before resuming, so a single lucky response doesn't restart a
    // campaign into a still-broken connection.
    let goodProbes = 0
    const tick = async (): Promise<void> => {
      if (this.networkWatchCampaignId !== campaignId) return // watch was cancelled
      if (!(await this.hasInternet())) {
        goodProbes = 0
        return
      }
      if (++goodProbes < 2) return
      this.stopNetworkWatch()
      this.lastNetworkResumeAt = Date.now()
      this.log('info', 'Internet is back — resuming the campaign automatically.', { campaignId })
      this.resumeCampaignIfIdle(campaignId)
    }
    // Back off with each consecutive failure: 30s, 60s, 120s — never the old instant retry.
    const delay = Math.min(30_000 * 2 ** (this.networkResumeStreak - 1), 10 * 60_000)
    this.networkWatchTimer = setInterval(() => void tick(), delay)
  }

  private stopNetworkWatch(): void {
    if (this.networkWatchTimer) {
      clearInterval(this.networkWatchTimer)
      this.networkWatchTimer = null
    }
    this.networkWatchCampaignId = null
  }

  /** A real connectivity probe: can we actually reach the network? A tiny HEAD request that
   * resolves true on any server response, false on error/timeout. */
  private hasInternet(): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false
      const done = (v: boolean): void => {
        if (!settled) {
          settled = true
          resolve(v)
        }
      }
      try {
        const req = net.request({ method: 'HEAD', url: 'https://www.linkedin.com/robots.txt' })
        const timer = setTimeout(() => {
          try {
            req.abort()
          } catch {
            /* ignore */
          }
          done(false)
        }, 8000)
        req.on('response', (res) => {
          clearTimeout(timer)
          // Any response used to count as "internet is back" — including LinkedIn's own throttle
          // replies (429 too-many-requests, 999 request-denied, 403). Those mean the opposite:
          // we reached LinkedIn and it refused us. Treat them as still-down so the backoff holds
          // instead of resuming a campaign straight into a block.
          const status = res.statusCode ?? 0
          done(status > 0 && status < 400)
        })
        req.on('error', () => {
          clearTimeout(timer)
          done(false)
        })
        req.end()
      } catch {
        done(false)
      }
    })
  }

  /** The live cost readout: this app session's AI spend, plus the campaign currently running. */
  private liveAiUsage(): import('../shared/types.js').AiUsageLive {
    const session = this.store.aiUsageSince(this.sessionStartedAt)
    const id = this.activeCampaignId
    const campaign = id ? this.store.getCampaign(id) : undefined
    if (!id || !campaign) return { session, campaign: null }
    const s = this.store.aiUsageForCampaign(id)
    return {
      session,
      campaign: { id, name: campaign.config.name, calls: s.totalCalls, tokens: s.inputTokens + s.outputTokens }
    }
  }

  /** Resume a campaign that has already stopped — used when the user approves a held draft
   * after the run finished. No-op if a runner is already going (it'll pick the approval up),
   * if the account isn't logged in, or if a safety stop is active. */
  private resumeCampaignIfIdle(campaignId: string): void {
    if (this.windowBusy()) return
    if (!this.auth.loggedIn) return
    if (this.store.haltState().halted) return
    const campaign = this.store.getCampaign(campaignId)
    if (!campaign) return
    this.log('info', `Resuming "${campaign.config.name}" to send the draft you just approved.`, { campaignId })
    this.launchRunner(campaign)
  }

  /** `resumable`: the app itself is quitting (Cmd-Q, logout, shutdown), as opposed to its last
   * window closing. A campaign cut off by a real quit carries on when the app next opens. */
  onQuit(opts: { resumable?: boolean } = {}): void {
    const id = this.activeCampaignId
    if (opts.resumable && id && this.runner?.isRunning() && this.autoResumeEnabled()) {
      this.store.setCampaignAutoResume(id, { at: Date.now(), why: 'quit', attempts: 0 })
    }
    this.stopNetworkWatch()
    this.stopPowerSaveBlocker()
    this.runner?.stop()
    this.google.close()
    this.store.flushNow()
  }
}

const application = new App()

// SINGLE INSTANCE — a safety property, not a convenience.
//
// Two copies of this app (say the installed one plus a dev build) share ONE session folder, and
// Chromium does not arbitrate that: they fight over the cookie/IndexedDB LevelDB files and corrupt
// them. That is not cosmetic — it destroys the LinkedIn auth cookie, which forces a re-login, and
// repeated re-authentication is exactly the pattern that gets an account flagged. It has already
// happened once here. They can also both run campaigns against the same store.json and double-send.
//
// So a second instance exits immediately and simply focuses the one that is already running.
// ELECTRON_SMOKE (the boot smoke test) is exempt so CI can still run it.
const ownsInstance = !!process.env.ELECTRON_SMOKE || app.requestSingleInstanceLock()
if (!ownsInstance) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows()
    if (win) {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
  })
}

app.whenReady().then(() => {
  // On macOS, ensure the app is a regular foreground app (dock icon, focusable) rather
  // than a background agent — otherwise a shell-launched window may never appear.
  if (process.platform === 'darwin' && !process.env.ELECTRON_SMOKE) {
    void app.setActivationPolicy('regular')
    app.dock?.show()
  }
  application.registerIpc()
  application.createWindow()

  // Restore a persisted LinkedIn login so relaunching doesn't look logged out. Not
  // awaited — the UI renders immediately and updates when the check completes.
  if (!process.env.ELECTRON_SMOKE) {
    void application.restoreSession()
    if (ownsInstance) application.startBackgroundResume()
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) application.createWindow()
  })
})

app.on('window-all-closed', () => {
  application.onQuit()
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => application.onQuit({ resumable: true }))

// isDev is referenced to keep the import meaningful in both modes.
void isDev

/** A read post card as library fields; the caller adds where it came from. */
function savedFrom(c: PostCard): Omit<SavedPost, 'id' | 'savedAt' | 'source' | 'why' | 'research'> {
  return { url: c.url, authorName: c.authorName, authorUrl: c.authorUrl, authorHeadline: c.authorHeadline, text: c.text, likes: c.likes, comments: c.comments, reposts: c.reposts, visibleComments: c.visibleComments, age: c.age }
}
