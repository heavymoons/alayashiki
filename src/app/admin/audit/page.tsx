'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { client } from '@/lib/client'
import { t } from '@/lib/i18n'
import { loadSession } from '@/lib/session'
import type { Session } from '@/lib/session'

type EventRow = {
  occurredAt: string
  actorId: string
  targetMemberId: string
  action: string
}

export default function Audit() {
  const [session, setSession] = useState<Session>({ kind: 'loading' })
  const [events, setEvents] = useState<EventRow[]>([])
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    loadSession().then(async (found) => {
      setSession(found)
      if (found.kind === 'signedIn' && found.viewer?.role === 'admin') {
        const { data, errors } = await client.queries.listMembershipEvents({ limit: 100 })
        if (errors?.length) setError(errors[0]?.message ?? 'listMembershipEvents failed')
        else setEvents((data?.items ?? []) as EventRow[])
      }
    })
  }, [])

  if (session.kind === 'loading') {
    return (
      <main className="shell">
        <p>{t('common.loading')}</p>
      </main>
    )
  }

  if (session.kind !== 'signedIn' || session.viewer?.role !== 'admin') {
    return (
      <main className="shell">
        <h1>Audit</h1>
        <p>This is for administrators.</p>
        <Link href="/">{t('common.back')}</Link>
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
