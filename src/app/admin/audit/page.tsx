'use client'

import Link from 'next/link'
import { useEffect } from 'react'

import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { formatMoment } from '@/lib/dates'
import { useLocale, useT } from '@/lib/locale'
import { unwrap, useListing } from '@/lib/use-listing'
import { useViewer } from '@/lib/viewer'

type EventRow = {
  occurredAt: string
  actorId: string
  targetMemberId: string
  action: string
}

/** One destruction: who asked, when, what was destroyed, and the job that did it. */
type AuditRow = {
  occurredAt: string
  actorId: string
  action: string
  objectId?: string | null
  jobId?: string | null
}

export default function Audit() {
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
  /**
   * The membership changes, a page at a time, by the rules every paged list on
   * these screens follows (`listing.ts`): *More* appends, a reload replaces, and
   * an answer to a list no longer on screen is dropped. The only reload here is
   * the viewer changing, so there is no action to hold back; the hook still
   * keeps a second click from asking for the same page twice.
   */
  const events = useListing<EventRow>('membership changes')
  const { reload: reloadEvents } = events
  /**
   * The destructions, by the same rules and through a hook of their own, so
   * each list keeps its own cursor and its own error: one failing neither hides
   * nor overwrites what the other says.
   */
  const purges = useListing<AuditRow>('destroyed content')
  const { reload: reloadPurges } = purges

  useEffect(() => {
    if (viewer?.role !== 'admin') return
    void reloadEvents(async (cursor) => {
      const data = unwrap(
        'listMembershipEvents',
        await client.queries.listMembershipEvents({ limit: 100, ...(cursor ? { cursor } : {}) }),
      )
      return { items: data.items as EventRow[], cursor: data.cursor }
    })
  }, [viewer, reloadEvents])

  useEffect(() => {
    if (viewer?.role !== 'admin') return
    void reloadPurges(async (cursor) => {
      const data = unwrap(
        'listAuditEvents',
        await client.queries.listAuditEvents({ limit: 100, ...(cursor ? { cursor } : {}) }),
      )
      return { items: data.items as AuditRow[], cursor: data.cursor }
    })
  }, [viewer, reloadPurges])

  if (viewer?.role !== 'admin') {
    return (
      <main className="shell">
        <p>This screen is for administrators.</p>
        <Link href="/">Back</Link>
      </main>
    )
  }

  return (
    <Chrome title="Audit" wide>
      <section>
        {/* Written in the same transaction as the change it describes, so this is
            the record of who did what — not a log that could have been dropped. */}
        <h2>Membership</h2>
        <p className="lede">Every membership change, as it happened.</p>

        {events.reloading ? <p className="hint">{t('common.loading')}</p> : null}
        {/* Empty is "nothing yet" only at the end: a page can hold no rows and
            still have a cursor after it. */}
        {events.items.length === 0 && events.ended && !events.reloading && !events.shown.stale ? (
          <p className="hint">Nothing yet.</p>
        ) : null}
        <ul className="rows">
          {events.items.map((entry) => (
            <li key={`${entry.occurredAt}-${entry.targetMemberId}`}>
              <span className="hint">{formatMoment(entry.occurredAt, locale)}</span>
              <span>
                <strong>{entry.action}</strong> {entry.targetMemberId}
              </span>
              <span className="hint">by {entry.actorId}</span>
            </li>
          ))}
        </ul>
        {events.shown.list.cursor && !events.shown.stale ? (
          /* While a cursor exists the list is not complete, and says so: a change
             that is not shown must not read as one that did not happen. */
          <p className="hint">
            Older changes are not shown yet; this list is not complete.{' '}
            <button type="button" disabled={!events.canMore} onClick={() => void events.loadMore()}>
              {t('pages.more')}
            </button>
          </p>
        ) : null}
        {events.shown.stale ? (
          <p className="hint">
            {t('pages.stale')}{' '}
            <button type="button" disabled={events.reloading} onClick={events.retry}>
              {t('common.retry')}
            </button>
          </p>
        ) : null}
        {events.error ? <p className="error">{events.error}</p> : null}
      </section>

      <section>
        {/* Written by the purge's own transaction, for the same reason: a record
            of a destruction that can fail to be written is not a record of it. */}
        <h2>Destroyed content</h2>
        {/* Nothing writes here since the purge went with the model before the
            wiki (#159), so the list is history, and says so rather than reading
            as a record still being kept (#143). */}
        <p className="lede">
          Every purge carried out before purging was removed. Nothing purges any more: deleting a page
          keeps its revisions, its comments and its files, so no new row is written here. For what
          should never have been stored — a credential, which is to be rotated; anything else in a
          page, which no operation here removes; a file on a page, which only somebody with access to
          the account can remove from the bucket — see{' '}
          <em>Content that should never have been stored</em> in SETUP.
        </p>

        {purges.reloading ? <p className="hint">{t('common.loading')}</p> : null}
        {/* Empty is "nothing destroyed" only at the end: a page can hold no rows
            and still have a cursor after it. */}
        {purges.items.length === 0 && purges.ended && !purges.reloading && !purges.shown.stale ? (
          <p className="hint">Nothing was destroyed here before purging was removed.</p>
        ) : null}
        <ul className="rows">
          {purges.items.map((entry) => (
            <li key={`${entry.occurredAt}-${entry.objectId ?? ''}`}>
              <span className="hint">{formatMoment(entry.occurredAt, locale)}</span>
              <span>
                <strong>{entry.action}</strong> {entry.objectId}
              </span>
              <span className="hint">by {entry.actorId}</span>
              {/* The job carried out what the request could not bound: every
                  stored version of every artifact, and every revision's body. */}
              {entry.jobId ? <span className="hint">job {entry.jobId}</span> : null}
            </li>
          ))}
        </ul>
        {purges.shown.list.cursor && !purges.shown.stale ? (
          /* While a cursor exists the list is not complete, and says so: a purge
             that is not shown must not read as one that did not happen. */
          <p className="hint">
            Older purges are not shown yet; this list is not complete.{' '}
            <button type="button" disabled={!purges.canMore} onClick={() => void purges.loadMore()}>
              {t('pages.more')}
            </button>
          </p>
        ) : null}
        {purges.shown.stale ? (
          <p className="hint">
            {t('pages.stale')}{' '}
            <button type="button" disabled={purges.reloading} onClick={purges.retry}>
              {t('common.retry')}
            </button>
          </p>
        ) : null}
        {purges.error ? <p className="error">{purges.error}</p> : null}
        <p className="hint">
          A purge destroys what a file’s revisions said and leaves the revisions standing, so this
          row is where the destruction itself is written down. <strong>Nothing purges the purges</strong>
          : no operation in this system deletes a row from this list, and the function that reads it
          holds no permission to write one. Without that, everything a purge claims about history
          would be a claim rather than a property.
        </p>
        <p className="hint">
          A row is written by the transaction that made the content unreachable. Destroying the
          stored bytes is the job’s work and happens after, so the moment here is when the purge was
          asked for and granted — not when the last version left storage.
        </p>
        <p className="hint">
          There is no title here on purpose: a title is one of the things a purge destroys, and a
          row naming what the file used to be called would be a copy of the thing it was destroyed
          for.
        </p>
      </section>

      <Link href="/">{t('common.back')}</Link>
    </Chrome>
  )
}
