import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'

import {
  BACKFILL_COMPLETE_PHASE,
  FINDING_INDEX_COMPLETE_PHASE,
  MAX_FINDING_INDEX_ROWS,
  WORKSPACE_ID,
} from '../../shared/constants'
import { findingKeysOf } from '../../shared/decisions'
import type { FindingKey } from '../../shared/decisions'
import { artifactKey, asRetention } from '../../shared/retention'
import { blobStatePk, findingCurrentPk, tagPk, workspaceObjectId } from '../../shared/keys'
import { WEEKS_KEPT, isoWeek, namespaceOf, topicPairs, weekAttribute } from '../../shared/vocabulary'

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}))

/**
 * The one-off repair that makes the relations true for what came before them.
 *
 * `ObjectBlob` was added after bytes had already been written, so every key
 * laid down before it has nothing naming it. Left that way, a purge would read
 * its strongly consistent partition, find nothing, and report success with the
 * bytes still there — and the sweep for versions nobody owns could never tell
 * an orphan from something it simply has no row for yet. The same is true of
 * the vocabulary: `TagStat` and `TagPair` have always been maintained
 * best-effort, so their counts have drifted and rows that fell to zero were
 * never removed.
 *
 * Every pass here is a `Scan`, which nothing else in this system does. That is
 * not an oversight of the design rule but the exception it allows for: the
 * question really is "every row", there is no index that could answer it, and
 * this runs once by hand rather than in anybody's request.
 *
 * Two properties hold throughout, and everything else follows from them. Every
 * write is **idempotent** — a conditional `Put` that yields to whatever is
 * already there, or a `SET` of a computed value, never an `ADD` of a delta. And
 * every pass keeps its place, so running out of time costs another invocation
 * rather than the work.
 */

/**
 * The passes, in the only order they may run.
 *
 * `revisions` comes before `artifacts` because a row is written once and never
 * overwritten, so whoever writes a key first decides its state. A revision's
 * snapshot is proof that bytes were committed and are named by history, which
 * makes `live` the right answer; an artifact row that is still `pending`
 * would say `reserved` about the same key, and a `reserved` row is something
 * collection eventually deletes. First writer wins, so the one that can only
 * be right goes first.
 *
 * The vocabulary passes come in pairs: one marks what is still in use, the next
 * reads those marks. Marking and acting cannot be the same pass, because
 * "nothing carries this tag any more" is a statement about the whole table and
 * cannot be made while still walking it.
 */
const PHASES = [
  'revisions',
  'artifacts',
  'tags-seen',
  'tags',
  'pairs-seen',
  'pairs',
  'verify-revisions',
  'verify-artifacts',
] as const

/**
 * The second repair, and why it is a campaign of its own rather than two more
 * phases on the end of the first.
 *
 * `runBackfill` does nothing at all once `complete` is up, and `complete` is
 * already up on every deployment that finished the `ObjectBlob` repair. Phases
 * appended to that list would never run there, while the flag they were gated
 * on went on saying everything was done — a backfill that reports success and
 * writes nothing, which is precisely the failure `ObjectBlob`'s own flag exists
 * to prevent. So this list has its own completion row, raised only by its own
 * verifying pass.
 */
const FINDING_PHASES = ['findings', 'verify-findings'] as const

type Phase = (typeof PHASES)[number] | (typeof FINDING_PHASES)[number]

/** The marking pass each recounting pass reads the generation of. */
const MARKED_BY: Partial<Record<Phase, Phase>> = { tags: 'tags-seen', pairs: 'pairs-seen' }

/**
 * How long one invocation works before saving its place.
 *
 * Under the fifteen minutes Lambda allows, by enough that the page in flight
 * when the budget runs out still has room to finish. Being cut off by the
 * runtime instead is not wrong — every write is idempotent and the last saved
 * cursor is only a page behind — but it costs a page of rework each time.
 */
const BUDGET_MS = 13 * 60 * 1000

/** Small enough that a page's worth of per-row writes fits comfortably inside the budget check. */
const SCAN_PAGE = 200

/**
 * How many carriers of one tag are read between two chances to stop.
 *
 * Recounting a tag walks every object carrying it, and nothing bounds how many
 * that is — a tag on a million objects is a legal tag. So the walk is what has
 * to be interruptible, and this is the work it commits to before looking at the
 * clock again. A hundred is one query, and for a pair a hundred point reads
 * beside it: a fraction of a second, whatever the tag.
 */
const CARRIER_PAGE = 100

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

/**
 * Where a row that could not be finished in one invocation had got to.
 *
 * `key` names the row it belongs to — the tag, or the pair — so a resumed run
 * that finds itself somewhere else discards it rather than counting one row's
 * progress against another.
 */
type RowProgress = {
  key: string
  cursor?: Record<string, unknown>
  tally: Record<string, unknown>
}

type PhaseState = {
  cursor?: Record<string, unknown>
  row?: RowProgress
  generation: string
  finished: boolean
  missing: number
}

const readPhase = async (phase: string): Promise<PhaseState> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: table('BACKFILL_STATE_TABLE'),
      Key: { phase },
      ConsistentRead: true,
    }),
  )
  return {
    cursor: (Item?.cursor as Record<string, unknown> | undefined) ?? undefined,
    row: (Item?.row as RowProgress | undefined) ?? undefined,
    // A resumed phase keeps the generation it started with. Minting a new one
    // would orphan the marks already written under the old one.
    generation: Item?.generation ? String(Item.generation) : new Date().toISOString(),
    finished: Boolean(Item?.finishedAt),
    missing: Number(Item?.missing ?? 0),
  }
}

const savePhase = async (
  phase: string,
  generation: string,
  cursor: Record<string, unknown> | undefined,
  row: RowProgress | undefined,
): Promise<void> => {
  await db.send(
    new UpdateCommand({
      TableName: table('BACKFILL_STATE_TABLE'),
      Key: { phase },
      UpdateExpression:
        'SET generation = :gen, #cursor = :cursor, #row = :row, updatedAt = :now,' +
        ' #typename = :type',
      // `cursor` and `row` are reserved words in an expression, as is
      // `__typename` by virtue of starting with an underscore.
      ExpressionAttributeNames: {
        '#cursor': 'cursor',
        '#row': 'row',
        '#typename': '__typename',
      },
      ExpressionAttributeValues: {
        ':gen': generation,
        ':cursor': cursor ?? null,
        ':row': row ?? null,
        ':now': new Date().toISOString(),
        ':type': 'BackfillState',
      },
    }),
  )
}

const finishPhase = async (phase: string, generation: string): Promise<void> => {
  await db.send(
    new UpdateCommand({
      TableName: table('BACKFILL_STATE_TABLE'),
      Key: { phase },
      UpdateExpression:
        'SET generation = :gen, finishedAt = :now, updatedAt = :now, #typename = :type' +
        ' REMOVE #cursor, #row',
      ExpressionAttributeNames: {
        '#cursor': 'cursor',
        '#row': 'row',
        '#typename': '__typename',
      },
      ExpressionAttributeValues: {
        ':gen': generation,
        ':now': new Date().toISOString(),
        ':type': 'BackfillState',
      },
    }),
  )
}

/** Fail-safe by construction: see the note on the field. */
const countMissing = async (phase: string, found: number): Promise<void> => {
  if (found === 0) return
  await db.send(
    new UpdateCommand({
      TableName: table('BACKFILL_STATE_TABLE'),
      Key: { phase },
      UpdateExpression: 'ADD #missing :n',
      ExpressionAttributeNames: { '#missing': 'missing' },
      ExpressionAttributeValues: { ':n': found },
    }),
  )
}

/**
 * Writes a row for a key, unless something already speaks for it.
 *
 * `attribute_not_exists` is the whole safety of this function. A live writer is
 * running while the backfill walks, and so is the collector; overwriting would
 * mean turning a `live` row — bytes a revision names — back into a reservation,
 * which is a row whose entire purpose is to be collected. Yielding to whatever
 * is there is always right, because anything already there was written by
 * something that knew more than a scan does.
 */
const putBlob = async (row: {
  objectId: string
  s3Key: string
  artifactId?: string
  revisionId?: string
  state: 'live' | 'reserved'
  reservedUntil?: string
  createdAt: string
}): Promise<boolean> => {
  try {
    await db.send(
      new PutCommand({
        TableName: table('OBJECT_BLOB_TABLE'),
        Item: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, row.objectId),
          s3Key: row.s3Key,
          workspaceId: WORKSPACE_ID,
          objectId: row.objectId,
          artifactId: row.artifactId,
          revisionId: row.revisionId,
          state: row.state,
          ...(row.state === 'reserved'
            ? {
                reservedUntil: row.reservedUntil,
                blobStatePk: blobStatePk(WORKSPACE_ID, 'reserved'),
              }
            : {}),
          createdAt: row.createdAt,
          __typename: 'ObjectBlob',
        },
        ConditionExpression: 'attribute_not_exists(s3Key)',
      }),
    )
    return true
  } catch (error) {
    if (error instanceof Error && error.name === 'ConditionalCheckFailedException') return false
    throw error
  }
}

const hasBlob = async (objectId: string, s3Key: string): Promise<boolean> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: table('OBJECT_BLOB_TABLE'),
      Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId), s3Key },
      ConsistentRead: true,
    }),
  )
  return Boolean(Item)
}

/** Every key a revision's own record says exists. */
const keysOfRevision = (item: Record<string, unknown>): { s3Key: string; artifactId?: string; revisionId?: string }[] => {
  const revisionId = String(item.revisionId)
  const keys: { s3Key: string; artifactId?: string; revisionId?: string }[] = []
  // The snapshot names bytes that were committed, whether or not the artifact
  // row saying so still exists. That is the case this pass is here for.
  if (item.artifactId) keys.push({ s3Key: `committed/${String(item.artifactId)}`, artifactId: String(item.artifactId) })
  if (item.contentS3Key) keys.push({ s3Key: String(item.contentS3Key), revisionId })
  return keys
}

/**
 * Every key an artifact row implies, and what may be said about each.
 *
 * Both prefixes, always. `pending/` is the copy source, and a successful commit
 * leaves those bytes exactly where they were — nothing deletes them, and until
 * a row names them nothing can. Its deadline is the row's own expiry, already
 * past for anything committed, which is precisely the state that has the
 * collector take it.
 *
 * The destination is `live` only when the row says it was committed there.
 * Anything else gets a reservation carrying that same expiry, which lands in
 * the right place either way: an upload still inside its window keeps the
 * window, and can still commit against this row, while one whose window closed
 * is collectable the moment the grace period is up.
 */
const keysOfArtifact = (
  item: Record<string, unknown>,
): { s3Key: string; state: 'live' | 'reserved'; reservedUntil?: string }[] => {
  const artifactId = String(item.artifactId)
  // The retention settles the destination prefix. Everything this pass was
  // written for predates retention and is therefore permanent, but deriving the
  // key rather than reading it would name bytes that were never written and
  // miss the ones that were, if this were ever run again after.
  const retention = asRetention(item.retention ? String(item.retention) : null, 'permanent')
  const committedKey = artifactKey(retention, artifactId)
  const deadline = String(item.expiresAt ?? item.createdAt ?? new Date(0).toISOString())
  const committed = item.state === 'committed' && String(item.s3Key) === committedKey

  return [
    committed
      ? { s3Key: committedKey, state: 'live' as const }
      : { s3Key: committedKey, state: 'reserved' as const, reservedUntil: deadline },
    { s3Key: `pending/${artifactId}`, state: 'reserved' as const, reservedUntil: deadline },
  ]
}

/**
 * What a recount needs to know about a tag, and all it needs to know.
 *
 * Never the carriers themselves. Nothing bounds how many objects carry a tag,
 * so a set of them is a set with no ceiling, and holding one is how a recount
 * runs a Lambda out of memory on the very tag most worth counting. What the row
 * is rebuilt from is a running count, the latest stamp seen, and one bucket per
 * week kept — at most eight numbers, whatever the tag.
 */
type TagTally = { count: number; lastUsedAt: string; weeks: Record<string, number> }

const emptyTagTally = (): TagTally => ({ count: 0, lastUsedAt: '', weeks: {} })

/** What a pair needs: how many objects carry both, and when that was last true. */
type PairTally = { count: number; lastSeenAt: string }

const emptyPairTally = (): PairTally => ({ count: 0, lastSeenAt: '' })

type Walk<Tally> = {
  done: boolean
  cursor?: Record<string, unknown>
  tally: Tally
}

/** One page of a tag's carriers, from the index that answers "who carries this". */
const carrierPage = async (tag: string, cursor: Record<string, unknown> | undefined) =>
  db.send(
    new QueryCommand({
      TableName: table('OBJECT_TAG_TABLE'),
      IndexName: 'byTag',
      KeyConditionExpression: 'tagPk = :pk',
      ExpressionAttributeValues: { ':pk': tagPk(WORKSPACE_ID, tag) },
      ExclusiveStartKey: cursor,
      Limit: CARRIER_PAGE,
    }),
  )

/**
 * Counts a tag's carriers, stopping wherever the clock says to.
 *
 * The walk itself is the unbounded thing, so the walk is what is interruptible:
 * it folds each page into the tally and gives back both the tally and the place
 * to carry on from. Its caller writes those to the phase row, and the next
 * invocation hands them back.
 *
 * The week the horizon is measured from is the run's own, not the tag's last
 * use. That is what the live writers do — `updateTagStats` prunes relative to
 * the moment it writes — and it is also what keeps the tally finite: a horizon
 * that moved with the data would let one bucket exist per week the workspace
 * has ever seen.
 */
const countCarriers = async (
  tag: string,
  start: Walk<TagTally>,
  horizon: Date,
  deadline: number,
): Promise<Walk<TagTally>> => {
  let cursor = start.cursor
  const tally: TagTally = { ...start.tally, weeks: { ...start.tally.weeks } }

  do {
    const page = await carrierPage(tag, cursor)
    for (const item of page.Items ?? []) {
      tally.count += 1
      const stamp = String(item.updatedAt ?? '')
      if (stamp > tally.lastUsedAt) tally.lastUsedAt = stamp
      const at = new Date(stamp)
      if (Number.isNaN(at.getTime()) || at < horizon) continue
      const attribute = weekAttribute(isoWeek(at))
      tally.weeks[attribute] = (tally.weeks[attribute] ?? 0) + 1
    }

    cursor = page.LastEvaluatedKey
    if (cursor && Date.now() >= deadline) return { done: false, cursor, tally }
  } while (cursor)

  return { done: true, tally }
}

/**
 * Counts the objects carrying both of a pair's tags, stopping where told.
 *
 * One side drives and the other is asked per object, rather than both sides
 * being gathered and intersected. Two sets in memory is two ceilings nobody
 * set; a point read per carrier is a fixed cost per row and needs nothing kept
 * but a number and a place. The read goes to the base table, where the answer
 * is strongly consistent — the driving side is an index because only an index
 * can answer "who carries this", but "does this object also carry that" is a
 * key, and a key deserves the certain answer.
 *
 * Which side drives is fixed by the pair's own spelling, because a resumed run
 * has to walk the side its saved place refers to.
 */
const countBothCarriers = async (
  driving: string,
  other: string,
  start: Walk<PairTally>,
  deadline: number,
): Promise<Walk<PairTally>> => {
  let cursor = start.cursor
  const tally: PairTally = { ...start.tally }

  do {
    const page = await carrierPage(driving, cursor)
    for (const item of page.Items ?? []) {
      const { Item } = await db.send(
        new GetCommand({
          TableName: table('OBJECT_TAG_TABLE'),
          Key: {
            workspaceObjectId: workspaceObjectId(WORKSPACE_ID, String(item.objectId)),
            tag: other,
          },
          ConsistentRead: true,
        }),
      )
      if (!Item) continue
      tally.count += 1
      const stamp = String(item.updatedAt ?? '')
      if (stamp > tally.lastSeenAt) tally.lastSeenAt = stamp
    }

    cursor = page.LastEvaluatedKey
    if (cursor && Date.now() >= deadline) return { done: false, cursor, tally }
  } while (cursor)

  return { done: true, tally }
}

/** Whether a saved place belongs to the row about to be worked on. */
const resumeOf = <Tally>(row: RowProgress | undefined, key: string, empty: Tally): Walk<Tally> =>
  row?.key === key
    ? { done: false, cursor: row.cursor, tally: row.tally as Tally }
    : { done: false, tally: empty }

/**
 * A tag's row, rebuilt rather than corrected.
 *
 * A full `Put`, because the weekly buckets are attributes named after the weeks
 * themselves and an update cannot remove the ones it does not know about. What
 * they hold afterwards is not what they held before: the original counted every
 * add and remove as it happened, and the only evidence still on disk is when
 * each surviving tag row was last written. "This tag is on something touched
 * that week" is a weaker claim than the one it replaces, and it is the
 * strongest one the surviving evidence supports.
 *
 * Counts here rank suggestions and nothing else. Nothing deletes bytes, refuses
 * a write or decides an authorization on the strength of one, which is why
 * reading them back from an index that lags by milliseconds is a fair trade
 * against a drift that has been accumulating for as long as the workspace has
 * existed.
 */
const rebuildTagStat = async (tag: string, tally: TagTally, seenBy: string): Promise<void> => {
  const lastUsedAt = tally.lastUsedAt || new Date().toISOString()
  const weeks = tally.weeks

  await db.send(
    new PutCommand({
      TableName: table('TAG_STAT_TABLE'),
      Item: {
        workspaceId: WORKSPACE_ID,
        tag,
        namespace: namespaceOf(tag),
        count: tally.count,
        lastUsedAt,
        tagNamespacePk: `WS#${WORKSPACE_ID}#NS#${namespaceOf(tag)}`,
        // Recency is what this index orders by, so it is keyed on when the tag
        // was last used and not on when this repair happened to run.
        tagNamespaceSk: `${lastUsedAt}#${tag}`,
        ...weeks,
        // Carried forward, because this replaces the row rather than editing
        // it. Dropped, the mark would be gone the moment it was acted on, and a
        // second run would read its own recount as evidence that nothing
        // carries the tag and delete it.
        seenBy,
        __typename: 'TagStat',
      },
    }),
  )
}

/**
 * Whether a vocabulary row carrying no mark is really nobody's.
 *
 * A mark means the marking pass saw a live tag row for it. Missing a mark is
 * meant to say nothing carries this any more — but it is also true of every row
 * a writer creates *after* the marking pass has walked past that range, and
 * those rows are alive. Deleting one takes a tag out of every listing while its
 * `ObjectTag` rows sit there untouched, and nothing repairs it later: once the
 * flag is up the backfill does nothing at all.
 *
 * Two independent reasons to keep a row, either of which is enough on its own.
 * Something still carries it, which the index answers. Or it has been touched
 * since the marking pass began — which is the case where the index has not
 * caught up and its silence is worth nothing. The generation is the moment that
 * pass started, so the comparison is exactly "did this arrive behind the
 * marker's back".
 *
 * The bias is deliberate and one-directional. Sparing a row that should have
 * gone leaves a stale entry until a later rebuild; deleting one that should
 * have stayed loses a name nobody can find again.
 */
const removable = (touchedAt: unknown, carriers: number, generation: string): boolean => {
  if (carriers > 0) return false
  return !(typeof touchedAt === 'string' && touchedAt >= generation)
}

/**
 * What one row's work came to.
 *
 * `done: false` means the clock ran out inside the row, and `row` is where to
 * pick it up. Only the recounting passes can answer that way; everything else
 * finishes a row or throws.
 */
type VisitResult = { done: boolean; written: number; row?: RowProgress }

type Visit = (
  item: Record<string, unknown>,
  state: PhaseState,
  deadline: number,
) => Promise<VisitResult>

/** The scanned table's own key, taken from a row so the scan can resume after it. */
type KeyOf = (item: Record<string, unknown>) => Record<string, unknown>

/**
 * One pass over one table, remembering where it stopped — at two depths.
 *
 * Between rows, the place saved is the row just finished, not the page it came
 * from. `ExclusiveStartKey` takes any item's key and not only a page boundary,
 * which is what makes that possible, and it is the difference between a run
 * that advances and one that does not: rows here cost wildly different amounts,
 * and a page of two hundred expensive ones is work no invocation can finish.
 *
 * Inside a row, for the passes where one row is itself unbounded. A recount
 * walks every object carrying a tag and nothing caps how many that is, so the
 * row hands back where it got to and the place recorded stays *before* it —
 * the next invocation is given the same row again, along with what it had
 * already counted. Saving the row's own key there instead would skip it.
 *
 * Between them the two guarantee the pass advances. Every invocation either
 * finishes a row or carries one further along, and neither can be undone by
 * the next.
 *
 * A page boundary still saves, for the ordinary case where the budget is
 * nowhere near spent: an unplanned death then costs the page in flight rather
 * than the pass.
 */
const scanPhase = async (
  phase: Phase,
  tableVariable: string,
  visit: Visit,
  keyOf: KeyOf,
  deadline: number,
): Promise<{ finished: boolean; written: number }> => {
  const state = await readPhase(phase)
  if (state.finished) return { finished: true, written: 0 }

  let cursor = state.cursor
  // Where a suspension records itself: after the last row actually finished,
  // which is not where the scan is reading from once a page is under way.
  let resumeFrom = state.cursor
  let written = 0

  do {
    const page = await db.send(
      new ScanCommand({
        TableName: table(tableVariable),
        ExclusiveStartKey: cursor,
        Limit: SCAN_PAGE,
      }),
    )

    for (const item of page.Items ?? []) {
      const outcome = await visit(item, state, deadline)
      written += outcome.written

      if (!outcome.done) {
        await savePhase(phase, state.generation, resumeFrom, outcome.row)
        return { finished: false, written }
      }

      // A finished row invalidates whatever progress was carried into it.
      state.row = undefined
      resumeFrom = keyOf(item)

      // Checked after the row rather than before it, so a run always moves.
      // Stopping before doing anything is how a budget too small for one row
      // would spin forever.
      if (Date.now() >= deadline) {
        await savePhase(phase, state.generation, resumeFrom, undefined)
        return { finished: false, written }
      }
    }

    cursor = page.LastEvaluatedKey
    if (cursor) {
      resumeFrom = cursor
      await savePhase(phase, state.generation, cursor, undefined)
    }
  } while (cursor)

  await finishPhase(phase, state.generation)
  return { finished: true, written }
}

/**
 * Every `FindingCurrent` row an object should have, from the tags it has.
 *
 * Off the object's own `tags` list, and not off the `ObjectTag` rows —
 * unusually for a pass here, which is worth saying why. `pairs-seen` reads
 * those rows because the list is a copy and copies drift. This one has to read
 * the list, because the list is what the write below *conditions on*: a
 * `contains` over a set of rows is not something a condition can express, so
 * two sources would mean deciding from one and checking the other, and a row
 * would be written whenever they disagreed. Both are written by the same
 * transaction, so the only disagreement possible is one that never commits.
 *
 * The cap is not applied. It bounds a *transaction*, and this writes one row at
 * a time with no transaction to bound; an object already carrying more pairs
 * than a write would now accept still has to be findable, because leaving its
 * rows out is how a predecessor goes unretired. Said out loud in the log so
 * that whoever meets the refusal at the door later can see it was known.
 */
const findingRowsFor = (item: Record<string, unknown>): FindingKey[] => {
  // Nothing can observe this line, and it stays. `deleteObject` writes `tags:
  // []` in the same transaction that sets `deletedAt`, so a tombstone claims
  // nothing on the strength of its tags alone — removing this changes no
  // answer. What it costs is a sentence; what it buys is that a future path
  // which tombstones an object without emptying its tags does not quietly start
  // indexing tombstones.
  if (item.deletedAt) return []
  const keys = findingKeysOf(String(item.kind), (item.tags ?? []) as string[])
  if (keys.length > MAX_FINDING_INDEX_ROWS) {
    console.log(
      JSON.stringify({
        event: 'backfill.finding_over_cap',
        objectId: String(item.objectId),
        rows: keys.length,
      }),
    )
  }
  return keys
}

/**
 * Writes one `FindingCurrent` row, unless the object has stopped claiming it.
 *
 * Two conditions, and the second is the whole reason this is a transaction
 * rather than a `Put`. `attribute_not_exists` makes it idempotent, the way
 * `putBlob` is. The `ConditionCheck` on the object is what closes the race with
 * the writers, which are deployed **before** this runs and are therefore live
 * while it walks: a finding retired between this scan reading it and this write
 * landing would have had its row deleted by a transaction that ran before the
 * row existed, and the row would then be written behind the retirement's back
 * and never removed. Checking the object's own tag list at the moment of the
 * write is what makes that impossible in that order too.
 *
 * The check names the tags the key is made of — status, anchor and type — and
 * the subject where there is one. A finding filed under the empty subject
 * cannot have "and still has no subject" expressed as a condition, so the one
 * residual race is a legacy finding acquiring a subject inside this window; it
 * costs a spare row under the empty subject, which shows up as a `mayReplace`
 * naming something that has since been labelled.
 */
const putFindingRow = async (objectId: string, key: FindingKey, updatedAt: string): Promise<boolean> => {
  const names: Record<string, string> = { '#tags': 'tags' }
  const values: Record<string, unknown> = {
    ':status': 'status:current',
    ':anchor': key.anchor,
    ':type': `type:${key.type}`,
  }
  let condition =
    'attribute_not_exists(deletedAt) AND contains(#tags, :status) AND contains(#tags, :anchor)' +
    ' AND contains(#tags, :type)'
  if (key.subject !== '') {
    condition += ' AND contains(#tags, :subject)'
    values[':subject'] = `subject:${key.subject}`
  }

  try {
    await db.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: table('OBJECT_TABLE'),
              Key: { workspaceId: WORKSPACE_ID, objectId },
              ConditionExpression: condition,
              ExpressionAttributeNames: names,
              ExpressionAttributeValues: values,
            },
          },
          {
            Put: {
              TableName: table('FINDING_CURRENT_TABLE'),
              Item: {
                findingPk: findingCurrentPk(WORKSPACE_ID, key.anchor, key.type, key.subject),
                objectId,
                workspaceId: WORKSPACE_ID,
                anchor: key.anchor,
                type: key.type,
                subject: key.subject,
                updatedAt,
                __typename: 'FindingCurrent',
              },
              ConditionExpression: 'attribute_not_exists(findingPk)',
            },
          },
        ],
      }),
    )
    return true
  } catch (error) {
    if (error instanceof Error && error.name === 'TransactionCanceledException') return false
    throw error
  }
}

const hasFindingRow = async (objectId: string, key: FindingKey): Promise<boolean> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: table('FINDING_CURRENT_TABLE'),
      Key: {
        findingPk: findingCurrentPk(WORKSPACE_ID, key.anchor, key.type, key.subject),
        objectId,
      },
      ConsistentRead: true,
    }),
  )
  return Boolean(Item)
}

/** What a pass does with one row, and how to say where that row was. */
const visitors: Record<Phase, { table: string; visit: Visit; keyOf: KeyOf }> = {
  revisions: {
    table: 'REVISION_TABLE',
    keyOf: (item) => ({
      workspaceObjectId: String(item.workspaceObjectId),
      revisionId: String(item.revisionId),
    }),
    visit: async (item) => {
      let written = 0
      for (const key of keysOfRevision(item)) {
        const created = await putBlob({
          objectId: String(item.objectId),
          state: 'live',
          createdAt: String(item.createdAt ?? new Date().toISOString()),
          ...key,
        })
        if (created) written += 1
      }
      return { done: true, written }
    },
  },

  artifacts: {
    table: 'ARTIFACT_TABLE',
    keyOf: (item) => ({ artifactId: String(item.artifactId) }),
    visit: async (item) => {
      let written = 0
      for (const key of keysOfArtifact(item)) {
        const created = await putBlob({
          objectId: String(item.objectId),
          artifactId: String(item.artifactId),
          createdAt: String(item.createdAt ?? new Date().toISOString()),
          ...key,
        })
        if (created) written += 1
      }
      return { done: true, written }
    },
  },

  'tags-seen': {
    table: 'OBJECT_TAG_TABLE',
    keyOf: (item) => ({
      workspaceObjectId: String(item.workspaceObjectId),
      tag: String(item.tag),
    }),
    // A `SET`, so a row visited twice is marked once. It creates the stat row
    // when there is none, which is itself a repair: a tag in use with no row at
    // all is invisible to every listing that reads the vocabulary.
    visit: async (item, state) => {
      await db.send(
        new UpdateCommand({
          TableName: table('TAG_STAT_TABLE'),
          Key: { workspaceId: WORKSPACE_ID, tag: String(item.tag) },
          UpdateExpression: 'SET seenBy = :gen',
          ExpressionAttributeValues: { ':gen': state.generation },
        }),
      )
      return { done: true, written: 1 }
    },
  },

  tags: {
    table: 'TAG_STAT_TABLE',
    keyOf: (item) => ({ workspaceId: String(item.workspaceId), tag: String(item.tag) }),
    visit: async (item, state, deadline) => {
      const tag = String(item.tag)
      const horizon = new Date(Date.now() - WEEKS_KEPT * 7 * 86_400_000)

      // One walk, whichever branch follows. Both need the same answer — how
      // many objects carry this — and asking twice would double the only
      // expensive thing this pass does.
      const walk = await countCarriers(
        tag,
        resumeOf(state.row, tag, emptyTagTally()),
        horizon,
        deadline,
      )
      if (!walk.done) {
        return { done: false, written: 0, row: { key: tag, cursor: walk.cursor, tally: walk.tally } }
      }

      if (String(item.seenBy ?? '') !== state.generation) {
        if (!removable(item.lastUsedAt, walk.tally.count, state.generation)) {
          console.log(JSON.stringify({ event: 'backfill.tag_spared', tag }))
          return { done: true, written: 0 }
        }
        // Nothing carries this tag. A row that fell to zero and one whose object
        // was deleted are the same thing seen from here, and both are the rows
        // the best-effort updates were never able to remove.
        await db.send(
          new DeleteCommand({
            TableName: table('TAG_STAT_TABLE'),
            Key: { workspaceId: WORKSPACE_ID, tag },
          }),
        )
        return { done: true, written: 1 }
      }

      await rebuildTagStat(tag, walk.tally, state.generation)
      return { done: true, written: 1 }
    },
  },

  'pairs-seen': {
    table: 'OBJECT_TABLE',
    keyOf: (item) => ({ workspaceId: String(item.workspaceId), objectId: String(item.objectId) }),
    visit: async (item, state) => {
      if (item.deletedAt) return { done: true, written: 0 }
      const objectId = String(item.objectId)
      // Read from `ObjectTag` rather than from the copy on the object. The copy
      // is a cache the feed reads, and a cache that has drifted is exactly what
      // this pass exists to stop trusting.
      const { Items } = await db.send(
        new QueryCommand({
          TableName: table('OBJECT_TAG_TABLE'),
          KeyConditionExpression: 'workspaceObjectId = :k',
          ExpressionAttributeValues: { ':k': workspaceObjectId(WORKSPACE_ID, objectId) },
          ConsistentRead: true,
        }),
      )
      const pairs = topicPairs((Items ?? []).map((row) => String(row.tag)))
      for (const pair of pairs) {
        await db.send(
          new UpdateCommand({
            TableName: table('TAG_PAIR_TABLE'),
            Key: { workspaceId: WORKSPACE_ID, pair },
            UpdateExpression: 'SET seenBy = :gen',
            ExpressionAttributeValues: { ':gen': state.generation },
          }),
        )
      }
      return { done: true, written: pairs.length }
    },
  },

  pairs: {
    table: 'TAG_PAIR_TABLE',
    keyOf: (item) => ({ workspaceId: String(item.workspaceId), pair: String(item.pair) }),
    visit: async (item, state, deadline) => {
      const pair = String(item.pair)
      const marked = String(item.seenBy ?? '') === state.generation

      // How many objects carry both, worked out before the unmarked branch as
      // well: whether anything still carries them is half of what decides a row
      // may go, and it is the same walk either way.
      const [first, second] = pair.split('|')
      const walk = await countBothCarriers(
        first ?? '',
        second ?? '',
        resumeOf(state.row, pair, emptyPairTally()),
        deadline,
      )
      if (!walk.done) {
        return {
          done: false,
          written: 0,
          row: { key: pair, cursor: walk.cursor, tally: walk.tally },
        }
      }

      if (!marked) {
        if (!removable(item.lastSeenAt, walk.tally.count, state.generation)) {
          console.log(JSON.stringify({ event: 'backfill.pair_spared', pair }))
          return { done: true, written: 0 }
        }
        await db.send(
          new DeleteCommand({
            TableName: table('TAG_PAIR_TABLE'),
            Key: { workspaceId: WORKSPACE_ID, pair },
          }),
        )
        return { done: true, written: 1 }
      }

      if (walk.tally.count === 0) {
        // Marked as in use and yet nothing carries both. The marks came from
        // the base table and the driving side of this walk from an index, so
        // the index is behind; leaving the row is the safe answer, and the next
        // run settles it.
        console.log(JSON.stringify({ event: 'backfill.pair_unresolved', pair }))
        return { done: true, written: 0 }
      }

      await db.send(
        new PutCommand({
          TableName: table('TAG_PAIR_TABLE'),
          Item: {
            workspaceId: WORKSPACE_ID,
            pair,
            count: walk.tally.count,
            lastSeenAt: walk.tally.lastSeenAt || new Date().toISOString(),
            // Kept for the same reason the tag rows keep theirs: this is a
            // replacement, and a mark that vanishes when acted on is evidence
            // the next run would read backwards.
            seenBy: state.generation,
            __typename: 'TagPair',
          },
        }),
      )
      return { done: true, written: 1 }
    },
  },

  findings: {
    table: 'OBJECT_TABLE',
    keyOf: (item) => ({ workspaceId: String(item.workspaceId), objectId: String(item.objectId) }),
    visit: async (item) => {
      let written = 0
      const objectId = String(item.objectId)
      const updatedAt = String(item.updatedAt ?? new Date().toISOString())
      for (const key of findingRowsFor(item)) {
        if (await putFindingRow(objectId, key, updatedAt)) written += 1
      }
      return { done: true, written }
    },
  },

  /**
   * The re-scan, which is the only thing allowed to raise the flag.
   *
   * Presence only, as the blob verifiers are. A row the object no longer claims
   * would be worse than a missing one — an intersection would then retire a
   * finding that covers nothing — but it cannot arise: rows are written by the
   * transaction that writes the tags, or by the pass above, whose condition is
   * the object's own tag list at the moment it lands.
   */
  'verify-findings': {
    table: 'OBJECT_TABLE',
    keyOf: (item) => ({ workspaceId: String(item.workspaceId), objectId: String(item.objectId) }),
    visit: async (item) => {
      let missing = 0
      const objectId = String(item.objectId)
      for (const key of findingRowsFor(item)) {
        if (!(await hasFindingRow(objectId, key))) {
          missing += 1
          console.log(
            JSON.stringify({ event: 'backfill.unindexed', objectId, anchor: key.anchor, subject: key.subject }),
          )
        }
      }
      await countMissing('verify-findings', missing)
      return { done: true, written: missing }
    },
  },

  'verify-revisions': {
    table: 'REVISION_TABLE',
    keyOf: (item) => ({
      workspaceObjectId: String(item.workspaceObjectId),
      revisionId: String(item.revisionId),
    }),
    visit: async (item) => {
      let missing = 0
      for (const key of keysOfRevision(item)) {
        if (!(await hasBlob(String(item.objectId), key.s3Key))) {
          missing += 1
          console.log(
            JSON.stringify({ event: 'backfill.unnamed', from: 'revision', s3Key: key.s3Key }),
          )
        }
      }
      await countMissing('verify-revisions', missing)
      return { done: true, written: missing }
    },
  },

  'verify-artifacts': {
    table: 'ARTIFACT_TABLE',
    keyOf: (item) => ({ artifactId: String(item.artifactId) }),
    visit: async (item) => {
      let missing = 0
      for (const key of keysOfArtifact(item)) {
        if (!(await hasBlob(String(item.objectId), key.s3Key))) {
          missing += 1
          console.log(
            JSON.stringify({ event: 'backfill.unnamed', from: 'artifact', s3Key: key.s3Key }),
          )
        }
      }
      await countMissing('verify-artifacts', missing)
      return { done: true, written: missing }
    },
  },
}

/**
 * Runs the passes in order, as far as the budget allows.
 *
 * Invoke it again to carry on; invoke it once more after that to be told there
 * is nothing left. The flag is written only when the verifying passes have both
 * finished having found nothing unnamed — a claim about the whole of two
 * tables, which is why it cannot be made by the passes that write the rows.
 *
 * If it reports work remaining and `missing` above zero, the flag will never be
 * written: something the writing passes should have covered was not, and the
 * fix is to delete the `BackfillState` rows and run the whole thing again
 * rather than to keep going.
 *
 * The deadline is a parameter and the function is exported, so a test can hand
 * it one that has already passed. Running out of budget is the ordinary case on
 * a workspace with any history, and the property that matters — every
 * invocation advances, however little time it has — cannot be seen at a size a
 * test could otherwise build.
 */
export const runBackfill = async (deadline: number) => {
  const done = await readPhase(BACKFILL_COMPLETE_PHASE)
  if (done.finished) {
    console.log(JSON.stringify({ event: 'backfill.already_complete' }))
    return { complete: true, phase: null, written: 0, missing: 0, remaining: 0 }
  }

  const written: Record<string, number> = {}
  let stoppedAt: Phase | null = null

  for (const phase of PHASES) {
    const marker = MARKED_BY[phase]
    if (marker) {
      // The recounting pass reads the marks the pass before it wrote, so it has
      // to run under that pass's generation rather than one of its own. When
      // they disagree the marks were rewritten since this pass last ran, and its
      // place goes with them: rows it already walked were judged against marks
      // that no longer exist.
      const source = await readPhase(marker)
      const state = await readPhase(phase)
      if (!state.finished && state.generation !== source.generation) {
        await savePhase(phase, source.generation, undefined, undefined)
      }
    }

    const result = await scanPhase(
      phase,
      visitors[phase].table,
      visitors[phase].visit,
      visitors[phase].keyOf,
      deadline,
    )
    written[phase] = result.written
    if (!result.finished) {
      stoppedAt = phase
      break
    }
  }

  const missing =
    (await readPhase('verify-revisions')).missing + (await readPhase('verify-artifacts')).missing

  let remaining = 0
  for (const phase of PHASES) if (!(await readPhase(phase)).finished) remaining += 1

  if (!stoppedAt && missing === 0) {
    await finishPhase(BACKFILL_COMPLETE_PHASE, new Date().toISOString())
    console.log(JSON.stringify({ event: 'backfill.complete', written }))
    return { complete: true, phase: null, written, missing, remaining: 0 }
  }

  console.log(
    JSON.stringify({ event: 'backfill.suspended', stoppedAt, written, missing }),
  )
  return { complete: false, phase: stoppedAt, written, missing, remaining }
}

/**
 * The `FindingCurrent` repair, on the same machinery and with its own flag.
 *
 * Same shape as `runBackfill` above and deliberately not folded into it: the
 * flag it reads is `FINDING_INDEX_COMPLETE_PHASE`, so a deployment that
 * finished the `ObjectBlob` repair years ago still runs this one from the
 * start. Until it raises that flag and the flag has settled, `record_finding`
 * goes on deciding retirements the way it did before, which is what makes
 * shipping the two halves in either order safe.
 */
export const runFindingIndexBackfill = async (deadline: number) => {
  const done = await readPhase(FINDING_INDEX_COMPLETE_PHASE)
  if (done.finished) {
    console.log(JSON.stringify({ event: 'backfill.findings_already_complete' }))
    return { complete: true, phase: null, written: 0, missing: 0, remaining: 0 }
  }

  const written: Record<string, number> = {}
  let stoppedAt: Phase | null = null

  for (const phase of FINDING_PHASES) {
    const result = await scanPhase(
      phase,
      visitors[phase].table,
      visitors[phase].visit,
      visitors[phase].keyOf,
      deadline,
    )
    written[phase] = result.written
    if (!result.finished) {
      stoppedAt = phase
      break
    }
  }

  const missing = (await readPhase('verify-findings')).missing

  let remaining = 0
  for (const phase of FINDING_PHASES) if (!(await readPhase(phase)).finished) remaining += 1

  if (!stoppedAt && missing === 0) {
    await finishPhase(FINDING_INDEX_COMPLETE_PHASE, new Date().toISOString())
    console.log(JSON.stringify({ event: 'backfill.findings_complete', written }))
    return { complete: true, phase: null, written, missing, remaining: 0 }
  }

  console.log(JSON.stringify({ event: 'backfill.findings_suspended', stoppedAt, written, missing }))
  return { complete: false, phase: stoppedAt, written, missing, remaining }
}

/**
 * Both repairs, under one budget.
 *
 * `complete` is the conjunction, because that is what "invoke it again until it
 * says complete" has to mean once there is more than one: an operator who stops
 * at the first `true` would leave the second repair half done and its gate
 * shut. Each repair's own answer is still there beside it, so a run that
 * stalled can be told apart from one that finished.
 */
export const handler = async () => {
  const deadline = Date.now() + BUDGET_MS
  const blobs = await runBackfill(deadline)
  const findings = await runFindingIndexBackfill(deadline)
  return { complete: blobs.complete && findings.complete, blobs, findings }
}
