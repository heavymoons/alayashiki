/**
 * Which list the Pages screen shows, as it is written in the address (#249).
 *
 * Kept in the query rather than in the screen's state, so that opening a page
 * from a list and going back returns to that list — the tab, the type and the
 * term — instead of to the first tab, and so that a list can be linked. No
 * React, so the rules can be tested without one.
 */
export type List =
  | 'open_issues'
  | 'closed_issues'
  | 'active'
  | 'recent'
  | 'ancient'
  | 'longest'
  | 'prefix'
  | 'contains'
export type PageType = 'document' | 'issue'

/**
 * `keyword` and `descendants` narrow the two issue lists (#336) and nothing
 * else; left out, they are no keyword, and the keyword alone.
 */
export type ListView = { list: List; type: PageType; term: string; keyword?: string; descendants?: boolean }

const LISTS: readonly List[] = ['open_issues', 'closed_issues', 'active', 'recent', 'ancient', 'longest', 'prefix', 'contains']

/**
 * The list `/pages` opens on: the documents most recently in use (#266) —
 * created, edited or marked useful. A listing, not the way in: Home stays
 * where a person starts, first in the side bar, and this is what the Pages
 * screen shows until another list is chosen.
 */
export const DEFAULT_VIEW: ListView = { list: 'active', type: 'document', term: '', keyword: '', descendants: false }

/** Lists whose search term is typed: the title begins with it, or contains it. */
export const searches = (list: List) => list === 'prefix' || list === 'contains'

/** Only these take a type; the server refuses it on the others. */
export const takesType = (list: List) => list === 'ancient' || searches(list)

/** Only these take a keyword (#336): the open and the closed issues. */
export const takesKeyword = (list: List) => list === 'open_issues' || list === 'closed_issues'

/** What the address says, with anything it does not know read as the default. */
export const readListView = (params: URLSearchParams): ListView => {
  const rawList = params.get('list')
  const list = LISTS.includes(rawList as List) ? (rawList as List) : DEFAULT_VIEW.list
  const type = params.get('type')
  const keyword = takesKeyword(list) ? (params.get('keyword') ?? '').trim() : ''
  return {
    list,
    type: type === 'issue' || type === 'document' ? type : DEFAULT_VIEW.type,
    term: (params.get('q') ?? '').trim(),
    keyword,
    descendants: keyword !== '' && params.get('includeDescendants') === '1',
  }
}

/**
 * The query for a view, carrying only what that list reads: a type where it
 * takes one, a term where it searches, a keyword on the issue lists, and
 * nothing at all for the default.
 */
export const listViewSearch = (view: ListView): string => {
  const params = new URLSearchParams()
  if (view.list !== DEFAULT_VIEW.list) params.set('list', view.list)
  if (takesType(view.list) && view.type !== DEFAULT_VIEW.type) params.set('type', view.type)
  if (searches(view.list) && view.term !== '') params.set('q', view.term)
  const keyword = view.keyword?.trim() ?? ''
  if (takesKeyword(view.list) && keyword !== '') {
    params.set('keyword', keyword)
    if (view.descendants) params.set('includeDescendants', '1')
  }
  const query = params.toString()
  return query === '' ? '' : `?${query}`
}

/**
 * Where arrow keys take the focus in a row of tabs: the next or previous one,
 * round the ends, or the first and the last for Home and End. Anything else is
 * not a key the row answers.
 */
export const tabAfterKey = (key: string, index: number, count: number): number | undefined => {
  if (count === 0) return undefined
  switch (key) {
    case 'ArrowRight':
      return (index + 1) % count
    case 'ArrowLeft':
      return (index - 1 + count) % count
    case 'Home':
      return 0
    case 'End':
      return count - 1
    default:
      return undefined
  }
}

/** A page's size as a reader scans it: bytes while it is small, then kilobytes. */
export const formatSize = (bytes: number, unit: { bytes: string; kilobytes: string }): string =>
  bytes < 1024
    ? `${bytes} ${unit.bytes}`
    : `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} ${unit.kilobytes}`

/**
 * Where a title search from outside the Pages screen lands — the side bar's
 * box, the phone's search icon. Documents first, as the server answers when no
 * type is named; the screen it opens offers the switch to issues, because
 * `contains` is one of the lists that take a type (#249 review).
 */
export const titleSearchHref = (term: string): string =>
  `/pages${listViewSearch({ list: 'contains', type: 'document', term: term.trim() })}`

/**
 * Whether a page's comments are open, as somebody left them.
 *
 * Kept per page rather than by the element: a write on the page reads it
 * again, the screen draws "loading" meanwhile, and a `details` left to hold
 * its own state comes back closed — over the comment just posted, or one
 * still being written (#249 review). Reading the same page again keeps it;
 * another page starts closed.
 */
export type Disclosure = { pageId: string | null; open: boolean }

export const CLOSED: Disclosure = { pageId: null, open: false }

export const isOpenFor = (disclosure: Disclosure, pageId: string): boolean =>
  disclosure.pageId === pageId && disclosure.open

export const toggledFor = (pageId: string, open: boolean): Disclosure => ({ pageId, open })

/** The lists that hold issues only, whichever state they ask for. */
const ISSUE_LISTS: readonly List[] = ['open_issues', 'closed_issues']

/**
 * What a title search typed on a list asks (#249 review).
 *
 * The two search tabs keep their own kind and type. From any other list the
 * search is the contains one, of the type the list was showing: issues from the
 * issue lists — a search typed over open issues is about issues, and asking for
 * documents there would answer a question nobody asked — the chosen type from
 * the one other list that takes a type, and documents, the server's default,
 * from the lists that hold both.
 *
 * Never a state: the server's title search takes a type and no status, so open
 * and closed pages both answer, and the screen says so (`searchScopeKey`)
 * rather than carrying a filter that would narrow nothing.
 */
export const searchFrom = (view: ListView, term: string): ListView => ({
  list: searches(view.list) ? view.list : 'contains',
  type: ISSUE_LISTS.includes(view.list) ? 'issue' : takesType(view.list) ? view.type : 'document',
  term: term.trim(),
})

/** The search box's name on a list: what a search typed there would look in. */
export const searchLabelKey = (view: ListView) => {
  const target = searchFrom(view, '')
  if (target.list === 'prefix') return target.type === 'issue' ? 'pages.prefixIssues' : 'pages.prefixDocuments'
  return target.type === 'issue' ? 'pages.containsIssues' : 'pages.containsDocuments'
}

/** Said over a search's results: which type was searched, and that open and closed both are. Nothing on another list. */
export const searchScopeKey = (view: ListView) =>
  searches(view.list) ? (view.type === 'issue' ? 'pages.scopeIssues' : 'pages.scopeDocuments') : null
