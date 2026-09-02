'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { formatMoment } from '@/lib/dates'
import { useLocale, useT } from '@/lib/locale'
import { useViewer } from '@/lib/viewer'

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
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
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
    if (!viewer) return
    void (async () => {
await load(ROOT)
    })()
  }, [viewer])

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
    <Chrome title={t('nav.files')} wide>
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
            <span className="hint">{formatMoment(entry.updatedAt, locale)}</span>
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
    </Chrome>
  )
}
