'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'

import { Chrome } from '@/lib/chrome'
import { LegacyNotice } from '@/lib/legacy-notice'
import { Markdown } from '@/lib/markdown'
import { client } from '@/lib/client'
import { formatMoment } from '@/lib/dates'
import { canLoadMore, empty, isCurrent, settle, type Answer, type Shown } from '@/lib/listing'
import { useLocale, useT } from '@/lib/locale'
import { useViewer } from '@/lib/viewer'

type Summary = {
  objectId: string
  title: string
  snippet?: string | null
  tags?: (string | null)[] | null
  currentRevisionId: string
  updatedAt: string
}

type Editing = { objectId: string; revisionId: string; title: string; content: string } | null

type Revision = {
  revisionId: string
  createdAt: string
  createdByActorId: string
  createdByAgent?: string | null
  contentBytes?: number | null
}

/**
 * An older revision, read on request and shown beside the history.
 *
 * Read rather than carried in the listing: the history is twenty rows, and
 * twenty bodies fetched so that one of them might be looked at is the reason
 * the listing has no bodies in it. `redactedAt` is set when a purge destroyed
 * this revision's content, and then there is nothing to show — which is not
 * the same as a revision that was empty.
 */
type Viewing = { revisionId: string; content: string; redactedAt?: string | null } | null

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
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
  const [shown, setShown] = useState<Shown<Summary>>(() => empty())
  const [editing, setEditing] = useState<Editing>(null)
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [tags, setTags] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [history, setHistory] = useState<Revision[]>([])
  const [viewing, setViewing] = useState<Viewing>(null)
  const [preview, setPreview] = useState('')
  /** A reload is in flight, whichever path began it: the viewer effect, a save, a delete or a retry. */
  const [reloading, setReloading] = useState(false)
  const [fetchingMore, setFetchingMore] = useState(false)
  /** Moved on by every reload; an answer carrying an older generation is dropped. */
  const generation = useRef(0)
  /** The cursor being fetched from, so a second click cannot ask for it again. */
  const paging = useRef<string | null>(null)

  useEffect(() => {
    if (!viewer) return
    void (async () => {
await load()
    })()
  }, [viewer])

  const apply = (answer: Answer<Summary>, startedUnder: number) => {
    const current = generation.current
    setShown((shown) => settle(shown, answer, startedUnder, current))
  }

  /**
   * The first page again, replacing the list and its cursor. If it fails, the
   * notes on screen are kept but marked stale, so More stops offering pages that
   * would be dropped and the screen offers to load them again.
   */
  const load = async () => {
    const started = (generation.current += 1)
    setReloading(true)
    try {
      const { data, errors } = await client.queries.listObjectsByKind({ kind: 'note', limit: 50 })
      // AppSync reports failures in `errors` rather than throwing.
      if (errors?.length) {
        console.error('reloading the notes failed', errors)
        if (isCurrent(started, generation.current)) setError(errors[0]?.message ?? 'listObjectsByKind failed')
        apply({ kind: 'reload-failed' }, started)
        return
      }
      apply(
        { kind: 'reset', page: { items: (data?.items ?? []) as Summary[], cursor: data?.cursor } },
        started,
      )
    } catch (cause) {
      console.error('reloading the notes threw', cause)
      if (isCurrent(started, generation.current)) setError(cause instanceof Error ? cause.message : 'reloading the notes failed')
      apply({ kind: 'reload-failed' }, started)
    } finally {
      // Only the latest reload says none is in flight.
      if (generation.current === started) setReloading(false)
    }
  }

  /** Loads the notes again after a reload failed, from the button beside the notice. */
  const retry = () => {
    setError(null)
    void load()
  }

  /** The next page of notes, added beneath what is already shown. */
  const loadMore = async () => {
    const cursor = shown.list.cursor
    // The same page twice adds the same rows twice, and a click landing before
    // the button re-renders as disabled is the ordinary way that happens.
    if (!cursor || !canLoadMore(shown, { busy, reloading }) || paging.current === cursor) return
    // The generation of the list this cursor was read from, not the counter.
    const started = shown.generation
    paging.current = cursor
    setFetchingMore(true)
    try {
      const { data, errors } = await client.queries.listObjectsByKind({
        kind: 'note',
        limit: 50,
        cursor,
      })
      if (errors?.length) {
        console.error('loading more notes failed', errors)
        if (isCurrent(started, generation.current)) setError(errors[0]?.message ?? 'listObjectsByKind failed')
        return
      }
      apply(
        { kind: 'append', page: { items: (data?.items ?? []) as Summary[], cursor: data?.cursor } },
        started,
      )
    } catch (cause) {
      console.error('loading more notes threw', cause)
      if (isCurrent(started, generation.current)) setError(cause instanceof Error ? cause.message : 'loading more notes failed')
    } finally {
      paging.current = null
      setFetchingMore(false)
    }
  }

  const notes = shown.list.items

  const reset = () => {
    setEditing(null)
    setTitle('')
    setContent('')
    setTags('')
    setHistory([])
    setViewing(null)
    setPreview('')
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
    setPreview(data.content)
    // History is shown beside the editor rather than on a page of its own: the
    // point of an unerasable trail is that it is in front of whoever is editing.
    const revisions = await client.queries.listRevisions({ objectId: data.objectId, limit: 20 })
    setHistory((revisions.data?.items ?? []) as Revision[])
    // Another note's version, left on screen, would read as this one's.
    setViewing(null)
    setTitle(data.title)
    setContent(data.content)
    setTags(
      (data.tags ?? [])
        .filter((tag): tag is string => Boolean(tag) && !MACHINE_TAG.test(tag as string))
        .join(' '),
    )
  }

  /**
   * The body one revision wrote, shown without touching the editor.
   *
   * Nothing here restores it: the form keeps editing from the revision it
   * opened on, so reading an old version cannot turn into saving one by
   * accident. Restoring is a separate thing, and a separate decision.
   */
  const openRevision = async (revisionId: string) => {
    if (!editing) return
    setError(null)
    const { data, errors } = await client.queries.readObject({
      objectId: editing.objectId,
      revisionId,
    })
    // AppSync reports failures in `errors` rather than throwing.
    if (errors?.length || !data) {
      console.error('reading a revision failed', errors)
      setError(errors?.[0]?.message ?? 'readObject failed')
      return
    }
    setViewing({ revisionId, content: data.content, redactedAt: data.redactedAt })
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

  if (!viewer) {
    return (
      <main className="shell">
        <p>
          Your account exists but has not been admitted to this workspace yet. An administrator
          approves it from the members screen; nothing here answers until then.
        </p>
        <Link href="/">Back</Link>
      </main>
    )
  }


  return (
    <Chrome title={t('nav.notes')} wide>
      <LegacyNotice />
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
              {t('common.cancel')}
            </button>
          ) : null}
        </div>
      </form>

      {error ? <p className="error">{error}</p> : null}

      {editing ? (
        <section className="detail">
          <h2>Preview</h2>
          {/* Rendered as React elements, never as HTML: a note is text, and a
              workspace without access control cannot afford embedded markup. */}
          <Markdown text={content || preview} />
          <h2>History</h2>
          <ul className="rows">
            {history.map((entry) => (
              <li key={entry.revisionId}>
                <button
                  type="button"
                  className="link"
                  onClick={() => void openRevision(entry.revisionId)}
                >
                  {formatMoment(entry.createdAt, locale)}
                </button>
                <span>{entry.createdByAgent || 'web'}</span>
                <span className="hint">{entry.contentBytes ?? 0} bytes</span>
              </li>
            ))}
          </ul>
          <p className="hint">
            Every save is a revision, and none of them can be edited or removed. Open one to read
            what it said.
          </p>
          {viewing ? (
            <section>
              <h3>This version</h3>
              {viewing.redactedAt ? (
                <p className="hint">
                  The content of this revision was destroyed by a purge on{' '}
                  {formatMoment(viewing.redactedAt, locale)}. The revision stays; its bytes do not.
                </p>
              ) : (
                <Markdown text={viewing.content} />
              )}
              <button type="button" onClick={() => setViewing(null)}>
                Close
              </button>
            </section>
          ) : null}
        </section>
      ) : null}

      <ul className="notes">
        {/* Empty and ended, not merely empty: a page can hold no rows and still
            have more after it. */}
        {notes.length === 0 && shown.list.cursor === null ? (
          <p className="hint">No notes yet.</p>
        ) : null}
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
              <time>{formatMoment(note.updatedAt, locale)}</time>
              <button type="button" onClick={() => remove(note)}>
                {t('common.delete')}
              </button>
            </div>
          </li>
        ))}
      </ul>
      {shown.list.cursor && !shown.stale ? (
        <button
          type="button"
          disabled={!canLoadMore(shown, { busy, reloading }) || fetchingMore}
          onClick={() => void loadMore()}
        >
          More notes
        </button>
      ) : null}
      {shown.stale ? (
        <p className="hint">
          These notes are as they were before loading them again failed, and more of them cannot be
          shown until they load.{' '}
          <button type="button" disabled={busy || reloading} onClick={retry}>
            Load again
          </button>
        </p>
      ) : null}
    </Chrome>
  )
}
