'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'

import { Chrome } from '@/lib/chrome'
import { client } from '@/lib/client'
import { formatMoment } from '@/lib/dates'
import { useLocale, useT } from '@/lib/locale'
import {
  canLoadMore,
  emptyListing,
  settle,
  type ListingAnswer,
  type MemberListing,
} from '@/lib/member-listing'
import {
  approveArgs,
  confirmText,
  canApprove,
  cancelConfirm,
  emptyPendingNote,
  noConfirming,
  pendingDisplay,
  resetConfirm,
  startConfirm,
  type Confirming,
} from '@/lib/pending-approval'
import { useViewer } from '@/lib/viewer'

type MemberRow = {
  memberId: string
  email?: string | null
  role: string
  status: string
  createdAt: string
}

type PendingRow = {
  username: string
  email?: string | null
  emailVerified?: boolean | null
  requestedAt?: string | null
}

type Shown = MemberListing<MemberRow, PendingRow>
type Answer = ListingAnswer<MemberRow, PendingRow>

export default function Members() {
  const viewer = useViewer()
  const t = useT()
  const locale = useLocale()
  const [listing, setListing] = useState<Shown>(() => emptyListing())
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  /** The waiting row asking "approve this address?", at most one. */
  const [confirming, setConfirming] = useState<Confirming>(noConfirming)
  /** A reload is in flight, whichever path began it: the viewer effect, an action or a retry. */
  const [reloading, setReloading] = useState(false)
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

  /**
   * First pages of both lists, replacing both lists and both cursors. If either
   * fails, the lists on screen are kept but marked stale, so More stops offering
   * pages that would be dropped and the screen offers to load them again.
   */
  const reload = async () => {
    const started = (generation.current += 1)
    setConfirming(resetConfirm())
    setReloading(true)
    try {
      const [members, pending] = await Promise.all([
        client.queries.listMembers({}),
        client.queries.listPendingSignUps({}),
      ])
      const failures = [
        members.errors?.length ? (members.errors[0]?.message ?? 'listMembers failed') : null,
        pending.errors?.length ? (pending.errors[0]?.message ?? 'listPendingSignUps failed') : null,
      ].filter((message): message is string => message !== null)
      if (failures.length) {
        console.error('reloading the members screen failed', members.errors, pending.errors)
        setError(failures.join(' · '))
        apply({ kind: 'reload-failed' }, started)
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
    } catch (cause) {
      console.error('reloading the members screen threw', cause)
      setError(cause instanceof Error ? cause.message : 'reloading the members failed')
      apply({ kind: 'reload-failed' }, started)
    } finally {
      // Only the latest reload says none is in flight: an earlier one finishing
      // while a later one waits must not re-enable More beneath it.
      if (generation.current === started) setReloading(false)
    }
  }

  /** Loads both lists again after a reload failed, from the retry beside the error. */
  const retry = () => {
    setError(null)
    void reload()
  }

  /** The next page of one list, added beneath what is already shown. */
  const loadMore = async (list: 'members' | 'pending') => {
    const cursor = listing[list].cursor
    // The same page twice adds the same rows twice, and a click landing before
    // the button re-renders as disabled is the ordinary way that happens.
    if (!cursor || !canLoadMore(listing, list, { busy, reloading }) || paging.current[list] === cursor) {
      return
    }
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
      setConfirming(resetConfirm())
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
        {pending.items.length > 0 ? (
          <div className="warn" role="note">
            <p>{t('members.warnLead')}</p>
            <ul>
              <li>{t('members.warnAnyone')}</li>
              <li>{t('members.warnConfirm')}</li>
              <li>{t('members.warnAccess')}</li>
            </ul>
          </div>
        ) : null}
        {pending.items.length === 0 ? (
          <p className="hint">{t(emptyPendingNote(0, pending.cursor) ?? 'members.noneWaiting')}</p>
        ) : (
          <ul className="rows">
            {pending.items.map((person) => {
              const { address, verified } = pendingDisplay(person)
              // The address the administrator is looking at, sent with the
              // approval so the server can refuse it if it has changed since.
              const args = approveArgs(person)
              return (
                <li key={person.username}>
                  <span>{address}</span>
                  <span className="badge">
                    {verified ? t('members.verified') : t('members.unverified')}
                  </span>
                  <span className="hint">
                    {person.requestedAt ? formatMoment(person.requestedAt, locale) : ''}
                  </span>
                  {!args ? (
                    <>
                      <button type="button" disabled>
                        {t('members.approve')}
                      </button>
                      <span className="hint">{t('members.unverifiedReason')}</span>
                    </>
                  ) : canApprove(confirming, person.username) ? (
                    <>
                      <span className="warn">
                        {confirmText(t('members.confirmAsk'), address)}
                      </span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => act(() => client.mutations.approveMember(args))}
                      >
                        {t('members.approve')}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirming(cancelConfirm())}
                      >
                        {t('members.approveCancel')}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirming(startConfirm(person.username))}
                    >
                      {t('members.approve')}
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        )}
        {pending.cursor && !listing.stale ? (
          /* Only while a cursor exists, and not while an action or a reload is in
             flight: a page asked for then belongs to the list being replaced. Not
             offered at all while the lists are stale — a failed reload left them,
             every page from them would be dropped, and loading again is the way on. */
          <button
            type="button"
            disabled={!canLoadMore(listing, 'pending', { busy, reloading }) || fetchingMore.pending}
            onClick={() => void loadMore('pending')}
          >
            More waiting
          </button>
        ) : null}
        <p className="hint">{t('members.pendingHint')}</p>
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
        {members.cursor && !listing.stale ? (
          <button
            type="button"
            disabled={!canLoadMore(listing, 'members', { busy, reloading }) || fetchingMore.members}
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
      {listing.stale ? (
        <p className="hint">
          These lists are as they were before loading them again failed, and more of them
          cannot be shown until they load.{' '}
          <button type="button" disabled={busy || reloading} onClick={retry}>
            Load again
          </button>
        </p>
      ) : null}
      <Link href="/">{t('common.back')}</Link>
    </Chrome>
  )
}
