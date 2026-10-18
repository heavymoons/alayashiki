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
 *
 * Nothing in either property is about time, which is why `order` exists. `byTag`
 * wants the highest key first because its key starts with `updatedAt` and a
 * reader wants the newest; `byKindTitle` wants the lowest first, because its key
 * is the title and a reader wants A before Z. Those are the same merge with the
 * comparison turned round, and writing it twice would mean the budget and the
 * gapless resume were held by tests in one copy and by nobody in the other.
 */

/** One row of a driving stream, reduced to what merging needs. */
export type DrivenItem = {
  objectId: string
  /**
   * The driving index's sort key. What orders the merge, and what makes
   * duplicates equal.
   *
   * Two rows the merge must both return need two different keys here, because
   * equality is read as "the same object in two streams" and the second one is
   * consumed without being returned. `byTag`'s key ends in the object id and so
   * is unique by construction; a key that is not — `byKindTitle`'s is the title
   * alone, and two objects may share a title — has to be made unique by
   * whoever builds it.
   */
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

/**
 * Which end of the order the merge takes from.
 *
 * Named for the keys rather than for the comparison, because what a caller
 * knows is what its index holds: `descending` is `byTag`'s newest-first,
 * `ascending` is `byKindTitle`'s A-to-Z. A pager must hand its pages back in
 * this same direction — it is the index's own `ScanIndexForward` said again
 * here, not a sort this applies.
 */
export type MergeOrder = 'descending' | 'ascending'

export type AnchorMerge = {
  /** Up to `count` objects, in `order`, each returned once. */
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
  /**
   * Which way the streams run. Omitted is `descending`, which is what every
   * caller wanted before there was a second direction to want.
   *
   * Defaulted rather than required so that adding it changed no caller: the two
   * that drive `byTag` are read by `find_context` and by the open-task list
   * behind every phase-ending write, and both order by `updatedAt`.
   */
  order?: MergeOrder
  from?: AnchorPositions
}): AnchorMerge => {
  // A repeated anchor is a valid public input — neither GraphQL nor JSON Schema
  // says an array's elements are distinct — and repeating one buys nothing: the
  // same query, the same rows. Left in, it is worse than useless, because one
  // buffer is shared by two passes of the loop below and the second pass reads
  // the head the first one has already taken.
  const anchors = Array.from(new Set(args.anchors))
  const { pager, budget } = args
  /**
   * Whether `candidate` is the one to take, given the best head so far.
   *
   * Strict either way, and that is what keeps the dedupe below working: on a
   * tie nothing replaces the best, so `best` stays the row every equal head is
   * compared against and every stream holding it moves past it together.
   */
  const ahead =
    (args.order ?? 'descending') === 'ascending'
      ? (candidate: string, best: string) => candidate < best
      : (candidate: string, best: string) => candidate > best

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
      // mean deciding that a stream has nothing ahead of the others when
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
        if (ahead(head.sortKey, best.sortKey)) best = head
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
