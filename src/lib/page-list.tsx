'use client'

import Link from 'next/link'

import type { Schema } from '../../amplify/data/resource'
import { formatMoment } from './dates'
import { useLocale, useT } from './locale'
import { pageHref } from './pages'

export type PageSummary = NonNullable<Schema['PageSummary']['type']>

/**
 * Pages as a listing shows them: never a body, and linked by id.
 *
 * By id because a listing holds deleted pages too (`recent`), whose title no
 * longer answers, and because a title written again later belongs to another
 * page than the row that was listed.
 */
export const PageRows = ({ pages }: { pages: readonly PageSummary[] }) => {
  const t = useT()
  const locale = useLocale()
  return (
    <ul className="notes pages">
      {pages.map((page) => (
        <li key={page.pageId}>
          <div className="row wrap">
            <Link href={pageHref({ by: 'id', pageId: page.pageId })} className="title">
              {page.type === 'issue' && page.issueNumber ? `#${page.issueNumber} ` : ''}
              {page.title}
            </Link>
            <span className={`badge ${page.status}`}>{page.type}</span>
            {page.status !== 'active' ? <span className="badge">{page.status}</span> : null}
            {page.deleted ? <span className="badge gone">{t('pages.deleted')}</span> : null}
          </div>
          {page.snippet ? <p className="hint">{page.snippet}</p> : null}
          <div className="row wrap hint">
            <time>{formatMoment(page.updatedAt, locale)}</time>
            <span>{page.contentBytes} bytes</span>
            {page.activeCommentCount > 0 ? (
              <span>
                {page.activeCommentCount} {t('page.commentCount')}
              </span>
            ) : null}
          </div>
        </li>
      ))}
    </ul>
  )
}

/** The end of a list, *More*, or the way back from a failed reload. */
export const ListFooter = ({
  listing,
}: {
  /** What `useListing` answers, as far as a footer reads it. */
  listing: {
    items: readonly unknown[]
    ended: boolean
    reloading: boolean
    error: string | null
    canMore: boolean
    shown: { stale: boolean; list: { cursor: string | null } }
    loadMore: () => Promise<void>
    retry: () => void
  }
}) => {
  const t = useT()
  return (
    <>
      {listing.items.length === 0 && listing.ended && !listing.reloading && !listing.shown.stale ? (
        <p className="hint">{t('pages.none')}</p>
      ) : null}
      {listing.shown.list.cursor && !listing.shown.stale ? (
        <button type="button" disabled={!listing.canMore} onClick={() => void listing.loadMore()}>
          {t('pages.more')}
        </button>
      ) : null}
      {listing.shown.stale ? (
        <p className="hint">
          {t('pages.stale')}{' '}
          <button type="button" disabled={listing.reloading} onClick={listing.retry}>
            {t('common.retry')}
          </button>
        </p>
      ) : null}
      {listing.error ? <p className="error">{listing.error}</p> : null}
    </>
  )
}
