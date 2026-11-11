/**
 * One list a screen shows a page at a time, and how an answer is folded into it.
 *
 * The notes, the tasks of one state, a search's results and one directory's
 * contents are each a single list with the cursor to its next page. The same
 * rules hold for them as for the two lists on `/admin/members` (see
 * `member-listing.ts`), and are kept the same on purpose.
 *
 * **Loading more appends. A reload replaces the list and its cursor.** A reload
 * follows a save, a delete, a new search, another tab or another directory, and
 * appending there would leave what was changed showing as it was; replacing the
 * rows but keeping the old cursor would make the next *More* skip every page in
 * between.
 *
 * **The end of a list is a page without a cursor, and nothing else.** A page
 * that stops exactly on the last row still carries a cursor, and the end comes
 * after it as an empty page without one. A page can also be empty and still
 * carry a cursor: the task and directory listings drop deleted rows after
 * reading them, and a search that has read as far as it may in one request
 * without a match answers with no rows and a cursor to go on from. So the number
 * of rows says nothing about whether there are more.
 *
 * And an answer can arrive late. A page asked for before a reload and answered
 * after it belongs to a list that is no longer on screen, and appending it would
 * put the second page of the old list under the first page of the new one. So
 * every request carries a generation, a reload moves the counter on before it
 * waits, and an answer carrying an earlier one is dropped.
 *
 * **A reload is tagged with the counter it moved to; a page is tagged with the
 * generation of the list its cursor was read from** — the one that list was last
 * reset under, which it carries as `generation`. Not the counter at the moment
 * of the click: a reload can begin without anything holding the buttons back,
 * and a click landing before the screen re-renders reads the old list's cursor
 * while the counter already names the new one.
 *
 * **A reload can fail, and that is an answer too.** The counter has already
 * moved, so every page asked for from the list on screen would be dropped: *More*
 * would answer and nothing would appear. So a failed reload under the current
 * generation keeps the rows and the cursor, still readable, and marks the list
 * `stale`; under an earlier one it is dropped, because a later reload has begun
 * and may already have succeeded. A successful reset clears `stale`. While it is
 * set, {@link canLoadMore} is false, and loading the list again is the only way
 * on.
 *
 * **A reload of another list starts from nothing.** A reload of the same list —
 * after a save, or a search for the same prefix again — keeps the rows on screen
 * until the answer arrives, and keeps them, marked `stale`, when it fails. But a
 * reload for another question — another tab, another keyword, another page — is
 * not that list again: its old rows would be read as the answer to the new
 * question, while it loads and after it fails alike. So a screen names the list
 * it is reloading with a `key`, and {@link begin} clears the rows and the cursor
 * when the key is not the one the rows were loaded for. A screen that gives no
 * key, or the same one, gets the same-list behaviour as before.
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

export type Shown<T> = {
  /** The generation this list was last reset under. A page asked for from it carries it. */
  generation: number
  /** The last reload under the current generation failed: this list is the one it meant to replace. */
  stale: boolean
  /** The question this list answers, when the screen names one. See {@link begin}. */
  key?: string
  list: Listing<T>
}

/** One page as the server answers it: `cursor` absent is the end. */
export type Page<T> = { items: readonly T[]; cursor?: string | null }

export type Answer<T> =
  | { kind: 'reset'; page: Page<T> }
  | { kind: 'append'; page: Page<T> }
  | { kind: 'reload-failed' }

export const empty = <T>(): Shown<T> => ({
  generation: 0,
  stale: false,
  list: { items: [], cursor: null },
})

/**
 * What is shown once a reload for `key` has begun under the generation `started`.
 *
 * The same list (no key given, or the key it was loaded for) is left as it is:
 * its rows stay, and stay readable if the reload fails. Another list starts from
 * nothing, so that the rows of one question are never shown under another.
 */
export const begin = <T>(shown: Shown<T>, key: string | undefined, started: number): Shown<T> => {
  if (key === undefined || key === shown.key) return shown
  return { generation: started, stale: false, key, list: { items: [], cursor: null } }
}

/**
 * Whether what is shown answers the question on screen now.
 *
 * {@link begin} clears another question's rows, but only once the reload runs,
 * and that is in an effect: the selection changes a render before it. For that
 * render the new tab is chosen and the old list is still the one held, so the
 * render asks this and shows nothing that fails it. No `expected` key (a screen
 * with one list) always matches.
 */
export const matches = <T>(shown: Shown<T>, expected: string | undefined): boolean =>
  expected === undefined || shown.key === expected

/**
 * What a screen draws from a list, given the question on screen now.
 *
 * When {@link matches} fails the list is about another question: it is drawn as
 * a list being loaded (no rows, not ended so *none* is not claimed, reloading so
 * the buttons wait, no error, no *More*, nothing stale). Otherwise the real
 * values pass through.
 */
export const viewOf = <T>(
  shown: Shown<T>,
  expected: string | undefined,
  state: { reloading: boolean; error: string | null; fetchingMore: boolean },
) => {
  if (!matches(shown, expected)) {
    return {
      shown: { ...empty<T>(), key: expected } as Shown<T>,
      items: [] as T[],
      ended: false,
      reloading: true,
      error: null as string | null,
      canMore: false,
    }
  }
  return {
    shown,
    items: shown.list.items,
    ended: shown.list.cursor === null,
    reloading: state.reloading,
    error: state.error,
    canMore: canLoadMore(shown, { busy: false, reloading: state.reloading }) && !state.fetchingMore,
  }
}

/**
 * Whether an answer is about the list on screen: nothing has been reloaded since
 * the request it answers was made.
 *
 * {@link settle} asks this before folding anything in, and a screen asks it
 * before reporting a failure. They are the same question and have to get the
 * same answer. A search for one tag that fails after a search for another has
 * already succeeded is no failure of what is on screen, and saying so would put
 * an error above results that are correct.
 */
export const isCurrent = (startedUnder: number, current: number): boolean =>
  startedUnder === current

/**
 * The error a list shows once a request it made has settled.
 *
 * A failure of the list on screen is reported; a success of it clears what an
 * earlier failure left, so *More* that failed and then worked does not leave
 * an error standing over the rows it brought in (#142 review). An answer about
 * a list that is no longer on screen changes nothing, either way: the reload
 * that replaced it owns the error now.
 */
export const errorAfter = (
  previous: string | null,
  outcome: { ok: true } | { ok: false; message: string },
  startedUnder: number,
  current: number,
): string | null => {
  if (!isCurrent(startedUnder, current)) return previous
  return outcome.ok ? null : outcome.message
}

/**
 * Folds one answer into what is shown, or leaves it as it was.
 *
 * `startedUnder` is the generation the request carries — the counter a reload
 * moved to, or `shown.generation` for a page — and `current` is the counter now.
 * When they differ a reload has begun since, and the answer is about a list that
 * is no longer the one on screen: it is dropped whatever it is, a reload's first
 * page and a reload's failure included.
 */
export const settle = <T>(
  shown: Shown<T>,
  answer: Answer<T>,
  startedUnder: number,
  current: number,
): Shown<T> => {
  if (!isCurrent(startedUnder, current)) return shown

  if (answer.kind === 'reload-failed') {
    return { ...shown, stale: true }
  }
  if (answer.kind === 'reset') {
    return {
      generation: startedUnder,
      stale: false,
      key: shown.key,
      list: { items: [...answer.page.items], cursor: answer.page.cursor ?? null },
    }
  }
  return {
    ...shown,
    list: {
      items: [...shown.list.items, ...answer.page.items],
      cursor: answer.page.cursor ?? null,
    },
  }
}

/**
 * Whether *More* may ask for the next page now.
 *
 * Only when the list has a cursor, no action is `busy`, no reload is in flight
 * and the list is not `stale`. A page asked for during a reload, or from a list a
 * failed reload left behind, belongs to a list that is being or was meant to be
 * replaced, and {@link settle} would drop it: the click would answer and nothing
 * would appear.
 */
export const canLoadMore = <T>(
  shown: Shown<T>,
  { busy, reloading }: { busy: boolean; reloading: boolean },
): boolean => shown.list.cursor !== null && !busy && !reloading && !shown.stale
