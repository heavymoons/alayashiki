/**
 * Which item of the main navigation is current, decided from where the browser
 * is. No React, so the rules can be tested without one.
 *
 * Home and Pages both open `/page`, so the path alone cannot tell them apart:
 * the title in the query does. Only `/page?title=Home` is Home. Edit and history
 * screens address a page by id, never by title, so they cannot be told to be
 * Home's and belong to Pages — a simple rule over a guess.
 */
import { normalizeName } from '../../amplify/shared/keys'

export type NavSection = 'home' | 'pages' | null

const HOME_TITLE = 'Home'

/** Paths (and what is under them) that belong to the pages. */
const PAGES_PATHS = ['/pages', '/page', '/keywords']

export const currentSection = (path: string, params: URLSearchParams): NavSection => {
  if (path === '/page') {
    const title = params.get('title')
    if (title !== null && normalizeName(title) === normalizeName(HOME_TITLE)) return 'home'
  }
  // The screens from before the wiki are in no section: they are not in the bar.
  return PAGES_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)) ? 'pages' : null
}
