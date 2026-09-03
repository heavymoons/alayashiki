import {
  DeleteObjectCommand,
  ListObjectVersionsCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'

import { BACKFILL_COMPLETE_PHASE, WORKSPACE_ID } from '../../shared/constants'
import { blobStatePk } from '../../shared/keys'

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const s3 = new S3Client({})

/** How long after an upload lapses before its leftovers are collected. */
const GRACE_MS = 24 * 60 * 60 * 1000

/**
 * How many lapsed reservations one run settles.
 *
 * Each costs a claim, a listing, a delete per version and a delete of the row,
 * inside a five-minute Lambda. Stopping while there is still time leaves the
 * rest for tomorrow's run, which finds them exactly where this one left them —
 * the rows are the work list, and they do not go anywhere.
 */
const MAX_RESERVATIONS_PER_RUN = 500

/**
 * How long the pass over `committed/` may run before saving its place.
 *
 * It is the one piece of work here with no bound of its own — every version in
 * the prefix, and a DynamoDB read for each — so it is given a slice of the
 * five-minute invocation rather than the remainder of it. Stopping early costs
 * a day's delay on bytes that have already waited a day; not stopping costs the
 * pass after it, forever.
 */
const LEGACY_BUDGET_MS = 120 * 1000

/** The one sweep with a place to save. */
const COMMITTED_SWEEP = 'committed'

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

type Markers = { keyMarker?: string; versionIdMarker?: string }

/** Where the last run stopped, or the beginning if it finished. */
const readSweepCursor = async (): Promise<Markers> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: table('SWEEP_CURSOR_TABLE'),
      Key: { sweep: COMMITTED_SWEEP },
      ConsistentRead: true,
    }),
  )
  return {
    keyMarker: Item?.keyMarker ? String(Item.keyMarker) : undefined,
    versionIdMarker: Item?.versionIdMarker ? String(Item.versionIdMarker) : undefined,
  }
}

const saveSweepCursor = async (markers: Markers): Promise<void> => {
  await db.send(
    new PutCommand({
      TableName: table('SWEEP_CURSOR_TABLE'),
      Item: {
        sweep: COMMITTED_SWEEP,
        keyMarker: markers.keyMarker,
        versionIdMarker: markers.versionIdMarker,
        updatedAt: new Date().toISOString(),
        __typename: 'SweepCursor',
      },
    }),
  )
}

/** Reaching the end is said by having no row, not by storing one that means it. */
const clearSweepCursor = async (): Promise<void> => {
  await db.send(
    new DeleteCommand({ TableName: table('SWEEP_CURSOR_TABLE'), Key: { sweep: COMMITTED_SWEEP } }),
  )
}

/**
 * When the backfill finished, if it has.
 *
 * Until it does, a version with no `Artifact` row is indistinguishable from one
 * whose relation has simply not been written yet, and the only safe reading of
 * that is to leave it alone. The flag is what turns "I cannot tell" into "there
 * is nothing that names this", and it is read fresh on every run rather than
 * cached: a sweeper that had been running for a week would otherwise still be
 * acting on what was true when it started.
 *
 * The moment is returned rather than a yes, because the flag is not usable the
 * instant it goes up. The backfill verifies against the base table and writes
 * the flag as soon as that agrees — while the rows it wrote seconds earlier may
 * not yet be in the index the sweep asks. Its caller waits out the same grace
 * period it applies to everything else.
 */
const backfillFinishedAt = async (): Promise<string | undefined> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: table('BACKFILL_STATE_TABLE'),
      Key: { phase: BACKFILL_COMPLETE_PHASE },
      ConsistentRead: true,
    }),
  )
  return Item?.finishedAt ? String(Item.finishedAt) : undefined
}

/**
 * Whether any object claims this key, asked by the key alone.
 *
 * `byKey` is an index and its silence proves nothing by itself, which is why
 * the caller has already established three other things before asking: the
 * backfill has given every older key a row, the backfill has been finished for
 * longer than the grace period, and this version is more than a day old. A day
 * is not a race with an index that lags by milliseconds — it is several orders
 * of magnitude clear of one — and the pairing is what makes an eventually
 * consistent read usable for a decision that deletes.
 */
const namedByAnyObject = async (s3Key: string): Promise<boolean> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: table('OBJECT_BLOB_TABLE'),
      IndexName: 'byKey',
      KeyConditionExpression: 's3Key = :key',
      ExpressionAttributeValues: { ':key': s3Key },
      Limit: 1,
    }),
  )
  return (Items?.length ?? 0) > 0
}

/**
 * Reconciles `committed/` against the `Artifact` rows.
 *
 * The check runs from the artifact row, not from the revisions. Committing an
 * artifact and writing its revision are one transaction, so a row in
 * `committed` state means the revision exists — and there is no index from an
 * artifact to the revisions naming it, so asking the other way would be a
 * `Scan` whose "no rows" answer would not prove absence anyway.
 *
 * Working from `Artifact.state` alone would delete precisely the wrong thing: a
 * row still `pending` after a successful copy is the case where the bytes may
 * yet be needed. Expiry is what makes deletion safe — `completeUpload` requires
 * an unexpired row, so past `expiresAt` plus a grace period, no pending row can
 * still become committed.
 *
 * This is the only unbounded work in the function, so it runs against a
 * deadline and remembers where it stopped. Without both it would eventually
 * spend every invocation on the same opening range of a growing prefix: never
 * finishing, never advancing, and never letting anything after it run.
 *
 * Exported so a test can hand it a deadline that has already passed. That
 * boundary is otherwise only reached on a bucket too large to build in a test,
 * and it is exactly the behaviour worth pinning down.
 */
export const collectUnnamedCommitted = async (
  bucket: string,
  cutoff: string,
  deadline: number,
  /** The backfill has finished *and* has been finished long enough to be trusted. */
  backfillSettled: boolean,
): Promise<{
  examined: number
  deleted: number
  ownerless: number
  resumed: boolean
  suspended: boolean
}> => {
  const start = await readSweepCursor()
  let keyMarker = start.keyMarker
  let versionMarker = start.versionIdMarker
  let examined = 0
  let deleted = 0
  let ownerless = 0
  let suspended = false

  do {
    const page = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: 'committed/',
        KeyMarker: keyMarker,
        VersionIdMarker: versionMarker,
        MaxKeys: 500,
      }),
    )

    for (const version of page.Versions ?? []) {
      if (!version.Key || !version.VersionId) continue
      examined += 1
      const artifactId = version.Key.slice('committed/'.length)

      // Strongly consistent, and read again immediately before the delete: a
      // commit finishing between the two would otherwise lose its bytes.
      const { Item } = await db.send(
        new GetCommand({
          TableName: table('ARTIFACT_TABLE'),
          Key: { artifactId },
          ConsistentRead: true,
        }),
      )

      const isNamed =
        Item?.state === 'committed' &&
        String(Item.versionId) === version.VersionId &&
        String(Item.s3Key) === version.Key
      if (isNamed) continue

      // Not named by the row, but perhaps mid-commit. Only past expiry plus the
      // grace period can no pending row become committed.
      const expiresAt = Item?.expiresAt ? String(Item.expiresAt) : undefined
      if (!expiresAt) {
        /*
         * No artifact row at all — which for a long time meant "leave it", since
         * the row could be missing because nothing had ever written one. That is
         * the state a `putFile` left behind whenever it put its bytes and then
         * died before its transaction, and nothing in this system could see it:
         * not the purge, which works from an object, and not this sweep.
         *
         * Once the backfill has given every older key a row, the reading
         * changes. A version this old with no artifact row and nothing in
         * `ObjectBlob` naming its key is owned by nobody, and there is no longer
         * a story in which it becomes owned.
         *
         * Three conditions, and all three are load-bearing. Without the flag
         * the absence means nothing, and the flag counts only once it has stood
         * for the grace period — a backfill that verified against the base
         * table a second ago has rows the index has not seen, and the keys it
         * just wrote are precisely the ones nothing else names. Without the
         * version's own age an index that lags could answer for a key written a
         * moment ago. Without the lookup this would delete the bytes of every
         * revision whose artifact row was expired away.
         */
        const born = version.LastModified?.toISOString()
        if (!backfillSettled || !born || born > cutoff) continue
        if (await namedByAnyObject(version.Key)) continue

        await s3.send(
          new DeleteObjectCommand({
            Bucket: bucket,
            Key: version.Key,
            VersionId: version.VersionId,
          }),
        )
        deleted += 1
        ownerless += 1
        console.log(
          JSON.stringify({
            event: 'reconcile.ownerless_deleted',
            key: version.Key,
            versionId: version.VersionId,
          }),
        )
        continue
      }
      if (expiresAt > cutoff) continue

      const { Item: confirm } = await db.send(
        new GetCommand({
          TableName: table('ARTIFACT_TABLE'),
          Key: { artifactId },
          ConsistentRead: true,
        }),
      )
      if (confirm?.state === 'committed' && String(confirm.versionId) === version.VersionId) continue

      await s3.send(
        new DeleteObjectCommand({ Bucket: bucket, Key: version.Key, VersionId: version.VersionId }),
      )
      deleted += 1
      console.log(
        JSON.stringify({ event: 'reconcile.deleted', artifactId, versionId: version.VersionId }),
      )
    }

    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined
    versionMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined

    // Checked after a page rather than inside one, because a marker names a
    // position in the listing and a page is where positions exist. The overshoot
    // is bounded by `MaxKeys`, and a run always finishes at least one page: a
    // run that saved its place without moving would never finish at all.
    if (keyMarker && Date.now() >= deadline) {
      suspended = true
      break
    }
  } while (keyMarker)

  if (suspended) await saveSweepCursor({ keyMarker, versionIdMarker: versionMarker })
  // Reaching the end and starting from the end are not the same thing, and the
  // next run has to be able to tell them apart.
  else if (start.keyMarker) await clearSweepCursor()

  return { examined, deleted, ownerless, resumed: Boolean(start.keyMarker), suspended }
}

/** Everything a key has ever been, versions and delete markers alike. */
const deleteEveryVersion = async (bucket: string, key: string): Promise<number> => {
  let keyMarker: string | undefined
  let versionMarker: string | undefined
  let deleted = 0

  do {
    const page = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        // A prefix is the nearest S3 offers to "this one key", so the entries
        // are filtered to an exact match below: `committed/ab` is a prefix of
        // `committed/abc`, and those are different bytes.
        Prefix: key,
        KeyMarker: keyMarker,
        VersionIdMarker: versionMarker,
        MaxKeys: 500,
      }),
    )

    // Delete markers count. In a versioned bucket the versions live *under* one,
    // and leaving it behind leaves them.
    for (const entry of [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]) {
      if (entry.Key !== key || !entry.VersionId) continue
      await s3.send(
        new DeleteObjectCommand({ Bucket: bucket, Key: key, VersionId: entry.VersionId }),
      )
      deleted += 1
    }

    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined
    versionMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined
  } while (keyMarker)

  return deleted
}

/**
 * Takes a lapsed reservation, so that nothing else can.
 *
 * The claim is a conditional update on the base table, never on the index that
 * found the row: a secondary index is eventually consistent, so what it said
 * about the row is at best what was true a moment ago. Whether this is still a
 * reservation is a question only the item answers, and the answer has to be the
 * same act as taking it — otherwise a writer going live between the read and
 * the delete loses bytes it believes it committed.
 */
const claim = async (workspaceObjectId: string, s3Key: string): Promise<boolean> => {
  try {
    await db.send(
      new UpdateCommand({
        TableName: table('OBJECT_BLOB_TABLE'),
        Key: { workspaceObjectId, s3Key },
        UpdateExpression: 'SET #state = :reaping, blobStatePk = :pk',
        ConditionExpression: '#state = :reserved',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: {
          ':reaping': 'reaping',
          ':reserved': 'reserved',
          ':pk': blobStatePk(WORKSPACE_ID, 'reaping'),
        },
      }),
    )
    return true
  } catch (error) {
    if (error instanceof Error && error.name === 'ConditionalCheckFailedException') return false
    throw error
  }
}

/** One page at a time, up to the run's budget. */
const lapsed = async (
  state: 'reserved' | 'reaping',
  cutoff: string,
  budget: number,
): Promise<{ workspaceObjectId: string; s3Key: string }[]> => {
  const rows: { workspaceObjectId: string; s3Key: string }[] = []
  let startKey: Record<string, unknown> | undefined

  do {
    const page = await db.send(
      new QueryCommand({
        TableName: table('OBJECT_BLOB_TABLE'),
        IndexName: 'byStateReserved',
        KeyConditionExpression: 'blobStatePk = :pk AND reservedUntil <= :cutoff',
        ExpressionAttributeValues: {
          ':pk': blobStatePk(WORKSPACE_ID, state),
          ':cutoff': cutoff,
        },
        ExclusiveStartKey: startKey,
      }),
    )
    for (const item of page.Items ?? []) {
      rows.push({
        workspaceObjectId: String(item.workspaceObjectId),
        s3Key: String(item.s3Key),
      })
      if (rows.length >= budget) return rows
    }
    startKey = page.LastEvaluatedKey
  } while (startKey)

  return rows
}

/**
 * Settles reservations nothing ever went live with.
 *
 * A reservation is written before its bytes and stays behind whenever the
 * transaction that would have named them did not commit — a PUT that never
 * came, a compare-and-swap that lost, a Lambda that died mid-way. Ordinary
 * operation produces them, which is why collecting them is ordinary work rather
 * than repair.
 *
 * `live` rows are not read at all: they carry no index key, so they are not in
 * the work list to begin with. That is the safety property, and it is
 * structural rather than a condition somebody has to remember to write.
 *
 * The whole listing is gathered before anything is claimed. Claiming moves a
 * row into another partition of the same index, and paging through an index
 * whose rows are leaving underneath the cursor skips whatever slid past it.
 */
const collectLapsedReservations = async (
  bucket: string,
  cutoff: string,
): Promise<{ settled: number; versionsDeleted: number }> => {
  let settled = 0
  let versionsDeleted = 0

  // `reaping` first: those are claims an earlier run took and did not finish,
  // and they cannot be claimed again — the claim is what made the writer lose,
  // and it has already been made. Their bytes are still in the bucket, which is
  // the one state that must not be left alone.
  for (const state of ['reaping', 'reserved'] as const) {
    const budget = MAX_RESERVATIONS_PER_RUN - settled
    if (budget <= 0) break

    for (const row of await lapsed(state, cutoff, budget)) {
      if (state === 'reserved' && !(await claim(row.workspaceObjectId, row.s3Key))) {
        // Somebody went live, or another run took it. Either way it is not this
        // run's to delete.
        continue
      }

      versionsDeleted += await deleteEveryVersion(bucket, row.s3Key)

      // The row goes last, and only on the claim it still holds. Between the
      // two, a crash leaves a `reaping` row whose bytes may or may not be gone,
      // and the next run finishes the job — deleting a version that is already
      // deleted costs nothing, while a row deleted first would take its own
      // bytes out of reach for good.
      try {
        await db.send(
          new DeleteCommand({
            TableName: table('OBJECT_BLOB_TABLE'),
            Key: { workspaceObjectId: row.workspaceObjectId, s3Key: row.s3Key },
            ConditionExpression: '#state = :reaping',
            ExpressionAttributeNames: { '#state': 'state' },
            ExpressionAttributeValues: { ':reaping': 'reaping' },
          }),
        )
      } catch (error) {
        if (error instanceof Error && error.name === 'ConditionalCheckFailedException') {
          // Somebody else finished this row. The index that found it is a GSI
          // and lags behind the table, so a claim another invocation has already
          // settled and deleted still comes back from it — and a retry of this
          // function overlapping the schedule is enough to see it twice.
          //
          // Both runs deleted the same versions, which costs nothing, and this
          // one has no row left to remove. Letting the exception out would end
          // the invocation and take every row after this one with it, which is
          // the opposite of what a sweeper is for.
          console.log(
            JSON.stringify({ event: 'reconcile.reservation_already_settled', s3Key: row.s3Key }),
          )
          continue
        }
        throw error
      }
      settled += 1
      console.log(
        JSON.stringify({ event: 'reconcile.reservation_settled', s3Key: row.s3Key, from: state }),
      )
    }
  }

  return { settled, versionsDeleted }
}

/**
 * The daily sweep: bytes nothing names, from both directions.
 *
 * Two passes, because there are two ways for a version to end up unnamed. A
 * reservation left behind is the writer's own record that it meant to write
 * something and did not, and settling it deletes the key it named. The pass over
 * `committed/` catches what predates reservations entirely — and once the
 * backfill has given every one of those a row, it also catches the versions that
 * no object can reach at all, which no purge could ever have collected because a
 * purge starts from an object and these have none.
 */
export const handler = async () => {
  const bucket = table('ARTIFACT_BUCKET')
  const cutoff = new Date(Date.now() - GRACE_MS).toISOString()

  // Reservations first, and this order is the point. The pass below reads every
  // version under `committed/` and asks DynamoDB about each; with enough
  // history in that prefix it fills an invocation on its own. Running it first
  // meant that once the bucket grew past a day's work, the reservations were
  // never reached again — and they are the only route that collects what a
  // failed `putFile` or `storeBody` left behind. Bounded work goes first;
  // unbounded work gets what is left.
  const reservations = await collectLapsedReservations(bucket, cutoff)
  // The same cutoff the versions are judged by. The rows the backfill wrote have
  // to have had as long to reach the index as the bytes have had to sit there.
  const finishedAt = await backfillFinishedAt()
  const backfillSettled = finishedAt !== undefined && finishedAt <= cutoff
  const committed = await collectUnnamedCommitted(
    bucket,
    cutoff,
    Date.now() + LEGACY_BUDGET_MS,
    backfillSettled,
  )

  console.log(
    JSON.stringify({
      event: 'reconcile.finished',
      examined: committed.examined,
      deleted: committed.deleted,
      ownerless: committed.ownerless,
      backfillSettled,
      resumed: committed.resumed,
      suspended: committed.suspended,
      reservationsSettled: reservations.settled,
      reservationVersionsDeleted: reservations.versionsDeleted,
    }),
  )
  return {
    examined: committed.examined,
    deleted: committed.deleted,
    ownerless: committed.ownerless,
    backfillSettled,
    resumed: committed.resumed,
    suspended: committed.suspended,
    reservationsSettled: reservations.settled,
    reservationVersionsDeleted: reservations.versionsDeleted,
  }
}
