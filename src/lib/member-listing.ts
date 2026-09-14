/**
 * What `/admin/members` shows, and how an answer is folded into it.
 *
 * Two lists, each with the cursor to its next page, and two ways an answer can
 * arrive. **Loading more appends** to the list it was asked for. **A reload
 * replaces both lists and both cursors** — it follows an approval, a role change
 * or a ban, and appending there would leave the approved sign-up still waiting
 * and the old role still showing; replacing the rows but keeping an old cursor
 * would make the next *More members* skip every page in between.
 *
 * And an answer can arrive late. A page asked for before a reload and answered
 * after it belongs to a list that is no longer on screen, and appending it would
 * put the second page of the old list under the first page of the new one. So
 * every request carries a generation, a reload moves the counter on, and an
 * answer carrying an earlier one is dropped.
 *
 * **A reload is tagged with the counter it moved to; a page is tagged with the
 * generation of the list its cursor was read from** — the one that list was
 * last reset under, which it carries as `generation`. Not the counter at the
 * moment of the click. A reload does not only follow an action: the screen also
 * reloads when the viewer it was given changes, and no action holds the buttons
 * back then; `reloading` does, but only once the screen has re-rendered with it.
 * A click in between reads the old list's cursor while the counter already names
 * the new one, and tagged with the counter, the old list's second page would be
 * appended beneath the new list's first. Tagged with the list, it is dropped
 * whichever path began the reload.
 *
 * **A reload can fail, and that is an answer too.** The counter has already
 * moved, so the lists on screen still carry the generation before it, and every
 * page asked for from them would be dropped: *More* would answer and nothing
 * would appear. Appending to them is not the way out — they are the lists the
 * reload was meant to replace. So a failed reload is settled like the others:
 * under the current generation it keeps both lists and both cursors, still
 * readable, and marks the listing `stale`; under an earlier one it is dropped,
 * because a later reload has begun and may already have succeeded, and its
 * fresh lists are not stale. A successful reset clears `stale`. While it is set,
 * {@link canLoadMore} is false for both lists, and loading them again is the
 * only way on.
 *
 * No React and no network here, so that a test can walk those sequences without
 * a browser. The screen holds the counter and the state, and brings each answer
 * here.
 *
 * Nothing is sorted and nothing is deduplicated. The server's pages do not
 * overlap; a row appearing twice would be a bug there, and hiding it here would
 * hide that bug.
 */

export type Listing<T> = { items: T[]; cursor: string | null }

export type MemberListing<M, P> = {
  /** The generation these lists were last reset under. A page asked for from them carries it. */
  generation: number
  /** The last reload under the current generation failed: these lists are the ones it meant to replace. */
  stale: boolean
  members: Listing<M>
  pending: Listing<P>
}

/** One page as the server answers it: `cursor` absent is the end. */
export type Page<T> = { items: readonly T[]; cursor?: string | null }

export type ListingAnswer<M, P> =
  | { kind: 'reset'; members: Page<M>; pending: Page<P> }
  | { kind: 'append'; list: 'members'; page: Page<M> }
  | { kind: 'append'; list: 'pending'; page: Page<P> }
  | { kind: 'reload-failed' }

export const emptyListing = <M, P>(): MemberListing<M, P> => ({
  generation: 0,
  stale: false,
  members: { items: [], cursor: null },
  pending: { items: [], cursor: null },
})

const firstPage = <T>(page: Page<T>): Listing<T> => ({
  items: [...page.items],
  cursor: page.cursor ?? null,
})

/**
 * Folds one answer into what is shown, or leaves it as it was.
 *
 * `startedUnder` is the generation the request carries — the counter a reload
 * moved to, or `shown.generation` for a page — and `current` is the counter
 * now. When they differ a reload has begun since, and the answer
 * is about a list that is no longer the one on screen: it is dropped whatever it
 * is, a reload's first pages and a reload's failure included.
 */
export const settle = <M, P>(
  shown: MemberListing<M, P>,
  answer: ListingAnswer<M, P>,
  startedUnder: number,
  current: number,
): MemberListing<M, P> => {
  if (startedUnder !== current) return shown

  if (answer.kind === 'reload-failed') {
    return { ...shown, stale: true }
  }
  if (answer.kind === 'reset') {
    return {
      generation: startedUnder,
      stale: false,
      members: firstPage(answer.members),
      pending: firstPage(answer.pending),
    }
  }
  if (answer.list === 'members') {
    return {
      ...shown,
      members: {
        items: [...shown.members.items, ...answer.page.items],
        cursor: answer.page.cursor ?? null,
      },
    }
  }
  return {
    ...shown,
    pending: {
      items: [...shown.pending.items, ...answer.page.items],
      cursor: answer.page.cursor ?? null,
    },
  }
}

/**
 * Whether *More* may ask for the next page of `list` now.
 *
 * Only when the list has a cursor, no action is `busy`, no reload is in flight
 * and the listing is not `stale`. A page asked for during a reload, or from lists
 * a failed reload left behind, belongs to a list that is being or was meant to
 * be replaced, and {@link settle} would drop it: the click would answer and
 * nothing would appear.
 */
export const canLoadMore = <M, P>(
  shown: MemberListing<M, P>,
  list: 'members' | 'pending',
  { busy, reloading }: { busy: boolean; reloading: boolean },
): boolean => shown[list].cursor !== null && !busy && !reloading && !shown.stale
