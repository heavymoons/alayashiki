'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { client } from '@/lib/client'
import { t } from '@/lib/i18n'
import { loadSession } from '@/lib/session'
import type { Session } from '@/lib/session'

type Row = {
  objectId: string
  kind: string
  title: string
  snippet?: string | null
  tags?: (string | null)[] | null
  updatedAt: string
  status?: string | null
}

export default function Search() {
  const [session, setSession] = useState<Session>({ kind: 'loading' })
  const [anchors, setAnchors] = useState('')
  const [rows, setRows] = useState<Row[]>([])
  const [vocabulary, setVocabulary] = useState<{ namespace: string; tags: { tag: string; count: number }[] }[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    loadSession().then(async (found) => {
      setSession(found)
      if (found.kind === 'signedIn' && found.viewer) {
        // The vocabulary in use, so a search starts from tags that exist rather
        // than from guesses about what someone might have typed.
        const { data } = await client.queries.orient({ limit: 5 })
        setVocabulary(
          (data?.vocabulary ?? []).map((group) => ({
            namespace: String(group?.namespace),
            tags: (group?.tags ?? []).map((tag) => ({
              tag: String(tag?.tag),
              count: Number(tag?.count ?? 0),
            })),
          })),
        )
      }
    })
  }, [])

  const run = async (query: string) => {
    setError(null)
    setBusy(true)
    try {
      const list = query
        .split(/[\s,]+/)
        .map((tag) => tag.trim())
        .filter(Boolean)
      if (list.length === 0) {
        setRows([])
        return
      }
      const { data, errors } = await client.queries.findContext({
        anchors: list,
        // Everything, rather than only the durable kinds: this screen is for
        // finding things, not for deciding what to trust.
        types: ['research', 'plan', 'decision', 'review'],
        limit: 50,
      })
      if (errors?.length) {
        setError(errors[0]?.message ?? 'findContext failed')
        return
      }
      setRows((data?.items ?? []) as Row[])
    } finally {
      setBusy(false)
    }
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
        <h1>{t('nav.search')}</h1>
        <p>{session.kind === 'failed' ? session.message : 'No session in this tab.'}</p>
        <Link href="/">{t('auth.signIn')}</Link>
      </main>
    )
  }

  return (
    <main className="shell wide">
      <header className="bar">
        <h1>{t('nav.search')}</h1>
        <Link href="/">{session.viewer.email || session.viewer.memberId}</Link>
      </header>

      <form
        onSubmit={(e) => {
          e.preventDefault()
          void run(anchors)
        }}
      >
        <label>
          Tags
          <input
            value={anchors}
            placeholder="project:alayashiki type:plan"
            onChange={(e) => setAnchors(e.target.value)}
          />
        </label>
        <button type="submit" disabled={busy}>
          {busy ? 'Searching…' : 'Search'}
        </button>
      </form>

      {vocabulary.length > 0 ? (
        <section>
          <h2>Tags in use</h2>
          <ul className="tags">
            {vocabulary.flatMap((group) =>
              group.tags.slice(0, 8).map((tag) => (
                <li key={tag.tag}>
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      const next = anchors ? `${anchors} ${tag.tag}` : tag.tag
                      setAnchors(next)
                      void run(next)
                    }}
                  >
                    {tag.tag} ({tag.count})
                  </button>
                </li>
              )),
            )}
          </ul>
        </section>
      ) : null}

      {error ? <p className="error">{error}</p> : null}

      <ul className="rows">
        {rows.map((row) => (
          <li key={row.objectId}>
            <span>
              {row.title}
              {row.status === 'superseded' ? ' (superseded)' : ''}
            </span>
            <span className="hint">{row.snippet}</span>
          </li>
        ))}
      </ul>

      <p className="hint">
        Search is by tag. Body text is not indexed, and a query that scanned every object would cost
        the same whether or not it found anything.
      </p>
    </main>
  )
}
