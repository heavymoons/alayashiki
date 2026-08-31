'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { client } from '@/lib/client'
import { t } from '@/lib/i18n'
import { useViewer } from '@/lib/viewer'

type EventRow = {
  occurredAt: string
  actorId: string
  targetMemberId: string
  action: string
}

export default function Audit() {
  const viewer = useViewer()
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
      <main className="page">
        <p>This screen is for administrators.</p>
        <Link href="/">Back</Link>
      </main>
    )
  }

  return (
    <main className="shell wide">
      <header className="bar">
        <h1>Audit</h1>
        <Link href="/admin/members">Members</Link>
      </header>

      {/* Written in the same transaction as the change it describes, so this is
          the record of who did what — not a log that could have been dropped. */}
      <p className="lede">Every membership change, as it happened.</p>

      {events.length === 0 ? <p className="hint">Nothing yet.</p> : null}
      <ul className="rows">
        {events.map((entry) => (
          <li key={`${entry.occurredAt}-${entry.targetMemberId}`}>
            <span className="hint">{new Date(entry.occurredAt).toLocaleString()}</span>
            <span>
              <strong>{entry.action}</strong> {entry.targetMemberId}
            </span>
            <span className="hint">by {entry.actorId}</span>
          </li>
        ))}
      </ul>

      {error ? <p className="error">{error}</p> : null}
      <Link href="/">{t('common.back')}</Link>
    </main>
  )
}
