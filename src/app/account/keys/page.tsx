'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import outputs from '../../../../amplify_outputs.json'
import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { formatMoment } from '@/lib/dates'
import { useLocale, useT } from '@/lib/locale'
import { useViewer } from '@/lib/viewer'

type Key = {
  keyId: string
  agentLabel?: string | null
  createdAt: string
  expiresAt?: string | null
  revokedAt?: string | null
  lastUsedAt?: string | null
  readOnly?: boolean | null
}

export default function Keys() {
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
  const [keys, setKeys] = useState<Key[]>([])
  const [label, setLabel] = useState('')
  /** Read and write unless chosen otherwise, as every key was before the choice existed (#322). */
  const [readOnly, setReadOnly] = useState(false)
  /** Held only until the page is left. The server cannot show it again. */
  const [issued, setIssued] = useState<{ keyId: string; token: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!viewer) return
    void (async () => {
await load()
    })()
  }, [viewer])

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
      const { data, errors } = await client.mutations.createApiKey({ agentLabel: label, readOnly })
      if (errors?.length || !data) {
        setError(errors?.[0]?.message ?? 'createApiKey failed')
        return
      }
      setIssued({ keyId: data.keyId, token: data.token })
      setLabel('')
      setReadOnly(false)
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
    <Chrome title={t('nav.keys')} wide>
      <p className="lede">
        A key lets an agent reach this workspace over MCP as you. What it writes carries your name in
        the revision history, so a key is a loan of your identity rather than a role of its own.
      </p>

      {/*
        The endpoint belongs beside the key, because neither is any use without
        the other and this is the one screen where somebody has both in hand.
        It comes from the deployment's own outputs rather than being written
        down anywhere a person could get it wrong.
      */}
      <section className="endpoint">
        <h2>Where to point a client</h2>
        <p>
          <code>{outputs.custom?.mcpEndpoint ?? 'not deployed'}</code>
        </p>
        <p className="hint">
          With <code>Authorization: Bearer alk_…</code>, using a key from below. See{' '}
          <a href="https://github.com/heavymoons/alayashiki/blob/main/docs/connecting-agents.md">
            connecting agents
          </a>
          .
        </p>
      </section>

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
        <label>
          {t('keys.access')}
          <select
            value={readOnly ? 'read' : 'readwrite'}
            onChange={(e) => setReadOnly(e.target.value === 'read')}
          >
            <option value="readwrite">{t('keys.accessReadWrite')}</option>
            <option value="read">{t('keys.accessReadOnly')}</option>
          </select>
        </label>
        <p className="hint">{t('keys.accessHint')}</p>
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
              {key.readOnly ? t('keys.readOnlyLabel') : t('keys.readWriteLabel')}
              {' · '}
              issued {formatMoment(key.createdAt, locale)}
              {key.lastUsedAt ? ` · last used ${formatMoment(key.lastUsedAt, locale)}` : ' · never used'}
              {key.revokedAt ? ` · revoked ${formatMoment(key.revokedAt, locale)}` : ''}
            </p>
            {key.revokedAt ? null : (
              <button type="button" onClick={() => revoke(key.keyId)}>
                Revoke
              </button>
            )}
          </li>
        ))}
      </ul>
    </Chrome>
  )
}
