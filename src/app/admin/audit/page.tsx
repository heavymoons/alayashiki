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

export default function Audit() {
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
  const [events, setEvents] = useState<EventRow[]>([])
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (viewer?.role !== 'admin') return
    void (async () => {
        const { data, errors } = await client.queries.listMembershipEvents({ limit: 100 })
        if (errors?.length) setError(errors[0]?.message ?? 'listMembershipEvents failed')
        else setEvents((data?.items ?? []) as EventRow[])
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
      {/* Written in the same transaction as the change it describes, so this is
          the record of who did what — not a log that could have been dropped. */}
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

      {error ? <p className="error">{error}</p> : null}
      <Link href="/">{t('common.back')}</Link>
    </Chrome>
  )
}
