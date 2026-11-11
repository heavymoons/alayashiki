'use client'

import { usePathname, useSearchParams } from 'next/navigation'
import { type ReactNode, Suspense, useEffect, useRef } from 'react'

import type { MessageKey } from './i18n'
import { GuardedLink as Link } from './leave-guard'
import { useT } from './locale'
import { currentSection, type NavSection } from './nav'
import { pageHref } from './pages'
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
 * belongs to you and what belongs to administrators go behind a menu — they are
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
  notes: 'M6 3h9l5 5v13H6zM15 3v5h5M9 12h7M9 16h5',
  tasks: 'M4 7l2.5 2.5L11 5M4 17l2.5 2.5L11 13M14 8h6M14 16h6',
  files: 'M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z',
  search: 'M11 4a7 7 0 107 7 7 7 0 00-7-7zM20 20l-4-4',
  guides: 'M4 5a2 2 0 012-2h11v18H6a2 2 0 01-2-2zM9 8h6M9 12h6',
  menu: 'M5 12h14M5 6h14M5 18h14',
} as const

/*
 * Keys, not strings: this array is built once when the module loads, and the
 * language is not known until a request is being answered.
 */
const HOME_HREF = pageHref({ by: 'title', title: 'Home' })

const PRIMARY: { section: Exclude<NavSection, null>; href: string; label: MessageKey; icon: string }[] = [
  // What agents write now is pages, and the Home page is what they read first
  // (#129). The screens from before the wiki are not here: they are in the
  // menu, until the tables they draw are removed (#117 §10).
  { section: 'home', href: HOME_HREF, label: 'nav.home', icon: PATHS.home },
  { section: 'pages', href: '/pages', label: 'nav.pages', icon: PATHS.pages },
]

/** Screens from before the wiki, which stay reachable by URL and from the menu. */
const LEGACY: { href: string; label: MessageKey | null; fallback?: string }[] = [
  { href: '/notes', label: 'nav.notes' },
  { href: '/tasks', label: 'nav.tasks' },
  { href: '/files', label: 'nav.files' },
  { href: '/search', label: 'nav.search' },
  { href: '/guides', label: null, fallback: 'Guides' },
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
    </>
  )
}

export const Chrome = ({
  title,
  wide,
  children,
}: {
  title: string
  /** Screens whose content is a table or a tree, rather than prose. */
  wide?: boolean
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
      <header className="chrome">
        <Link href={HOME_HREF} className="brand">
          alayashiki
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
            <hr />
            <p className="who">{t('nav.legacy')}</p>
            {LEGACY.map((item) => (
              <Link key={item.href} href={item.href}>
                {item.label ? t(item.label) : (item.fallback ?? item.href)}
              </Link>
            ))}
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

      <main className={wide ? 'shell wide' : 'shell'}>
        <h1>{title}</h1>
        {children}
      </main>
    </>
  )
}
