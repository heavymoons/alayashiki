'use client'

import Link from 'next/link'

import { useT } from './locale'
import { pageHref } from './pages'

/**
 * The line at the top of a screen from before the wiki, which says where what
 * it shows has gone: people kept reading these as the current record, and
 * `Guides` as what agents are told, when they are told the Home page.
 *
 * The screens stay, and so does their data, until the tables behind them go
 * (#117 §10); this only says so.
 */
export const LegacyNotice = ({ kind = 'pages' }: { kind?: 'pages' | 'guides' }) => {
  const t = useT()
  return (
    <p className="hint">
      {kind === 'guides' ? (
        <>
          {t('legacy.noticeGuides')} <Link href={pageHref({ by: 'title', title: 'Home' })}>{t('legacy.toHome')}</Link>
        </>
      ) : (
        <>
          {t('legacy.notice')} <Link href="/pages">{t('nav.pages')}</Link>
        </>
      )}
    </p>
  )
}
