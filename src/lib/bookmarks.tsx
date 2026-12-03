'use client'

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'

import { applyOverlay, type BookmarkRow, type OverlayEntry } from './bookmark-overlay'
import { client } from './client'
import { IssueIcon } from './issue-icon'
import { GuardedLink as Link } from './leave-guard'
import { useT } from './locale'
import { pageHref } from './pages'
import { unwrap, useListing, type Fetcher } from './use-listing'

export { applyOverlay, type BookmarkRow } from './bookmark-overlay'

/**
 * Said on `window` whenever this tab adds or removes a bookmark (#307), so the
 * side bar's few, drawn by another component, follow without a reload.
 */
export const BOOKMARKS_CHANGED = 'alayashiki:bookmarks-changed'

/**
 * This tab's own changes, laid over what the server lists.
 *
 * A listing reads a secondary index, which can trail a write: read right after
 * a toggle it may still hold a removed bookmark or lack an added one, and a
 * list loaded once would keep showing that. So each change made here is kept
 * for a while and applied to every list drawn, and `BOOKMARKS_CHANGED` is said
 * again a few times after it so the lists read again. Entries expire; from then
 * on what is shown is the server's alone, by when the index has long caught up.
 */
/** How long a change is laid over the server's answer. */
export const OVERLAY_MS = 30_000

/** When the lists are read again after a change; the last falls after it has expired. */
export const REREAD_AFTER_MS = [1_000, 3_000, 8_000, OVERLAY_MS + 1_000] as const

const overlay = new Map<string, OverlayEntry>()
let overlayVersion = 0
const overlayListeners = new Set<() => void>()

const overlayChanged = () => {
  overlayVersion += 1
  for (const listener of overlayListeners) listener()
  window.dispatchEvent(new Event(BOOKMARKS_CHANGED))
}

/**
 * Records a change this tab made, so every list shows it at once, and has the
 * lists read again until the index has it. The latest change of a page wins,
 * so add-remove-add in quick succession shows the last.
 */
export const recordBookmark = (pageId: string, bookmarked: boolean, row?: BookmarkRow) => {
  overlay.set(pageId, { bookmarked, row, at: Date.now() })
  overlayChanged()
  for (const delay of REREAD_AFTER_MS) {
    setTimeout(() => {
      const now = Date.now()
      for (const [id, entry] of overlay) if (now - entry.at >= OVERLAY_MS) overlay.delete(id)
      overlayChanged()
    }, delay)
  }
}

const subscribeOverlay = (listener: () => void) => {
  overlayListeners.add(listener)
  return () => {
    overlayListeners.delete(listener)
  }
}

/** The overlay as of now, re-rendering whenever it changes. */
export const useBookmarkOverlay = (): ReadonlyMap<string, OverlayEntry> => {
  useSyncExternalStore(subscribeOverlay, () => overlayVersion, () => 0)
  return overlay
}

/** One page of the caller's bookmarks; with a term, only titles containing it. */
export const bookmarkFetcher =
  (limit: number, contains = ''): Fetcher<BookmarkRow> =>
  async (cursor) => {
    const data = unwrap(
      'listMyBookmarks',
      await client.queries.listMyBookmarks({
        limit,
        ...(contains ? { contains } : {}),
        ...(cursor ? { cursor } : {}),
      }),
    )
    return { items: data.items.filter((row): row is BookmarkRow => Boolean(row)), cursor: data.cursor }
  }

/**
 * Bookmark or unbookmark the page on screen. Its own state, apart from the
 * page's: whose bookmark it is is the reader's, and reading the page again
 * would tell nothing about it.
 */
export const BookmarkToggle = ({
  page,
}: {
  /** The page on screen, as an added bookmark is shown until the list has it. */
  page: Pick<BookmarkRow, 'pageId' | 'title' | 'type' | 'status' | 'issueNumber'>
}) => {
  const t = useT()
  const { pageId } = page
  const [marked, setMarked] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Bumped to ask again after the first answer failed.
  const [asks, setAsks] = useState(0)

  useEffect(() => {
    let current = true
    setMarked(null)
    setError(null)
    void (async () => {
      try {
        const answer = unwrap('pageBookmarked', await client.queries.pageBookmarked({ pageId }))
        if (current) setMarked(Boolean(answer))
      } catch (cause) {
        console.error('pageBookmarked failed', cause)
        if (current) setError(cause instanceof Error ? cause.message : 'pageBookmarked failed')
      }
    })()
    return () => {
      current = false
    }
  }, [pageId, asks])

  const toggle = async () => {
    if (marked === null) return
    setBusy(true)
    setError(null)
    try {
      const { data, errors } = await client.mutations.setPageBookmark({ pageId, bookmarked: !marked })
      if (errors?.length) {
        console.error('setPageBookmark failed', errors)
        setError(errors[0]?.message ?? 'setPageBookmark failed')
      } else {
        const now = Boolean(data)
        setMarked(now)
        recordBookmark(
          pageId,
          now,
          now
            ? {
                pageId,
                title: page.title,
                type: page.type ?? null,
                status: page.status ?? null,
                issueNumber: page.issueNumber ?? null,
                deleted: false,
                gone: false,
                bookmarkedAt: new Date().toISOString(),
              }
            : undefined,
        )
      }
    } catch (cause) {
      console.error('setPageBookmark threw', cause)
      setError(cause instanceof Error ? cause.message : 'setPageBookmark failed')
    } finally {
      setBusy(false)
    }
  }

  const retryingLoad = marked === null && error !== null
  return (
    <>
      <button
        type="button"
        className="bookmark-star"
        aria-label={t(retryingLoad ? 'common.retry' : 'page.bookmark')}
        title={t(retryingLoad ? 'common.retry' : marked ? 'page.unbookmark' : 'page.bookmark')}
        aria-pressed={marked ?? undefined}
        disabled={busy || (marked === null && !retryingLoad)}
        onClick={() => {
          if (retryingLoad) setAsks((count) => count + 1)
          else void toggle()
        }}
      >
        <span aria-hidden="true">{marked ? '★' : '☆'}</span>
      </button>
      {error ? (
        <span role="alert" className="hint bookmark-star-error">
          {error}
        </span>
      ) : null}
    </>
  )
}

/** A bookmark's title as a list shows it: a page that is gone has only its mark left. */
export const BookmarkTitle = ({ row }: { row: BookmarkRow }) => {
  const t = useT()
  if (row.gone) return <span className="hint">{t('bookmarks.gone')}</span>
  const closed = row.status !== 'active'
  return (
    <Link href={pageHref({ by: 'id', pageId: row.pageId })} className="title">
      {row.type === 'issue' ? (
        <>
          <IssueIcon closed={closed} label={t(closed ? 'page.issueClosed' : 'page.issueOpen')} />
          <span className="visually-hidden">{t(closed ? 'page.issueClosed' : 'page.issueOpen')}: </span>
        </>
      ) : null}
      {row.type === 'issue' && row.issueNumber ? <span className="number">#{row.issueNumber}</span> : null}
      {row.title}
    </Link>
  )
}

const SIDE_COUNT = 5

/**
 * The newest few bookmarks, for the side bar, and the way to the rest. Read
 * again whenever this tab changes one.
 */
export const SideBookmarks = () => {
  const t = useT()
  const listing = useListing<BookmarkRow>('bookmarks')
  const { reload } = listing
  const entries = useBookmarkOverlay()
  // Read with room for the ones this tab removed, so a few are still left to show once they are hidden.
  const load = useCallback(() => void reload(bookmarkFetcher(SIDE_COUNT + 5)), [reload])
  const rows = applyOverlay(listing.items, entries).slice(0, SIDE_COUNT)

  useEffect(() => {
    load()
    window.addEventListener(BOOKMARKS_CHANGED, load)
    return () => window.removeEventListener(BOOKMARKS_CHANGED, load)
  }, [load])

  return (
    <section className="side-bookmarks" aria-label={t('nav.bookmarks')}>
      <h2 className="side-heading">{t('nav.bookmarks')}</h2>
      {listing.error ? (
        <p role="alert" className="hint">
          {listing.error}{' '}
          <button type="button" onClick={listing.retry}>
            {t('common.retry')}
          </button>
        </p>
      ) : null}
      {rows.length ? (
        <ul className="side-list">
          {rows.map((row) => (
            <li key={row.pageId}>
              <BookmarkTitle row={row} />
            </li>
          ))}
        </ul>
      ) : !listing.reloading && !listing.error ? (
        <p className="hint">{t('bookmarks.sideEmpty')}</p>
      ) : null}
      <Link href="/bookmarks">{t('bookmarks.all')}</Link>
    </section>
  )
}
