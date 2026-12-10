'use client'

import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useId, useRef, useState } from 'react'

import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { ListFooter, PageRows, type PageSummary } from '@/lib/page-list'
import { useT } from '@/lib/locale'
import type { MessageKey } from '@/lib/i18n'
import {
  listViewSearch,
  readListView,
  searchFrom,
  searchLabelKey,
  searchScopeKey,
  searches,
  tabAfterKey,
  takesKeyword,
  takesType,
  type List,
  type ListView,
} from '@/lib/list-view'
import { IssueKeywordFilter } from '@/lib/issue-keyword-filter'
import { newPageHref } from '@/lib/pages'
import { PageTree } from '@/lib/page-tree-view'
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
const TABS: { list: List; label: MessageKey; startsGroup?: boolean }[] = [
  { list: 'open_issues', label: 'pages.openIssues' },
  { list: 'closed_issues', label: 'pages.closedIssues' },
  // Four ways of looking over everything, then two of finding one by title:
  // set apart so the row reads as three groups rather than eight words. The
  // documents in use come first (#266): the list a person looking for what to
  // read starts from, while `recent` stays the record of what changed.
  { list: 'active', label: 'pages.active', startsGroup: true },
  { list: 'recent', label: 'pages.recent' },
  { list: 'ancient', label: 'pages.ancient' },
  { list: 'longest', label: 'pages.longest' },
  { list: 'prefix', label: 'pages.prefix', startsGroup: true },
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

/** What one tab asks, as a fetcher `useListing` keeps beside the list it loaded. */
const fetcherFor = ({ list, type, term, keyword = '', descendants = false }: ListView): Fetcher<PageSummary> => {
  const filtered = takesKeyword(list) && keyword !== ''
  const ask = async (cursor: string | null) => {
    const data = unwrap(
      'listDerivedPages',
      await client.queries.listDerivedPages({
        ...(list === 'prefix' ? { prefix: term } : list === 'contains' ? { contains: term } : { list }),
        ...(takesType(list) ? { type } : {}),
        ...(filtered ? { keyword, includeDescendants: descendants } : {}),
        limit: PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      }),
    )
    return { items: data.pages as PageSummary[], cursor: data.cursor }
  }
  // A keyword is kept after reading, as contains is (#336): an answer can be empty and still have a cursor.
  return list === 'contains' || filtered ? (cursor) => readUntilFound(ask, cursor, CONTAINS_CALLS) : ask
}

/** The question a tab asks, so that rows of another one are not shown under it. */
const keyFor = ({ list, type, term, keyword = '', descendants = false }: ListView) =>
  `${list}|${takesType(list) ? type : ''}|${searches(list) ? term : ''}|${
    takesKeyword(list) && keyword !== '' ? `${descendants ? 1 : 0}${keyword}` : ''
  }`

export default function Pages() {
  // `useSearchParams` suspends while the page is prerendered; the screen is
  // drawn in the browser, where the query is known.
  return (
    <Suspense fallback={null}>
      <PagesBody />
    </Suspense>
  )
}

const PagesBody = () => {
  const viewer = useViewer()
  const t = useT()
  const router = useRouter()
  const path = usePathname()
  const params = useSearchParams()
  /**
   * Which list, which type and which term, read from the address (#249), so
   * that going back from a page opened here returns to this list. The term is
   * shared by the prefix and contains tabs; until there is one, they list
   * nothing. Switching between them with a term set searches it under the
   * other tab: rows are keyed by tab as well, so none of the first tab's are
   * shown under the second.
   */
  const { list, type, term, keyword = '', descendants = false } = readListView(params)
  // The view as the address has it, the keyword filter (#336) carried between the two issue lists.
  const view: ListView = { list, type, term, keyword, descendants }
  const [typed, setTyped] = useState(term)
  // A term arriving by the address — back, forward, a link — is what the box shows.
  useEffect(() => setTyped(term), [term])
  const waiting = searches(list) && term === ''
  const listing = useListing<PageSummary>('pages', waiting ? undefined : keyFor(view))
  const { reload } = listing
  const tabs = useRef<(HTMLButtonElement | null)[]>([])
  const panelId = useId()
  const tabId = useId()

  useEffect(() => {
    if (!viewer || waiting) return
    const asked: ListView = { list, type, term, keyword, descendants }
    void reload(fetcherFor(asked), keyFor(asked))
  }, [viewer, list, type, term, keyword, descendants, waiting, reload])

  const selected = TABS.findIndex((tab) => tab.list === list)
  const scope = searchScopeKey(view)
  /** Another view, in place of this one: a change of tab is not a step to go back through. */
  const show = (next: Partial<ListView>) =>
    router.replace(`${path}${listViewSearch({ ...view, ...next })}`, { scroll: false })

  const search = (event: React.FormEvent) => {
    event.preventDefault()
    const next = typed.trim()
    if (next === '') return
    // The same term again is a reload, which setting it would not cause.
    if (searches(list) && next === term) void reload(fetcherFor({ ...view, term: next }), keyFor({ ...view, term: next }))
    // From another list: the contains search, of the type that list showed (`searchFrom`).
    else show(searchFrom({ list, type, term }, next))
  }

  /** Arrows along the row, as a row of tabs answers them; the tab moved to is shown. */
  const onTabKey = (event: React.KeyboardEvent, index: number) => {
    const next = tabAfterKey(event.key, index, TABS.length)
    if (next === undefined) return
    event.preventDefault()
    tabs.current[next]?.focus()
    show({ list: TABS[next]!.list })
  }

  if (!viewer) {
    return (
      <main className="shell">
        <p>{t('common.notMember')}</p>
        <Link href="/">{t('common.back')}</Link>
      </main>
    )
  }


  return (
    <Chrome
      title={t('nav.pages')}
      wide
      actions={
        <>
          <Link href={newPageHref({ type: 'document' })} className="button primary">
            {t('edit.newDocument')}
          </Link>
          <Link href={newPageHref({ type: 'issue' })} className="button">
            {t('edit.newIssue')}
          </Link>
        </>
      }
    >
      <div className="narrow-only"><PageTree /></div>
      <div className="tabbar">
        <div className="tabs" role="tablist" aria-label={t('pages.lists')}>
          {TABS.map((tab, index) => (
            <button
              key={tab.list}
              ref={(element) => {
                tabs.current[index] = element
              }}
              id={`${tabId}-${tab.list}`}
              type="button"
              role="tab"
              className={tab.startsGroup ? 'starts-group' : undefined}
              aria-selected={index === selected}
              aria-controls={panelId}
              // One stop in the tab order for the whole row; arrows move within it.
              tabIndex={index === selected ? 0 : -1}
              onClick={() => show({ list: tab.list })}
              onKeyDown={(event) => onTabKey(event, index)}
            >
              {t(tab.label)}
            </button>
          ))}
        </div>
        {/*
          The same choice on a phone, where seven tabs are four lines: a select
          names the chosen list and shows every other one when opened, rather
          than a row scrolled out of sight (#249 review). One or the other is
          drawn (globals.css), never both.
        */}
        <label className="list-select">
          {t('pages.lists')}
          <select value={list} onChange={(event) => show({ list: event.target.value as List })}>
            {TABS.map((tab) => (
              <option key={tab.list} value={tab.list}>
                {t(tab.label)}
              </option>
            ))}
          </select>
        </label>
        <Link href="/keywords" className="aside">
          {t('pages.keywords')}
        </Link>
      </div>

      <div id={panelId} role="tabpanel" aria-labelledby={`${tabId}-${list}`} className="panel">
        {/*
          On every list, not only the two that search, so that finding a page
          is never a tab away. It searches titles, as the server does: it has
          no search of bodies to offer, and the box does not pretend to one.
        */}
        <div className="row wrap filters">
          <form role="search" onSubmit={search} className="grow">
            <div className="row">
              <input
                type="search"
                value={typed}
                // Names what the search looks in — issues, from an issue list — before it is made.
                aria-label={t(searchLabelKey({ list, type, term }))}
                placeholder={t(searchLabelKey({ list, type, term }))}
                className="grow"
                onChange={(event) => setTyped(event.target.value)}
              />
              <button type="submit" disabled={listing.reloading || typed.trim() === ''}>
                {t('pages.search')}
              </button>
            </div>
          </form>
          {/* Only where the server takes a type: offered elsewhere, it would narrow nothing. */}
          {takesType(list) ? (
            <div className="segmented" role="group" aria-label={t('pages.type')}>
              {(['document', 'issue'] as const).map((choice) => (
                <button
                  key={choice}
                  type="button"
                  aria-pressed={type === choice}
                  onClick={() => show({ type: choice })}
                >
                  {t(choice === 'document' ? 'pages.documents' : 'pages.issues')}
                </button>
              ))}
            </div>
          ) : null}
        </div>

        {/* What a search covers, and that it is not narrowed by state: the server has no such filter. */}
        {scope ? <p className="hint scope">{t(scope)}</p> : null}

        {takesKeyword(list) ? (
          <IssueKeywordFilter
            open={list === 'open_issues'}
            keyword={keyword}
            descendants={descendants}
            onApply={(next) => show(next)}
          />
        ) : null}

        {waiting ? null : (
          <>
            {listing.reloading ? <p className="hint">{t('common.loading')}</p> : null}
            {/* The time a list is ordered by: on `active`, when each was last of use. */}
            <PageRows pages={listing.items} time={list === 'active' ? 'active' : 'updated'} />
            <ListFooter listing={listing} />
          </>
        )}
      </div>
    </Chrome>
  )
}
