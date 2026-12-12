// Posts: write your own LinkedIn posts, and keep a library of posts that did well, found in your
// feed or added by hand. The writer can learn from the library and from Memory. Nothing here is
// ever published: a written post is copied and posted by you.

import { useEffect, useMemo, useState } from 'react'
import { bridge } from '../bridge.js'
import { downloadCsv, toCsv } from '../download.js'
import { engagement } from '../../shared/posts.js'
import type { SavedPost, WrittenPost } from '../../shared/types.js'

const SOURCE: Record<SavedPost['source'], string> = { feed: 'from your feed', link: 'from a link', pasted: 'pasted' }
const num = (n: number | null): string => (n === null ? '?' : n.toLocaleString())

export function Posts(): JSX.Element {
  const [saved, setSaved] = useState<SavedPost[]>([])
  const [history, setHistory] = useState<WrittenPost[]>([])
  const load = async (): Promise<void> => {
    setSaved(await bridge.invoke('listSavedPosts'))
    setHistory(await bridge.invoke('writtenPosts'))
  }
  useEffect(() => void load(), [])

  return (
    <>
      <div className="page-head">
        <div className="eyebrow">Posts</div>
        <h1>Write posts, and learn from ones that work</h1>
        <p className="page-sub">
          Posts are written for you to copy and post yourself. The library keeps posts that did well, from your
          feed or added by hand, so the writer can learn from them.
        </p>
      </div>
      <Writer savedCount={saved.length} history={history} onWritten={load} />
      <Finder onSaved={load} />
      <Library posts={saved} onChanged={load} />
    </>
  )
}

function Writer({ savedCount, history, onWritten }: { savedCount: number; history: WrittenPost[]; onWritten: () => Promise<void> }): JSX.Element {
  const [instructions, setInstructions] = useState('')
  const [useAboutMe, setUseAboutMe] = useState(true)
  const [useSaved, setUseSaved] = useState(true)
  const [post, setPost] = useState<WrittenPost | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  async function write(redraft: boolean): Promise<void> {
    setBusy(true)
    setMsg({ ok: true, text: redraft ? 'Rewriting…' : 'Writing…' })
    try {
      const res = await bridge.invoke('writePost', {
        instructions,
        useAboutMe,
        useSaved: useSaved && savedCount > 0,
        previous: redraft ? post?.text : undefined,
        revisionNote: redraft ? note : undefined
      })
      if (res.ok) {
        setPost(res.post)
        setNote('')
        setMsg(null)
        await onWritten()
      } else setMsg({ ok: false, text: res.reason })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="card">
      <div className="card-head"><span className="card-title">Write a post</span><span className="card-num">01</span></div>
      <label className="field">
        <span className="field-label">What it should say</span>
        <textarea
          rows={4}
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
          placeholder="Why Salesforce partners lose margin on delivery, from what we see on projects. Practical, around 150 words, ends with a question to other delivery leads."
        />
      </label>
      <label className="check">
        <input type="checkbox" checked={useAboutMe} onChange={(e) => setUseAboutMe(e.target.checked)} />
        <span>Use what the tool knows about me and my company (Memory, past campaign chats)</span>
      </label>
      <label className="check">
        <input type="checkbox" checked={useSaved && savedCount > 0} disabled={savedCount === 0} onChange={(e) => setUseSaved(e.target.checked)} />
        <span>Learn from my saved posts{savedCount === 0 ? ' (none saved yet)' : ` (the ${Math.min(8, savedCount)} most engaged)`}</span>
      </label>
      <div className="btn-row">
        <button className="btn btn-primary" disabled={busy || !instructions.trim()} onClick={() => void write(false)}>
          {busy ? 'Writing…' : post ? 'Write a new one' : 'Write'}
        </button>
      </div>
      {msg && <div className={`notice ${msg.ok ? 'notice-ok' : 'notice-err'}`} style={{ marginTop: 8 }}>{msg.text}</div>}

      {post && (
        <>
          <label className="field" style={{ marginTop: 12 }}>
            <span className="field-label">The post <span className="charcount">{post.text.length} characters</span></span>
            <textarea rows={12} value={post.text} onChange={(e) => setPost({ ...post, text: e.target.value })} />
          </label>
          <div className="btn-row">
            <CopyButton text={post.text} />
          </div>
          <label className="field">
            <span className="field-label">What to change</span>
            <div className="btn-row" style={{ marginTop: 0 }}>
              <input type="text" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Shorter, and lead with the number" style={{ flex: 1 }} />
              <button className="btn" disabled={busy || !note.trim()} onClick={() => void write(true)}>Rewrite</button>
            </div>
          </label>
        </>
      )}

      {history.length > 0 && (
        <details style={{ marginTop: 12 }}>
          <summary className="field-hint">Earlier posts ({history.length})</summary>
          {history.map((h) => (
            <div key={h.id} style={{ margin: '10px 0' }}>
              <div className="field-hint">{new Date(h.at).toLocaleString()} · {h.instructions.slice(0, 120)}</div>
              <div style={{ whiteSpace: 'pre-wrap', margin: '4px 0' }}>{h.text}</div>
              <CopyButton text={h.text} />
            </div>
          ))}
        </details>
      )}
    </div>
  )
}

function Finder({ onSaved }: { onSaved: () => Promise<void> }): JSX.Element {
  const [tab, setTab] = useState<'feed' | 'add'>('feed')
  const [instructions, setInstructions] = useState('')
  const [max, setMax] = useState(150)
  const [pasted, setPasted] = useState('')
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  useEffect(() => bridge.on('posts:progress', (p) => setProgress(p.message)), [])

  async function run(fn: () => Promise<{ ok: boolean; text: string }>): Promise<void> {
    setBusy(true)
    setMsg(null)
    setProgress('')
    try {
      setMsg(await fn())
      await onSaved()
    } finally {
      setBusy(false)
      setProgress('')
    }
  }

  const research = (): Promise<void> =>
    run(async () => {
      const res = await bridge.invoke('researchFeed', { instructions, max })
      if (!res.ok) return { ok: false, text: res.reason }
      return { ok: true, text: `Read ${res.read} posts${res.stopped ? ' (stopped early)' : ''}. ${res.matched} fit, ${res.saved} new saved to the library.` }
    })

  const add = (): Promise<void> =>
    run(async () => {
      const res = await bridge.invoke('addPosts', pasted)
      if (!res.ok) return { ok: false, text: res.reason }
      const parts = [`${res.saved} saved to the library.`]
      if (res.alreadySaved) parts.push(`${res.alreadySaved} link${res.alreadySaved === 1 ? ' was' : 's were'} already saved.`)
      if (res.failed.length) parts.push(`Couldn't read: ${res.failed.join(', ')}`)
      if (res.stoppedEarly) parts.push(`Stopped: ${res.stoppedEarly}`)
      if (!res.failed.length && !res.stoppedEarly) setPasted('')
      return { ok: !res.failed.length && !res.stoppedEarly, text: parts.join(' ') }
    })

  return (
    <div className="card">
      <div className="card-head"><span className="card-title">Find posts</span><span className="card-num">02</span></div>
      <div className="seg" style={{ gap: 6, marginBottom: 10 }}>
        {([['feed', 'Research my feed'], ['add', 'Add posts']] as const).map(([k, label]) => (
          <button key={k} className="seg-opt" aria-pressed={tab === k} onClick={() => setTab(k)} style={{ flex: '0 0 auto', padding: '6px 10px' }}>
            <div className="seg-opt-title" style={{ margin: 0, fontSize: 12 }}>{label}</div>
          </button>
        ))}
      </div>

      {tab === 'feed' ? (
        <>
          <label className="field">
            <span className="field-label">What to look for</span>
            <textarea
              rows={3}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="Posts about Salesforce delivery, consulting margins or partner growth, with real numbers or stories. Long ones are fine."
            />
          </label>
          <label className="field">
            <span className="field-label">Posts to read</span>
            <input type="number" min={10} max={300} value={max} onChange={(e) => setMax(Number(e.target.value) || 150)} style={{ width: 100 }} />
            <span className="field-hint">The tool scrolls your feed like a person, reads up to this many posts, and keeps the ones that fit. Sponsored posts are skipped. Counts as one page view.</span>
          </label>
          <div className="btn-row">
            <button className="btn btn-primary" disabled={busy || !instructions.trim()} onClick={() => void research()}>
              {busy ? 'Reading…' : 'Research my feed'}
            </button>
            {busy && <button className="btn btn-ghost" onClick={() => void bridge.invoke('stopScanConnections')}>Stop</button>}
          </div>
        </>
      ) : (
        <>
          <label className="field">
            <span className="field-label">Post links or post text</span>
            <textarea
              rows={8}
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              placeholder={'Paste links to posts (each is opened and read), or copied post text.\nSeparate several pasted posts with a line of ---'}
            />
            <span className="field-hint">Each link is opened in the LinkedIn window and counts as a page view. Pasted text is saved straight away.</span>
          </label>
          <div className="btn-row">
            <button className="btn btn-primary" disabled={busy || !pasted.trim()} onClick={() => void add()}>
              {busy ? 'Adding…' : 'Add to library'}
            </button>
            {busy && <button className="btn btn-ghost" onClick={() => void bridge.invoke('stopScanConnections')}>Stop</button>}
          </div>
        </>
      )}
      {busy && progress && <p className="progress-note">{progress}</p>}
      {msg && <div className={`notice ${msg.ok ? 'notice-ok' : 'notice-warn'}`} style={{ marginTop: 8 }}>{msg.text}</div>}
    </div>
  )
}

function Library({ posts, onChanged }: { posts: SavedPost[]; onChanged: () => Promise<void> }): JSX.Element {
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<'engaged' | 'newest'>('engaged')
  const [open, setOpen] = useState<string | null>(null)

  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean)
    const hit = (p: SavedPost): boolean => {
      const hay = `${p.authorName} ${p.authorHeadline} ${p.text} ${p.research}`.toLowerCase()
      return words.every((w) => hay.includes(w))
    }
    const list = posts.filter(hit)
    return sort === 'engaged' ? list.sort((a, b) => engagement(b) - engagement(a)) : list.sort((a, b) => b.savedAt - a.savedAt)
  }, [posts, q, sort])

  function exportCsv(): void {
    const rows = [['Author', 'Author LinkedIn', 'Headline', 'Post link', 'Post', 'Likes', 'Comments', 'Reposts', 'Visible comments', 'Source', 'Why it fit', 'Saved']]
    for (const p of shown) {
      rows.push([
        p.authorName, p.authorUrl, p.authorHeadline, p.url, p.text, num(p.likes), num(p.comments), num(p.reposts),
        p.visibleComments.map((c) => `${c.author}: ${c.text}`).join('\n'), SOURCE[p.source], p.why, new Date(p.savedAt).toISOString()
      ])
    }
    downloadCsv('saved-posts.csv', toCsv(rows))
  }

  return (
    <div className="card">
      <div className="card-head"><span className="card-title">Saved posts</span><span className="card-num">{posts.length}</span></div>
      {posts.length === 0 ? (
        <p className="field-hint" style={{ margin: 0 }}>Nothing saved yet. Research your feed or add posts above.</p>
      ) : (
        <>
          <div className="btn-row" style={{ marginTop: 0 }}>
            <input type="text" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search author, topic or words" style={{ flex: 1 }} />
            <select value={sort} onChange={(e) => setSort(e.target.value as 'engaged' | 'newest')}>
              <option value="engaged">Most engaged</option>
              <option value="newest">Newest saved</option>
            </select>
            <button className="btn btn-sm" onClick={exportCsv}>Download CSV</button>
          </div>
          {shown.map((p) => (
            <div key={p.id} style={{ borderTop: '1px solid var(--line-soft)', padding: '10px 0' }}>
              <div>
                <strong>{p.authorName || 'Unknown author'}</strong>
                <span className="field-hint"> · {num(p.likes)} reactions · {num(p.comments)} comments{p.reposts !== null ? ` · ${num(p.reposts)} reposts` : ''} · {SOURCE[p.source]}{p.age ? ` · ${p.age} old when saved` : ''}</span>
              </div>
              {p.authorHeadline && <div className="field-hint" style={{ margin: '2px 0' }}>{p.authorHeadline}</div>}
              <div style={{ whiteSpace: 'pre-wrap', margin: '6px 0' }}>{open === p.id ? p.text : p.text.slice(0, 280) + (p.text.length > 280 ? '…' : '')}</div>
              {p.why && <div className="field-hint" style={{ margin: '2px 0' }}>Why it fit: {p.why}</div>}
              {open === p.id && p.visibleComments.map((c, i) => (
                <div key={i} className="field-hint" style={{ margin: '2px 0 2px 12px' }}><strong>{c.author || 'Someone'}:</strong> {c.text}</div>
              ))}
              <div className="btn-row" style={{ marginTop: 4 }}>
                <button className="btn btn-ghost btn-sm" onClick={() => setOpen(open === p.id ? null : p.id)}>
                  {open === p.id ? 'Less' : `More${p.visibleComments.length ? ` (${p.visibleComments.length} comments)` : ''}`}
                </button>
                {p.url && <button className="btn btn-ghost btn-sm" onClick={() => void bridge.invoke('openExternal', p.url)}>Open post</button>}
                {p.authorUrl && <button className="btn btn-ghost btn-sm" onClick={() => void bridge.invoke('openExternal', p.authorUrl)}>Author's profile</button>}
                <CopyButton text={p.text} small />
                <button className="btn btn-ghost btn-sm" onClick={() => void bridge.invoke('removeSavedPost', p.id).then(onChanged)}>Delete</button>
              </div>
            </div>
          ))}
        </>
      )}
    </div>
  )
}

function CopyButton({ text, small }: { text: string; small?: boolean }): JSX.Element {
  const [done, setDone] = useState(false)
  return (
    <button
      className={`btn ${small ? 'btn-ghost btn-sm' : ''}`}
      onClick={() => void navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500) })}
    >
      {done ? 'Copied' : 'Copy'}
    </button>
  )
}
