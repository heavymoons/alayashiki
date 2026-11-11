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

type Guide = { content: string; truncated: boolean }

/**
 * The two guides, as they were kept before the wiki — to read, not to edit.
 *
 * They used to be what a session was told about this workspace at connection.
 * Since the MCP surface became the page tools (#123), what a session is given
 * is the `Home` page instead, and nothing reads these any more. They are kept
 * until the tables from before the wiki go (#117 §10), and this screen only
 * shows them (#148).
 *
 * It has no save. `orient` sends a guide cut at its cap, and before it has
 * answered — or when it fails — the form would hold nothing at all, so a save
 * from here could replace a stored guide with its beginning or with an empty
 * one. Conventions are edited on the Home page now.
 */
export default function Guides() {
  const viewer = useViewer()
  const t = useT()
  const [scope, setScope] = useState<Scope>('workspace')
  /** Null until `orient` has answered: nothing is drawn as a guide before then. */
  const [guides, setGuides] = useState<Record<Scope, Guide> | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!viewer) return
    let current = true
    void (async () => {
      try {
        const { data, errors } = await client.queries.orient({ limit: 1 })
        if (!current) return
        if (errors?.length) {
          console.error('reading the old guides failed', errors)
          setError(errors[0]?.message ?? 'orient failed')
          return
        }
        setGuides({
          workspace: {
            content: data?.workspaceGuide?.content ?? '',
            truncated: Boolean(data?.workspaceGuide?.truncated),
          },
          personal: {
            content: data?.personalGuide?.content ?? '',
            truncated: Boolean(data?.personalGuide?.truncated),
          },
        })
      } catch (cause) {
        console.error('reading the old guides failed', cause)
        if (current) setError(cause instanceof Error ? cause.message : 'orient failed')
      }
    })()
    return () => {
      current = false
    }
  }, [viewer])

  if (!viewer) {
    return (
      <main className="shell">
        <p>{t('common.notMember')}</p>
        <Link href="/">{t('common.back')}</Link>
      </main>
    )
  }

  const shown = guides?.[scope]

  return (
    <Chrome title={t('guides.title')} wide>
      <LegacyNotice kind="guides" />
      <p className="lede">{t('guides.lede')}</p>

      <nav className="row">
        {(['workspace', 'personal'] as Scope[]).map((which) => (
          <button
            key={which}
            type="button"
            className={which === scope ? undefined : 'link'}
            onClick={() => setScope(which)}
          >
            {t(which === 'workspace' ? 'guides.workspace' : 'guides.personal')}
          </button>
        ))}
      </nav>

      <p className="hint">{t(scope === 'workspace' ? 'guides.workspaceHint' : 'guides.personalHint')}</p>

      {error ? <p className="error">{error}</p> : null}

      {shown ? (
        <>
          {shown.truncated ? (
            <p className="warn" role="status">
              {t('guides.truncated')}
            </p>
          ) : null}
          <section className="detail">
            {shown.content.trim() === '' ? <p className="hint">{t('guides.empty')}</p> : <Markdown text={shown.content} />}
          </section>
        </>
      ) : error ? null : (
        <p className="hint">{t('common.loading')}</p>
      )}
    </Chrome>
  )
}
