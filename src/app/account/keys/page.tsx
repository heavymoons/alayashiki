'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { client } from '@/lib/client'
import { t } from '@/lib/i18n'
import { loadSession } from '@/lib/session'
import type { Session } from '@/lib/session'

type Key = {
  keyId: string
  agentLabel?: string | null
  createdAt: string
  expiresAt?: string | null
  revokedAt?: string | null
  lastUsedAt?: string | null
}

export default function Keys() {
  const [session, setSession] = useState<Session>({ kind: 'loading' })
  const [keys, setKeys] = useState<Key[]>([])
  const [label, setLabel] = useState('')
  /** Held only until the page is left. The server cannot show it again. */
  const [issued, setIssued] = useState<{ keyId: string; token: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    loadSession().then(async (found) => {
      setSession(found)
      if (found.kind === 'signedIn' && found.viewer) await load()
    })
  }, [])

  const load = async () => {
    const { data, errors } = await client.queries.listApiKeys()
    if (errors?.length) {
      setError(errors[0]?.message ?? 'listApiKeys failed')
      return
    }
    setKeys((data?.items ?? []) as Key[])
  }

  const issue = async (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const { data, errors } = await client.mutations.createApiKey({ agentLabel: label })
      if (errors?.length || !data) {
        setError(errors?.[0]?.message ?? 'createApiKey failed')
        return
      }
      setIssued({ keyId: data.keyId, token: data.token })
      setLabel('')
      await load()
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (keyId: string) => {
    setError(null)
    const { errors } = await client.mutations.revokeApiKey({ keyId })
    if (errors?.length) {
      setError(errors[0]?.message ?? 'revokeApiKey failed')
      return
    }
    if (issued?.keyId === keyId) setIssued(null)
    await load()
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
        <h1>{t('nav.keys')}</h1>
        <p>
          {session.kind === 'failed'
            ? session.message
            : 'No session in this tab. A session lasts until the tab is closed.'}
        </p>
        <Link href="/">{t('auth.signIn')}</Link>
      </main>
    )
  }

  return (
    <main className="shell wide">
      <header className="bar">
        <h1>{t('nav.keys')}</h1>
        <Link href="/">{session.viewer.email || session.viewer.memberId}</Link>
      </header>

      <p className="lede">
        A key lets an agent reach this workspace over MCP as you. What it writes carries your name in
        the revision history, so a key is a loan of your identity rather than a role of its own.
      </p>

      <form onSubmit={issue}>
        <label>
          What is it for
          <input
            value={label}
            required
            placeholder="claude-code on my laptop"
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>
        <button type="submit" disabled={busy}>
          {busy ? 'Issuing…' : 'Issue a key'}
        </button>
      </form>

      {issued ? (
        <section className="issued">
          <h2>Copy this now</h2>
          <p className="hint">
            Only the hash of this key is stored, so it cannot be shown again. If you lose it, revoke
            it and issue another.
          </p>
          <code>{issued.token}</code>
        </section>
      ) : null}

      {error ? <p className="error">{error}</p> : null}

      <ul className="notes">
        {keys.length === 0 ? <p className="hint">No keys yet.</p> : null}
        {keys.map((key) => (
          <li key={key.keyId}>
            <strong>{key.agentLabel || key.keyId}</strong>
            <p className="hint">
              issued {new Date(key.createdAt).toLocaleString()}
              {key.lastUsedAt ? ` · last used ${new Date(key.lastUsedAt).toLocaleString()}` : ' · never used'}
              {key.revokedAt ? ` · revoked ${new Date(key.revokedAt).toLocaleString()}` : ''}
            </p>
            {key.revokedAt ? null : (
              <button type="button" onClick={() => revoke(key.keyId)}>
                Revoke
              </button>
            )}
          </li>
        ))}
      </ul>
    </main>
  )
}
