// Reading a private Google Sheet to resolve the LinkedIn URLs that dialer exports (e.g.
// Trellis) only reference by a sheet row-link, never include directly.
//
// Same philosophy as the LinkedIn driver: no API keys, no OAuth setup. The user logs
// into Google once in a real browser window, the session persists on this machine, and
// the tool fetches the sheet's CSV export using that authenticated session. Since the
// LinkedIn URLs are plain text in the sheet, the CSV export contains them.

import { BrowserWindow, session } from 'electron'
import Papa from 'papaparse'
import { USER_AGENTS } from './limits.js'
import { findLinkedInInCells, type SheetRef } from './csv.js'

const PARTITION = 'persist:google'

export class GoogleSession {
  private win: BrowserWindow | null = null

  private ses(): Electron.Session {
    const s = session.fromPartition(PARTITION)
    s.setUserAgent(USER_AGENTS.chrome)
    return s
  }

  /** Open a window for the user to sign in to Google. Lands on Sheets when done. */
  async openLogin(): Promise<void> {
    if (this.win && !this.win.isDestroyed()) {
      this.win.show()
      this.win.focus()
      return
    }
    this.win = new BrowserWindow({
      width: 1040,
      height: 820,
      title: 'Sign in to Google',
      webPreferences: {
        partition: PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })
    this.win.webContents.setUserAgent(USER_AGENTS.chrome)
    this.win.on('closed', () => {
      this.win = null
    })
    await this.win.loadURL('https://docs.google.com/spreadsheets/u/0/')
  }

  /** Best-effort check for an authenticated Google session (the main auth cookies). */
  async isConnected(): Promise<boolean> {
    const cookies = await this.ses().cookies.get({ domain: '.google.com' })
    return cookies.some((c) => c.name === '__Secure-1PSID' || c.name === 'SID')
  }

  /**
   * Fetch one sheet tab as CSV using the logged-in session. Returns the raw rows, or null
   * if we couldn't read it (not logged in, or no access to that sheet).
   */
  private async fetchSheetRows(spreadsheetId: string, gid: string): Promise<string[][] | null> {
    const url = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv&gid=${gid}`
    try {
      const res = await this.ses().fetch(url)
      const contentType = res.headers.get('content-type') ?? ''
      // A logged-out or no-access request gets redirected to an HTML login/permission
      // page (HTTP 200 with text/html), not CSV — so gate on the content type.
      if (!res.ok || !/csv/i.test(contentType)) return null
      const text = await res.text()
      const parsed = Papa.parse<string[]>(text, { header: false, skipEmptyLines: false })
      return parsed.data
    } catch {
      return null
    }
  }

  /**
   * Resolve a batch of sheet references to LinkedIn URLs. Each unique sheet tab is
   * fetched once and cached, then the target row of each reference is scanned for a
   * linkedin.com/in/... URL.
   */
  async resolve(
    refs: Array<{ key: string; ref: SheetRef }>
  ): Promise<{ resolved: Map<string, string | null>; anySheetUnreadable: boolean }> {
    const resolved = new Map<string, string | null>()
    const sheetCache = new Map<string, string[][] | null>()
    let anySheetUnreadable = false

    for (const { key, ref } of refs) {
      const sheetKey = `${ref.spreadsheetId}::${ref.gid}`
      if (!sheetCache.has(sheetKey)) {
        sheetCache.set(sheetKey, await this.fetchSheetRows(ref.spreadsheetId, ref.gid))
      }
      const rows = sheetCache.get(sheetKey) ?? null
      if (!rows) {
        anySheetUnreadable = true
        resolved.set(key, null)
        continue
      }
      // Sheet row N (1-based) is export line N, i.e. array index N-1.
      const row = rows[ref.row - 1]
      resolved.set(key, row ? findLinkedInInCells(row) : null)
    }
    return { resolved, anySheetUnreadable }
  }

  close(): void {
    if (this.win && !this.win.isDestroyed()) this.win.close()
    this.win = null
  }
}
