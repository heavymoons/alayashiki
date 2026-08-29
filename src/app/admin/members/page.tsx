'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { client } from '@/lib/client'
import { t } from '@/lib/i18n'
import { loadSession } from '@/lib/session'
import type { Session } from '@/lib/session'

type MemberRow = {
  memberId: string
  email?: string | null
  role: string
  status: string
  createdAt: string
}

type PendingRow = { username: string; email?: string | null; requestedAt?: string | null }

export default function Members() {
  const [session, setSession] = useState<Session>({ kind: 'loading' })
  const [members, setMembers] = useState<MemberRow[]>([])
  const [pending, setPending] = useState<PendingRow[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    loadSession().then(async (found) => {
      setSession(found)
      if (found.kind === 'signedIn' && found.viewer?.role === 'admin') await load()
    })
  }, [])

  const load = async () => {
    const { data, errors } = await client.queries.listMembers()
    if (errors?.length) {
      setError(errors[0]?.message ?? 'listMembers failed')
      return
    }
    setMembers((data?.members ?? []) as MemberRow[])
    setPending((data?.pending ?? []) as PendingRow[])
  }

  const act = async (run: () => Promise<{ errors?: readonly { message: string }[] }>) => {
    setError(null)
    setBusy(true)
    try {
      const { errors } = await run()
      if (errors?.length) {
        setError(errors[0]?.message ?? 'the operation failed')
        return
      }
      await load()
    } finally {
      setBusy(false)
    }
  }

  if (session.kind === 'loading') {
    return (
      <main className="shell">
        <p>{t('common.loading')}</p>
      </main>
    )
  }

  if (session.kind !== 'signedIn' || !session.viewer) {
    return (
      <main className="shell">
        <h1>{t('nav.members')}</h1>
        <p>{session.kind === 'failed' ? session.message : 'No session in this tab.'}</p>
        <Link href="/">{t('auth.signIn')}</Link>
      </main>
    )
  }

  if (session.viewer.role !== 'admin') {
    return (
      <main className="shell">
        <h1>{t('nav.members')}</h1>
        {/* Membership is the only boundary here; managing it is the only thing
            being an administrator means. */}
        <p>Managing membership is for administrators.</p>
        <Link href="/">{t('common.back')}</Link>
      </main>
    )
  }

  const viewer = session.viewer

  return (
    <main className="shell wide">
      <header className="bar">
        <h1>{t('nav.members')}</h1>
        <Link href="/admin/audit">Audit</Link>
      </header>

      <section>
        <h2>Waiting for approval</h2>
        {pending.length === 0 ? (
          <p className="hint">Nobody is waiting.</p>
        ) : (
          <ul className="rows">
            {pending.map((person) => (
              <li key={person.username}>
                <span>{person.email || person.username}</span>
                <span className="hint">
                  {person.requestedAt ? new Date(person.requestedAt).toLocaleString() : ''}
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => act(() => client.mutations.approveMember({ username: person.username }))}
                >
                  Approve
                </button>
              </li>
            ))}
          </ul>
        )}
        <p className="hint">
          Until approved, an account holds no token and reaches nothing. No mail is sent — approval
          happens here.
        </p>
      </section>

      <section>
        <h2>Members</h2>
        <ul className="rows">
          {members.map((member) => (
            <li key={member.memberId}>
              <span>
                {member.email || member.memberId}
                {member.memberId === viewer.memberId ? ' (you)' : ''}
              </span>
              <span className="hint">
                {member.role}
                {member.status === 'banned' ? ' · banned' : ''}
              </span>
              {member.status === 'banned' ? null : (
                <>
                  <button
                    type="button"
                    disabled={busy || member.memberId === viewer.memberId}
                    onClick={() =>
                      act(() =>
                        client.mutations.setMemberRole({
                          memberId: member.memberId,
                          role: member.role === 'admin' ? 'member' : 'admin',
                        }),
                      )
                    }
                  >
                    {member.role === 'admin' ? 'Demote' : 'Promote'}
                  </button>
                  <button
                    type="button"
                    disabled={busy || member.memberId === viewer.memberId}
                    onClick={() => act(() => client.mutations.banMember({ memberId: member.memberId }))}
                  >
                    Ban
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
        <p className="hint">
          A ban takes effect on the next request, not when a token expires, and revokes that
          member’s API keys. It does not touch what they wrote: the revisions stay.
        </p>
      </section>

      {error ? <p className="error">{error}</p> : null}
      <Link href="/">{t('common.back')}</Link>
    </main>
  )
}
