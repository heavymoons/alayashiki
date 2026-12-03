'use client'

import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { Suspense, useId, useState } from 'react'

import { SideBookmarks } from './bookmarks'
import type { MessageKey } from './i18n'
import { GuardedLink as Link, useConfirmLeave } from './leave-guard'
import { listViewSearch, readListView, titleSearchHref, type List } from './list-view'
import { useT } from './locale'
import { currentSideEntry, type SideEntry } from './nav'
import { newPageHref, pageHref } from './pages'
import { PageTree } from './page-tree-view'

/**
 * The side bar a wide window has room for (#249): a way to find a page by its
 * title, the lists people come back to, and a way to start a page — each one
 * a link to what the Pages screen already does, so nothing here is a search or
 * a filter of its own. A phone does without it; the bar above and the Pages
 * screen carry the same.
 */
const LISTS: { entry: SideEntry; list: List; label: MessageKey }[] = [
  { entry: 'open_issues', list: 'open_issues', label: 'pages.openIssues' },
  { entry: 'closed_issues', list: 'closed_issues', label: 'pages.closedIssues' },
  { entry: 'active', list: 'active', label: 'pages.active' },
  { entry: 'recent', list: 'recent', label: 'pages.recent' },
]

const listHref = (list: List) => `/pages${listViewSearch({ list, type: 'document', term: '' })}`

export const Sidebar = () => {
  const t = useT()
  return (
    <aside className="sidebar" aria-label={t('nav.sidebar')}>
      {/* `useSearchParams` suspends while a page is prerendered; until the query is known nothing is marked. */}
      <Suspense fallback={<SideBody current={null} term="" />}>
        <SideFromAddress />
      </Suspense>
    </aside>
  )
}

const SideFromAddress = () => {
  const path = usePathname()
  const params = useSearchParams()
  const view = readListView(params)
  return (
    <SideBody
      current={currentSideEntry(path, params)}
      term={path === '/pages' && (view.list === 'contains' || view.list === 'prefix') ? view.term : ''}
    />
  )
}

const SideBody = ({ current, term }: { current: SideEntry | null; term: string }) => {
  const t = useT()
  const router = useRouter()
  const confirmLeave = useConfirmLeave()
  const searchId = useId()
  // Keyed by the term in the address, so the box shows a search made elsewhere.
  const [typed, setTyped] = useState(term)
  const [shownTerm, setShownTerm] = useState(term)
  if (term !== shownTerm) {
    setShownTerm(term)
    setTyped(term)
  }

  /**
   * The title search of the Pages screen, opened with this term. Titles only:
   * the server matches a term against titles and nothing else, and a box that
   * said "search" without saying so would promise the bodies too. Documents,
   * as the server answers when no type is named — said on the box, and the
   * screen it opens has the switch to issues (#249 review).
   */
  const search = (event: React.FormEvent) => {
    event.preventDefault()
    const next = typed.trim()
    if (next === '') return
    let stay = false
    confirmLeave({ preventDefault: () => (stay = true) })
    if (stay) return
    router.push(titleSearchHref(next))
  }

  return (
    <>
      <form role="search" onSubmit={search} className="side-search">
        <label htmlFor={searchId}>{t('nav.searchTitles')}</label>
        <input
          id={searchId}
          type="search"
          value={typed}
          aria-describedby={`${searchId}-hint`}
          onChange={(event) => setTyped(event.target.value)}
        />
        <p className="hint" id={`${searchId}-hint`}>
          {t('nav.searchHint')}
        </p>
      </form>

      <nav aria-label={t('nav.pages')}>
        <ul className="side-list">
          <li>
            <Link href={pageHref({ by: 'title', title: 'Home' })}>{t('nav.home')}</Link>
          </li>
          {LISTS.map((item) => (
            <li key={item.entry}>
              <Link href={listHref(item.list)} aria-current={current === item.entry ? 'page' : undefined}>
                {t(item.label)}
              </Link>
            </li>
          ))}
          <li>
            <Link href="/keywords" aria-current={current === 'keywords' ? 'page' : undefined}>
              {t('pages.keywords')}
            </Link>
          </li>
        </ul>
      </nav>

      <SideBookmarks />

      <PageTree />

      <ul className="side-list side-new">
        <li>
          <Link href={newPageHref({ type: 'document' })}>{t('edit.newDocument')}</Link>
        </li>
        <li>
          <Link href={newPageHref({ type: 'issue' })}>{t('edit.newIssue')}</Link>
        </li>
      </ul>
    </>
  )
}
