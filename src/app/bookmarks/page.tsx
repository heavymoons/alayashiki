'use client'

import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { Suspense, useEffect, useState } from 'react'

import {
  BookmarkTitle,
  applyOverlay,
  bookmarkFetcher,
  recordBookmark,
  useBookmarkOverlay,
  type BookmarkRow,
} from '@/lib/bookmarks'
import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { formatMoment } from '@/lib/dates'
import { useLocale, useT } from '@/lib/locale'
import { ListFooter } from '@/lib/page-list'
import { readUntilFound } from '@/lib/read-until-found'
import { useListing, type Fetcher } from '@/lib/use-listing'
import { useViewer } from '@/lib/viewer'

const PAGE_SIZE = 50

/**
 * The most calls one search or *More* makes to find a match. A search filters
 * after reading, so an answer can be empty and still carry a cursor; as with
 * the title search on the Pages screen, asking on a few times keeps a person
 * from seeing nothing but *More* when matches lie further on.
 */
const SEARCH_CALLS = 5

const fetcherFor = (term: string): Fetcher<BookmarkRow> => {
  const ask = bookmarkFetcher(PAGE_SIZE, term)
  return term ? (cursor) => readUntilFound(ask, cursor, SEARCH_CALLS) : ask
}

/**
 * The reader's own bookmarks, newest first (#307), searched by title. Nobody
 * else's: the server answers only for the caller.
 */
export default function Bookmarks() {
  // `useSearchParams` suspends while the page is prerendered; the screen is
  // drawn in the browser, where the query is known.
  return (
    <Suspense fallback={null}>
      <BookmarksBody />
    </Suspense>
  )
}

const BookmarksBody = () => {
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const path = usePathname()
  const params = useSearchParams()
  // The term lives in the address, so going back from a page opened here returns to this search.
  const term = (params.get('term') ?? '').trim()
  const [typed, setTyped] = useState(term)
  useEffect(() => setTyped(term), [term])
  const listing = useListing<BookmarkRow>('bookmarks', term)
  const { reload } = listing
  const [removing, setRemoving] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  /**
   * Removed from this screen. Hidden for as long as it is open rather than by
   * reading the list again, which would lose the pages loaded with *More* and
   * might still hold the row while the index catches up.
   */
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set())
  const entries = useBookmarkOverlay()
  const rows = applyOverlay(listing.items, entries, term).filter((row) => !removed.has(row.pageId))

  useEffect(() => {
    if (!viewer) return
    void reload(fetcherFor(term), term)
  }, [viewer, term, reload])

  const search = (event: React.FormEvent) => {
    event.preventDefault()
    const next = typed.trim()
    if (next === term) void reload(fetcherFor(next), next)
    else router.replace(next ? `${path}?term=${encodeURIComponent(next)}` : path, { scroll: false })
  }

  const remove = async (pageId: string) => {
    setRemoving(pageId)
    setError(null)
    try {
      const { errors } = await client.mutations.setPageBookmark({ pageId, bookmarked: false })
      if (errors?.length) {
        console.error('setPageBookmark failed', errors)
        setError(errors[0]?.message ?? 'setPageBookmark failed')
        return
      }
      setRemoved((before) => new Set(before).add(pageId))
      recordBookmark(pageId, false)
    } catch (cause) {
      console.error('setPageBookmark threw', cause)
      setError(cause instanceof Error ? cause.message : 'setPageBookmark failed')
    } finally {
      setRemoving(null)
    }
  }

  if (!viewer) {
    return (
      <main className="shell">
        <p>{t('common.notMember')}</p>
        <Link href="/">{t('common.back')}</Link>
      </main>
    )
  }

  return (
    <Chrome title={t('bookmarks.title')} wide>
      <p className="hint">{t('bookmarks.hint')}</p>
      <form role="search" onSubmit={search}>
        <div className="row">
          <input
            type="search"
            value={typed}
            aria-label={t('bookmarks.search')}
            placeholder={t('bookmarks.search')}
            className="grow"
            onChange={(event) => setTyped(event.target.value)}
          />
          <button type="submit" disabled={listing.reloading}>
            {t('pages.search')}
          </button>
        </div>
      </form>

      {error ? <p role="alert">{error}</p> : null}
      {listing.reloading ? <p className="hint">{t('common.loading')}</p> : null}
      <ul className="notes pages">
        {rows.map((row) => (
          <li key={row.pageId}>
            <div className="row wrap">
              <BookmarkTitle row={row} />
              {row.deleted && !row.gone ? <span className="badge gone">{t('pages.deleted')}</span> : null}
              <button
                type="button"
                className="quiet"
                disabled={removing !== null}
                onClick={() => void remove(row.pageId)}
              >
                {t('bookmarks.remove')}
              </button>
            </div>
            <div className="row wrap hint">
              <time>
                {t('bookmarks.added')} {formatMoment(row.bookmarkedAt, locale)}
              </time>
            </div>
          </li>
        ))}
      </ul>
      <ListFooter listing={{ ...listing, items: rows }} />
    </Chrome>
  )
}
