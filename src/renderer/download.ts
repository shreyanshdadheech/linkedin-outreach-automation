// Client-side CSV building + download. Used by the dashboard export and the invite
// cleanup download. Everything happens in the renderer; no file is written by the
// main process.

/** RFC-4180-ish: quote any field containing a comma, quote, or newline. */
export function toCsv(rows: string[][]): string {
  const esc = (s: string): string => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s)
  return rows.map((r) => r.map(esc).join(',')).join('\r\n')
}

/** Trigger a browser download of `content` as a CSV file. Prepends a BOM so Excel reads UTF-8. */
export function downloadCsv(filename: string, content: string): void {
  const blob = new Blob(['﻿' + content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** Turn a campaign name into a safe filename stem. */
export function safeName(s: string): string {
  return s.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'campaign'
}
