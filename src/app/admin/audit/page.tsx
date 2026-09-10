'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { formatMoment } from '@/lib/dates'
import { useLocale, useT } from '@/lib/locale'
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
  const [events, setEvents] = useState<EventRow[]>([])
  const [purges, setPurges] = useState<AuditRow[]>([])
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (viewer?.role !== 'admin') return
    void (async () => {
        const { data, errors } = await client.queries.listMembershipEvents({ limit: 100 })
        if (errors?.length) setError(errors[0]?.message ?? 'listMembershipEvents failed')
        else setEvents((data?.items ?? []) as EventRow[])

        const destroyed = await client.queries.listAuditEvents({ limit: 100 })
        if (destroyed.errors?.length) {
          setError(destroyed.errors[0]?.message ?? 'listAuditEvents failed')
        } else setPurges((destroyed.data?.items ?? []) as AuditRow[])
    })()
  }, [viewer])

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

        {events.length === 0 ? <p className="hint">Nothing yet.</p> : null}
        <ul className="rows">
          {events.map((entry) => (
            <li key={`${entry.occurredAt}-${entry.targetMemberId}`}>
              <span className="hint">{formatMoment(entry.occurredAt, locale)}</span>
              <span>
                <strong>{entry.action}</strong> {entry.targetMemberId}
              </span>
              <span className="hint">by {entry.actorId}</span>
            </li>
          ))}
        </ul>
      </section>

      <section>
        {/* Written by the purge's own transaction, for the same reason: a record
            of a destruction that can fail to be written is not a record of it. */}
        <h2>Destroyed content</h2>
        <p className="lede">Every purge, as it happened.</p>

        {purges.length === 0 ? <p className="hint">Nothing has been destroyed here.</p> : null}
        <ul className="rows">
          {purges.map((entry) => (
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

      {error ? <p className="error">{error}</p> : null}
      <Link href="/">{t('common.back')}</Link>
    </Chrome>
  )
}
