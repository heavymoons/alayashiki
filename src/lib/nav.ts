/**
 * Which item of the main navigation is current, decided from where the browser
 * is. No React, so the rules can be tested without one.
 *
 * Home can also open at `/page?title=Home`. Edit and history
 * screens address a page by id, never by title, so they cannot be told to be
 * Home's and belong to Pages — a simple rule over a guess.
 */
import { normalizeName } from '../../amplify/shared/keys'

import { readListView } from './list-view'

export type NavSection = 'home' | 'pages' | 'open_issues' | 'bookmarks' | null

const HOME_TITLE = 'Home'

/** Paths (and what is under them) that belong to the pages. */
const PAGES_PATHS = ['/pages', '/page', '/keywords']

export const currentSection = (path: string, params: URLSearchParams): NavSection => {
  if (path === '/bookmarks') return 'bookmarks'
  if (path === '/pages' && currentSideEntry(path, params) === 'open_issues') return 'open_issues'
  if (/^\/page\/[^/]+$/.test(path)) {
    try {
      if (normalizeName(decodeURIComponent(path.slice(6))) === normalizeName(HOME_TITLE)) return 'home'
    } catch { /* A malformed URL is not Home. */ }
  }
  if (path === '/page') {
    const title = params.get('title')
    if (title !== null && normalizeName(title) === normalizeName(HOME_TITLE)) return 'home'
  }
  // Everything else — the account and admin screens — is in no section.
  return PAGES_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)) ? 'pages' : null
}

/** What the side bar lists (#249): the lists people return to, and the keywords. */
export type SideEntry = 'open_issues' | 'closed_issues' | 'active' | 'recent' | 'keywords'

const SIDE_LISTS: readonly SideEntry[] = ['open_issues', 'closed_issues', 'active', 'recent']

/**
 * Which side-bar entry is the screen on show, if any. A list is marked only on
 * the Pages screen and only for the list it shows; a search there is a list the
 * side bar does not carry, so nothing is marked rather than the nearest guess.
 */
export const currentSideEntry = (path: string, params: URLSearchParams): SideEntry | null => {
  if (path === '/keywords') return 'keywords'
  if (path !== '/pages') return null
  const { list } = readListView(params)
  return SIDE_LISTS.includes(list as SideEntry) ? (list as SideEntry) : null
}
