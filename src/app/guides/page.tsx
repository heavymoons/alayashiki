'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { client } from '@/lib/client'
import { t } from '@/lib/i18n'
import { Markdown } from '@/lib/markdown'
import { loadSession } from '@/lib/session'
import type { Session } from '@/lib/session'

type Scope = 'workspace' | 'personal'

/**
 * The two guides.
 *
 * They are what a session is told about this workspace before anyone asks —
 * the server reads them at connection and puts them in front of every agent —
 * so this page is where conventions are actually set, not a settings screen.
 */
export default function Guides() {
  const [session, setSession] = useState<Session>({ kind: 'loading' })
  const [scope, setScope] = useState<Scope>('workspace')
  const [content, setContent] = useState('')
  const [saved, setSaved] = useState<Record<Scope, string>>({ workspace: '', personal: '' })
  const [truncated, setTruncated] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    loadSession().then(async (found) => {
      setSession(found)
      if (found.kind === 'signedIn' && found.viewer) await load()
    })
  }, [])

  const load = async () => {
    const { data, errors } = await client.queries.orient({ limit: 1 })
    if (errors?.length) {
      setError(errors[0]?.message ?? 'orient failed')
      return
    }
    const next = {
      workspace: data?.workspaceGuide?.content ?? '',
      personal: data?.personalGuide?.content ?? '',
    }
    setSaved(next)
    setContent(next[scope])
    setTruncated(Boolean(data?.workspaceGuide?.truncated || data?.personalGuide?.truncated))
  }

  const show = (next: Scope) => {
    setScope(next)
    setContent(saved[next])
    setError(null)
  }

  const save = async (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const { errors } = await client.mutations.saveGuide({ scope, content })
      if (errors?.length) {
        setError(errors[0]?.message ?? 'saveGuide failed')
        return
      }
      await load()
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
        <h1>Guides</h1>
        <p>{session.kind === 'failed' ? session.message : t('auth.noSession')}</p>
        <Link href="/">{t('auth.signIn')}</Link>
      </main>
    )
  }

  return (
    <main className="shell wide">
      <header className="bar">
        <h1>Guides</h1>
        <Link href="/">{session.viewer.email || session.viewer.memberId}</Link>
      </header>

      <p className="lede">
        Every session that connects is given these before it does anything. Describe conventions —
        where things live, how titles are formed, what a research note contains — not content.
      </p>

      <nav className="row">
        {(['workspace', 'personal'] as Scope[]).map((which) => (
          <button
            key={which}
            type="button"
            className={which === scope ? undefined : 'link'}
            onClick={() => show(which)}
          >
            {which === 'workspace' ? 'Workspace' : 'Mine'}
          </button>
        ))}
      </nav>

      <p className="hint">
        {scope === 'workspace'
          ? 'Conventions everyone relies on. Anyone can edit it, and the revision history says who did.'
          : 'How you work — your projects, your habits. “Personal” is scope and authorship, not privacy: everyone can read it.'}
      </p>

      <form onSubmit={save}>
        <label>
          Content
          <textarea rows={14} value={content} onChange={(e) => setContent(e.target.value)} />
        </label>
        <button type="submit" disabled={busy}>
          {busy ? '…' : t('common.save')}
        </button>
      </form>

      {truncated ? (
        <p className="hint">
          A guide is capped at what a session can afford to carry, and one of these is longer than
          that. Everything past the cap is stored but not delivered — shorten it, or move the detail
          into a note the guide points at.
        </p>
      ) : null}

      {error ? <p className="error">{error}</p> : null}

      <section className="detail">
        <h2>Preview</h2>
        <Markdown text={content} />
      </section>
    </main>
  )
}
