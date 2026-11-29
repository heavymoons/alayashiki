'use client'

import Link from 'next/link'

import type { Schema } from '../../amplify/data/schema'
import { formatMoment } from './dates'
import { formatSize } from './list-view'
import { IssueIcon } from './issue-icon'
import { useLocale, useT } from './locale'
import { readableSnippet } from './page-snippet'
import { pageHref } from './pages'

export type PageSummary = NonNullable<Schema['PageSummary']['type']>

/**
 * Pages as a listing shows them: never a body, and linked by id.
 *
 * By id because a listing holds deleted pages too (`recent`), whose title no
 * longer answers, and because a title written again later belongs to another
 * page than the row that was listed.
 */
export const PageRows = ({
  pages,
  time = 'updated',
}: {
  pages: readonly PageSummary[]
  /**
   * Which time each row shows: when it last changed, or — on the `active`
   * list (#266) — when it was last created, edited or marked useful, which is
   * the order that list is in. A page the sweep has not reached yet has no
   * `lastActiveAt`, and shows its `updatedAt`, which is what it is listed by.
   */
  time?: 'updated' | 'active'
}) => {
  const t = useT()
  const locale = useLocale()
  return (
    // The title's link covers its row (`.pages .title::after`): the whole row is
    // the thing to press, and still one stop for a keyboard.
    <ul className="notes pages">
      {pages.map((page) => {
        // The snippet as words rather than markup (#254); what is stored is unchanged.
        const snippet = page.snippet ? readableSnippet(page.snippet) : ''
        return (
          <li key={page.pageId}>
            <div className="row wrap">
              <Link href={pageHref({ by: 'id', pageId: page.pageId })} className="title">
                {page.type === 'issue' ? (
                  <>
                    <IssueIcon closed={page.status !== 'active'} label={t(page.status === 'active' ? 'page.issueOpen' : 'page.issueClosed')} />
                    <span className="visually-hidden">{t(page.status === 'active' ? 'page.issueOpen' : 'page.issueClosed')}: </span>
                  </>
                ) : null}
                {page.type === 'issue' && page.issueNumber ? <span className="number">#{page.issueNumber}</span> : null}
                {page.title}
              </Link>
              <span className={`badge ${page.status}`}>{page.type}</span>
              {page.status !== 'active' ? <span className="badge">{page.type === 'issue' ? t('page.issueClosed') : page.status}</span> : null}
              {page.deleted ? <span className="badge gone">{t('pages.deleted')}</span> : null}
            </div>
            {snippet ? <p className="hint snippet">{snippet}</p> : null}
            <div className="row wrap hint">
              <time>{formatMoment(time === 'active' ? (page.lastActiveAt ?? page.updatedAt) : page.updatedAt, locale)}</time>
              <span>{formatSize(page.contentBytes, { bytes: t('pages.bytes'), kilobytes: t('pages.kilobytes') })}</span>
              {page.activeCommentCount > 0 ? (
                <span>
                  {page.activeCommentCount} {t('page.commentCount')}
                </span>
              ) : null}
            </div>
          </li>
        )
      })}
    </ul>
  )
}

/**
 * Pages as a column beside a page names them (#249): the title to follow, and
 * whether it is an issue or closed — what decides which one to open next. The
 * rest of what `PageRows` says is a click away.
 */
export const PageLinks = ({ pages }: { pages: readonly PageSummary[] }) => {
  const t = useT()
  return (
    <ul className="link-list">
      {pages.map((page) => (
        <li key={page.pageId}>
          <Link href={pageHref({ by: 'id', pageId: page.pageId })}>
            {page.type === 'issue' ? (
                  <>
                    <IssueIcon closed={page.status !== 'active'} label={t(page.status === 'active' ? 'page.issueOpen' : 'page.issueClosed')} />
                    <span className="visually-hidden">{t(page.status === 'active' ? 'page.issueOpen' : 'page.issueClosed')}: </span>
                  </>
                ) : null}
            {page.type === 'issue' && page.issueNumber ? <span className="number">#{page.issueNumber}</span> : null}
            {page.title}
          </Link>
          {page.status !== 'active' ? <span className="badge">{page.type === 'issue' ? t('page.issueClosed') : page.status}</span> : null}
          {page.deleted ? <span className="badge gone">{t('pages.deleted')}</span> : null}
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
