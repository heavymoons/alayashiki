import type { Schema } from '../../amplify/data/schema'
import { normalizeName } from '../../amplify/shared/keys'

export type BookmarkRow = NonNullable<Schema['BookmarkRow']['type']>
export type OverlayEntry = { bookmarked: boolean; row?: BookmarkRow; at: number }

/**
 * The rows to show: the server's, less what this tab removed, with what it
 * added and the server does not list yet put first. An added row is shown only
 * when it matches the search on screen, as the server would have filtered it.
 */
export const applyOverlay = (
  rows: readonly BookmarkRow[],
  entries: ReadonlyMap<string, OverlayEntry>,
  contains = '',
): BookmarkRow[] => {
  // Expired entries are dropped by the timers `recordBookmark` sets, not here, so drawing stays pure.
  const live = [...entries]
  if (live.length === 0) return [...rows]
  const removed = new Set(live.filter(([, entry]) => !entry.bookmarked).map(([pageId]) => pageId))
  const shown = rows.filter((row) => !removed.has(row.pageId))
  const listed = new Set(shown.map((row) => row.pageId))
  const term = normalizeName(contains)
  const added = live
    .flatMap(([pageId, entry]) => (entry.bookmarked && entry.row && !listed.has(pageId) ? [entry.row] : []))
    .filter((row) => term === '' || normalizeName(row.title).includes(term))
    .sort((a, b) => b.bookmarkedAt.localeCompare(a.bookmarkedAt))
  return [...added, ...shown]
}
