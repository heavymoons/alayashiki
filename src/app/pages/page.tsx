'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { ListFooter, PageRows, type PageSummary } from '@/lib/page-list'
import { useT } from '@/lib/locale'
import type { MessageKey } from '@/lib/i18n'
import { newPageHref } from '@/lib/pages'
import { readUntilFound } from '@/lib/read-until-found'
import { unwrap, useListing, type Fetcher } from '@/lib/use-listing'
import { useViewer } from '@/lib/viewer'

/**
 * The lists the server derives from pages (#117 §4), one at a time.
 *
 * Nothing here is a list the screen makes up: each tab is one
 * `listDerivedPages` call, so what a person sees is what an agent asking the
 * same question is told.
 */
type List = 'open_issues' | 'closed_issues' | 'recent' | 'ancient' | 'longest' | 'prefix' | 'contains'
type PageType = 'document' | 'issue'

const TABS: { list: List; label: MessageKey }[] = [
  { list: 'open_issues', label: 'pages.openIssues' },
  { list: 'closed_issues', label: 'pages.closedIssues' },
  { list: 'recent', label: 'pages.recent' },
  { list: 'ancient', label: 'pages.ancient' },
  { list: 'longest', label: 'pages.longest' },
  { list: 'prefix', label: 'pages.prefix' },
  { list: 'contains', label: 'pages.contains' },
]

const PAGE_SIZE = 50

/**
 * The most calls one *Search* or *More* of the contains tab makes to find a match.
 *
 * `contains` counts the titles it reads, so an answer can be empty and still
 * have a cursor; asking on a few times keeps a person from seeing nothing but
 * *More* when matches lie further on. Past this, *More* is what is left.
 */
const CONTAINS_CALLS = 5

/** Lists whose search term is typed: the title begins with it, or contains it. */
const searches = (list: List) => list === 'prefix' || list === 'contains'

/** What one tab asks, as a fetcher `useListing` keeps beside the list it loaded. */
const fetcherFor = (list: List, type: PageType, term: string): Fetcher<PageSummary> => {
  const ask = async (cursor: string | null) => {
    const data = unwrap(
      'listDerivedPages',
      await client.queries.listDerivedPages({
        ...(list === 'prefix' ? { prefix: term } : list === 'contains' ? { contains: term } : { list }),
        // Only these three take a type; the server refuses it on the others.
        ...(list === 'ancient' || searches(list) ? { type } : {}),
        limit: PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      }),
    )
    return { items: data.pages as PageSummary[], cursor: data.cursor }
  }
  return list === 'contains' ? (cursor) => readUntilFound(ask, cursor, CONTAINS_CALLS) : ask
}

/** The question a tab asks, so that rows of another one are not shown under it. */
const keyFor = (list: List, type: PageType, term: string) =>
  `${list}|${list === 'ancient' || searches(list) ? type : ''}|${searches(list) ? term : ''}`

export default function Pages() {
  const viewer = useViewer()
  const t = useT()
  const [list, setList] = useState<List>('open_issues')
  const [type, setType] = useState<PageType>('document')
  const [typed, setTyped] = useState('')
  /**
   * The term last searched for, shared by the prefix and contains tabs. Until
   * there is one, they list nothing. Switching between them with a term set
   * searches it under the other tab: rows are keyed by tab as well, so none of
   * the first tab's are shown under the second.
   */
  const [term, setTerm] = useState('')
  const waiting = searches(list) && term === ''
  const listing = useListing<PageSummary>('pages', waiting ? undefined : keyFor(list, type, term))
  const { reload } = listing

  useEffect(() => {
    if (!viewer || waiting) return
    void reload(fetcherFor(list, type, term), keyFor(list, type, term))
  }, [viewer, list, type, term, waiting, reload])

  const search = (event: React.FormEvent) => {
    event.preventDefault()
    const next = typed.trim()
    if (next === '') return
    // The same term again is a reload, which setting it would not cause.
    if (next === term) void reload(fetcherFor(list, type, next), keyFor(list, type, next))
    else setTerm(next)
  }

  if (!viewer) {
    return (
      <main className="shell">
        <p>{t('common.notMember')}</p>
        <Link href="/">{t('common.back')}</Link>
      </main>
    )
  }

  const takesType = list === 'ancient' || searches(list)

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

      {searches(list) ? (
        <form onSubmit={search}>
          <div className="row">
            <input
              value={typed}
              aria-label={t(list === 'contains' ? 'pages.contains' : 'pages.prefix')}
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
