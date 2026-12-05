'use client'

import { usePathname, useSearchParams } from 'next/navigation'
import { type ReactNode, Suspense, useEffect, useRef } from 'react'

import type { MessageKey } from './i18n'
import { GuardedLink as Link } from './leave-guard'
import { useT } from './locale'
import { currentSection, type NavSection } from './nav'
import { titleSearchHref } from './list-view'
import { pageHref } from './pages'
import { Sidebar } from './sidebar'
import { useViewer } from './viewer'

/**
 * The frame every screen sits in.
 *
 * Navigation used to live on the front page as a row of nine text links, so
 * every other screen had a heading, one arbitrary link, and no way to reach
 * anything else. Nine labels is also more than a line holds, which is what it
 * looked like.
 *
 * Icons carry the row so it fits; labels stay beside them because an icon alone
 * is a guess, and drop away only when the window is too narrow for both. What
 * concerns account settings and administration go behind a menu — they are
 * opened rarely and would otherwise crowd out what is used daily.
 *
 * Every link here asks before leaving an unsaved edit (`leave-guard.tsx`): the
 * header is how somebody in the middle of one goes anywhere else.
 */
const Icon = ({ path }: { path: string }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d={path} />
  </svg>
)

/** Drawn as strokes on a 24-unit grid, inheriting the text colour. */
const PATHS = {
  home: 'M4 11l8-7 8 7M6 10v10h4v-6h4v6h4V10',
  pages: 'M4 4h7v16H4zM13 4h7v16h-7zM6.5 8h2.5M6.5 12h2.5M15.5 8h2.5M15.5 12h2.5',
  issues: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0zM12 12h.01',
  bookmarks: 'M12 3l2.8 5.7 6.3.9-4.6 4.5 1.1 6.3-5.6-3-5.6 3 1.1-6.3L2.9 9.6l6.3-.9z',
  menu: 'M5 12h14M5 6h14M5 18h14',
  search: 'M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.5 15.5L20 20',
} as const

/*
 * Keys, not strings: this array is built once when the module loads, and the
 * language is not known until a request is being answered.
 */
const HOME_HREF = pageHref({ by: 'title', title: 'Home' })

/** The title search, for a window too narrow for the side bar that holds its box. */
const SEARCH_HREF = titleSearchHref('')

const PRIMARY: { section: Exclude<NavSection, null>; href: string; label: MessageKey; icon: string }[] = [
  // What agents write now is pages, and the Home page is what they read first
  // (#129).
  { section: 'home', href: HOME_HREF, label: 'nav.home', icon: PATHS.home },
  { section: 'pages', href: '/pages', label: 'nav.pages', icon: PATHS.pages },
  { section: 'open_issues', href: '/pages?list=open_issues', label: 'pages.openIssues', icon: PATHS.issues },
  { section: 'bookmarks', href: '/bookmarks', label: 'nav.bookmarks', icon: PATHS.bookmarks },
]

/**
 * The bar itself. Which item is current depends on the query as well as the
 * path (Home and Pages are both `/page`), and `useSearchParams` suspends while
 * a page is prerendered; so it is read here, inside the boundary `Chrome` draws,
 * rather than making every screen that uses `Chrome` supply one.
 */
const Sections = () => {
  const path = usePathname()
  const params = useSearchParams()
  return <SectionLinks current={currentSection(path, params)} />
}

const SectionLinks = ({ current }: { current: NavSection }) => {
  const t = useT()
  return (
    <>
      {PRIMARY.map((item) => {
        const label = t(item.label)
        return (
          <Link
            key={item.section}
            href={item.href}
            className="tab"
            // Marks the current section for a screen reader as well as for
            // the eye, which weight and colour alone would not.
            aria-current={current === item.section ? 'page' : undefined}
            title={label}
          >
            <Icon path={item.icon} />
            <span>{label}</span>
          </Link>
        )
      })}
      {/* Only where the side bar is not shown: there, its box is the way to search. */}
      <Link href={SEARCH_HREF} className="tab narrow-only" title={t('nav.searchTitles')}>
        <Icon path={PATHS.search} />
        <span>{t('nav.search')}</span>
      </Link>
    </>
  )
}

export const Chrome = ({
  title,
  titleIcon,
  titleControl,
  wide,
  reading,
  actions,
  crumbs,
  children,
}: {
  title: string
  /** Drawn above the heading: the way back up to what the title is under. */
  crumbs?: ReactNode
  titleIcon?: ReactNode
  titleControl?: ReactNode
  /** Screens whose content is a table or a tree, rather than prose. */
  wide?: boolean
  /** A page read with what it links to beside it, where the window is wide enough for both. */
  reading?: boolean
  /**
   * What is done to the thing the screen shows — edit a page, start a new one —
   * held beside its title, where a reader looks for it, rather than in a row
   * among the facts about it (#249).
   */
  actions?: ReactNode
  children: ReactNode
}) => {
  const viewer = useViewer()
  const t = useT()
  const path = usePathname()
  const menu = useRef<HTMLDetailsElement>(null)

  /*
   * `details` opens and closes itself, but only from its own summary: left
   * alone it stays open behind whatever you clicked next, and stays open across
   * a navigation because the element is never unmounted. Both are closed here.
   */
  useEffect(() => {
    const close = (event: Event) => {
      const element = menu.current
      if (element?.open && !element.contains(event.target as Node)) element.open = false
    }
    document.addEventListener('pointerdown', close)
    return () => document.removeEventListener('pointerdown', close)
  }, [])

  useEffect(() => {
    if (menu.current) menu.current.open = false
  }, [path])

  return (
    <>
      {/* The first stop for a keyboard: past the bar, which is the same on every screen. */}
      <a href="#main" className="skip">
        {t('nav.skip')}
      </a>
      <header className="chrome">
        <Link href={HOME_HREF} className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-name">alayashiki</span>
        </Link>

        <nav aria-label="Sections">
          {/* Until the query is known nothing is marked, rather than guessing. */}
          <Suspense fallback={<SectionLinks current={null} />}>
            <Sections />
          </Suspense>
        </nav>

        <details className="menu" ref={menu}>
          <summary aria-label="Account and administration">
            <Icon path={PATHS.menu} />
          </summary>
          <div>
            {/*
              Who you are signed in as belongs here rather than in the bar: an
              address is far wider than a label, and it is read once to check
              it, not on every screen.
            */}
            <p className="who">{viewer?.email || viewer?.memberId || 'Not signed in'}</p>
            <Link href="/account">{t('nav.account')}</Link>
            <Link href="/account/keys">{t('nav.keys')}</Link>
            {/*
              Behind the menu rather than in the bar: it is opened when
              somebody looks after this workspace's Home or guide, not daily,
              and Home stays the first thing the bar leads to (#270).
            */}
            <Link href="/starter">{t('nav.starter')}</Link>
            {viewer?.role === 'admin' ? (
              <>
                <hr />
                <Link href="/admin/members">{t('nav.members')}</Link>
                <Link href="/admin/settings">This workspace</Link>
                <Link href="/admin/audit">Audit</Link>
              </>
            ) : null}
          </div>
        </details>
      </header>

      <div className={viewer ? 'frame with-sidebar' : 'frame'}>
        {/* For members only: every link in it leads to what only a member can read. */}
        {viewer ? <Sidebar /> : null}
        {/* `tabIndex` so that the skip link moves the focus here, not only the view. */}
        <main
          id="main"
          tabIndex={-1}
          className={['shell', wide || reading ? 'wide' : '', reading ? 'reading' : ''].filter(Boolean).join(' ')}
        >
          {crumbs}
          <div className="heading">
            {titleControl ? (
              <div className="heading-with-control">
                {titleControl}
                <h1>{titleIcon}{title}</h1>
              </div>
            ) : (
              <h1>{titleIcon}{title}</h1>
            )}
            {actions ? <div className="actions">{actions}</div> : null}
          </div>
          {children}
        </main>
      </div>
    </>
  )
}
