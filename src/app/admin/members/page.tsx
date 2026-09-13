'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'

import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { formatMoment } from '@/lib/dates'
import { useLocale, useT } from '@/lib/locale'
import { emptyListing, settle, type ListingAnswer, type MemberListing } from '@/lib/member-listing'
import { useViewer } from '@/lib/viewer'

type MemberRow = {
  memberId: string
  email?: string | null
  role: string
  status: string
  createdAt: string
}

type PendingRow = { username: string; email?: string | null; requestedAt?: string | null }

type Shown = MemberListing<MemberRow, PendingRow>
type Answer = ListingAnswer<MemberRow, PendingRow>

export default function Members() {
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
  const [listing, setListing] = useState<Shown>(() => emptyListing())
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [fetchingMore, setFetchingMore] = useState({ members: false, pending: false })
  /** Moved on by every reload; an answer carrying an older generation is dropped. */
  const generation = useRef(0)
  /** The cursor each list is fetching from, so a second click cannot ask for it again. */
  const paging = useRef<{ members: string | null; pending: string | null }>({
    members: null,
    pending: null,
  })

  useEffect(() => {
    if (viewer?.role !== 'admin') return
    void (async () => {
await reload()
    })()
  }, [viewer])

  const apply = (answer: Answer, startedUnder: number) => {
    const current = generation.current
    setListing((shown) => settle(shown, answer, startedUnder, current))
  }

  /** First pages of both lists, replacing both lists and both cursors. */
  const reload = async () => {
    const started = (generation.current += 1)
    const [members, pending] = await Promise.all([
      client.queries.listMembers({}),
      client.queries.listPendingSignUps({}),
    ])
    if (members.errors?.length) {
      setError(members.errors[0]?.message ?? 'listMembers failed')
      return
    }
    if (pending.errors?.length) {
      setError(pending.errors[0]?.message ?? 'listPendingSignUps failed')
      return
    }
    apply(
      {
        kind: 'reset',
        members: {
          items: (members.data?.items ?? []) as MemberRow[],
          cursor: members.data?.cursor,
        },
        pending: {
          items: (pending.data?.items ?? []) as PendingRow[],
          cursor: pending.data?.cursor,
        },
      },
      started,
    )
  }

  /** The next page of one list, added beneath what is already shown. */
  const loadMore = async (list: 'members' | 'pending') => {
    const cursor = listing[list].cursor
    // The same page twice adds the same rows twice, and a click landing before
    // the button re-renders as disabled is the ordinary way that happens.
    if (!cursor || busy || paging.current[list] === cursor) return
    // The generation of the list this cursor was read from, not the counter: a
    // reload that has already begun — with or without an action holding `busy` —
    // has moved the counter on, and this page belongs to the list it replaces.
    const started = listing.generation
    paging.current[list] = cursor
    setFetchingMore((flags) => ({ ...flags, [list]: true }))
    try {
      if (list === 'members') {
        const { data, errors } = await client.queries.listMembers({ cursor })
        if (errors?.length) {
          setError(errors[0]?.message ?? 'listMembers failed')
          return
        }
        const items = (data?.items ?? []) as MemberRow[]
        apply({ kind: 'append', list, page: { items, cursor: data?.cursor } }, started)
      } else {
        const { data, errors } = await client.queries.listPendingSignUps({ cursor })
        if (errors?.length) {
          setError(errors[0]?.message ?? 'listPendingSignUps failed')
          return
        }
        const items = (data?.items ?? []) as PendingRow[]
        apply({ kind: 'append', list, page: { items, cursor: data?.cursor } }, started)
      }
    } finally {
      paging.current[list] = null
      setFetchingMore((flags) => ({ ...flags, [list]: false }))
    }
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
      // A reload, not an append: what was approved, promoted or banned has to
      // come back as it now is, from the first page of both lists.
      await reload()
    } finally {
      setBusy(false)
    }
  }

  const { members, pending } = listing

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
        {pending.items.length === 0 ? (
          <p className="hint">Nobody is waiting.</p>
        ) : (
          <ul className="rows">
            {pending.items.map((person) => (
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
        {pending.cursor ? (
          /* Only while a cursor exists, and not while an action or its reload is
             in flight: a page asked for then belongs to the list being replaced. */
          <button
            type="button"
            disabled={busy || fetchingMore.pending}
            onClick={() => void loadMore('pending')}
          >
            More waiting
          </button>
        ) : null}
        <p className="hint">
          Until approved, an account holds no token and reaches nothing. No mail is sent — approval
          happens here.
        </p>
      </section>

      <section>
        <h2>Members</h2>
        {members.items.length === 0 ? (
          <p className="hint">Nobody is a member yet.</p>
        ) : (
          <ul className="rows">
            {members.items.map((member) => (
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
        )}
        {members.cursor ? (
          <button
            type="button"
            disabled={busy || fetchingMore.members}
            onClick={() => void loadMore('members')}
          >
            More members
          </button>
        ) : null}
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
