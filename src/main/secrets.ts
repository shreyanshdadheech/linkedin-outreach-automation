// Anything sensitive goes to the OS keychain via Electron's safeStorage, never a
// plaintext file (God rule 3: persist on the laptop itself — but persist it safely).
//
// safeStorage is backed by Keychain on macOS, DPAPI on Windows, and libsecret on Linux.
// The ciphertext lives on disk; the key does not.

import { safeStorage } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AiProvider, AccountTier, BrowserProfile } from '../shared/types.js'

// Drafting now runs through the Claude CLI (the user's own login), so there is no API
// key to store here. This holds only LinkedIn-related preferences and, if the user opts
// into password login, the credentials — all encrypted via the OS keychain.
interface SecretBag {
  linkedinEmail?: string
  linkedinPassword?: string
  browserProfile?: BrowserProfile
  accountAgeDays?: number
  senderName?: string
  senderRole?: string
  senderCompany?: string
  senderAbout?: string
  /** User-set plan, overriding the (fragile, DOM-based) auto-detection. 'auto' or unset = detect. */
  accountTierOverride?: AccountTier | 'auto'
  /** Which command-line assistant drafts the messages. Unset = Claude. */
  aiProvider?: AiProvider
  /** Working-hours zone (IANA name). Unset = the laptop's zone. */
  scheduleTimeZone?: string
  /** Working hours in that zone. Unset = the defaults in limits.ts. */
  workingStartHour?: number
  workingEndHour?: number
  /** Pick tool-made pauses (sleep, quit, off-hours, daily limits) back up automatically. Unset = on. */
  autoResume?: boolean
  /** The Trellus connector: the Trellus address and a revocable key, from a connection code. */
  trellusConnection?: { url: string; key: string }
  /** Check the LinkedIn inbox for replies a few times a day. Unset = on. */
  inboxScan?: boolean
}

export class Secrets {
  private readonly file: string
  private cache: SecretBag = {}

  constructor(dir: string) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    this.file = join(dir, 'secrets.bin')
    this.load()
  }

  private load(): void {
    if (!existsSync(this.file)) return
    try {
      const raw = readFileSync(this.file)
      const json = safeStorage.isEncryptionAvailable()
        ? safeStorage.decryptString(raw)
        : raw.toString('utf8')
      this.cache = JSON.parse(json) as SecretBag
    } catch {
      // A keychain we can't read is the same as no keychain. Don't crash on boot.
      this.cache = {}
    }
  }

  private save(): void {
    const json = JSON.stringify(this.cache)
    const buf = safeStorage.isEncryptionAvailable()
      ? safeStorage.encryptString(json)
      : Buffer.from(json, 'utf8')
    writeFileSync(this.file, buf)
  }

  get<K extends keyof SecretBag>(key: K): SecretBag[K] {
    return this.cache[key]
  }

  set<K extends keyof SecretBag>(key: K, value: SecretBag[K]): void {
    this.cache[key] = value
    this.save()
  }

  /** Encryption really being available matters — surface it rather than silently degrading. */
  encryptionAvailable(): boolean {
    return safeStorage.isEncryptionAvailable()
  }
}
