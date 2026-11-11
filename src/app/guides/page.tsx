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
  /**
   * Which guides `orient` sent cut short. What it sends stops at the cap, so a
   * save from this form would replace the whole guide with its beginning and
   * lose the rest: a truncated guide is shown, never saved from here.
   */
  const [truncated, setTruncated] = useState<Record<Scope, boolean>>({ workspace: false, personal: false })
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
    setTruncated({
      workspace: Boolean(data?.workspaceGuide?.truncated),
      personal: Boolean(data?.personalGuide?.truncated),
    })
  }

  const show = (next: Scope) => {
    setScope(next)
    setContent(saved[next])
    setError(null)
  }

  const save = async (event: React.FormEvent) => {
    event.preventDefault()
    // The button is disabled too; this holds if a form is submitted another way.
    if (truncated[scope]) return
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
      <p className="lede">{t('guides.lede')}</p>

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
        {t(scope === 'workspace' ? 'guides.workspaceHint' : 'guides.personalHint')}
      </p>

      <form onSubmit={save}>
        <label>
          Content
          <textarea
            rows={14}
            value={content}
            readOnly={truncated[scope]}
            onChange={(e) => setContent(e.target.value)}
          />
        </label>
        <button type="submit" disabled={busy || truncated[scope]}>
          {busy ? '…' : t('common.save')}
        </button>
      </form>

      {truncated[scope] ? (
        <p className="warn" role="status">
          {t('guides.truncated')}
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
