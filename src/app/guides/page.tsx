'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { Chrome } from '@/lib/chrome'
import { LegacyNotice } from '@/lib/legacy-notice'
import { client } from '@/lib/client'
import { useT } from '@/lib/locale'
import { Markdown } from '@/lib/markdown'
import { useViewer } from '@/lib/viewer'

type Scope = 'workspace' | 'personal'

/**
 * The two guides, as they were kept before the wiki.
 *
 * They used to be what a session was told about this workspace at connection.
 * Since the MCP surface became the page tools (#123), what a session is given
 * is the `Home` page instead, and nothing reads these any more. They stay
 * readable and editable until the tables from before the wiki go (#117 §10),
 * and this screen says so rather than describing the delivery that stopped.
 */
export default function Guides() {
  const viewer = useViewer()
  const t = useT()
  const [scope, setScope] = useState<Scope>('workspace')
  const [content, setContent] = useState('')
  const [saved, setSaved] = useState<Record<Scope, string>>({ workspace: '', personal: '' })
  const [truncated, setTruncated] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!viewer) return
    void (async () => {
await load()
    })()
  }, [viewer])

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
    <Chrome title="Guides" wide>
      <LegacyNotice kind="guides" />
      <p className="lede">
        These are the guides kept before the wiki. No session is given them any more: what an agent
        reads when it connects is the Home page. Saving here changes only this stored copy.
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
          ? 'The workspace guide, as it was kept before the wiki.'
          : 'Your personal guide, as it was kept before the wiki. Everyone in the workspace can read it.'}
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
          One of these is longer than the cap guides used to be delivered under. Nothing is
          delivered from here now, so this only says the stored text is long.
        </p>
      ) : null}

      {error ? <p className="error">{error}</p> : null}

      <section className="detail">
        <h2>Preview</h2>
        <Markdown text={content} />
      </section>
    </Chrome>
  )
}
