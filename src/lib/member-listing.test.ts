import { describe, expect, it } from 'vitest'

import { emptyListing, settle, type ListingAnswer, type MemberListing } from './member-listing'

/*
 * The screen's half of paging `/admin/members`, walked the way the screen walks
 * it: a generation counter moved on by every reload, and each answer brought
 * back with the generation it was started under.
 */
type M = { memberId: string }
type P = { username: string }
type Shown = MemberListing<M, P>
type Answer = ListingAnswer<M, P>

const m = (...ids: string[]): M[] => ids.map((memberId) => ({ memberId }))
const p = (...ids: string[]): P[] => ids.map((username) => ({ username }))

const reset = (
  members: M[],
  membersCursor: string | null,
  pending: P[],
  pendingCursor: string | null,
): Answer => ({
  kind: 'reset',
  members: { items: members, cursor: membersCursor },
  pending: { items: pending, cursor: pendingCursor },
})

const more = (list: 'members' | 'pending', items: M[] | P[], cursor: string | null): Answer =>
  list === 'members'
    ? { kind: 'append', list, page: { items: items as M[], cursor } }
    : { kind: 'append', list, page: { items: items as P[], cursor } }

/** Both lists on their first page, each with a cursor to a second. */
const opened = (): Shown =>
  settle(emptyListing(), reset(m('a', 'b'), 'm-1', p('x', 'y'), 'p-1'), 1, 1)

describe('loading more of one list', () => {
  it('adds the page beneath the members, and replaces only the members’ cursor', () => {
    const after = settle(opened(), more('members', m('c', 'd'), 'm-2'), 1, 1)
    expect(after.members).toEqual({ items: m('a', 'b', 'c', 'd'), cursor: 'm-2' })
    expect(after.pending).toEqual({ items: p('x', 'y'), cursor: 'p-1' })
  })

  it('adds the page beneath the sign-ups, and replaces only their cursor', () => {
    const after = settle(opened(), more('pending', p('z'), 'p-2'), 1, 1)
    expect(after.pending).toEqual({ items: p('x', 'y', 'z'), cursor: 'p-2' })
    expect(after.members).toEqual({ items: m('a', 'b'), cursor: 'm-1' })
  })

  it('takes the end of a list from a page without a cursor, even an empty one', () => {
    // The page after one that stopped exactly on the last row: nothing in it,
    // and no cursor. The list is what it was, and it has ended.
    const after = settle(opened(), more('members', [], null), 1, 1)
    expect(after.members).toEqual({ items: m('a', 'b'), cursor: null })
  })

  it('neither sorts nor removes a row it has seen before', () => {
    // Pages do not overlap; if one ever did, hiding it here would hide the bug.
    const after = settle(opened(), more('members', m('b', 'a'), null), 1, 1)
    expect(after.members.items).toEqual(m('a', 'b', 'b', 'a'))
  })
})

describe('reloading after an approval, a role change or a ban', () => {
  it('replaces both lists and both cursors with the first pages', () => {
    let shown = opened()
    shown = settle(shown, more('members', m('c'), 'm-2'), 1, 1)
    shown = settle(shown, more('pending', p('z'), 'p-2'), 1, 1)

    const after = settle(shown, reset(m('a', 'c'), 'm-1b', p('y'), null), 2, 2)
    expect(after).toEqual({
      generation: 2,
      members: { items: m('a', 'c'), cursor: 'm-1b' },
      pending: { items: p('y'), cursor: null },
    })
  })

  it('clears a cursor the first page no longer has', () => {
    let shown = opened()
    shown = settle(shown, more('members', m('c', 'd'), 'm-2'), 1, 1)

    const after = settle(shown, reset(m('a'), null, [], null), 2, 2)
    expect(after.members.cursor).toBeNull()
    expect(after.pending.cursor).toBeNull()
  })

  it('leaves exactly the first page and its cursor, with two pages or more open', () => {
    // Approve, a role change and a ban all end in the same reload — `act` on the
    // screen calls it after any of them succeeds — so one sequence covers all
    // three: what differs between them is on the server, not in what comes back.
    const firstMembers = m('a', 'b')
    const firstPending = p('x', 'y')
    let generation = 1
    let shown = settle(
      emptyListing<M, P>(),
      reset(firstMembers, 'm-1', firstPending, 'p-1'),
      generation,
      generation,
    )
    shown = settle(shown, more('members', m('c', 'd'), 'm-2'), generation, generation)
    shown = settle(shown, more('members', m('e'), 'm-3'), generation, generation)
    shown = settle(shown, more('pending', p('z'), 'p-2'), generation, generation)
    expect(shown.members.items).toHaveLength(5)

    generation += 1
    shown = settle(shown, reset(firstMembers, 'm-1', firstPending, 'p-1'), generation, generation)

    expect(shown).toEqual({
      generation: 2,
      members: { items: firstMembers, cursor: 'm-1' },
      pending: { items: firstPending, cursor: 'p-1' },
    })
  })
})

describe('an answer that arrives after a reload has begun', () => {
  it('drops a page started under an earlier generation', () => {
    const shown = opened()
    expect(settle(shown, more('members', m('c'), 'm-2'), 1, 2)).toBe(shown)
    expect(settle(shown, more('pending', p('z'), 'p-2'), 1, 2)).toBe(shown)
  })

  it('drops a reload’s first pages when a later reload has begun', () => {
    const shown = opened()
    expect(settle(shown, reset(m('old'), 'stale', p(), null), 2, 3)).toBe(shown)
  })

  it('does not merge a page that was asked for before a reload and answered after it', () => {
    let generation = 1
    let shown = opened()
    shown = settle(shown, more('members', m('c', 'd'), 'm-2'), generation, generation)

    // More members: the third page goes out under this generation...
    const thirdAskedUnder = generation

    // ...an approval lands meanwhile, and its reload moves the generation on
    // and answers first.
    generation += 1
    shown = settle(shown, reset(m('a', 'b'), 'm-1', p('y'), null), generation, generation)

    // The third page of the list that is no longer on screen answers last.
    shown = settle(shown, more('members', m('e', 'f'), 'm-3'), thirdAskedUnder, generation)

    expect(shown).toEqual({
      generation: 2,
      members: { items: m('a', 'b'), cursor: 'm-1' },
      pending: { items: p('y'), cursor: null },
    })
  })
})

describe('which generation a page is tagged with', () => {
  it('records the generation a reload reset the lists under', () => {
    expect(emptyListing().generation).toBe(0)
    expect(opened().generation).toBe(1)
    // An append does not move it: the list is still the one that reload made.
    expect(settle(opened(), more('members', m('c'), 'm-2'), 1, 1).generation).toBe(1)
  })

  it('still merges a page asked for from a list reset under the current generation', () => {
    // No reload since the list was reset, so the list's generation is the
    // counter, and the page belongs beneath it. A rule that passed by dropping
    // every page would fail here.
    const generation = 3
    let shown = settle(emptyListing<M, P>(), reset(m('a', 'b'), 'm-1', p(), null), generation, generation)

    const askedUnder = shown.generation
    shown = settle(shown, more('members', m('c', 'd'), 'm-2'), askedUnder, generation)

    expect(shown.members).toEqual({ items: m('a', 'b', 'c', 'd'), cursor: 'm-2' })
  })

  it('does not merge a page clicked for while a reload with no action behind it is in flight', () => {
    // The screen reloads when its viewer changes, and nothing disables the
    // buttons then. The list on screen was reset under 1.
    let counter = 1
    let shown = settle(emptyListing<M, P>(), reset(m('a', 'b'), 'm-1', p(), null), counter, counter)
    shown = settle(shown, more('members', m('c', 'd'), 'm-2'), shown.generation, counter)

    // The reload begins: the counter moves to 2 before its answer comes back.
    counter += 1
    const reloadUnder = counter

    // More members is clicked now. Its cursor, `m-2`, is read from the list
    // reset under 1, so that is what the page carries — not the counter.
    expect(shown.members.cursor).toBe('m-2')
    const pageAskedUnder = shown.generation

    // The reload answers first, with a fresh first page...
    shown = settle(shown, reset(m('a', 'b'), 'm-1', p(), null), reloadUnder, counter)
    // ...and then the old list's third page.
    shown = settle(shown, more('members', m('e', 'f'), 'm-3'), pageAskedUnder, counter)

    expect(shown).toEqual({
      generation: 2,
      members: { items: m('a', 'b'), cursor: 'm-1' },
      pending: { items: [], cursor: null },
    })
  })
})
