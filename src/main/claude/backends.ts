// The two command-line assistants this tool can draft through, behind one interface.
//
// Drafting has never used an API key: it shells out to a CLI the user is already logged into, on
// their own subscription. That works for either vendor, so the only thing that differs is the
// INVOCATION — the binary, its argv, and how the answer comes back. Every prompt, validator, and
// safety rule in `cli.ts` is shared, so a campaign behaves identically whichever backend is chosen.
//
//   Claude Code  →  claude -p --output-format json --system-prompt <s>   (prompt on stdin)
//   Codex        →  codex exec --sandbox read-only --skip-git-repo-check (prompt on stdin)
//
// Codex is a coding agent by default, so it is pinned to `--sandbox read-only` and run in a temp
// directory: this tool only ever wants text back, and must never let a drafting call touch a file.

import { spawn, execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AiProvider } from '../../shared/types.js'

/** What one generation call cost, as reported by the CLI itself. Zeros when it doesn't say. */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
}

const NO_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }

export interface CliAccount {
  email: string | null
  displayName: string | null
  organization: string | null
  plan: string | null
}

export interface CliBackend {
  readonly id: AiProvider
  /** What to call it in the UI. */
  readonly label: string
  /** The command the user would type, for error messages. */
  readonly command: string
  /** True when this CLI reports its own token usage. Codex does not, and the usage card says so
   * rather than showing a misleading zero. */
  readonly reportsUsage: boolean
  /** Resolved path to the binary (or the bare name, as a last resort). */
  readonly bin: string
  version(): Promise<string | null>
  generate(args: { system: string; prompt: string; model: string | null; timeoutMs: number; allowedTools?: string[] }): Promise<{
    text: string
    usage: TokenUsage
  }>
  account(): CliAccount | null
  /** Shown when the binary isn't found. */
  notFoundHint(): string
  /** Shown when it runs but won't authenticate. */
  authHint(message: string): string
}

// --- shared process plumbing ------------------------------------------------------

/**
 * Find a CLI binary. GUI apps launch with a minimal PATH, so `claude`/`codex` often isn't found:
 * look in the usual install locations, then ask the user's LOGIN shell (which sources their
 * profile, so it catches nvm/fnm/Homebrew-on-Intel/custom installs), and only then fall back to
 * the bare name. Important once this ships as a packaged app to other machines.
 */
function resolveCliBin(name: string, envOverride: string | undefined, extraPaths: string[]): string {
  const home = homedir()
  const candidates = [
    envOverride,
    ...extraPaths.map((p) => join(home, p, name)),
    `/usr/local/bin/${name}`,
    `/opt/homebrew/bin/${name}`,
    join(home, `.local/bin/${name}`),
    join(home, `.npm-global/bin/${name}`)
  ].filter((p): p is string => Boolean(p))
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  try {
    const shell = process.env.SHELL || '/bin/zsh'
    const found = execFileSync(shell, ['-lic', `command -v ${name}`], { encoding: 'utf8', timeout: 8000 })
      .trim()
      .split('\n')
      .pop()
      ?.trim()
    if (found && existsSync(found)) return found
  } catch {
    // login-shell probe failed (unusual shell, timeout) — fall through to the bare name.
  }
  return name
}

/** Extra directories on PATH so a bare binary (and its node) resolves inside a packaged app. */
function enrichedPath(binDir: string): string {
  const home = homedir()
  return [
    binDir,
    join(home, '.npm-global/bin'),
    join(home, '.claude/local'),
    join(home, '.codex/bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
    join(home, '.local/bin'),
    process.env.PATH ?? ''
  ].join(':')
}

export interface ExecResult {
  stdout: string
  stderr: string
  code: number | null
}

/**
 * Spawn a CLI, write `input` to stdin, and hand back everything it produced.
 *
 * Never rejects on a non-zero exit when there was output: both CLIs report real failures in their
 * own words (Claude prints an error ENVELOPE to stdout and still exits 1), and turning that into
 * "exited with code 1" would hide the actual reason from the user.
 */
function execCli(
  bin: string,
  argv: string[],
  input: string | null,
  timeoutMs: number,
  label: string
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    // Strip Electron-specific env vars from the child. ELECTRON_RUN_AS_NODE especially can make a
    // spawned node-based CLI misbehave, and we want it to run as its plain self.
    const childEnv: Record<string, string | undefined> = { ...process.env, PATH: enrichedPath(dirname(bin)) }
    delete childEnv.ELECTRON_RUN_AS_NODE
    delete childEnv.ELECTRON_NO_ATTACH_CONSOLE
    delete childEnv.NODE_OPTIONS

    // Neutral working directory so it doesn't pick up this project's CLAUDE.md/AGENTS.md or git
    // context — we want a clean message writer, not a coding agent loose in a repo.
    const child = spawn(bin, argv, { cwd: tmpdir(), env: childEnv })

    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`The ${label} timed out after ${Math.round(timeoutMs / 1000)}s.`))
    }, timeoutMs)

    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      reject(e.code === 'ENOENT' ? new Error(`not installed or not on PATH`) : e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ stdout, stderr, code })
    })

    if (input !== null) child.stdin.write(input)
    child.stdin.end()
  })
}

// --- Claude Code ------------------------------------------------------------------

/**
 * The three user-level settings a drafting call must keep, and nothing else.
 *
 * Drafting runs as a separate, short `claude -p` session per message. Left to defaults, every one
 * of those sessions loaded the user's whole interactive setup — every enabled plugin, global
 * skills, MCP servers and connectors, global hooks and the global CLAUDE.md — none of which has
 * anything to do with writing a LinkedIn message. Measured: 15,669 full-price input tokens per
 * draft with plugins on, against 943 isolated, and plugin instructions competing with the drafting
 * prompt.
 *
 * Isolating means excluding the user settings source, which would also drop the user's chosen model
 * and effort. Those are carried across explicitly, so a draft is written by exactly the model and
 * effort it was before — the CLI resolves them itself, including per-model overrides, rather than
 * this code re-implementing that resolution. A campaign's own model choice still wins via --model.
 */
export function isolatedDraftArgs(userSettings: unknown): string[] {
  const carried: Record<string, unknown> = {}
  if (userSettings && typeof userSettings === 'object') {
    const s = userSettings as Record<string, unknown>
    if (typeof s.model === 'string' && s.model.trim()) carried.model = s.model
    if (typeof s.effortLevel === 'string' && s.effortLevel.trim()) carried.effortLevel = s.effortLevel
    if (s.modelSettings && typeof s.modelSettings === 'object') carried.modelSettings = s.modelSettings
  }
  return [
    // Only project/local settings — and drafting runs from an empty temp folder, so there are none.
    // This is what keeps user-scope plugins, hooks and the global CLAUDE.md out (verified).
    '--setting-sources',
    'project,local',
    // No MCP servers or claude.ai connectors.
    '--strict-mcp-config',
    // No skills, including ~/.claude/skills.
    '--disable-slash-commands',
    ...(Object.keys(carried).length ? ['--settings', JSON.stringify(carried)] : [])
  ]
}

/** The user's global Claude Code settings, or null when absent or unreadable. */
function readUserSettings(): unknown {
  try {
    return JSON.parse(readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8'))
  } catch {
    return null
  }
}

export class ClaudeBackend implements CliBackend {
  readonly id = 'claude' as const
  readonly label = 'Claude Code'
  readonly command = 'claude'
  readonly reportsUsage = true
  readonly bin: string

  constructor(bin?: string) {
    this.bin = bin ?? resolveCliBin('claude', process.env.CLAUDE_CLI_PATH, ['.npm-global/bin', '.claude/local'])
  }

  async version(): Promise<string | null> {
    try {
      const { stdout } = await execCli(this.bin, ['--version'], null, 15_000, this.label)
      const m = stdout.match(/[\d.]+/)
      return m ? m[0] : stdout.trim() || null
    } catch {
      return null
    }
  }

  async generate(args: { system: string; prompt: string; model: string | null; timeoutMs: number; allowedTools?: string[] }): Promise<{
    text: string
    usage: TokenUsage
  }> {
    const { stdout, stderr, code } = await execCli(
      this.bin,
      [
        '-p',
        '--output-format',
        'json',
        // A drafting call is not a coding session: load none of the user's plugins, skills, MCP
        // servers, hooks or global instructions — only their model and effort. See isolatedDraftArgs.
        ...isolatedDraftArgs(readUserSettings()),
        ...(args.model ? ['--model', args.model] : []),
        // Planning calls only (campaign chat): let the model look things up on the web. Drafting
        // never passes this, so a message is still written from the prompt alone.
        ...(args.allowedTools?.length ? ['--allowedTools', args.allowedTools.join(',')] : []),
        '--system-prompt',
        args.system
      ],
      args.prompt,
      args.timeoutMs,
      this.label
    )
    if (!stdout.trim()) {
      throw new Error(stderr.trim().slice(0, 600) || `The Claude CLI exited with code ${code} and produced no output.`)
    }

    let envelope: {
      result?: string
      is_error?: boolean
      subtype?: string
      usage?: {
        input_tokens?: number
        output_tokens?: number
        cache_read_input_tokens?: number
        cache_creation_input_tokens?: number
      }
    }
    try {
      envelope = JSON.parse(stdout)
    } catch {
      throw new Error('The Claude CLI returned output that was not valid JSON.')
    }
    if (envelope.is_error || envelope.subtype !== 'success') {
      throw new Error(envelope.result || 'The Claude CLI reported an error.')
    }
    if (typeof envelope.result !== 'string') {
      throw new Error('The Claude CLI response had no result text.')
    }
    const u = envelope.usage ?? {}
    return {
      text: envelope.result,
      usage: {
        inputTokens: u.input_tokens ?? 0,
        outputTokens: u.output_tokens ?? 0,
        cacheReadTokens: u.cache_read_input_tokens ?? 0,
        cacheCreationTokens: u.cache_creation_input_tokens ?? 0
      }
    }
  }

  /** The Claude account the CLI is signed in as, read from `~/.claude.json`. Read-only, best-effort. */
  account(): CliAccount | null {
    try {
      const raw = readFileSync(join(homedir(), '.claude.json'), 'utf8')
      const acct = (JSON.parse(raw) as { oauthAccount?: Record<string, unknown> }).oauthAccount
      if (!acct) return null
      const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
      // "claude_max" → "Claude Max", "claude_pro" → "Claude Pro", etc.
      const rawPlan = str(acct.organizationType)
      return {
        email: str(acct.emailAddress),
        displayName: str(acct.displayName),
        organization: str(acct.organizationName),
        plan: rawPlan ? rawPlan.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : null
      }
    } catch {
      return null
    }
  }

  notFoundHint(): string {
    return 'The Claude CLI was not found. Install Claude Code and make sure `claude` runs in your terminal, or set CLAUDE_CLI_PATH to its full path.'
  }

  authHint(message: string): string {
    return `The Claude CLI is installed but could not authenticate. Run \`claude\` once in a terminal to log in, then try again. (${message})`
  }
}

// --- Codex (ChatGPT) --------------------------------------------------------------

export class CodexBackend implements CliBackend {
  readonly id = 'codex' as const
  readonly label = 'ChatGPT (Codex CLI)'
  readonly command = 'codex'
  /** Codex's non-interactive mode prints the final message and nothing about tokens, so usage is
   * genuinely unknown rather than zero. The UI says so instead of showing a made-up number. */
  readonly reportsUsage = false
  readonly bin: string

  constructor(bin?: string) {
    this.bin = bin ?? resolveCliBin('codex', process.env.CODEX_CLI_PATH, ['.codex/bin', '.npm-global/bin'])
  }

  async version(): Promise<string | null> {
    try {
      const { stdout } = await execCli(this.bin, ['--version'], null, 15_000, this.label)
      const m = stdout.match(/[\d.]+/)
      return m ? m[0] : stdout.trim() || null
    } catch {
      return null
    }
  }

  /**
   * `codex exec` reads the prompt from stdin when passed `-`, streams its progress to stderr, and
   * prints the final assistant message to stdout. We ALSO ask it to write that message to a temp
   * file (`--output-last-message`) and prefer the file when it has content: stdout can carry
   * banners or progress depending on version, and the file is exactly the answer.
   *
   * There is no `--system-prompt`, so the system text is prepended to the prompt.
   */
  async generate(args: { system: string; prompt: string; model: string | null; timeoutMs: number; allowedTools?: string[] }): Promise<{
    text: string
    usage: TokenUsage
  }> {
    const outFile = join(tmpdir(), `lo-codex-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`)
    const argv = [
      'exec',
      // Text generation only. Codex is a coding agent by default; nothing here may touch a file.
      '--sandbox',
      'read-only',
      // The working directory is a temp dir, not a repo, which Codex otherwise refuses.
      '--skip-git-repo-check',
      '--output-last-message',
      outFile,
      ...(args.model ? ['--model', args.model] : []),
      '-' // read the prompt from stdin
    ]
    const input = `${args.system}\n\n---\n\n${args.prompt}`

    try {
      const { stdout, stderr, code } = await execCli(this.bin, argv, input, args.timeoutMs, this.label)

      let text = ''
      try {
        if (existsSync(outFile)) text = readFileSync(outFile, 'utf8').trim()
      } catch {
        // fall through to stdout
      }
      if (!text) text = stripCodexChrome(stdout)

      if (!text) {
        const why = stderr.trim().slice(-600) || `exited with code ${code} and produced no output`
        throw new Error(`The Codex CLI produced no answer (${why}).`)
      }
      return { text, usage: NO_USAGE }
    } finally {
      try {
        rmSync(outFile, { force: true })
      } catch {
        // best effort — a stray temp file is not worth failing a draft over
      }
    }
  }

  /**
   * The ChatGPT account Codex is signed in as, from `~/.codex/auth.json`. The file holds OAuth
   * tokens; the email is a claim inside the id_token. Best-effort and read-only — a null here just
   * means the UI shows the CLI without naming an account, never a failure.
   */
  account(): CliAccount | null {
    try {
      const raw = readFileSync(join(homedir(), '.codex', 'auth.json'), 'utf8')
      const parsed = JSON.parse(raw) as {
        tokens?: { id_token?: string; account_id?: string }
        OPENAI_API_KEY?: string | null
      }
      const claims = decodeJwtClaims(parsed.tokens?.id_token)
      const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
      const email = str(claims?.email)
      const plan = str(
        (claims?.['https://api.openai.com/auth'] as Record<string, unknown> | undefined)?.chatgpt_plan_type
      )
      if (!email && !plan) {
        // Signed in with an API key rather than a ChatGPT account — say that plainly.
        return parsed.OPENAI_API_KEY ? { email: null, displayName: null, organization: null, plan: 'API key' } : null
      }
      return {
        email,
        displayName: str(claims?.name),
        organization: null,
        plan: plan ? `ChatGPT ${plan.replace(/\b\w/g, (c) => c.toUpperCase())}` : null
      }
    } catch {
      return null
    }
  }

  notFoundHint(): string {
    return 'The Codex CLI was not found. Install it (`npm i -g @openai/codex`), run `codex login` once so it is signed in to your ChatGPT account, or set CODEX_CLI_PATH to its full path.'
  }

  authHint(message: string): string {
    return `The Codex CLI is installed but could not authenticate. Run \`codex login\` in a terminal to sign in with your ChatGPT account, then try again. (${message})`
  }
}

/** Read a JWT's payload without verifying it — we only want the email/plan claims for display. */
function decodeJwtClaims(token: string | undefined): Record<string, unknown> | null {
  const part = (token ?? '').split('.')[1]
  if (!part) return null
  try {
    return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
  } catch {
    return null
  }
}

/**
 * Strip the progress chrome some Codex versions put on stdout, leaving the answer.
 *
 * Our prompts always ask for a bare JSON object, so when stdout contains one we take it and ignore
 * everything around it. That makes this robust to banner/format changes across versions instead of
 * depending on any one of them.
 */
export function stripCodexChrome(stdout: string): string {
  const text = stdout.trim()
  if (!text) return ''
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fenced?.[1]?.trim()) return fenced[1].trim()
  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  if (first !== -1 && last > first) return text.slice(first, last + 1)
  return text
}

export function makeBackend(provider: AiProvider): CliBackend {
  return provider === 'codex' ? new CodexBackend() : new ClaudeBackend()
}
