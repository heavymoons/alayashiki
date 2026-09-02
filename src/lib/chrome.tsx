'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { type ReactNode, useEffect, useRef } from 'react'

import { t } from './i18n'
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
 */
const Icon = ({ path }: { path: string }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d={path} />
  </svg>
)

/** Drawn as strokes on a 24-unit grid, inheriting the text colour. */
const PATHS = {
  notes: 'M6 3h9l5 5v13H6zM15 3v5h5M9 12h7M9 16h5',
  tasks: 'M4 7l2.5 2.5L11 5M4 17l2.5 2.5L11 13M14 8h6M14 16h6',
  files: 'M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z',
  search: 'M11 4a7 7 0 107 7 7 7 0 00-7-7zM20 20l-4-4',
  guides: 'M4 5a2 2 0 012-2h11v18H6a2 2 0 01-2-2zM9 8h6M9 12h6',
  menu: 'M5 12h14M5 6h14M5 18h14',
} as const

const PRIMARY = [
  { href: '/notes', label: () => t('nav.notes'), icon: PATHS.notes },
  { href: '/tasks', label: () => t('nav.tasks'), icon: PATHS.tasks },
  { href: '/files', label: () => t('nav.files'), icon: PATHS.files },
  { href: '/search', label: () => t('nav.search'), icon: PATHS.search },
  { href: '/guides', label: () => 'Guides', icon: PATHS.guides },
]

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
        <Link href="/" className="brand">
          Alayashiki
        </Link>

        <nav aria-label="Sections">
          {PRIMARY.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className="tab"
              // Marks the current section for a screen reader as well as for the
              // eye, which weight and colour alone would not.
              aria-current={path.startsWith(item.href) ? 'page' : undefined}
              title={item.label()}
            >
              <Icon path={item.icon} />
              <span>{item.label()}</span>
            </Link>
          ))}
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
            <Link href="/account/keys">{t('nav.keys')}</Link>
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
