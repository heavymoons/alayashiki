/**
 * How a screen names a page, and what it asks the server about one.
 *
 * No React and no network, so that the addressing can be tested without a
 * browser — the rules here are the ones a wrong guess would break quietly.
 *
 * Ordinary document titles are readable paths. Titles that collide with
 * routes or browser path normalisation retain a query address so existing
 * documents remain accessible without changing their names.
 *
 * **A listing, a feed or a history links by `pageId`.** A document's title
 * leaves it when the document is deleted, so a title link to a deleted page
 * answers `notFound` like one never written — and if somebody writes a page
 * with that title afterwards, the same link opens a different page. The id
 * keeps naming the page it was taken from, which is what a history needs.
 */
import { issueKeyword, ISSUE_KEYWORD, normalizeName } from '../../amplify/shared/keys'

export type PageAddress =
  | { by: 'title'; title: string }
  | { by: 'issue'; issueNumber: number }
  | { by: 'id'; pageId: string }

/** Read the browser's encoded pathname exactly once, including literal `%` in titles. */
export const titleFromPath = (pathname: string): string | null => {
  if (!pathname.startsWith('/page/') || pathname.length === 6) return null
  try {
    return decodeURIComponent(pathname.slice(6))
  } catch {
    return null
  }
}

/** The page screen for one page. */
export const pageHref = (address: PageAddress): string => {
  if (address.by === 'title') {
    const parts = address.title.split('/')
    const reserved = ['new', 'edit', 'history']
    if (
      !reserved.includes(parts[0]!) &&
      parts.every((part) => part !== '' && part !== '.' && part !== '..')
    ) return `/page/${parts.map(encodeURIComponent).join('/')}`
  }
  const params = new URLSearchParams()
  if (address.by === 'title') params.set('title', address.title)
  else if (address.by === 'issue') params.set('issue', String(address.issueNumber))
  else params.set('id', address.pageId)
  return `/page?${params.toString()}`
}

/**
 * A page's history, by id only: a title would follow the name to whatever page
 * holds it now, and a deleted page holds none.
 *
 * With `revisionId`, the history opens on what that revision changed — the
 * way a comment posted with a write leads to the write it describes.
 */
export const historyHref = (pageId: string, revisionId?: string): string =>
  `/page/history?${new URLSearchParams({ id: pageId, ...(revisionId ? { revision: revisionId } : {}) }).toString()}`

/** The edit screen, by id: an edit is of one page, whatever it is called by the time it is saved. */
export const editHref = (pageId: string): string =>
  `/page/edit?${new URLSearchParams({ id: pageId }).toString()}`

/** The screen that makes a page, with a type and a title already filled in when given. */
export const newPageHref = (
  prefill: { type?: 'document' | 'issue'; title?: string; format?: 'markdown' | 'svg' } = {},
): string => {
  const params = new URLSearchParams()
  if (prefill.type) params.set('type', prefill.type)
  if (prefill.title) params.set('title', prefill.title)
  // Only a drawing is asked for by name (#339): a new page is Markdown unless it says otherwise.
  if (prefill.format === 'svg') params.set('format', 'svg')
  const query = params.toString()
  return query === '' ? '/page/new' : `/page/new?${query}`
}

/** What `?…` named, or why it names nothing. */
export type ReadAddress = PageAddress | { by: 'none'; reason: string }

/** Only what is read: `URLSearchParams` and Next's read-only one both have it. */
type Params = { get: (name: string) => string | null }

/**
 * At most nine digits, as `#12` is read in a body: a longer run is not an issue
 * reference there, so it is not one here either.
 */
const ISSUE_NUMBER = /^[0-9]{1,9}$/

/**
 * The page a URL names: exactly one of `title`, `issue` or `id`.
 *
 * A title is taken exactly as written — spaces, case and all — because the
 * server normalises it on the way to the lookup, and normalising it here too
 * would only hide from the reader what they asked for. Empty is not a title.
 */
export const readAddress = (params: Params): ReadAddress => {
  const title = params.get('title')
  const issue = params.get('issue')
  const id = params.get('id')
  const given = [title, issue, id].filter((value) => value !== null)
  if (given.length !== 1) {
    return { by: 'none', reason: 'name one page: ?title=, ?issue= or ?id=' }
  }
  if (title !== null) {
    return title === '' ? { by: 'none', reason: 'a title cannot be empty' } : { by: 'title', title }
  }
  if (issue !== null) {
    const issueNumber = ISSUE_NUMBER.test(issue) ? Number(issue) : 0
    return issueNumber > 0
      ? { by: 'issue', issueNumber }
      : { by: 'none', reason: `"${issue}" is not an issue number` }
  }
  return id === '' ? { by: 'none', reason: 'a page id cannot be empty' } : { by: 'id', pageId: id! }
}

/** What `readPage` and its siblings take for an address. */
export const pageArguments = (
  address: PageAddress,
): { title: string } | { issueNumber: number } | { pageId: string } =>
  address.by === 'title'
    ? { title: address.title }
    : address.by === 'issue'
      ? { issueNumber: address.issueNumber }
      : { pageId: address.pageId }

/**
 * The keyword whose posting list holds a page's backlinks.
 *
 * A document is linked by its title, normalised as the index normalises
 * `[[…]]`. An issue is linked by its number: the index reads `#12` as the
 * keyword `#12` (`extractKeywords`), and nothing that refers to issue 12 that
 * way is found under the issue's title.
 */
export const backlinkKeyword = (page: {
  type: string
  title: string
  issueNumber?: number | null
}): string =>
  page.type === 'issue' && typeof page.issueNumber === 'number' && page.issueNumber > 0
    ? issueKeyword(page.issueNumber)
    : normalizeName(page.title)

/**
 * Where a keyword leads: `#12` to the issue, anything else to the document of
 * that title, written or not.
 */
export const keywordHref = (keyword: string): string =>
  ISSUE_KEYWORD.test(keyword)
    ? pageHref({ by: 'issue', issueNumber: Number(keyword.slice(1)) })
    : pageHref({ by: 'title', title: keyword })

/** The codes a page refusal starts with (`amplify/functions/shared/pages.ts`). */
export const REFUSAL_CODES = ['conflict', 'nameTaken', 'notFound', 'gone', 'invalid', 'importing'] as const
export type RefusalCode = (typeof REFUSAL_CODES)[number]

/**
 * A refusal read back out of an error message: `code: what happened`.
 *
 * AppSync hands the message over as the resolver wrote it. A message that does
 * not start with one of the codes is some other failure, and is shown as it is.
 */
export const refusalOf = (message: string): { code: RefusalCode | null; detail: string } => {
  const colon = message.indexOf(':')
  const code = colon > 0 ? message.slice(0, colon) : ''
  return (REFUSAL_CODES as readonly string[]).includes(code)
    ? { code: code as RefusalCode, detail: message.slice(colon + 1).trim() }
    : { code: null, detail: message }
}
