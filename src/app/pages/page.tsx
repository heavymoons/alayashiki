'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { ListFooter, PageRows, type PageSummary } from '@/lib/page-list'
import { useT } from '@/lib/locale'
import type { MessageKey } from '@/lib/i18n'
import { newPageHref } from '@/lib/pages'
import { unwrap, useListing, type Fetcher } from '@/lib/use-listing'
import { useViewer } from '@/lib/viewer'

/**
 * The lists the server derives from pages (#117 §4), one at a time.
 *
 * Nothing here is a list the screen makes up: each tab is one
 * `listDerivedPages` call, so what a person sees is what an agent asking the
 * same question is told.
 */
type List = 'open_issues' | 'closed_issues' | 'recent' | 'ancient' | 'longest' | 'prefix'
type PageType = 'document' | 'issue'

const TABS: { list: List; label: MessageKey }[] = [
  { list: 'open_issues', label: 'pages.openIssues' },
  { list: 'closed_issues', label: 'pages.closedIssues' },
  { list: 'recent', label: 'pages.recent' },
  { list: 'ancient', label: 'pages.ancient' },
  { list: 'longest', label: 'pages.longest' },
  { list: 'prefix', label: 'pages.prefix' },
]

const PAGE_SIZE = 50

/** What one tab asks, as a fetcher `useListing` keeps beside the list it loaded. */
const fetcherFor =
  (list: List, type: PageType, prefix: string): Fetcher<PageSummary> =>
  async (cursor) => {
    const data = unwrap(
      'listDerivedPages',
      await client.queries.listDerivedPages({
        ...(list === 'prefix' ? { prefix } : { list }),
        // Only these two take a type; the server refuses it on the others.
        ...(list === 'ancient' || list === 'prefix' ? { type } : {}),
        limit: PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      }),
    )
    return { items: data.pages as PageSummary[], cursor: data.cursor }
  }

/** The question a tab asks, so that rows of another one are not shown under it. */
const keyFor = (list: List, type: PageType, prefix: string) =>
  `${list}|${list === 'ancient' || list === 'prefix' ? type : ''}|${list === 'prefix' ? prefix : ''}`

export default function Pages() {
  const viewer = useViewer()
  const t = useT()
  const [list, setList] = useState<List>('open_issues')
  const [type, setType] = useState<PageType>('document')
  const [typed, setTyped] = useState('')
  /** The prefix last searched for. Until there is one, the prefix tab lists nothing. */
  const [prefix, setPrefix] = useState('')
  const waiting = list === 'prefix' && prefix === ''
  const listing = useListing<PageSummary>('pages', waiting ? undefined : keyFor(list, type, prefix))
  const { reload } = listing

  useEffect(() => {
    if (!viewer || waiting) return
    void reload(fetcherFor(list, type, prefix), keyFor(list, type, prefix))
  }, [viewer, list, type, prefix, waiting, reload])

  const search = (event: React.FormEvent) => {
    event.preventDefault()
    const next = typed.trim()
    if (next === '') return
    // The same prefix again is a reload, which setting it would not cause.
    if (next === prefix) void reload(fetcherFor('prefix', type, next), keyFor('prefix', type, next))
    else setPrefix(next)
  }

  if (!viewer) {
    return (
      <main className="shell">
        <p>{t('common.notMember')}</p>
        <Link href="/">{t('common.back')}</Link>
      </main>
    )
  }

  const takesType = list === 'ancient' || list === 'prefix'

  return (
    <Chrome title={t('nav.pages')} wide>
      <div className="row wrap">
        <Link href={newPageHref({ type: 'document' })}>{t('edit.newDocument')}</Link>
        <Link href={newPageHref({ type: 'issue' })}>{t('edit.newIssue')}</Link>
      </div>

      <div className="row wrap" role="tablist">
        {TABS.map((tab) => (
          <button
            key={tab.list}
            type="button"
            role="tab"
            aria-pressed={list === tab.list}
            aria-selected={list === tab.list}
            onClick={() => setList(tab.list)}
          >
            {t(tab.label)}
          </button>
        ))}
        <Link href="/keywords" className="aside">
          {t('pages.keywords')}
        </Link>
      </div>

      {takesType ? (
        <div className="row wrap">
          {(['document', 'issue'] as const).map((choice) => (
            <button
              key={choice}
              type="button"
              aria-pressed={type === choice}
              onClick={() => setType(choice)}
            >
              {t(choice === 'document' ? 'pages.documents' : 'pages.issues')}
            </button>
          ))}
        </div>
      ) : null}

      {list === 'prefix' ? (
        <form onSubmit={search}>
          <div className="row">
            <input
              value={typed}
              aria-label={t('pages.prefix')}
              className="grow"
              onChange={(event) => setTyped(event.target.value)}
            />
            <button type="submit" disabled={listing.reloading || typed.trim() === ''}>
              {t('pages.search')}
            </button>
          </div>
        </form>
      ) : null}

      {waiting ? null : (
        <>
          {listing.reloading ? <p className="hint">{t('common.loading')}</p> : null}
          <PageRows pages={listing.items} />
          <ListFooter listing={listing} />
        </>
      )}
    </Chrome>
  )
}
