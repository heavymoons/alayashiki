/**
 * Reading several anchors as one list, in one order, with one cursor.
 *
 * `byTag` gives a stream per anchor, each already ordered — its sort key is
 * `{updatedAt}#{objectId}`, which is the same key whichever tag a row belongs
 * to. So the streams merge: repeatedly take whichever head sorts highest, and
 * the result is every tagged object newest first, without reading either stream
 * to its end. An object carrying two of the anchors appears in both streams at
 * the *same* key, which is what makes the duplicate disappear rather than
 * needing to be spotted afterwards.
 *
 * The merge is here, apart from the client, because the two properties worth
 * testing are exactly the two that are invisible from outside: how many pages
 * of the driving index one request is allowed to read, and whether a cursor
 * resumes without a gap or a repeat. A test drives it with a pager of its own
 * and counts.
 */

/** One row of a driving stream, reduced to what merging needs. */
export type DrivenItem = {
  objectId: string
  /** `byTag`'s sort key. What orders the merge, and what makes duplicates equal. */
  sortKey: string
  /** This row's complete key, which is what resuming after it needs. */
  key: Record<string, unknown>
}

export type AnchorPage = {
  items: DrivenItem[]
  /** Absent means this anchor has no more pages. */
  nextStartKey?: Record<string, unknown>
}

export type AnchorPager = (
  anchor: string,
  startKey: Record<string, unknown> | undefined,
) => Promise<AnchorPage>

/**
 * Where each stream stopped: the key of the last row consumed from it.
 *
 * Keyed by the anchor rather than by position, so a caller that resumes with
 * the anchors in a different order still resumes each stream where it was. An
 * anchor with no entry has had nothing taken from it and starts at the top —
 * which is right, because nothing from it has been returned either.
 */
export type AnchorPositions = Record<string, Record<string, unknown>>

/**
 * One object taken from the merge, with where the streams stood once it was.
 *
 * The positions travel with the item because a caller does not know, when it
 * asks for a page of ids, how many of them it will keep — it filters after
 * hydrating. A single position taken after the whole page was consumed would
 * put the cursor past rows the caller never returned, and those rows would be
 * skipped rather than read on the next call.
 */
export type TakenItem = {
  objectId: string
  /** The driving row's sort key, so a caller can tell a stale projection from a current one. */
  sortKey: string
  positions: AnchorPositions
}

export type AnchorMerge = {
  /** Up to `count` objects, newest first, each returned once. */
  take: (count: number) => Promise<TakenItem[]>
  /** True once every stream has ended. Nothing follows, and no cursor is owed. */
  readonly exhausted: boolean
  /** How many driving pages have been read. The budget is spent across all streams. */
  readonly pagesRead: number
  positions: () => AnchorPositions
}

export const anchorMerge = (args: {
  anchors: readonly string[]
  pager: AnchorPager
  /**
   * How many driving pages this request may read *in total*. Counted across
   * streams, not per stream: the merge needs a head from every anchor before it
   * can name the greatest of them, so a per-stream budget would let the cost
   * grow with the number of anchors.
   */
  budget: number
  from?: AnchorPositions
}): AnchorMerge => {
  // A repeated anchor is a valid public input — neither GraphQL nor JSON Schema
  // says an array's elements are distinct — and repeating one buys nothing: the
  // same query, the same rows. Left in, it is worse than useless, because one
  // buffer is shared by two passes of the loop below and the second pass reads
  // the head the first one has already taken.
  const anchors = Array.from(new Set(args.anchors))
  const { pager, budget } = args

  const buffers = new Map<string, DrivenItem[]>()
  const nextKey = new Map<string, Record<string, unknown> | undefined>()
  const lastPage = new Set<string>()
  const positions: AnchorPositions = {}
  const emitted = new Set<string>()

  for (const anchor of anchors) {
    buffers.set(anchor, [])
    nextKey.set(anchor, args.from?.[anchor])
  }

  let pagesRead = 0
  let exhausted = anchors.length === 0
  /** Set when the budget ran out with a stream still unread. Ordering stops here. */
  let stalled = false

  /**
   * Brings one stream's head into the buffer, if it has one left.
   *
   * A page can come back empty with more to follow — `byTag` returns what fits
   * in a megabyte, not what a caller wanted — so this reads on rather than
   * treating the first empty page as the end of the stream.
   */
  const ready = async (anchor: string): Promise<boolean> => {
    while ((buffers.get(anchor) ?? []).length === 0 && !lastPage.has(anchor)) {
      if (pagesRead >= budget) {
        stalled = true
        return false
      }
      pagesRead += 1
      const page = await pager(anchor, nextKey.get(anchor))
      buffers.set(anchor, [...page.items])
      nextKey.set(anchor, page.nextStartKey)
      if (!page.nextStartKey) lastPage.add(anchor)
    }
    return (buffers.get(anchor) ?? []).length > 0
  }

  const take = async (count: number): Promise<TakenItem[]> => {
    const out: TakenItem[] = []

    while (out.length < count && !stalled && !exhausted) {
      // Every stream is brought to a head first. Comparing without one would
      // mean deciding that a stream has nothing higher than the others when
      // all that is known is that its buffer is empty.
      const live: string[] = []
      for (const anchor of anchors) {
        if (await ready(anchor)) live.push(anchor)
        else if (stalled) break
      }
      if (stalled) break
      if (live.length === 0) {
        exhausted = true
        break
      }

      let best = buffers.get(live[0]!)![0]!
      for (const anchor of live) {
        const head = buffers.get(anchor)![0]!
        if (head.sortKey > best.sortKey) best = head
      }

      // Every stream holding this row moves past it together. That is the
      // dedupe: an object under two anchors is one row at one key in both.
      for (const anchor of live) {
        const head = buffers.get(anchor)![0]!
        if (head.sortKey === best.sortKey) {
          buffers.get(anchor)!.shift()
          positions[anchor] = head.key
        }
      }

      // The same object can still arrive twice at two different keys while the
      // index is catching up with a write — the tag rows are written together
      // but `byTag` is a projection, and it settles a row at a time.
      if (!emitted.has(best.objectId)) {
        emitted.add(best.objectId)
        out.push({ objectId: best.objectId, sortKey: best.sortKey, positions: { ...positions } })
      }
    }

    return out
  }

  return {
    take,
    get exhausted() {
      return exhausted
    },
    get pagesRead() {
      return pagesRead
    },
    positions: () => ({ ...positions }),
  }
}
