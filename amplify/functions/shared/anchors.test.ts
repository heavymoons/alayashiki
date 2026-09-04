import { describe, expect, it } from 'vitest'

import { anchorMerge } from './anchors'
import type { AnchorPage, AnchorPositions, DrivenItem } from './anchors'

/**
 * The merge, driven by a pager of the test's own.
 *
 * What is worth checking here cannot be seen from outside a real query: how
 * many pages of the driving index one request reads, and whether a cursor
 * resumes exactly where the last call stopped. Both are invisible in the
 * answer — a merge that read every page and one that read two return the same
 * rows for a small workspace — so they are checked against a pager that counts.
 */

/** What `take` hands back, reduced to the ids a test reads. */
const ids = (taken: { objectId: string }[]) => taken.map((item) => item.objectId)

/** A stream, newest first, in the shape `byTag` returns. */
const stream = (ids: readonly string[]): DrivenItem[] =>
  ids.map((id) => ({ objectId: id, sortKey: id, key: { at: id } }))

/**
 * A pager over fixed streams, cut into pages of `pageSize`.
 *
 * It resumes from a start key by finding it, the way DynamoDB does, rather than
 * by remembering what it handed out — so a cursor the merge builds wrongly
 * produces a wrong answer here instead of being quietly honoured.
 */
const pagerOver = (
  streams: Record<string, readonly string[]>,
  pageSize: number,
  log?: string[],
) => {
  return async (anchor: string, startKey: Record<string, unknown> | undefined): Promise<AnchorPage> => {
    log?.push(anchor)
    const all = stream(streams[anchor] ?? [])
    const from = startKey ? all.findIndex((item) => item.key.at === startKey.at) + 1 : 0
    const page = all.slice(from, from + pageSize)
    const next = from + pageSize < all.length ? page[page.length - 1]?.key : undefined
    return { items: page, nextStartKey: next }
  }
}

describe('anchorMerge', () => {
  it('reads several anchors as one list, highest sort key first', async () => {
    const merge = anchorMerge({
      anchors: ['a', 'b'],
      pager: pagerOver({ a: ['9', '6', '3'], b: ['8', '5', '2'] }, 10),
      budget: 10,
    })

    expect(ids(await merge.take(10))).toEqual(['9', '8', '6', '5', '3', '2'])
    expect(merge.exhausted).toBe(true)
  })

  it('counts an object carrying two anchors once, and moves both streams past it', async () => {
    const log: string[] = []
    const merge = anchorMerge({
      anchors: ['a', 'b'],
      // `7` is one object under both anchors: the same row at the same key.
      pager: pagerOver({ a: ['9', '7', '4'], b: ['7', '5'] }, 10, log),
      budget: 10,
    })

    expect(ids(await merge.take(10))).toEqual(['9', '7', '5', '4'])
    // Both streams stopped past `7`, so neither offers it again on resume.
    expect(merge.positions()).toEqual({ a: { at: '4' }, b: { at: '5' } })
  })

  it('spends its page budget across the streams rather than per stream', async () => {
    const log: string[] = []
    const merge = anchorMerge({
      anchors: ['a', 'b', 'c', 'd', 'e'],
      pager: pagerOver(
        {
          a: ['a9', 'a8', 'a7'],
          b: ['b9', 'b8', 'b7'],
          c: ['c9', 'c8', 'c7'],
          d: ['d9', 'd8', 'd7'],
          e: ['e9', 'e8', 'e7'],
        },
        1,
        log,
      ),
      budget: 10,
    })

    await merge.take(100)
    // Five anchors need five queries before the first row can be named. A
    // budget counted per stream would have allowed fifty.
    expect(log.length).toBeLessThanOrEqual(10)
    expect(merge.pagesRead).toBe(10)
    expect(merge.exhausted).toBe(false)
  })

  it('stops rather than ordering against a stream it could not read', async () => {
    const merge = anchorMerge({
      anchors: ['a', 'b'],
      pager: pagerOver({ a: ['a5'], b: ['b9', 'b8'] }, 1),
      budget: 2,
    })

    // Two pages buy one head each. `b9` wins, and going further would need a
    // third page — which would be guessing that nothing above `a5` follows.
    expect(ids(await merge.take(100))).toEqual(['b9'])
    expect(merge.exhausted).toBe(false)
  })

  it('resumes from its positions with no gap and no repeat', async () => {
    const streams = { a: ['a9', 'a6', 'a3'], b: ['b8', 'b5', 'b2'] }

    const first = anchorMerge({ anchors: ['a', 'b'], pager: pagerOver(streams, 2), budget: 10 })
    const seen = ids(await first.take(3))
    expect(seen).toEqual(['b8', 'b5', 'b2'])

    const second = anchorMerge({
      anchors: ['a', 'b'],
      pager: pagerOver(streams, 2),
      budget: 10,
      from: first.positions() as AnchorPositions,
    })
    const rest = ids(await second.take(10))

    expect(rest).toEqual(['a9', 'a6', 'a3'])
    // The two halves are the whole list, each row exactly once.
    expect([...seen, ...rest].sort()).toEqual(['a3', 'a6', 'a9', 'b2', 'b5', 'b8'])
  })

  it('hands back a position even when the budget ran out before anything matched', async () => {
    // The caller filtering this stream wants none of these rows, and the merge
    // does not know that. What it must not do is stop with nothing to resume
    // from: the next call would start at the top and read the same rows again.
    const merge = anchorMerge({
      anchors: ['a'],
      pager: pagerOver({ a: ['a9', 'a8', 'a7', 'a6'] }, 1),
      budget: 2,
    })

    expect(ids(await merge.take(100))).toEqual(['a9', 'a8'])
    expect(merge.exhausted).toBe(false)
    expect(merge.positions()).toEqual({ a: { at: 'a8' } })
  })

  it('reads on through a page that came back empty with more behind it', async () => {
    // `byTag` returns what fits in a megabyte, not what was asked for, so an
    // empty page is not the end of a stream.
    let call = 0
    const merge = anchorMerge({
      anchors: ['a'],
      pager: async () => {
        call += 1
        if (call === 1) return { items: [], nextStartKey: { at: 'part' } }
        return { items: stream(['a1']), nextStartKey: undefined }
      },
      budget: 10,
    })

    expect(ids(await merge.take(10))).toEqual(['a1'])
    expect(merge.exhausted).toBe(true)
  })

  it('survives the same anchor given twice, and reads it once', async () => {
    const log: string[] = []
    const merge = anchorMerge({
      // A repeated anchor is a valid public input: nothing in GraphQL or in the
      // tool schema says an array's elements are distinct. Left as two, the
      // second pass of the loop reads a head the first has already taken and
      // the merge dies on it.
      anchors: ['a', 'a'],
      pager: pagerOver({ a: ['9', '6', '3'] }, 10, log),
      budget: 10,
    })

    expect(ids(await merge.take(10))).toEqual(['9', '6', '3'])
    expect(log).toEqual(['a'])
  })

  it('says where the streams stood at each row, not only at the end of the page', async () => {
    const merge = anchorMerge({
      anchors: ['a', 'b'],
      pager: pagerOver({ a: ['9', '6'], b: ['8', '5'] }, 10),
      budget: 10,
    })

    const taken = await merge.take(10)
    // A caller asks for a page and keeps some of it. Resuming from where the
    // merge ended would skip everything it consumed after the last row the
    // caller returned — so each row carries the position that follows it.
    expect(taken.map((item) => item.positions)).toEqual([
      { a: { at: '9' } },
      { a: { at: '9' }, b: { at: '8' } },
      { a: { at: '6' }, b: { at: '8' } },
      { a: { at: '6' }, b: { at: '5' } },
    ])
  })

  it('has nothing to say about no anchors', async () => {
    const merge = anchorMerge({ anchors: [], pager: pagerOver({}, 10), budget: 10 })
    expect(ids(await merge.take(10))).toEqual([])
    expect(merge.exhausted).toBe(true)
    expect(merge.pagesRead).toBe(0)
  })
})
