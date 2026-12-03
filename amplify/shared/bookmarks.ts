/**
 * The parts of bookmarks (#307) that decide something without touching a
 * table: how many to read, what a cursor may say, and which titles a search
 * keeps. Kept apart from the handler so they can be tested without DynamoDB.
 */
import { normalizeName } from './keys'

/** The most bookmarks one call reads. The sidebar asks for a few, the list for a page. */
export const MAX_BOOKMARK_PAGE_SIZE = 50
export const DEFAULT_BOOKMARK_PAGE_SIZE = 25

/** A search term longer than any title is a mistake rather than a search. */
export const MAX_BOOKMARK_SEARCH_LENGTH = 512

export const bookmarkLimit = (value: number | null | undefined): number => {
  if (value === null || value === undefined) return DEFAULT_BOOKMARK_PAGE_SIZE
  if (!Number.isInteger(value)) throw new Error('invalid: limit must be a whole number')
  return Math.min(Math.max(value, 1), MAX_BOOKMARK_PAGE_SIZE)
}

/** A page id as `newId` makes them. Anything else names no page this could have bookmarked. */
export const isPageId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/

/**
 * Where a listing continues: the last row's `bookmarkMemberSk`, and nothing
 * else.
 *
 * The cursor never carries the partition. The handler rebuilds the start key
 * from the caller's own subject, so a cursor edited by hand can only move
 * within the caller's own bookmarks — never into somebody else's.
 */
export const parseBookmarkCursor = (cursor: string | null | undefined): { createdAt: string; pageId: string } | null => {
  if (cursor === null || cursor === undefined || cursor === '') return null
  const hash = cursor.lastIndexOf('#')
  const createdAt = hash > 0 ? cursor.slice(0, hash) : ''
  const pageId = hash > 0 ? cursor.slice(hash + 1) : ''
  if (!ISO_TIME.test(createdAt) || !isPageId(pageId)) {
    throw new Error('invalid: this cursor is not one listMyBookmarks handed back')
  }
  return { createdAt, pageId }
}

/** The search term, normalised as titles are, or null when there is none. */
export const bookmarkSearchTerm = (contains: string | null | undefined): string | null => {
  if (contains === null || contains === undefined) return null
  if (contains.length > MAX_BOOKMARK_SEARCH_LENGTH) {
    throw new Error(`invalid: a search term may be at most ${MAX_BOOKMARK_SEARCH_LENGTH} characters`)
  }
  const term = normalizeName(contains)
  return term === '' ? null : term
}

/** Whether a title contains the term, ignoring case and width as titles do. */
export const titleMatches = (title: string, term: string | null): boolean =>
  term === null || normalizeName(title).includes(term)
