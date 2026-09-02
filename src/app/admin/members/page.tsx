'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { formatMoment } from '@/lib/dates'
import { useLocale, useT } from '@/lib/locale'
import { useViewer } from '@/lib/viewer'

type MemberRow = {
  memberId: string
  email?: string | null
  role: string
  status: string
  createdAt: string
}

type PendingRow = { username: string; email?: string | null; requestedAt?: string | null }

export default function Members() {
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
  const [members, setMembers] = useState<MemberRow[]>([])
  const [pending, setPending] = useState<PendingRow[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (viewer?.role !== 'admin') return
    void (async () => {
await load()
    })()
  }, [viewer])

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

  if (!viewer) {
    return (
      <main className="shell">
        <p>
          Your account exists but has not been admitted to this workspace yet. An administrator
          approves it from the members screen; nothing here answers until then.
        </p>
        <Link href="/">Back</Link>
      </main>
    )
  }

  if (viewer.role !== 'admin') {
    return (
      <main className="shell">
        <p>This screen is for administrators.</p>
        <Link href="/">Back</Link>
      </main>
    )
  }


  return (
    <Chrome title={t('nav.members')} wide>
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
                  {person.requestedAt ? formatMoment(person.requestedAt, locale) : ''}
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
    </Chrome>
  )
}
