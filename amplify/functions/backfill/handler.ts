import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'

import { BACKFILL_COMPLETE_PHASE, WORKSPACE_ID } from '../../shared/constants'
import { blobStatePk, tagPk, workspaceObjectId } from '../../shared/keys'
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

type Phase = (typeof PHASES)[number]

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

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

type PhaseState = {
  cursor?: Record<string, unknown>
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
): Promise<void> => {
  await db.send(
    new UpdateCommand({
      TableName: table('BACKFILL_STATE_TABLE'),
      Key: { phase },
      UpdateExpression:
        'SET generation = :gen, #cursor = :cursor, updatedAt = :now, #typename = :type',
      // `cursor` is a reserved word in an expression, as is `__typename` by
      // virtue of starting with an underscore.
      ExpressionAttributeNames: { '#cursor': 'cursor', '#typename': '__typename' },
      ExpressionAttributeValues: {
        ':gen': generation,
        ':cursor': cursor ?? null,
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
        ' REMOVE #cursor',
      ExpressionAttributeNames: { '#cursor': 'cursor', '#typename': '__typename' },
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
  const committedKey = `committed/${artifactId}`
  const deadline = String(item.expiresAt ?? item.createdAt ?? new Date(0).toISOString())
  const committed = item.state === 'committed' && String(item.s3Key) === committedKey

  return [
    committed
      ? { s3Key: committedKey, state: 'live' as const }
      : { s3Key: committedKey, state: 'reserved' as const, reservedUntil: deadline },
    { s3Key: `pending/${artifactId}`, state: 'reserved' as const, reservedUntil: deadline },
  ]
}

/** Which objects carry a tag, and when each was last written. */
const objectsCarrying = async (tag: string): Promise<Map<string, string>> => {
  const carriers = new Map<string, string>()
  let startKey: Record<string, unknown> | undefined

  do {
    const page = await db.send(
      new QueryCommand({
        TableName: table('OBJECT_TAG_TABLE'),
        IndexName: 'byTag',
        KeyConditionExpression: 'tagPk = :pk',
        ExpressionAttributeValues: { ':pk': tagPk(WORKSPACE_ID, tag) },
        ExclusiveStartKey: startKey,
      }),
    )
    for (const item of page.Items ?? []) {
      carriers.set(String(item.objectId), String(item.updatedAt ?? ''))
    }
    startKey = page.LastEvaluatedKey
  } while (startKey)

  return carriers
}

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
const rebuildTagStat = async (
  tag: string,
  carriers: Map<string, string>,
  seenBy: string,
): Promise<void> => {
  const stamps = [...carriers.values()].filter(Boolean).sort()
  const lastUsedAt = stamps.at(-1) ?? new Date().toISOString()
  const horizon = new Date(Date.parse(lastUsedAt) - WEEKS_KEPT * 7 * 86_400_000)

  const weeks: Record<string, number> = {}
  for (const stamp of stamps) {
    const at = new Date(stamp)
    if (Number.isNaN(at.getTime()) || at < horizon) continue
    const attribute = weekAttribute(isoWeek(at))
    weeks[attribute] = (weeks[attribute] ?? 0) + 1
  }

  await db.send(
    new PutCommand({
      TableName: table('TAG_STAT_TABLE'),
      Item: {
        workspaceId: WORKSPACE_ID,
        tag,
        namespace: namespaceOf(tag),
        count: carriers.size,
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

type Visit = (item: Record<string, unknown>, state: PhaseState) => Promise<number>

/** The scanned table's own key, taken from a row so the scan can resume after it. */
type KeyOf = (item: Record<string, unknown>) => Record<string, unknown>

/**
 * One pass over one table, remembering where it stopped.
 *
 * The budget is checked between rows and the place saved is the row just
 * finished, not the page it came from. `ExclusiveStartKey` accepts any item's
 * key rather than only a page boundary, which is what makes that possible — and
 * it is the difference between a run that advances and one that does not. Rows
 * here cost wildly different amounts: marking an object's topic pairs is up to
 * 780 writes, so a page of two hundred of them is work no invocation can
 * finish, and a page-granular place meant every run redid the same page and got
 * no further.
 *
 * What that leaves is a bound on one row rather than on a page, and each pass
 * has one. A marking row is capped by `MAX_TAGS_PER_OBJECT`, which the write
 * transactions already enforce: forty tags make 780 pairs, a few seconds of
 * sequential writes against a budget of minutes. A recounting row pages an
 * index once per megabyte of tag rows, not once per row. So every row finishes,
 * and every invocation therefore advances by at least one.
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
      written += await visit(item, state)
      // Checked after the row rather than before it, so a run always moves.
      // Stopping before doing anything is how a budget too small for one row
      // would spin forever.
      if (Date.now() >= deadline) {
        await savePhase(phase, state.generation, keyOf(item))
        return { finished: false, written }
      }
    }

    cursor = page.LastEvaluatedKey
    if (cursor) await savePhase(phase, state.generation, cursor)
  } while (cursor)

  await finishPhase(phase, state.generation)
  return { finished: true, written }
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
      return written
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
      return written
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
      return 1
    },
  },

  tags: {
    table: 'TAG_STAT_TABLE',
    keyOf: (item) => ({ workspaceId: String(item.workspaceId), tag: String(item.tag) }),
    visit: async (item, state) => {
      const tag = String(item.tag)
      if (String(item.seenBy ?? '') !== state.generation) {
        if (!removable(item.lastUsedAt, (await objectsCarrying(tag)).size, state.generation)) {
          console.log(JSON.stringify({ event: 'backfill.tag_spared', tag }))
          return 0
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
        return 1
      }
      await rebuildTagStat(tag, await objectsCarrying(tag), state.generation)
      return 1
    },
  },

  'pairs-seen': {
    table: 'OBJECT_TABLE',
    keyOf: (item) => ({ workspaceId: String(item.workspaceId), objectId: String(item.objectId) }),
    visit: async (item, state) => {
      if (item.deletedAt) return 0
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
      return pairs.length
    },
  },

  pairs: {
    table: 'TAG_PAIR_TABLE',
    keyOf: (item) => ({ workspaceId: String(item.workspaceId), pair: String(item.pair) }),
    visit: async (item, state) => {
      const pair = String(item.pair)
      const marked = String(item.seenBy ?? '') === state.generation

      // A pair counts the objects carrying both, so it is the size of an
      // intersection and not a tally anybody kept. It is worked out before the
      // unmarked branch too, because whether anything still carries both is half
      // of what decides that a row may go.
      const [first, second] = pair.split('|')
      const left = await objectsCarrying(first ?? '')
      const right = await objectsCarrying(second ?? '')
      const together = [...left.keys()].filter((objectId) => right.has(objectId))
      const stamps = together.map((objectId) => left.get(objectId) ?? '').filter(Boolean).sort()

      if (!marked) {
        if (!removable(item.lastSeenAt, together.length, state.generation)) {
          console.log(JSON.stringify({ event: 'backfill.pair_spared', pair }))
          return 0
        }
        await db.send(
          new DeleteCommand({
            TableName: table('TAG_PAIR_TABLE'),
            Key: { workspaceId: WORKSPACE_ID, pair },
          }),
        )
        return 1
      }

      if (together.length === 0) {
        // Marked as in use and yet nothing carries both. The marks came from
        // the base table and this count from an index, so the index is behind;
        // leaving the row is the safe answer, and the next run settles it.
        console.log(JSON.stringify({ event: 'backfill.pair_unresolved', pair }))
        return 0
      }

      await db.send(
        new PutCommand({
          TableName: table('TAG_PAIR_TABLE'),
          Item: {
            workspaceId: WORKSPACE_ID,
            pair,
            count: together.length,
            lastSeenAt: stamps.at(-1) ?? new Date().toISOString(),
            // Kept for the same reason the tag rows keep theirs: this is a
            // replacement, and a mark that vanishes when acted on is evidence
            // the next run would read backwards.
            seenBy: state.generation,
            __typename: 'TagPair',
          },
        }),
      )
      return 1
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
      return missing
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
      return missing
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
        await savePhase(phase, source.generation, undefined)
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

export const handler = async () => runBackfill(Date.now() + BUDGET_MS)
