'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { client } from '@/lib/client'
import { loadSession } from '@/lib/session'
import type { Session } from '@/lib/session'

type Summary = {
  objectId: string
  title: string
  snippet?: string | null
  tags?: (string | null)[] | null
  currentRevisionId: string
  updatedAt: string
}

type Editing = { objectId: string; revisionId: string; title: string; content: string } | null

/**
 * Tags are edited as text, one per space or comma. The server normalises what
 * arrives — case, width, spacing — so what is typed here need not be exact.
 */
const parseTags = (value: string): string[] =>
  value
    .split(/[\s,、]+/)
    .map((tag) => tag.trim())
    .filter(Boolean)

/** Machine-maintained namespaces are shown but not edited: the transaction owns them. */
const MACHINE_TAG = /^(userId|objectId|agent):/

export default function Notes() {
  const [session, setSession] = useState<Session>({ kind: 'loading' })
  const [notes, setNotes] = useState<Summary[]>([])
  const [editing, setEditing] = useState<Editing>(null)
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [tags, setTags] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    loadSession().then(async (found) => {
      setSession(found)
      if (found.kind === 'signedIn' && found.viewer) await load()
    })
  }, [])

  const load = async () => {
    const { data, errors } = await client.queries.listObjectsByKind({ kind: 'note', limit: 50 })
    // AppSync reports failures in `errors` rather than throwing.
    if (errors?.length) {
      setError(errors[0]?.message ?? 'listObjectsByKind failed')
      return
    }
    setNotes((data?.items ?? []) as Summary[])
  }

  const reset = () => {
    setEditing(null)
    setTitle('')
    setContent('')
    setTags('')
  }

  const save = async (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const result = editing
        ? await client.mutations.updateObject({
            objectId: editing.objectId,
            // The revision this edit started from. A mismatch comes back as a
            // conflict instead of quietly overwriting somebody else's change.
            expectedRevisionId: editing.revisionId,
            title,
            content,
            tags: parseTags(tags),
          })
        : await client.mutations.createObject({
            kind: 'note',
            title,
            content,
            tags: parseTags(tags),
          })
      if (result.errors?.length) {
        setError(result.errors[0]?.message ?? 'save failed')
        return
      }
      reset()
      await load()
    } finally {
      setBusy(false)
    }
  }

  const open = async (note: Summary) => {
    setError(null)
    const { data, errors } = await client.queries.readObject({ objectId: note.objectId })
    if (errors?.length || !data) {
      setError(errors?.[0]?.message ?? 'readObject failed')
      return
    }
    setEditing({
      objectId: data.objectId,
      revisionId: data.currentRevisionId,
      title: data.title,
      content: data.content,
    })
    setTitle(data.title)
    setContent(data.content)
    setTags(
      (data.tags ?? [])
        .filter((tag): tag is string => Boolean(tag) && !MACHINE_TAG.test(tag as string))
        .join(' '),
    )
  }

  const remove = async (note: Summary) => {
    setError(null)
    const { errors } = await client.mutations.deleteObject({
      objectId: note.objectId,
      expectedRevisionId: note.currentRevisionId,
    })
    if (errors?.length) {
      setError(errors[0]?.message ?? 'delete failed')
      return
    }
    if (editing?.objectId === note.objectId) reset()
    await load()
  }

  if (session.kind === 'loading') {
    return (
      <main className="shell">
        <p>Loading…</p>
      </main>
    )
  }

  if (session.kind === 'anonymous') {
    return (
      <main className="shell">
        <h1>Notes</h1>
        <p>
          No session in this tab. A session lasts until the tab is closed — it is not carried into a
          new tab, and nothing is left behind on this machine afterwards.
        </p>
        <Link href="/">Sign in</Link>
      </main>
    )
  }

  if (session.kind === 'failed') {
    return (
      <main className="shell">
        <h1>Notes</h1>
        <p>You are signed in, but the membership lookup failed.</p>
        <p className="error">{session.message}</p>
        <Link href="/">Back</Link>
      </main>
    )
  }

  if (!session.viewer) {
    return (
      <main className="shell">
        <h1>Notes</h1>
        <p>This account holds no active membership in this workspace, so it reaches nothing.</p>
        <Link href="/">Back</Link>
      </main>
    )
  }

  const viewer = session.viewer

  return (
    <main className="shell wide">
      <header className="bar">
        <h1>Notes</h1>
        <Link href="/">{viewer.email || viewer.memberId}</Link>
      </header>

      <form onSubmit={save}>
        <label>
          Title
          <input value={title} required onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label>
          Body
          <textarea rows={6} value={content} onChange={(e) => setContent(e.target.value)} />
        </label>
        <label>
          Tags
          <input
            value={tags}
            placeholder="project:alayashiki type:research"
            onChange={(e) => setTags(e.target.value)}
          />
        </label>
        <div className="row">
          <button type="submit" disabled={busy}>
            {busy ? 'Saving…' : editing ? 'Save revision' : 'Create note'}
          </button>
          {editing ? (
            <button type="button" onClick={reset}>
              Cancel
            </button>
          ) : null}
        </div>
      </form>

      {error ? <p className="error">{error}</p> : null}

      <ul className="notes">
        {notes.length === 0 ? <p className="hint">No notes yet.</p> : null}
        {notes.map((note) => (
          <li key={note.objectId}>
            <button type="button" className="link" onClick={() => open(note)}>
              {note.title}
            </button>
            <p className="hint">{note.snippet}</p>
            {note.tags && note.tags.length > 0 ? (
              <ul className="tags">
                {note.tags.filter(Boolean).map((tag) => (
                  <li key={tag} className={MACHINE_TAG.test(tag as string) ? 'machine' : undefined}>
                    {tag}
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="row">
              <time>{new Date(note.updatedAt).toLocaleString()}</time>
              <button type="button" onClick={() => remove(note)}>
                Delete
              </button>
            </div>
          </li>
        ))}
      </ul>
    </main>
  )
}
