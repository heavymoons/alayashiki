'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { client } from '@/lib/client'
import { t } from '@/lib/i18n'
import { loadSession } from '@/lib/session'
import type { Session } from '@/lib/session'

type Task = {
  objectId: string
  title: string
  status: string
  dueAt?: string | null
  currentRevisionId: string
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
  const [session, setSession] = useState<Session>({ kind: 'loading' })
  const [status, setStatus] = useState<(typeof STATUSES)[number]>('inbox')
  const [tasks, setTasks] = useState<Task[]>([])
  const [title, setTitle] = useState('')
  const [dueAt, setDueAt] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    loadSession().then(async (found) => {
      setSession(found)
      if (found.kind === 'signedIn' && found.viewer) await load(status)
    })
    // The status filter drives its own reload below.
  }, [])

  const load = async (which: (typeof STATUSES)[number]) => {
    const { data, errors } = await client.queries.listTasks({ status: which, limit: 50 })
    if (errors?.length) {
      setError(errors[0]?.message ?? 'listTasks failed')
      return
    }
    setTasks((data?.items ?? []) as Task[])
  }

  const show = async (which: (typeof STATUSES)[number]) => {
    setStatus(which)
    setError(null)
    await load(which)
  }

  const create = async (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const { errors } = await client.mutations.createObject({
        kind: 'task',
        title,
        // Capture first, decide later: everything lands in the inbox.
        status: 'inbox',
        // An empty due date is left unset; the server sorts those under a
        // sentinel so they stay in the index rather than vanishing from it.
        dueAt: dueAt ? new Date(dueAt).toISOString() : undefined,
      })
      if (errors?.length) {
        setError(errors[0]?.message ?? 'createObject failed')
        return
      }
      setTitle('')
      setDueAt('')
      await show('inbox')
    } finally {
      setBusy(false)
    }
  }

  const moveTo = async (task: Task, next: string) => {
    setError(null)
    const { errors } = await client.mutations.updateObject({
      objectId: task.objectId,
      expectedRevisionId: task.currentRevisionId,
      status: next,
      dueAt: task.dueAt ?? undefined,
    })
    if (errors?.length) {
      setError(errors[0]?.message ?? 'updateObject failed')
      return
    }
    await load(status)
  }

  if (session.kind === 'loading') {
    return (
      <main className="shell">
        <p>{t('common.loading')}</p>
      </main>
    )
  }

  if (session.kind !== 'signedIn' || !session.viewer) {
    return (
      <main className="shell">
        <h1>{t('nav.tasks')}</h1>
        <p>{session.kind === 'failed' ? session.message : 'No session in this tab.'}</p>
        <Link href="/">{t('auth.signIn')}</Link>
      </main>
    )
  }

  return (
    <main className="shell wide">
      <header className="bar">
        <h1>{t('nav.tasks')}</h1>
        <Link href="/">{session.viewer.email || session.viewer.memberId}</Link>
      </header>

      <form onSubmit={create}>
        <label>
          What needs doing
          <input value={title} required onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label>
          Due (optional)
          <input type="date" value={dueAt} onChange={(e) => setDueAt(e.target.value)} />
        </label>
        <button type="submit" disabled={busy}>
          {busy ? 'Adding…' : 'Add task'}
        </button>
      </form>

      <nav className="row">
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

      {error ? <p className="error">{error}</p> : null}

      <ul className="rows">
        {tasks.length === 0 ? <p className="hint">Nothing here.</p> : null}
        {tasks.map((task) => (
          <li key={task.objectId}>
            <span>{task.title}</span>
            <span className="hint">
              {task.dueAt ? new Date(task.dueAt).toLocaleDateString() : 'no date'}
            </span>
            {STATUSES.filter((which) => which !== task.status).map((which) => (
              <button key={which} type="button" className="link" onClick={() => moveTo(task, which)}>
                → {which}
              </button>
            ))}
          </li>
        ))}
      </ul>
    </main>
  )
}
