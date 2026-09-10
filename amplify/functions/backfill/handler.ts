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
  DUE_AT_SENTINEL,
  DUE_DATE_COMPLETE_PHASE,
  FINDING_INDEX_COMPLETE_PHASE,
  MAX_FINDING_INDEX_ROWS,
  WORKSPACE_ID,
} from '../../shared/constants'
import {
  findingIndexCost,
  findingIndexFits,
  findingKeyId,
  findingKeysOf,
  isCalendarDay,
  readLegacyDueAt,
} from '../../shared/decisions'
import type { FindingKey } from '../../shared/decisions'
import { cancelledGuard, isConflict } from '../shared/conflict'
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
const FINDING_PHASES = ['findings', 'verify-findings', 'verify-finding-rows'] as const

/**
 * The third repair, and a third flag for the same reason the second one has.
 *
 * A due date used to be an instant and is now a calendar day. What is stored
 * has to catch up, and the sort key with it — `statusDueSk` carries the date
 * itself in front of everything else, so a row left in the old form is a row
 * ordered by a longer string than its neighbours.
 *
 * Its own completion row because both of the flags above are already up on
 * deployments that never had a task in them, and a run that finds a flag up
 * does nothing at all.
 */
const DUE_DATE_PHASES = ['due-dates', 'verify-due-dates'] as const

type Phase =
  | (typeof PHASES)[number]
  | (typeof FINDING_PHASES)[number]
  | (typeof DUE_DATE_PHASES)[number]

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
 * What indexing an object would mean, and whether it may be done at all.
 *
 * Off the object's own `tags` list, and not off the `ObjectTag` rows —
 * unusually for a pass here, which is worth saying why. `pairs-seen` reads
 * those rows because the list is a copy and copies drift. This one has to read
 * the list, because the list is part of the state the write below is
 * *conditioned on*: two sources would mean deciding from one and checking the
 * other, and a row would be written whenever they disagreed. Both are written
 * by the same transaction, so the only disagreement possible is one that never
 * commits.
 *
 * **`blocked` is the answer that keeps the migration possible.** A note the old
 * rules allowed — twenty anchors and four durable types — is eighty index rows,
 * and indexing it makes its own delete a hundred and ten actions and its
 * retirement a hundred and eleven, against a hard limit of a hundred. Every way
 * out is then a write of that size, the trim included: the rows could only be
 * removed by a transaction that cannot be sent. So this refuses to make the
 * state rather than trying to escape it afterwards. Such a note keeps no rows,
 * stays deletable and editable, and stays retirable by the search
 * `record_finding` falls back on — which it goes on doing precisely because the
 * verifying pass will not raise the flag while one of these exists.
 *
 * `overCap` is a different thing and is not refused. More rows than a write
 * would now accept is still findable and still affordable; leaving those rows
 * out is how a predecessor goes unretired.
 */
type FindingPlan = { keys: FindingKey[]; blocked: boolean; tags: number }

const findingPlanFor = (item: Record<string, unknown>): FindingPlan => {
  // Nothing can observe this line, and it stays. `deleteObject` writes `tags:
  // []` in the same transaction that sets `deletedAt`, so a tombstone claims
  // nothing on the strength of its tags alone — removing this changes no
  // answer. What it costs is a sentence; what it buys is that a future path
  // which tombstones an object without emptying its tags does not quietly start
  // indexing tombstones.
  if (item.deletedAt) return { keys: [], blocked: false, tags: 0 }

  const tags = (item.tags ?? []) as string[]
  const keys = findingKeysOf(String(item.kind), tags)
  if (keys.length === 0) return { keys: [], blocked: false, tags: tags.length }

  if (!findingIndexFits(tags.length, keys.length)) {
    console.log(
      JSON.stringify({
        event: 'backfill.finding_blocked',
        objectId: String(item.objectId),
        tags: tags.length,
        rows: keys.length,
        actions: findingIndexCost(tags.length, keys.length),
      }),
    )
    return { keys: [], blocked: true, tags: tags.length }
  }

  if (keys.length > MAX_FINDING_INDEX_ROWS) {
    console.log(
      JSON.stringify({
        event: 'backfill.finding_over_cap',
        objectId: String(item.objectId),
        rows: keys.length,
      }),
    )
  }
  return { keys, blocked: false, tags: tags.length }
}

/** The object as it is now, for a walk that has found its snapshot out of date. */
const readObjectRow = async (objectId: string): Promise<Record<string, unknown> | undefined> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: table('OBJECT_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  return Item as Record<string, unknown> | undefined
}

/**
 * How many times a row is re-read before the walk leaves it to the re-scan.
 *
 * An object being edited in a tight loop would otherwise hold one invocation
 * for ever. Giving up costs nothing that is not already covered: the verifying
 * pass finds the row absent and the flag stays down.
 */
const FINDING_WRITE_ATTEMPTS = 3

type PutOutcome = 'written' | 'present' | 'stale'

/**
 * Writes one `FindingCurrent` row, bound to the state its key was chosen from.
 *
 * The condition is the **revision the walk read**, not the tags the key is made
 * of, and the difference is a wrong retirement. `findingKeysOf` picks the
 * lexicographically smallest of several `subject:` tags, so a note read as
 * `subject:z` that gains `subject:a` while keeping `z` has its index moved to
 * `a` by the writer — and a condition asking only "is `z` still there" still
 * holds. The `z` row is written behind the move and never removed, because
 * nothing afterwards looks; the next `record_finding` about `z` then retires a
 * note whose subject is `a`. The whole state the choice was made from is the
 * only thing worth binding to, and `currentRevisionId` names it in one
 * attribute. The same shape is what makes the empty subject safe, which a
 * `contains` could not express at all.
 *
 * A refusal is told apart by position: `CancellationReasons` is positional and
 * the object's check leads, so index nought is the object having moved and
 * anything else is the row already being there. Treating those as one answer is
 * how a walk would either give up on rows that are fine or loop on ones that
 * are not.
 *
 * `attribute_not_exists` on the row keeps it idempotent, the way `putBlob` is.
 */
const putFindingRow = async (
  objectId: string,
  key: FindingKey,
  revisionId: string,
  updatedAt: string,
): Promise<PutOutcome> => {
  try {
    await db.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: table('OBJECT_TABLE'),
              Key: { workspaceId: WORKSPACE_ID, objectId },
              ConditionExpression:
                'attribute_not_exists(deletedAt) AND currentRevisionId = :rev',
              ExpressionAttributeValues: { ':rev': revisionId },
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
    return 'written'
  } catch (error) {
    if (cancelledGuard(error, 1) === 0) return 'stale'
    if (isConflict(error)) return 'present'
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

/**
 * The date at the front of a `statusDueSk`, and whatever followed it.
 *
 * **Not a split on `#`.** `dueAt` was never validated, so the value in front of
 * everything else may contain one — and a value containing a `#` is exactly the
 * kind of row this migration exists for. What can be recognised instead is the
 * end.
 *
 * **The end has had two shapes, and both are still in the table.** From the
 * first commit until `b29c06c` (2026-08-30) the key was `{dueAt}#{objectId}`,
 * two elements. That commit put `{createdAt}` and the capture position in the
 * middle so an inbox could be ordered at all, and its own message settles what
 * happened to what was already there: *"Existing rows keep the old key until
 * next written."* So a facet written before that day and not rewritten since
 * still carries two elements, and reading only the four would answer `undefined`
 * for it — which is what the `unreadable-key` branch is, and it returns before
 * the date is looked at. A two-element key is not an ambiguity a person has to
 * settle; it is an older shape, and the date in front of it can be perfectly
 * unambiguous. No comment written from the code as it stands today can know
 * that. Only the history says it, and this is the second claim in this change
 * about this key's shape that the history contradicted.
 *
 * Four is tried first, and the shorter shape cannot swallow the longer one:
 * what remains of a four-element key once `#{objectId}` comes off ends in
 * `#{createdAt}#{seq}`, so it matches before the fallback is reached.
 *
 * The suffix is whatever followed the date, so the caller rebuilds the key it
 * found rather than the key today's writer would produce. `b29c06c` already
 * decided a two-element key may stay two; only the date in front of it needs
 * replacing, and the ordering the index gives is decided by that date alone.
 *
 * Nothing is returned when the key does not even end in the object's own id. A
 * key nobody can take apart is not one to rewrite from a guess; it is counted,
 * and the flag stays down until a person has looked at it.
 */
const SEQ_TAIL = /#\d{2,}$/
const CREATED_AT_TAIL = /#\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

export const splitStatusDueSk = (
  sk: string,
  objectId: string,
): { dueAt: string; suffix: string } | undefined => {
  const tail = `#${objectId}`
  if (!sk.endsWith(tail)) return undefined
  const withoutId = sk.slice(0, -tail.length)

  const seq = SEQ_TAIL.exec(withoutId)
  if (seq) {
    const withoutSeq = withoutId.slice(0, seq.index)
    const created = CREATED_AT_TAIL.exec(withoutSeq)
    // `withoutSeq` is a prefix of `sk`, so an index into one is an index into
    // the other: the suffix is everything from where the instant begins.
    if (created) {
      return { dueAt: withoutSeq.slice(0, created.index), suffix: sk.slice(created.index) }
    }
  }

  return { dueAt: withoutId, suffix: tail }
}

/** What the row should say, given a due date that is now a day or absent. */
const dueKeyPrefix = (day: string | undefined): string => day ?? DUE_AT_SENTINEL

/**
 * Rewrites one facet's date and its place in the index, bound to what was read.
 *
 * Conditioned on both attributes still being what the scan saw. A live writer
 * puts the whole facet in one transaction, so a row that moved under the walk
 * is a row already written in the new form — or one about to be — and either
 * way this must not put the old values back. A refused write is left to the
 * verifying pass rather than retried here.
 */
const rewriteDueAt = async (
  objectId: string,
  was: { dueAt?: string; statusDueSk?: string },
  next: { dueAt?: string; statusDueSk?: string },
): Promise<boolean> => {
  const sets: string[] = []
  const removes: string[] = []
  const names: Record<string, string> = {}
  const values: Record<string, unknown> = {}
  const conditions: string[] = []

  for (const field of ['dueAt', 'statusDueSk'] as const) {
    const before = was[field]
    const after = next[field]
    names[`#${field}`] = field
    if (before === undefined) conditions.push(`attribute_not_exists(#${field})`)
    else {
      conditions.push(`#${field} = :was_${field}`)
      values[`:was_${field}`] = before
    }
    if (after === before) continue
    if (after === undefined) removes.push(`#${field}`)
    else {
      sets.push(`#${field} = :new_${field}`)
      values[`:new_${field}`] = after
    }
  }

  if (sets.length === 0 && removes.length === 0) return false

  try {
    await db.send(
      new UpdateCommand({
        TableName: table('TASK_FACET_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        UpdateExpression: [
          sets.length ? `SET ${sets.join(', ')}` : '',
          removes.length ? `REMOVE ${removes.join(', ')}` : '',
        ]
          .filter(Boolean)
          .join(' '),
        ExpressionAttributeNames: names,
        ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
        ConditionExpression: conditions.join(' AND '),
      }),
    )
    return true
  } catch (error) {
    if (error instanceof Error && error.name === 'ConditionalCheckFailedException') {
      console.log(JSON.stringify({ event: 'backfill.due_date_moved', objectId }))
      return false
    }
    throw error
  }
}

/**
 * Everything still wrong with one facet's due date, in the verifier's terms.
 *
 * The claim the flag stands on, asked of one row: the stored date is a day, and
 * the sort key says the same day. Both halves matter and the second is the one
 * that would go unnoticed — a converted `dueAt` beside a key still ordered by
 * the instant it used to be sorts correctly against nothing.
 */
type DueFault = { fault: string; detail?: string }

const faultsOfFacet = (item: Record<string, unknown>): DueFault[] => {
  const faults: DueFault[] = []
  const objectId = String(item.objectId)
  const stored =
    item.dueAt === undefined || item.dueAt === null ? undefined : String(item.dueAt)
  const sk = item.statusDueSk === undefined ? undefined : String(item.statusDueSk)

  if (stored !== undefined && !isCalendarDay(stored)) {
    faults.push({ fault: readLegacyDueAt(stored).form, detail: stored })
  }

  if (sk !== undefined) {
    const parts = splitStatusDueSk(sk, objectId)
    if (!parts) faults.push({ fault: 'unreadable-key', detail: sk })
    else if (parts.dueAt !== dueKeyPrefix(stored)) {
      faults.push({ fault: 'key-disagrees', detail: parts.dueAt })
    }
  }

  return faults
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
    /*
     * One row, re-read as often as it moves under the walk.
     *
     * The keys are chosen from a snapshot and written under a condition naming
     * that snapshot, so a write refused for staleness is not a failure — it is
     * the object having changed, and the answer is to read it again and choose
     * again rather than to write the key that was chosen from what is no longer
     * true. Nothing is written from a state that has been superseded, in either
     * direction, which is what the whole index rests on.
     */
    visit: async (item) => {
      let written = 0
      const objectId = String(item.objectId)
      let snapshot: Record<string, unknown> | undefined = item

      for (let attempt = 0; attempt < FINDING_WRITE_ATTEMPTS; attempt += 1) {
        if (!snapshot) return { done: true, written }
        const plan = findingPlanFor(snapshot)
        const revisionId = String(snapshot.currentRevisionId)
        const updatedAt = String(snapshot.updatedAt ?? new Date().toISOString())

        let stale = false
        for (const key of plan.keys) {
          const outcome = await putFindingRow(objectId, key, revisionId, updatedAt)
          if (outcome === 'written') written += 1
          if (outcome === 'stale') {
            stale = true
            break
          }
        }
        if (!stale) return { done: true, written }
        snapshot = await readObjectRow(objectId)
      }

      // Left to the re-scan, which refuses the flag on it. An object edited
      // faster than this can read it is not something to spin on.
      console.log(JSON.stringify({ event: 'backfill.finding_unsettled', objectId }))
      return { done: true, written }
    },
  },

  /**
   * The re-scan, and the only thing allowed to raise this flag.
   *
   * Three reasons it may refuse, and the first is the one the first version of
   * this did not have. A note too large to index is not a row that is missing —
   * it is a note that must **not** be indexed, and the flag has to stay down
   * for exactly as long as one exists, because the flag being down is what
   * keeps `record_finding` on the search that can still retire it and keeps its
   * own delete inside a transaction that can still be sent. Naming them is the
   * whole of the instruction: trim them, and the next run indexes them.
   */
  'verify-findings': {
    table: 'OBJECT_TABLE',
    keyOf: (item) => ({ workspaceId: String(item.workspaceId), objectId: String(item.objectId) }),
    visit: async (item) => {
      let missing = 0
      const objectId = String(item.objectId)
      const plan = findingPlanFor(item)

      if (plan.blocked) {
        console.log(
          JSON.stringify({
            event: 'backfill.finding_blocks_flag',
            objectId,
            tags: plan.tags,
            rows: findingKeysOf(String(item.kind), (item.tags ?? []) as string[]).length,
          }),
        )
        missing += 1
      }

      for (const key of plan.keys) {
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

  /**
   * The other half of the same claim: that nothing is there which should not be.
   *
   * The pass above asks whether every row an object claims exists. It cannot
   * see a row **no** object claims, and that is the more dangerous of the two:
   * a missing row leaves a predecessor current, while a spare one retires a
   * finding that covers nothing. The resurrection this was written after was
   * invisible for exactly that reason — the verifier reported `missing: 0` with
   * two rows where one belonged.
   *
   * Driven from the rows rather than from the objects, because that is the only
   * direction in which the question can be asked at all: `FindingCurrent` is
   * keyed by the partition and not by the object, so "which rows does this
   * object have" is not a query anything can make.
   *
   * A row deleted by a live writer between this scan and its point read counts
   * as spare and holds the flag down for a run. That is the safe direction and
   * it clears itself: the fix for `missing` above zero has always been to drop
   * the `BackfillState` rows and go again.
   */
  'verify-finding-rows': {
    table: 'FINDING_CURRENT_TABLE',
    keyOf: (item) => ({ findingPk: String(item.findingPk), objectId: String(item.objectId) }),
    visit: async (item) => {
      const objectId = String(item.objectId)
      const object = await readObjectRow(objectId)
      const claimed = new Set(
        (object ? findingPlanFor(object).keys : []).map(findingKeyId),
      )
      const here = findingKeyId({
        anchor: String(item.anchor),
        type: String(item.type),
        subject: String(item.subject ?? ''),
      })
      if (claimed.has(here)) return { done: true, written: 0 }

      console.log(
        JSON.stringify({
          event: 'backfill.finding_spare',
          objectId,
          anchor: String(item.anchor),
          subject: String(item.subject ?? ''),
        }),
      )
      await countMissing('verify-finding-rows', 1)
      return { done: true, written: 1 }
    },
  },

  /**
   * Every due date becomes the day it means, or is counted and left alone.
   *
   * Only exact midnight UTC is converted, which is the form the web UI wrote —
   * `new Date("2026-09-02")`. The description said "ISO 8601", so
   * `2026-09-02T23:00:00-08:00` could be stored too: normalised that is the
   * 3rd, read as a wall-clock day it is the 2nd, and nothing recorded which was
   * meant. Guessing would move somebody's deadline by a day without saying so,
   * so those are named in the log and left exactly as they are — including
   * their sort key, because rewriting the key of a value this refuses to read
   * is reading it.
   */
  'due-dates': {
    table: 'TASK_FACET_TABLE',
    keyOf: (item) => ({ workspaceId: String(item.workspaceId), objectId: String(item.objectId) }),
    visit: async (item) => {
      const objectId = String(item.objectId)
      const stored =
        item.dueAt === undefined || item.dueAt === null ? undefined : String(item.dueAt)
      const sk = item.statusDueSk === undefined ? undefined : String(item.statusDueSk)

      let day = stored
      if (stored !== undefined) {
        const reading = readLegacyDueAt(stored)
        if (reading.form === 'midnight') day = reading.day
        else if (reading.form !== 'day') {
          console.log(
            JSON.stringify({
              event: 'backfill.due_date_unconvertible',
              objectId,
              form: reading.form,
              dueAt: stored,
            }),
          )
          return { done: true, written: 0 }
        }
      }

      // A facet whose task was deleted has no key at all — `deleteObject`
      // removes both index attributes — and there is then nothing to rewrite
      // beside the date itself.
      let nextSk = sk
      if (sk !== undefined) {
        const parts = splitStatusDueSk(sk, objectId)
        if (!parts) {
          console.log(
            JSON.stringify({
              event: 'backfill.due_date_unconvertible',
              objectId,
              form: 'unreadable-key',
              statusDueSk: sk,
            }),
          )
          return { done: true, written: 0 }
        }
        nextSk = `${dueKeyPrefix(day)}${parts.suffix}`
      }

      const changed = await rewriteDueAt(
        objectId,
        { dueAt: stored, statusDueSk: sk },
        { dueAt: day, statusDueSk: nextSk },
      )
      return { done: true, written: changed ? 1 : 0 }
    },
  },

  /**
   * The re-scan, and the only thing that raises this flag.
   *
   * It counts rather than converts, and what it counts is what a person has to
   * decide: an instant carrying an offset, an instant that is not midnight, a
   * day that does not exist, something that was never a date at all. One of
   * them is enough to hold the flag down for as long as it is there, which is
   * the whole point — the flag says every due date in this workspace is a day,
   * and a single row nobody has looked at makes that untrue.
   */
  'verify-due-dates': {
    table: 'TASK_FACET_TABLE',
    keyOf: (item) => ({ workspaceId: String(item.workspaceId), objectId: String(item.objectId) }),
    visit: async (item) => {
      const objectId = String(item.objectId)
      const faults = faultsOfFacet(item)
      for (const fault of faults) {
        console.log(
          JSON.stringify({ event: 'backfill.due_date_unmigrated', objectId, ...fault }),
        )
      }
      await countMissing('verify-due-dates', faults.length)
      return { done: true, written: faults.length }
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

  const missing =
    (await readPhase('verify-findings')).missing + (await readPhase('verify-finding-rows')).missing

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
 * The due-date migration, on the same machinery and with its own flag.
 *
 * **Run it only once the old writers are gone.** Every door that can write a
 * `dueAt` now refuses anything but a calendar day, so once this deployment is
 * live nothing new arrives in the old form — and until it is, a converted row
 * could be written back as an instant by a Lambda started under the previous
 * version. Nothing here depends on that having happened, because both forms
 * read and sort correctly side by side; what depends on it is the flag being
 * worth anything, which is the same reason the `ObjectBlob` repair has a wait
 * in front of it.
 *
 * The flag stays down while a single value nobody can convert is left. That is
 * not a failure to be worked around: those are somebody's deadlines, spelled in
 * a way that does not say which day was meant, and a person decides.
 */
export const runDueDateBackfill = async (deadline: number) => {
  const done = await readPhase(DUE_DATE_COMPLETE_PHASE)
  if (done.finished) {
    console.log(JSON.stringify({ event: 'backfill.due_dates_already_complete' }))
    return { complete: true, phase: null, written: 0, missing: 0, remaining: 0 }
  }

  const written: Record<string, number> = {}
  let stoppedAt: Phase | null = null

  for (const phase of DUE_DATE_PHASES) {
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

  const missing = (await readPhase('verify-due-dates')).missing

  let remaining = 0
  for (const phase of DUE_DATE_PHASES) if (!(await readPhase(phase)).finished) remaining += 1

  if (!stoppedAt && missing === 0) {
    await finishPhase(DUE_DATE_COMPLETE_PHASE, new Date().toISOString())
    console.log(JSON.stringify({ event: 'backfill.due_dates_complete', written }))
    return { complete: true, phase: null, written, missing, remaining: 0 }
  }

  console.log(JSON.stringify({ event: 'backfill.due_dates_suspended', stoppedAt, written, missing }))
  return { complete: false, phase: stoppedAt, written, missing, remaining }
}

/**
 * All three repairs, under one budget.
 *
 * `complete` is the conjunction, because that is what "invoke it again until it
 * says complete" has to mean once there is more than one: an operator who stops
 * at the first `true` would leave the others half done and their gates shut.
 * Each repair's own answer is still there beside it, so a run that stalled can
 * be told apart from one that finished.
 */
export const handler = async () => {
  const deadline = Date.now() + BUDGET_MS
  const blobs = await runBackfill(deadline)
  const findings = await runFindingIndexBackfill(deadline)
  const dates = await runDueDateBackfill(deadline)
  return {
    complete: blobs.complete && findings.complete && dates.complete,
    blobs,
    findings,
    dates,
  }
}
