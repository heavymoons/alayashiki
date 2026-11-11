'use client'

import { useCallback, useRef, useState } from 'react'

import { begin, canLoadMore, empty, errorAfter, settle, viewOf, type Answer, type Page, type Shown } from './listing'

/**
 * One paged list on a screen, with the rules `listing.ts` holds: a reload
 * replaces, *More* appends, an answer to a list no longer on screen is dropped.
 *
 * The page screens show four or five such lists each — the derived lists, a
 * page's backlinks, a keyword's pages — so the bookkeeping the notes screen
 * writes out once is kept here instead of four times.
 *
 * `reload` takes the `key` of the question it asks, when the screen can ask more
 * than one with the same list: a reload for another key starts from nothing,
 * where one for the same key (or none) keeps the rows until the answer comes.
 *
 * `expected` is the key of the question on screen now, the same one `reload` is
 * given. The selection changes a render before the reload runs, so a list held
 * for another key is drawn as a list being loaded (see `viewOf`), never as the
 * answer to this one. A screen with one list gives none.
 *
 * A fetcher answers one page or throws. It is handed to `reload` rather than
 * to the hook, and kept with the list it produced: a cursor continues the
 * query it came from, and *More* must not send it with whatever the screen
 * would ask now.
 */
export type Fetcher<T> = (cursor: string | null) => Promise<Page<T>>

export const useListing = <T,>(what: string, expected?: string) => {
  const [shown, setShown] = useState<Shown<T>>(() => empty())
  const [reloading, setReloading] = useState(false)
  const [fetchingMore, setFetchingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const generation = useRef(0)
  const paging = useRef<string | null>(null)
  const fetchers = useRef(new Map<number, Fetcher<T>>())

  const apply = (answer: Answer<T>, startedUnder: number) => {
    const current = generation.current
    setShown((before) => settle(before, answer, startedUnder, current))
  }

  const reload = useCallback(
    async (fetcher: Fetcher<T>, key?: string) => {
      const started = (generation.current += 1)
      if (key !== undefined) setShown((before) => begin(before, key, started))
      fetchers.current.set(started, fetcher)
      setReloading(true)
      setError(null)
      try {
        const page = await fetcher(null)
        apply({ kind: 'reset', page }, started)
      } catch (cause) {
        console.error(`loading ${what} failed`, cause)
        const message = cause instanceof Error ? cause.message : `loading ${what} failed`
        const current = generation.current
        setError((before) => errorAfter(before, { ok: false, message }, started, current))
        apply({ kind: 'reload-failed' }, started)
      } finally {
        if (generation.current === started) setReloading(false)
      }
    },
    [what],
  )

  const loadMore = async () => {
    const cursor = shown.list.cursor
    const started = shown.generation
    const fetcher = fetchers.current.get(started)
    if (!cursor || !fetcher || !canLoadMore(shown, { busy: false, reloading }) || paging.current === cursor) {
      return
    }
    paging.current = cursor
    setFetchingMore(true)
    try {
      const page = await fetcher(cursor)
      apply({ kind: 'append', page }, started)
      // A page that arrived clears what a failed *More* before it left — but
      // only for the list it belongs to; a reload begun since owns the error.
      const current = generation.current
      setError((before) => errorAfter(before, { ok: true }, started, current))
    } catch (cause) {
      console.error(`loading more ${what} failed`, cause)
      const message = cause instanceof Error ? cause.message : `loading more ${what} failed`
      const current = generation.current
      setError((before) => errorAfter(before, { ok: false, message }, started, current))
    } finally {
      paging.current = null
      setFetchingMore(false)
    }
  }

  /** Loads the list again with the fetcher it was last loaded with. */
  const retry = () => {
    const fetcher = fetchers.current.get(generation.current)
    if (fetcher) void reload(fetcher)
  }

  return {
    ...viewOf(shown, expected, { reloading, error, fetchingMore }),
    reload,
    loadMore,
    retry,
  }
}

/**
 * The answer of an AppSync query, or the error it reported.
 *
 * AppSync reports failures in `errors` rather than throwing; a fetcher throws
 * them, so that `useListing` has one way to hear of a failure.
 */
export const unwrap = <D,>(
  label: string,
  result: { data?: D | null; errors?: readonly { message?: string }[] | null },
): D => {
  if (result.errors?.length) {
    console.error(`${label} failed`, result.errors)
    throw new Error(result.errors[0]?.message ?? `${label} failed`)
  }
  if (result.data === null || result.data === undefined) throw new Error(`${label} answered nothing`)
  return result.data
}
