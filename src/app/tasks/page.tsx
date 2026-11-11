'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'

import { Chrome } from '@/lib/chrome'
import { LegacyNotice } from '@/lib/legacy-notice'
import { client } from '@/lib/client'
import { formatDay } from '@/lib/dates'
import { canLoadMore, empty, isCurrent, settle, type Answer, type Shown } from '@/lib/listing'
import { useLocale, useT } from '@/lib/locale'
import { contentKeepsCriteria, criteriaIn, dueAtFromInput, dueAtInputValue } from '@/lib/tasks'
// The same token check the file screen uses, and deliberately the same one: two
// copies of "is this answer still the one being waited for" is two rules.
import { applies } from '@/lib/uploads'
import { useViewer } from '@/lib/viewer'

type Task = {
  objectId: string
  title: string
  status: string
  dueAt?: string | null
  currentRevisionId: string
}

/** A task open in the detail, and the revision the edit started from. */
type Editing = {
  objectId: string
  revisionId: string
  body: string
  hasCriteria: boolean
  hadDueAt: boolean
  /**
   * The state the task was in when it was opened, which is not the state the
   * select is showing.
   *
   * The two part company the moment somebody picks a different one, and it is
   * the stored state that decides whether this task may move at all — reading
   * the select instead would freeze the form as soon as anyone chose `done`,
   * with no way back.
   */
  status: string
}

/**
 * GTD's states, in the order a person moves through them.
 *
 * `byStatusDue` partitions on these, so each tab is one query over one
 * partition — the screen and the index are the same shape.
 */
const STATUSES = ['inbox', 'next', 'waiting', 'scheduled', 'someday', 'done'] as const

const EXPLANATION: Record<(typeof STATUSES)[number], string> = {
  inbox: 'Captured, not yet decided about. Clarify these, do not work from them.',
  next: 'Actionable now.',
  waiting: 'Waiting on someone. Who, is in the tags.',
  scheduled: 'Not until its date.',
  someday: 'Not now, and not forgotten.',
  done: 'Over.',
}

export default function Tasks() {
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
  const [status, setStatus] = useState<(typeof STATUSES)[number]>('inbox')
  const [shown, setShown] = useState<Shown<Task>>(() => empty())
  // The form for capturing and the form for editing keep their own fields.
  // Shared, tapping a row to check something threw away a half-typed capture.
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [dueAt, setDueAt] = useState('')
  const [editing, setEditing] = useState<Editing | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editContent, setEditContent] = useState('')
  const [editDueAt, setEditDueAt] = useState('')
  const [editStatus, setEditStatus] = useState<(typeof STATUSES)[number]>('inbox')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  /** A reload is in flight, whichever path began it: the viewer effect, a tab, a save or a retry. */
  const [reloading, setReloading] = useState(false)
  const [fetchingMore, setFetchingMore] = useState(false)

  /*
   * Which listing and which task the screen is waiting for.
   *
   * Refs rather than state, for the reason the file screen gives: a fetch
   * started before the current render closed over the old value, which is the
   * value it would be comparing against. Tapping through the tabs and tapping
   * one row after another are both ordinary here, and the answers come back in
   * whatever order the network gives them.
   */
  const listed = useRef(0)
  const opened = useRef<string | null>(null)
  /** The cursor being fetched from, so a second click cannot ask for it again. */
  const paging = useRef<string | null>(null)

  useEffect(() => {
    if (!viewer) return
    void (async () => {
      await load(status)
    })()
    // The status filter drives its own reload below.
  }, [viewer])

  /**
   * `listed` is the listing's generation: moved on by every reload, and an
   * answer carrying an older one is dropped by `settle`.
   */
  const apply = (answer: Answer<Task>, startedUnder: number) => {
    const current = listed.current
    setShown((shown) => settle(shown, answer, startedUnder, current))
  }

  /**
   * The first page of one tab, replacing the list and its cursor — the cursor
   * belongs to the tab it was read from. If it fails, the tasks on screen are
   * kept but marked stale, so More stops offering pages that would be dropped and
   * the screen offers to load them again.
   */
  const load = async (which: (typeof STATUSES)[number]) => {
    const started = (listed.current += 1)
    setReloading(true)
    try {
      const { data, errors } = await client.queries.listTasks({ status: which, limit: 50 })
      if (errors?.length) {
        console.error('reloading the tasks failed', which, errors)
        if (isCurrent(started, listed.current)) setError(errors[0]?.message ?? 'listTasks failed')
        apply({ kind: 'reload-failed' }, started)
        return
      }
      apply(
        { kind: 'reset', page: { items: (data?.items ?? []) as Task[], cursor: data?.cursor } },
        started,
      )
    } catch (cause) {
      console.error('reloading the tasks threw', which, cause)
      if (isCurrent(started, listed.current)) setError(cause instanceof Error ? cause.message : 'reloading the tasks failed')
      apply({ kind: 'reload-failed' }, started)
    } finally {
      // Only the latest reload says none is in flight.
      if (listed.current === started) setReloading(false)
    }
  }

  const show = async (which: (typeof STATUSES)[number]) => {
    setStatus(which)
    setError(null)
    await load(which)
  }

  /** Loads the tab again after a reload failed, from the button beside the notice. */
  const retry = () => {
    setError(null)
    void load(status)
  }

  /** The next page of this tab, added beneath what is already shown. */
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
      const { data, errors } = await client.queries.listTasks({ status, limit: 50, cursor })
      if (errors?.length) {
        console.error('loading more tasks failed', status, errors)
        if (isCurrent(started, listed.current)) setError(errors[0]?.message ?? 'listTasks failed')
        return
      }
      apply(
        { kind: 'append', page: { items: (data?.items ?? []) as Task[], cursor: data?.cursor } },
        started,
      )
    } catch (cause) {
      console.error('loading more tasks threw', status, cause)
      if (isCurrent(started, listed.current)) setError(cause instanceof Error ? cause.message : 'loading more tasks failed')
    } finally {
      paging.current = null
      setFetchingMore(false)
    }
  }

  const tasks = shown.list.items

  const closeDetail = () => {
    opened.current = null
    setEditing(null)
    setEditTitle('')
    setEditContent('')
    setEditDueAt('')
  }

  /**
   * The whole of a task, fetched when a row is tapped.
   *
   * The listing carries a title, a date and a status; the body is only in the
   * object itself, and the body is what there was previously no way to write.
   */
  const open = async (task: Task) => {
    setError(null)
    opened.current = task.objectId
    const { data, errors } = await client.queries.readObject({ objectId: task.objectId })
    if (!applies(task.objectId, opened.current)) return
    if (errors?.length || !data) {
      setError(errors?.[0]?.message ?? 'readObject failed')
      return
    }
    const found = criteriaIn(data.content)
    setEditing({
      objectId: data.objectId,
      revisionId: data.currentRevisionId,
      body: data.content,
      hasCriteria: found.ok && found.criteria !== null,
      hadDueAt: Boolean(data.dueAt),
      status: String(data.status ?? task.status),
    })
    setEditTitle(data.title)
    setEditContent(data.content)
    setEditDueAt(dueAtInputValue(data.dueAt))
    setEditStatus((data.status ?? task.status) as (typeof STATUSES)[number])
  }

  const create = async (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const { errors } = await client.mutations.createObject({
        kind: 'task',
        title,
        content,
        // Capture first, decide later: everything lands in the inbox.
        status: 'inbox',
        // An empty due date is left unset; the server sorts those under a
        // sentinel so they stay in the index rather than vanishing from it.
        dueAt: dueAtFromInput(dueAt),
      })
      if (errors?.length) {
        setError(errors[0]?.message ?? 'createObject failed')
        return
      }
      setTitle('')
      setContent('')
      setDueAt('')
      await show('inbox')
    } finally {
      setBusy(false)
    }
  }

  /**
   * Title, body, date and state in one write.
   *
   * One compare-and-swap rather than one per field: they are read together and
   * changed together, and a screen that saved them separately would leave a
   * half-applied task behind whenever the second call lost the swap.
   */
  const save = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!editing) return
    setError(null)

    // Said here so the reader is told before a round trip. The resolver checks
    // the same rule, and that is the one that holds.
    const kept = contentKeepsCriteria(editing.body, editContent)
    if (!kept.ok) {
      setError(kept.reason)
      return
    }

    setBusy(true)
    try {
      const { errors } = await client.mutations.updateObject({
        objectId: editing.objectId,
        expectedRevisionId: editing.revisionId,
        title: editTitle,
        content: editContent,
        status: editStatus,
        dueAt: dueAtFromInput(editDueAt),
      })
      if (errors?.length) {
        setError(errors[0]?.message ?? 'updateObject failed')
        return
      }
      closeDetail()
      // Reload the tab that is showing, which a status change may have just
      // taken the task out of. A reload, so it moves the generation on: a page
      // of the list it replaces arriving after it is dropped.
      await load(status)
    } finally {
      setBusy(false)
    }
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
    <Chrome title={t('nav.tasks')} wide>
      <LegacyNotice />
      {editing ? (
        <form onSubmit={save} className="detail">
          <h2>Task</h2>
          <label>
            What needs doing
            <input value={editTitle} required onChange={(e) => setEditTitle(e.target.value)} />
          </label>
          <label>
            Body
            <textarea
              rows={8}
              value={editContent}
              onChange={(e) => setEditContent(e.target.value)}
            />
          </label>
          {editing.hasCriteria ? (
            <p className="hint">
              The marked block at the top is what would finish this task. Leave it as it is —
              clarify_task is what changes it.
            </p>
          ) : null}
          <label>
            Due
            <input type="date" value={editDueAt} onChange={(e) => setEditDueAt(e.target.value)} />
          </label>
          {editing.hadDueAt ? (
            <p className="hint">
              Emptying this leaves the date as it was. Nothing can remove one yet.
            </p>
          ) : null}
          <label>
            State
            <select
              value={editStatus}
              disabled={editing.status === 'done'}
              onChange={(e) => setEditStatus(e.target.value as (typeof STATUSES)[number])}
            >
              {STATUSES.map((which) => (
                <option key={which} value={which}>
                  {which}
                </option>
              ))}
            </select>
          </label>
          {/*
            The resolver refuses to move a task out of `done` — see
            `taskStatusEditable` — and this says so before somebody finds out by
            being refused. Auxiliary, as with the criteria markers: the rule
            that holds is the server's, because every other client reaches this
            mutation without passing through the screen.
          */}
          <p className="hint">
            {editing.status === 'done'
              ? 'A finished task cannot be moved: what came of it is already recorded.'
              : EXPLANATION[editStatus]}
          </p>
          {error ? <p className="error">{error}</p> : null}
          <div className="row">
            <button type="submit" disabled={busy}>
              {busy ? 'Saving…' : t('common.save')}
            </button>
            <button type="button" onClick={closeDetail}>
              {t('common.cancel')}
            </button>
          </div>
        </form>
      ) : (
        <form onSubmit={create}>
          <label>
            What needs doing
            <input value={title} required onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label>
            Body (optional)
            <textarea rows={3} value={content} onChange={(e) => setContent(e.target.value)} />
          </label>
          <label>
            Due (optional)
            <input type="date" value={dueAt} onChange={(e) => setDueAt(e.target.value)} />
          </label>
          <button type="submit" disabled={busy}>
            {busy ? 'Adding…' : 'Add task'}
          </button>
        </form>
      )}

      <nav className="row wrap">
        {STATUSES.map((which) => (
          <button
            key={which}
            type="button"
            className={which === status ? undefined : 'link'}
            onClick={() => show(which)}
          >
            {which}
          </button>
        ))}
      </nav>

      <p className="hint">{EXPLANATION[status]}</p>

      {error && !editing ? <p className="error">{error}</p> : null}

      {/* A title, a date and the state it is in. Where a task goes next is
          decided in the detail, because six states are six buttons on every
          row, and six buttons do not fit a phone. */}
      <ul className="rows stack">
        {/* Empty and ended, not merely empty: deleted tasks are dropped after a
            page is read, so a page can hold no rows and still have more after it. */}
        {tasks.length === 0 && shown.list.cursor === null ? (
          <p className="hint">Nothing here.</p>
        ) : null}
        {tasks.map((task) => (
          <li key={task.objectId}>
            <button type="button" className="link" onClick={() => open(task)}>
              {task.title}
            </button>
            <span className="hint">{task.dueAt ? formatDay(task.dueAt, locale) : 'no date'}</span>
            <span className="hint">{task.status}</span>
          </li>
        ))}
      </ul>
      {shown.list.cursor && !shown.stale ? (
        <button
          type="button"
          disabled={!canLoadMore(shown, { busy, reloading }) || fetchingMore}
          onClick={() => void loadMore()}
        >
          More tasks
        </button>
      ) : null}
      {shown.stale ? (
        <p className="hint">
          These tasks are as they were before loading them again failed, and more of them cannot be
          shown until they load.{' '}
          <button type="button" disabled={busy || reloading} onClick={retry}>
            Load again
          </button>
        </p>
      ) : null}
    </Chrome>
  )
}
