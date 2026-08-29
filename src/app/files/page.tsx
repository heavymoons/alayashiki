'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { client } from '@/lib/client'
import { t } from '@/lib/i18n'
import { loadSession } from '@/lib/session'
import type { Session } from '@/lib/session'

type Entry = {
  objectId: string
  kind: string
  title: string
  currentRevisionId: string
  updatedAt: string
}

/** The root has a fixed id; every other node is reached by the id its parent listed. */
const ROOT = 'root'

export default function Files() {
  const [session, setSession] = useState<Session>({ kind: 'loading' })
  // The trail is how a path is shown without one being stored: names are not
  // identity here, so the UI remembers where it walked.
  const [trail, setTrail] = useState<{ objectId: string; title: string }[]>([
    { objectId: ROOT, title: 'root' },
  ])
  const [entries, setEntries] = useState<Entry[]>([])
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const here = trail[trail.length - 1]?.objectId ?? ROOT

  useEffect(() => {
    loadSession().then(async (found) => {
      setSession(found)
      if (found.kind === 'signedIn' && found.viewer) await load(ROOT)
    })
  }, [])

  const load = async (parentObjectId: string) => {
    const { data, errors } = await client.queries.listDirectory({ parentObjectId, limit: 100 })
    if (errors?.length) {
      setError(errors[0]?.message ?? 'listDirectory failed')
      return
    }
    setEntries((data?.items ?? []) as Entry[])
  }

  const open = async (entry: Entry) => {
    if (entry.kind !== 'directory') return
    setTrail([...trail, { objectId: entry.objectId, title: entry.title }])
    setError(null)
    await load(entry.objectId)
  }

  const goTo = async (index: number) => {
    const next = trail.slice(0, index + 1)
    setTrail(next)
    setError(null)
    await load(next[next.length - 1]!.objectId)
  }

  const act = async (run: () => Promise<{ errors?: readonly { message: string }[] }>) => {
    setError(null)
    setBusy(true)
    try {
      const { errors } = await run()
      if (errors?.length) {
        setError(errors[0]?.message ?? 'the operation failed')
        return
      }
      await load(here)
    } finally {
      setBusy(false)
    }
  }

  const create = async (kind: 'directory' | 'file') => {
    if (!name.trim()) return
    await act(() => client.mutations.createNode({ kind, parentObjectId: here, title: name }))
    setName('')
  }

  const download = async (entry: Entry) => {
    setError(null)
    const { data, errors } = await client.queries.getDownloadUrl({ objectId: entry.objectId })
    if (errors?.length || !data) {
      setError(errors?.[0]?.message ?? 'this file has no uploaded body yet')
      return
    }
    // A short-lived link the browser follows itself: no endpoint of ours serves
    // bytes, and no cookie authorises one.
    window.open(data.url, '_blank', 'noreferrer')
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
        <h1>{t('nav.files')}</h1>
        <p>{session.kind === 'failed' ? session.message : 'No session in this tab.'}</p>
        <Link href="/">{t('auth.signIn')}</Link>
      </main>
    )
  }

  return (
    <main className="shell wide">
      <header className="bar">
        <h1>{t('nav.files')}</h1>
        <Link href="/">{session.viewer.email || session.viewer.memberId}</Link>
      </header>

      <nav className="row">
        {trail.map((step, index) => (
          <button key={step.objectId} type="button" className="link" onClick={() => goTo(index)}>
            {step.title}
            {index < trail.length - 1 ? ' /' : ''}
          </button>
        ))}
      </nav>

      <form
        onSubmit={(e) => {
          e.preventDefault()
          void create('directory')
        }}
      >
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="row">
          <button type="button" disabled={busy} onClick={() => create('directory')}>
            New directory
          </button>
          <button type="button" disabled={busy} onClick={() => create('file')}>
            New file
          </button>
        </div>
      </form>

      {error ? <p className="error">{error}</p> : null}

      <ul className="rows">
        {entries.length === 0 ? <p className="hint">This directory is empty.</p> : null}
        {entries.map((entry) => (
          <li key={entry.objectId}>
            {entry.kind === 'directory' ? (
              <button type="button" className="link" onClick={() => open(entry)}>
                {entry.title}/
              </button>
            ) : (
              <span>{entry.title}</span>
            )}
            <span className="hint">{new Date(entry.updatedAt).toLocaleDateString()}</span>
            {entry.kind === 'file' ? (
              <button type="button" onClick={() => download(entry)}>
                Download
              </button>
            ) : null}
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                act(() =>
                  client.mutations.deleteNode({
                    objectId: entry.objectId,
                    expectedRevisionId: entry.currentRevisionId,
                  }),
                )
              }
            >
              {t('common.delete')}
            </button>
          </li>
        ))}
      </ul>

      <p className="hint">
        A directory has to be empty before it can be deleted, and deleting anything leaves its
        revisions readable.
      </p>
    </main>
  )
}
