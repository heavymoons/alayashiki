'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import type { Schema } from '@/../amplify/data/resource'
import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { useT } from '@/lib/locale'
import { ListFooter, PageRows, type PageSummary } from '@/lib/page-list'
import { keywordHref } from '@/lib/pages'
import { unwrap, useListing } from '@/lib/use-listing'
import { useViewer } from '@/lib/viewer'

type Keyword = NonNullable<Schema['KeywordEntry']['type']>
type Which = 'vocabulary' | 'wanted'

/**
 * The keywords pages link, and the ones linked with no document yet — the
 * wanted pages. Choosing one lists the pages that link it.
 */
export default function Keywords() {
  const viewer = useViewer()
  const t = useT()
  const [which, setWhich] = useState<Which>('vocabulary')
  const [chosen, setChosen] = useState<string | null>(null)
  const keywords = useListing<Keyword>('keywords', which)
  const linking = useListing<PageSummary>('pages linking', chosen ?? undefined)
  const { reload } = keywords
  const { reload: reloadLinking } = linking

  useEffect(() => {
    if (!viewer) return
    setChosen(null)
    void reload(async (cursor) => {
      const data = unwrap(
        'listKeywords',
        await client.queries.listKeywords({ which, limit: 100, ...(cursor ? { cursor } : {}) }),
      )
      return {
        items: data.keywords.filter((entry): entry is Keyword => Boolean(entry)),
        cursor: data.cursor,
      }
    }, which)
  }, [viewer, which, reload])

  useEffect(() => {
    if (!viewer || chosen === null) return
    void reloadLinking(async (cursor) => {
      const data = unwrap(
        'pagesLinking',
        await client.queries.pagesLinking({ keyword: chosen, limit: 25, ...(cursor ? { cursor } : {}) }),
      )
      return { items: data.pages as PageSummary[], cursor: data.cursor }
    }, chosen)
  }, [viewer, chosen, reloadLinking])

  if (!viewer) {
    return (
      <main className="shell">
        <p>{t('common.notMember')}</p>
        <Link href="/">{t('common.back')}</Link>
      </main>
    )
  }

  return (
    <Chrome title={t('pages.keywords')} wide>
      <div className="row wrap">
        {(['vocabulary', 'wanted'] as const).map((choice) => (
          <button key={choice} type="button" aria-pressed={which === choice} onClick={() => setWhich(choice)}>
            {t(choice === 'vocabulary' ? 'keywords.vocabulary' : 'keywords.wanted')}
          </button>
        ))}
      </div>

      {chosen !== null ? (
        <section className="detail">
          <div className="bar">
            <h2>
              {t('keywords.linking')}: {chosen}
            </h2>
            <button type="button" onClick={() => setChosen(null)}>
              {t('common.close')}
            </button>
          </div>
          <Link href={keywordHref(chosen)}>{t('keywords.openPage')}</Link>
          {linking.reloading ? <p className="hint">{t('common.loading')}</p> : null}
          <PageRows pages={linking.items} />
          <ListFooter listing={linking} />
        </section>
      ) : null}

      {keywords.reloading ? <p className="hint">{t('common.loading')}</p> : null}
      <ul className="rows">
        {keywords.items.map((entry) => (
          <li key={entry.keyword}>
            <button
              type="button"
              className={entry.hasDocument || entry.keyword.startsWith('#') ? 'link' : 'link missing'}
              aria-pressed={chosen === entry.keyword}
              onClick={() => setChosen(entry.keyword)}
            >
              {entry.keyword}
            </button>
            <span className="hint">
              {entry.count} {t('keywords.links')}
            </span>
          </li>
        ))}
      </ul>
      <ListFooter listing={keywords} />
    </Chrome>
  )
}
