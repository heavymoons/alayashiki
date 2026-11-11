import { describe, expect, it } from 'vitest'

import { begin, canLoadMore, empty, errorAfter, isCurrent, matches, settle, viewOf, type Answer, type Shown } from './listing'

/*
 * The screen's half of paging one list — the notes, one tab of tasks, a
 * search's results, one directory — walked the way the screen walks it: a
 * generation counter moved on by every reload, and each answer brought back
 * with the generation it was started under.
 */
type R = { id: string }

const r = (...ids: string[]): R[] => ids.map((id) => ({ id }))

const reset = (items: R[], cursor: string | null): Answer<R> => ({
  kind: 'reset',
  page: { items, cursor },
})

const more = (items: R[], cursor: string | null): Answer<R> => ({
  kind: 'append',
  page: { items, cursor },
})

const reloadFailed: Answer<R> = { kind: 'reload-failed' }
const idle = { busy: false, reloading: false }

/** The first page, with a cursor to a second. */
const opened = (): Shown<R> => settle(empty<R>(), reset(r('a', 'b'), 'c-1'), 1, 1)

describe('loading more', () => {
  it('adds the page beneath the list and replaces the cursor', () => {
    const after = settle(opened(), more(r('c', 'd'), 'c-2'), 1, 1)
    expect(after.list).toEqual({ items: r('a', 'b', 'c', 'd'), cursor: 'c-2' })
  })

  it('neither sorts nor removes a row it has seen before', () => {
    // Pages do not overlap; if one ever did, hiding it here would hide the bug.
    const after = settle(opened(), more(r('b', 'a'), null), 1, 1)
    expect(after.list.items).toEqual(r('a', 'b', 'b', 'a'))
  })

  it('takes the end from an empty page without a cursor, after a page that was exactly full', () => {
    // limit 2, two rows: the first page is full and still carries a cursor, so
    // it is not the end, and the page after it is empty and carries none.
    let shown = settle(empty<R>(), reset(r('a', 'b'), 'c-1'), 1, 1)
    expect(canLoadMore(shown, idle)).toBe(true)

    shown = settle(shown, more([], null), shown.generation, 1)
    expect(shown.list).toEqual({ items: r('a', 'b'), cursor: null })
    expect(canLoadMore(shown, idle)).toBe(false)
  })

  it('does not take an empty page with a cursor for the end', () => {
    // Deleted rows dropped after reading, or a search that read as far as one
    // request may without a match: nothing to show, and more to read.
    let shown = settle(empty<R>(), reset([], 'c-1'), 1, 1)
    expect(shown.list).toEqual({ items: [], cursor: 'c-1' })
    expect(canLoadMore(shown, idle)).toBe(true)

    shown = settle(shown, more([], 'c-2'), shown.generation, 1)
    expect(shown.list).toEqual({ items: [], cursor: 'c-2' })
    expect(canLoadMore(shown, idle)).toBe(true)

    shown = settle(shown, more(r('z'), null), shown.generation, 1)
    expect(shown.list).toEqual({ items: r('z'), cursor: null })
  })

  it('does not move the generation', () => {
    expect(empty().generation).toBe(0)
    expect(opened().generation).toBe(1)
    expect(settle(opened(), more(r('c'), 'c-2'), 1, 1).generation).toBe(1)
  })
})

describe('reloading', () => {
  it('replaces the rows and the cursor, with several pages open', () => {
    let generation = 1
    let shown = settle(empty<R>(), reset(r('a', 'b'), 'c-1'), generation, generation)
    shown = settle(shown, more(r('c', 'd'), 'c-2'), shown.generation, generation)
    shown = settle(shown, more(r('e'), 'c-3'), shown.generation, generation)
    expect(shown.list.items).toHaveLength(5)

    generation += 1
    shown = settle(shown, reset(r('n', 'a'), 'c-1b'), generation, generation)

    expect(shown).toEqual({
      generation: 2,
      stale: false,
      list: { items: r('n', 'a'), cursor: 'c-1b' },
    })
  })

  it('clears a cursor the first page no longer has', () => {
    let shown = opened()
    shown = settle(shown, more(r('c'), 'c-2'), 1, 1)
    const after = settle(shown, reset(r('a'), null), 2, 2)
    expect(after.list).toEqual({ items: r('a'), cursor: null })
  })
})

describe('an answer that arrives after a reload has begun', () => {
  it('drops a page, a first page and a failure started under an earlier generation', () => {
    const shown = opened()
    expect(settle(shown, more(r('c'), 'c-2'), 1, 2)).toBe(shown)
    expect(settle(shown, reset(r('old'), 'c-old'), 1, 2)).toBe(shown)
    expect(settle(shown, reloadFailed, 1, 2)).toBe(shown)
  })

  it('does not merge a page asked for before a reload and answered after it', () => {
    let counter = 1
    let shown = opened()
    shown = settle(shown, more(r('c', 'd'), 'c-2'), shown.generation, counter)

    // More: the third page goes out from the list reset under 1...
    const pageAskedUnder = shown.generation

    // ...a save lands meanwhile, and its reload moves the counter on before it
    // waits, and answers first.
    counter += 1
    const reloadUnder = counter
    shown = settle(shown, reset(r('a', 'b'), 'c-1'), reloadUnder, counter)

    // The third page of the list that is no longer on screen answers last.
    shown = settle(shown, more(r('e', 'f'), 'c-3'), pageAskedUnder, counter)

    expect(shown).toEqual({
      generation: 2,
      stale: false,
      list: { items: r('a', 'b'), cursor: 'c-1' },
    })
  })

  it('does not let a slower first page overwrite a later one', () => {
    // Another tab, another search term, another directory, tapped twice in a row.
    let counter = 1
    let shown = opened()

    counter += 1
    const first = counter
    counter += 1
    const second = counter

    shown = settle(shown, reset(r('second'), null), second, counter)
    const fresh = shown
    shown = settle(shown, reset(r('first'), 'c-first'), first, counter)

    expect(shown).toBe(fresh)
    expect(shown.list).toEqual({ items: r('second'), cursor: null })
  })

  it('still merges a page asked for from a list reset under the current generation', () => {
    // A rule that passed by dropping every page would fail here.
    const counter = 3
    let shown = settle(empty<R>(), reset(r('a', 'b'), 'c-1'), counter, counter)
    shown = settle(shown, more(r('c'), 'c-2'), shown.generation, counter)
    expect(shown.list).toEqual({ items: r('a', 'b', 'c'), cursor: 'c-2' })
  })
})

describe('a reload that fails', () => {
  it('keeps the rows and the cursor, and marks the list stale', () => {
    let shown = opened()
    shown = settle(shown, more(r('c'), 'c-2'), 1, 1)

    // The reload moved the counter to 2 before its answer came back.
    const after = settle(shown, reloadFailed, 2, 2)

    expect(after).toEqual({
      generation: 1,
      stale: true,
      list: { items: r('a', 'b', 'c'), cursor: 'c-2' },
    })
  })

  it('starts out not stale', () => {
    expect(empty().stale).toBe(false)
    expect(opened().stale).toBe(false)
  })

  it('is cleared by a reload that succeeds after it', () => {
    const failed = settle(opened(), reloadFailed, 2, 2)
    expect(canLoadMore(failed, idle)).toBe(false)

    const retried = settle(failed, reset(r('a'), 'c-1b'), 3, 3)
    expect(retried.stale).toBe(false)
    expect(canLoadMore(retried, idle)).toBe(true)
  })

  it('does not mark a fresh list stale when it began before a reload that succeeded', () => {
    // Two reloads overlap: the first moved the counter to 2, the second to 3.
    // The second answers first; then the first fails.
    let shown = opened()
    shown = settle(shown, reset(r('a', 'n'), 'c-1b'), 3, 3)
    const fresh = shown

    shown = settle(shown, reloadFailed, 2, 3)

    expect(shown).toBe(fresh)
    expect(shown.stale).toBe(false)
    expect(canLoadMore(shown, idle)).toBe(true)
  })

  it('holds More back until the list loads again, and then appends as before', () => {
    let counter = 1
    let shown = opened()
    shown = settle(shown, more(r('c'), 'c-2'), shown.generation, counter)

    counter += 1
    shown = settle(shown, reloadFailed, counter, counter)
    expect(shown.list.cursor).toBe('c-2')
    expect(canLoadMore(shown, idle)).toBe(false)
    // A page from the old cursor would carry generation 1 and be dropped.
    expect(settle(shown, more(r('d'), null), shown.generation, counter)).toBe(shown)

    counter += 1
    shown = settle(shown, reset(r('a', 'b'), 'c-1'), counter, counter)
    shown = settle(shown, more(r('c', 'x'), null), shown.generation, counter)
    expect(shown).toEqual({
      generation: 3,
      stale: false,
      list: { items: r('a', 'b', 'c', 'x'), cursor: null },
    })
  })
})

describe('whether More may ask for the next page', () => {
  it('may, with a cursor, when nothing is busy, reloading or stale', () => {
    expect(canLoadMore(opened(), idle)).toBe(true)
  })

  it('may not without a cursor', () => {
    const ended = settle(empty<R>(), reset(r('a'), null), 1, 1)
    expect(canLoadMore(ended, idle)).toBe(false)
  })

  it('may not while an action is busy', () => {
    expect(canLoadMore(opened(), { busy: true, reloading: false })).toBe(false)
  })

  it('may not while a reload is in flight', () => {
    expect(canLoadMore(opened(), { busy: false, reloading: true })).toBe(false)
  })

  it('may not while stale, cursor or not', () => {
    const failed = settle(opened(), reloadFailed, 2, 2)
    expect(failed.list.cursor).toBe('c-1')
    expect(canLoadMore(failed, idle)).toBe(false)
  })
})

describe('whether a failure is one to report', () => {
  it('is, for the request the list on screen is waiting on', () => {
    expect(isCurrent(2, 2)).toBe(true)
  })

  it('is not, once a later reload has begun', () => {
    // Tapping one tag and then another: the first search failing after the
    // second succeeded says nothing about the results on screen.
    expect(isCurrent(1, 2)).toBe(false)
  })

  it('gives the answer settle acts on, for every kind of answer', () => {
    // The two are the same question. If they ever disagreed, an error would
    // stand over rows that are fine, or a failure would go unreported.
    const shown = opened()
    for (const answer of [reset(r('x'), null), more(r('x'), null), reloadFailed]) {
      for (const [startedUnder, current] of [
        [1, 1],
        [1, 2],
        [2, 1],
      ] as const) {
        const folded = settle(shown, answer, startedUnder, current) !== shown
        expect(folded).toBe(isCurrent(startedUnder, current))
      }
    }
  })
})

describe('the error a list shows after a request settles', () => {
  const failed = (message: string) => ({ ok: false, message }) as const
  const worked = { ok: true } as const

  it('clears a failed More once More works, for the list on screen (#142 review)', () => {
    // More fails, then is tried again and brings the page in: the error from
    // the first attempt must not stand over the rows the second one added.
    const afterFailure = errorAfter(null, failed('network down'), 3, 3)
    expect(afterFailure).toBe('network down')
    expect(errorAfter(afterFailure, worked, 3, 3)).toBeNull()
  })

  it('reports a failure of the list on screen', () => {
    expect(errorAfter(null, failed('boom'), 1, 1)).toBe('boom')
    expect(errorAfter('older', failed('newer'), 1, 1)).toBe('newer')
  })

  it('leaves the error alone for an answer about a list a reload has replaced', () => {
    // A late success must not clear the error the newer reload reported, and
    // a late failure must not put one over the newer reload's rows.
    expect(errorAfter('the reload failed', worked, 1, 2)).toBe('the reload failed')
    expect(errorAfter(null, failed('stale More'), 1, 2)).toBeNull()
  })

  it('decides whether to act by the same question settle asks', () => {
    for (const [startedUnder, current] of [
      [1, 1],
      [1, 2],
      [2, 1],
    ] as const) {
      const touched = errorAfter('kept', worked, startedUnder, current) !== 'kept'
      expect(touched).toBe(isCurrent(startedUnder, current))
    }
  })
})

describe('a reload of another list', () => {
  /** List A, under key a, with a cursor to a second page. */
  const listA = (): Shown<R> => settle({ ...empty<R>(), key: 'a' }, reset(r('a1', 'a2'), 'a-2'), 1, 1)

  it('starts from nothing: no rows, no cursor, the generation it began under', () => {
    expect(begin(listA(), 'b', 2)).toEqual({
      generation: 2,
      stale: false,
      key: 'b',
      list: { items: [], cursor: null },
    })
  })

  it('leaves the list as it is for the same key, or for none', () => {
    const shown = listA()
    expect(begin(shown, 'a', 2)).toBe(shown)
    expect(begin(shown, undefined, 2)).toBe(shown)
  })

  it('shows no row of the old list when the reload fails', () => {
    const began = begin(listA(), 'b', 2)
    const after = settle(began, reloadFailed, 2, 2)

    expect(after).toEqual({ generation: 2, stale: true, key: 'b', list: { items: [], cursor: null } })
  })

  it('drops a late answer for the older generation, then takes the one for the new list', () => {
    const began = begin(listA(), 'b', 3)

    const late = settle(began, reset(r('a9'), null), 2, 3)
    expect(late.list.items).toEqual([])

    const answered = settle(late, reset(r('b1'), 'b-2'), 3, 3)
    expect(answered).toEqual({ generation: 3, stale: false, key: 'b', list: { items: r('b1'), cursor: 'b-2' } })
  })

  it('keeps the rows, marked stale, when a reload of the same list fails', () => {
    const began = begin(listA(), 'a', 2)
    const after = settle(began, reloadFailed, 2, 2)

    expect(after).toEqual({
      generation: 1,
      stale: true,
      key: 'a',
      list: { items: r('a1', 'a2'), cursor: 'a-2' },
    })
  })
})

describe('matches', () => {
  it('is true for the key the rows were loaded for', () => {
    expect(matches({ ...opened(), key: 'a' }, 'a')).toBe(true)
  })

  it('is true when the screen names no key', () => {
    expect(matches({ ...opened(), key: 'a' }, undefined)).toBe(true)
  })

  it('is false for another key', () => {
    expect(matches({ ...opened(), key: 'a' }, 'b')).toBe(false)
  })

  it('is false for a list never loaded for a key', () => {
    expect(matches(empty<R>(), 'a')).toBe(false)
  })
})

describe('viewOf', () => {
  const state = { reloading: false, error: 'boom' as string | null, fetchingMore: false }

  it('shows a list being loaded when the list is for another question', () => {
    const view = viewOf({ ...opened(), key: 'a', stale: true }, 'b', state)
    expect(view.items).toEqual([])
    expect(view.reloading).toBe(true)
    expect(view.ended).toBe(false)
    expect(view.error).toBeNull()
    expect(view.canMore).toBe(false)
    expect(view.shown.stale).toBe(false)
    expect(view.shown.list.cursor).toBeNull()
  })

  it('passes the real values through when the key matches', () => {
    const shown = { ...opened(), key: 'a' }
    const view = viewOf(shown, 'a', state)
    expect(view.shown).toBe(shown)
    expect(view.items).toEqual(r('a', 'b'))
    expect(view.reloading).toBe(false)
    expect(view.ended).toBe(false)
    expect(view.error).toBe('boom')
    expect(view.canMore).toBe(true)
  })
})
