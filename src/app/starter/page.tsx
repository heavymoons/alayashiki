'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { Suspense, useId, useRef, useState } from 'react'

import { SUPPORTED_LOCALES, type Locale } from '@/../amplify/shared/decisions'
import type { SeedPage } from '@/../amplify/shared/seeds'
import { Chrome } from '@/lib/chrome'
import { useLocale, useT } from '@/lib/locale'
import { Markdown } from '@/lib/markdown'
import { starterHref, starterLocale, starterPages } from '@/lib/starter'
import { useViewer } from '@/lib/viewer'

/** Named in their own language, as on the account screen. */
const NAMES: Record<Locale, string> = { en: 'English', ja: '日本語' }

/**
 * The pages a new workspace starts with, as this version bundles them (#270).
 *
 * A deployment seeded on an earlier version keeps the Home and the guide it
 * was given, and whatever its members made of them, because seeding never
 * writes over a page or runs again once finished. This is where somebody there
 * sees what newer workspaces start with and takes what fits — by hand, into
 * their own pages, against the revision they read. So the screen only reads
 * text that is part of the app and calls nothing on the server: a button here
 * that wrote a page would be the silent overwrite seeding is built to avoid.
 *
 * Members only, like every other screen; the text is the same for everyone,
 * but the screen is for the people who look after this workspace's pages.
 */
export default function Starter() {
  // `useSearchParams` suspends while the page is prerendered; the screen is
  // drawn in the browser, where the query is known.
  return (
    <Suspense fallback={null}>
      <StarterBody />
    </Suspense>
  )
}

const StarterBody = () => {
  const viewer = useViewer()
  const t = useT()
  const viewerLocale = useLocale()
  const params = useSearchParams()
  const locale = starterLocale(params.get('lang'), viewerLocale)

  if (!viewer) {
    return (
      <main className="shell">
        <p>{t('common.notMember')}</p>
        <Link href="/">{t('common.back')}</Link>
      </main>
    )
  }

  return (
    <Chrome title={t('nav.starter')}>
      <p className="hint">{t('starter.hint')}</p>
      <div className="row" role="group" aria-label={t('starter.language')}>
        {SUPPORTED_LOCALES.map((candidate) => (
          // Links rather than buttons: the set is in the address, so it can be
          // shared and survives a reload.
          <Link
            key={candidate}
            href={starterHref(candidate)}
            // Drawn as the chosen one of two, as the account screen's pressed button is.
            className={candidate === locale ? 'button primary' : 'button'}
            aria-current={candidate === locale ? 'page' : undefined}
            lang={candidate}
          >
            {NAMES[candidate]}
          </Link>
        ))}
      </div>
      <div lang={locale}>
        {starterPages(locale).map((page) => (
          <StarterPage key={`${locale}:${page.title}`} page={page} />
        ))}
      </div>
    </Chrome>
  )
}

/** One page: closed until opened, then drawn as a page is, with its Markdown to copy beside it. */
const StarterPage = ({ page }: { page: SeedPage }) => {
  const t = useT()
  const fieldId = useId()
  const field = useRef<HTMLTextAreaElement>(null)
  const [said, setSaid] = useState<'copied' | 'failed' | null>(null)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(page.content)
      setSaid('copied')
    } catch (cause) {
      // A browser without clipboard access, or one that refused it: the text is
      // there to select by hand, so hand it over selected.
      console.error('copying a starter page failed', cause)
      setSaid('failed')
      field.current?.focus()
      field.current?.select()
    }
  }

  return (
    <details className="starter-page">
      <summary>
        <h2>{page.title}</h2>
      </summary>
      <Markdown text={page.content} />
      <label htmlFor={fieldId}>{t('starter.markdown')}</label>
      <textarea id={fieldId} ref={field} className="starter-markdown" rows={12} readOnly value={page.content} />
      <div className="row">
        <button type="button" onClick={() => void copy()}>
          {t('starter.copy')}
        </button>
        {said ? <span className="hint">{t(said === 'copied' ? 'starter.copied' : 'starter.copyFailed')}</span> : null}
      </div>
    </details>
  )
}
