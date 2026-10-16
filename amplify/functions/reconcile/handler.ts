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
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'

import {
  SWEEP_GRACE_MS,
  VOCABULARY_GRACE_MS,
  WORKSPACE_ID,
} from '../../shared/constants'
import { backfillFinishedAt, backfillHasSettled } from '../shared/backfill'
import { cleanupJobItem, resumeCleanupJobs } from '../shared/cleanup'
import { newId } from '../../shared/ids'
import {
  blobExpiryPk,
  blobStatePk,
  pendingPk,
} from '../../shared/keys'

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const s3 = new S3Client({})

/**
 * How long after an upload lapses before its leftovers are collected.
 *
 * The purge gate waits out the same period for the same reason, which is why
 * the number is `SWEEP_GRACE_MS` and lives where both can reach it.
 */
const GRACE_MS = SWEEP_GRACE_MS

/**
 * How the invocation is divided, and why it is divided by time.
 *
 * All three passes here are unbounded. Each drains a work list, and nothing
 * caps how long a list is: a day can bring more expiries than a run can take,
 * and one key can hold any number of versions. A cap counted in rows looks like
 * a bound and is not one — it bounds neither the time a run spends nor the
 * backlog it leaves, and stating "the rest goes tomorrow" on the strength of it
 * is a promise about arithmetic nobody did.
 *
 * So each pass gets a share of the clock, and the shares are named here rather
 * than left to fall out of the order they run in. The lesson is the one from
 * the backfill: when bounded and unbounded work share an invocation, every pass
 * needs its own budget or the first one to grow starves the rest.
 *
 * The shares sum to less than the run's, so a pass can never eat the share of
 * one behind it — an earlier pass stops at its own deadline whatever it has
 * left to do. The last pass gets whatever the others did not use, which is
 * usually nearly all of it, because in the ordinary case there is nothing to
 * collect at all.
 *
 * What is *not* guaranteed is the boundary to the millisecond: a pass checks
 * the clock between rows, and one row — a key with a great many versions — can
 * run past it. The overshoot is one row, and the headroom below is what absorbs
 * it.
 */
const RUN_BUDGET_MS = 260 * 1000
const RESERVATION_BUDGET_MS = 80 * 1000
const EPHEMERAL_BUDGET_MS = 80 * 1000
/** Cheapest of the three: a query and a transaction each, and no bucket at all. */
const PENDING_BUDGET_MS = 30 * 1000
/**
 * Usually nothing at all: the request that deleted the object runs its own job
 * to the end, so what reaches here is what died halfway. It is a share rather
 * than the rest of the run because one job is bounded — a tag list, and the
 * pairs it makes — while what follows it is not.
 */
const CLEANUP_BUDGET_MS = 30 * 1000
/**
 * Two partitions read in key order, a conditional delete on the few rows that
 * qualify, and a place kept between runs — so time spent here is never time
 * lost. Small because in the ordinary hour there is nothing at or below zero
 * that is also older than the grace window.
 */
const VOCABULARY_BUDGET_MS = 20 * 1000

/** One query's worth of work list. Not a cap on the run — the run is capped by the clock. */
const WORK_PAGE = 200

/**
 * One row's failure, written down and counted instead of ending its pass.
 *
 * Every pass here drains a work list, and a list is not a transaction: a row
 * that cannot be settled — a key whose bucket answers `AccessDenied`, a
 * transaction cancelled by something no condition here anticipates — used to
 * end the invocation and take every row behind it with it. On an hourly
 * schedule that is not a delay but a stop: the same row comes back first next
 * hour and fails again, and the rest of the list is never reached.
 *
 * **There is deliberately no persisted attempt counter on a row.** One would
 * need a new attribute or a new table, and nothing here would read it: every
 * list is finite, a row this skips is skipped in key or deadline order rather
 * than ahead of the others, and the rows behind it are reached in the same
 * invocation. What the original complaint actually asked for is that later rows
 * and later passes make progress, and that is what this gives. A row failing
 * for ever is visible — this line and the alarm on it are what make it so —
 * which is the half that was missing. A counter is what to add if "visible for
 * ever" turns out not to be enough, not before.
 */
const rowFailed = (pass: string, row: Record<string, string>, error: unknown): void => {
  console.error(
    JSON.stringify({
      event: 'reconcile.row_failed',
      pass,
      ...row,
      error: error instanceof Error ? error.name : 'Error',
      message: error instanceof Error ? error.message : String(error),
    }),
  )
}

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
 * What one version under `committed/` is, and taking it if it is nobody's.
 *
 * Lifted out of the loop so that the clock can be read after every version.
 * Inside the loop it could not be: most versions leave early — named, too
 * young, still within an artifact's window — and each of those exits skipped
 * the check, so the only place left to put it was after a whole page.
 */
const settleCommittedVersion = async (
  bucket: string,
  cutoff: string,
  backfillSettled: boolean,
  version: { Key: string; VersionId: string; LastModified?: Date },
): Promise<{ deleted: boolean; ownerless: boolean }> => {
  const nothing = { deleted: false, ownerless: false }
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
  if (isNamed) return nothing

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
     * Once the backfill has given every older key a row, the reading changes.
     * A version this old with no artifact row and nothing in `ObjectBlob`
     * naming its key is owned by nobody, and there is no longer a story in
     * which it becomes owned.
     *
     * Three conditions, and all three are load-bearing. Without the flag the
     * absence means nothing, and the flag counts only once it has stood for the
     * grace period — a backfill that verified against the base table a second
     * ago has rows the index has not seen, and the keys it just wrote are
     * precisely the ones nothing else names. Without the version's own age an
     * index that lags could answer for a key written a moment ago. Without the
     * lookup this would delete the bytes of every revision whose artifact row
     * was expired away.
     */
    const born = version.LastModified?.toISOString()
    if (!backfillSettled || !born || born > cutoff) return nothing
    if (await namedByAnyObject(version.Key)) return nothing

    await s3.send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: version.Key,
        VersionId: version.VersionId,
      }),
    )
    console.log(
      JSON.stringify({
        event: 'reconcile.ownerless_deleted',
        key: version.Key,
        versionId: version.VersionId,
      }),
    )
    return { deleted: true, ownerless: true }
  }

  if (expiresAt > cutoff) return nothing

  const { Item: confirm } = await db.send(
    new GetCommand({
      TableName: table('ARTIFACT_TABLE'),
      Key: { artifactId },
      ConsistentRead: true,
    }),
  )
  if (confirm?.state === 'committed' && String(confirm.versionId) === version.VersionId) {
    return nothing
  }

  await s3.send(
    new DeleteObjectCommand({ Bucket: bucket, Key: version.Key, VersionId: version.VersionId }),
  )
  console.log(
    JSON.stringify({ event: 'reconcile.deleted', artifactId, versionId: version.VersionId }),
  )
  return { deleted: true, ownerless: false }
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
 * It walks every version in a growing prefix, so it runs against a deadline and
 * remembers where it stopped — and it remembers to the version, not to the page
 * the version came in. The two are not the same thing: a page is five hundred
 * versions, almost all of them named and therefore unchanged by being read, so
 * a run that could not finish one saved nothing and the next read the same five
 * hundred from the start. It is the third pass to have had this fault and the
 * last to lose it.
 *
 * Exported so a test can hand it a deadline that has already passed, and one
 * that expires partway. Both boundaries are otherwise only reached on a bucket
 * too large to build in a test, and both are the behaviour worth pinning down —
 * particularly *where* the next run resumes, which is the only thing that tells
 * a place kept per version from a place kept per page.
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
  rowsFailed: number
  resumed: boolean
  suspended: boolean
  skipped: boolean
}> => {
  const start = await readSweepCursor()
  const resumed = Boolean(start.keyMarker)

  // Nothing left of the run, so nothing is begun. A page opened with no time to
  // spend on it is the worst of both: the versions in it are read and the place
  // is never saved, so the next run opens the same page and gets no further. It
  // is not a lost pass either — the two before this one have already moved, and
  // this one is the only one that keeps a cursor.
  if (Date.now() >= deadline) {
    return {
      examined: 0,
      deleted: 0,
      ownerless: 0,
      rowsFailed: 0,
      resumed,
      suspended: resumed,
      skipped: true,
    }
  }

  /*
   * Where the next request starts, and what a suspension writes down.
   *
   * Only two kinds of value are ever put here, and the difference between them
   * is the difference between a documented contract and a guess.
   *
   * A **key on its own** is defined for any string: listing begins after it in
   * lexicographic order, whether or not such a key exists. Nothing has to
   * survive for it to mean something, which is what makes it safe to save
   * across runs while this very function deletes things.
   *
   * A **key and a version id** is the pair S3 hands back as `NextKeyMarker` and
   * `NextVersionIdMarker`, and it is used only when this run did not delete the
   * entry it names. A version id is opaque; its position is a fact about the
   * listing and not something derivable from its characters, so a marker naming
   * a version that has been deleted is a request AWS documents no answer for.
   * This used to save exactly that — the version it had just removed.
   */
  let resume: Markers = { keyMarker: start.keyMarker, versionIdMarker: start.versionIdMarker }
  let examined = 0
  let deleted = 0
  let ownerless = 0
  let rowsFailed = 0
  let suspended = false
  let more = true

  while (more) {
    let page
    try {
      page = await s3.send(
        new ListObjectVersionsCommand({
          Bucket: bucket,
          Prefix: 'committed/',
          KeyMarker: resume.keyMarker,
          VersionIdMarker: resume.versionIdMarker,
          MaxKeys: 500,
        }),
      )
    } catch (error) {
      // A saved pair can stop naming anything between runs: another pass
      // settles a lapsed reservation under `committed/` and takes the version
      // this one meant to carry on from. Rather than guess at what a stale
      // marker means, start the prefix again — the sweep is a full pass over it
      // in any case, and re-reading is cheap beside reading wrongly.
      if (!resume.versionIdMarker) throw error
      console.error(
        JSON.stringify({
          event: 'reconcile.marker_stale',
          keyMarker: resume.keyMarker,
          message: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        }),
      )
      await clearSweepCursor()
      resume = {}
      continue
    }

    const versions = (page.Versions ?? []).filter((v) => v.Key && v.VersionId)
    const markers = (page.DeleteMarkers ?? []).filter((m) => m.Key)
    const truncated = Boolean(page.IsTruncated)
    // The key S3 would carry on from. A page can end in the middle of one
    // key's versions, so that key has not been seen whole and is not a place to
    // stop on its own.
    const partialKey = truncated ? page.NextKeyMarker : undefined
    const removed = new Set<string>()

    // Delete markers are listing entries too, and a page can hold nothing else.
    // Taking the keys from both is what lets such a page advance the place and
    // reach the clock at all, rather than opening page after page until the
    // runtime ends the invocation with nothing written down.
    const keys = [...new Set([...versions, ...markers].map((entry) => String(entry.Key)))].sort()

    /**
     * Take the pair S3 handed back, unless this run deleted what it names.
     *
     * When it did, `resume` keeps the last whole key or the place this page was
     * opened with. Going back a little is free — the entries this run deleted
     * are gone, and the ones it kept are recognised and skipped — and it cannot
     * loop, because falling back at all means something was deleted.
     *
     * No test holds this. The one that did asked for a budget in milliseconds
     * and asserted the sweep had stopped, which a fast enough machine makes
     * false, and stating it exactly would mean an injected clock through every
     * pass here. The suite still checks that markers are only ever the pairs
     * S3 returned — but against a fixture where nothing is deleted, so the case
     * this paragraph is about is reasoned rather than pinned down.
     */
    const carryOn = () => {
      if (!truncated) return
      const nextKey = page.NextKeyMarker
      const nextVersion = page.NextVersionIdMarker
      if (nextKey && nextVersion && !removed.has(`${nextKey}\u0000${nextVersion}`)) {
        resume = { keyMarker: nextKey, versionIdMarker: nextVersion }
      }
    }

    for (const key of keys) {
      for (const version of versions) {
        if (version.Key !== key) continue
        examined += 1
        /*
         * One version, settled or not, and its failure is its own.
         *
         * A version that throws is left where it is and the walk carries on
         * past it. That is safe here in a way it is not everywhere: the place
         * saved below is a key rather than a judgement about the key, and this
         * pass is a full walk of the prefix every time, so a version skipped
         * this hour is examined again next hour. Nothing is marked as done.
         */
        try {
          const outcome = await settleCommittedVersion(bucket, cutoff, backfillSettled, {
            Key: key,
            VersionId: String(version.VersionId),
            LastModified: version.LastModified,
          })
          if (outcome.deleted) {
            deleted += 1
            removed.add(`${key}\u0000${String(version.VersionId)}`)
          }
          if (outcome.ownerless) ownerless += 1
        } catch (error) {
          rowsFailed += 1
          rowFailed('committed', { key, versionId: String(version.VersionId) }, error)
        }
      }

      /*
       * Where this run could resume, updated before the clock is consulted.
       *
       * A key seen whole is a place, and a key on its own outlives whatever it
       * named. The one key that may be half-read is the one a truncated page
       * ended inside — and for that one the place is the pair S3 asked to be
       * given back, which is the documented way to carry on through a key.
       *
       * Both cases have to be settled *here*, not after the loop. Nothing says
       * a key is smaller than a page: one key with more delete markers than the
       * page holds fills every page by itself, is the partial key every time,
       * and leaves no whole key behind it. Updating only after the loop meant
       * the deadline broke out first and the place stayed where the page was
       * opened, so the next run read the same page and stopped in the same
       * spot, for ever.
       */
      if (key !== partialKey) resume = { keyMarker: key }
      else carryOn()

      /*
       * The clock, after every key rather than after every page.
       *
       * A page is five hundred entries and most are named, so nothing about
       * them changes by being read — which meant a run that could not finish a
       * page saved nothing, and the next read the same five hundred from the
       * start, for ever.
       *
       * Checked after the work rather than before it, so a run with any budget
       * at all advances by at least one key. Together with refusing to start on
       * no budget, that is what makes every invocation move.
       */
      if (Date.now() >= deadline) {
        suspended = true
        break
      }
    }
    if (suspended) break

    more = truncated
    if (more) {
      // Again for the page that held no keys at all, where the loop above never
      // ran and so never reached either the place or the clock.
      carryOn()
      if (Date.now() >= deadline) {
        suspended = true
        break
      }
    }
  }

  // A suspension with no place to name is a suspension at the beginning, and
  // the beginning is said by having no row. Writing one with empty markers
  // would mean the same thing while looking like a resumption.
  if (suspended && resume.keyMarker) await saveSweepCursor(resume)
  // Reaching the end and starting from the end are not the same thing, and the
  // next run has to be able to tell them apart.
  else if (resumed || suspended) await clearSweepCursor()

  return { examined, deleted, ownerless, rowsFailed, resumed, suspended, skipped: false }
}

/**
 * Everything a key has ever been, versions and delete markers alike.
 *
 * It never pages. Each round asks for the listing from the beginning of the
 * prefix and deletes what comes back, which terminates because what comes back
 * is smaller every time. Paging would mean carrying a `VersionIdMarker` naming
 * an entry this function had just deleted, and S3 promises nothing about a
 * marker that no longer names anything — it is a position in a listing, not a
 * value with an order of its own. Re-asking costs one listing per page's worth
 * of versions, which is what paging would have cost anyway.
 */
const deleteEveryVersion = async (bucket: string, key: string): Promise<number> => {
  let deleted = 0

  for (;;) {
    const page = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        // A prefix is the nearest S3 offers to "this one key", so the entries
        // are filtered to an exact match below: `committed/ab` is a prefix of
        // `committed/abc`, and those are different bytes.
        Prefix: key,
        MaxKeys: 500,
      }),
    )

    // Delete markers count. In a versioned bucket the versions live *under* one,
    // and leaving it behind leaves them.
    const entries = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])].filter(
      (entry) => entry.Key === key && entry.VersionId,
    )
    if (entries.length === 0) return deleted

    for (const entry of entries) {
      await s3.send(
        new DeleteObjectCommand({ Bucket: bucket, Key: key, VersionId: entry.VersionId! }),
      )
      deleted += 1
    }
  }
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

/**
 * One page of the work list, oldest deadline first.
 *
 * A page and not the whole list: the rows are read, then claimed, and claiming
 * moves a row into another partition of the same index — so a listing held open
 * across the claims would skip whatever slid past its cursor. Reading a bounded
 * page and settling it whole avoids the question, and progress needs no cursor
 * because a settled row is deleted. The next page is simply what is left.
 */
const lapsed = async (
  state: 'reserved' | 'reaping',
  cutoff: string,
): Promise<{ workspaceObjectId: string; s3Key: string }[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: table('OBJECT_BLOB_TABLE'),
      IndexName: 'byStateReserved',
      KeyConditionExpression: 'blobStatePk = :pk AND reservedUntil <= :cutoff',
      ExpressionAttributeValues: {
        ':pk': blobStatePk(WORKSPACE_ID, state),
        ':cutoff': cutoff,
      },
      Limit: WORK_PAGE,
    }),
  )
  return (Items ?? []).map((item) => ({
    workspaceObjectId: String(item.workspaceObjectId),
    s3Key: String(item.s3Key),
  }))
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
export const collectLapsedReservations = async (
  bucket: string,
  cutoff: string,
  deadline: number,
): Promise<{ settled: number; versionsDeleted: number; rowsFailed: number; drained: boolean }> => {
  let settled = 0
  let versionsDeleted = 0
  let rowsFailed = 0

  // `reaping` first: those are claims an earlier run took and did not finish,
  // and they cannot be claimed again — the claim is what made the writer lose,
  // and it has already been made. Their bytes are still in the bucket, which is
  // the one state that must not be left alone.
  for (const state of ['reaping', 'reserved'] as const) {
    for (;;) {
      const page = await lapsed(state, cutoff)
      if (page.length === 0) break
      let taken = 0

      for (const row of page) {
        /*
         * One row, and whatever it goes wrong at is its own.
         *
         * The `continue`s below stay inside this block on purpose: each of them
         * means "not this run's row", and each has always skipped the clock
         * check at the bottom, which is the behaviour the pages above are
         * written against.
         */
        try {
          if (state === 'reserved' && !(await claim(row.workspaceObjectId, row.s3Key))) {
            // Somebody went live, or another run took it. Either way it is not
            // this run's to delete.
            continue
          }

          versionsDeleted += await deleteEveryVersion(bucket, row.s3Key)

          // The row goes last, and only on the claim it still holds. Between the
          // two, a crash leaves a `reaping` row whose bytes may or may not be
          // gone, and the next run finishes the job — deleting a version that is
          // already deleted costs nothing, while a row deleted first would take
          // its own bytes out of reach for good.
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
              // and lags behind the table, so a claim another invocation has
              // already settled and deleted still comes back from it — and a
              // retry of this function overlapping the schedule is enough to see
              // it twice.
              //
              // Both runs deleted the same versions, which costs nothing, and
              // this one has no row left to remove. Letting the exception out
              // would end the invocation and take every row after this one with
              // it, which is the opposite of what a sweeper is for.
              console.log(
                JSON.stringify({ event: 'reconcile.reservation_already_settled', s3Key: row.s3Key }),
              )
              continue
            }
            throw error
          }

          settled += 1
          taken += 1
          console.log(
            JSON.stringify({ event: 'reconcile.reservation_settled', s3Key: row.s3Key, from: state }),
          )
        } catch (error) {
          rowsFailed += 1
          rowFailed('reservations', { s3Key: row.s3Key }, error)
        }

        // Between rows, and after the row rather than before it, so a run with
        // almost no time left still moves. A settled row is a deleted row, so
        // stopping here leaves the rest exactly where the next run will look
        // for it — the work list needs no cursor because it shortens.
        if (Date.now() >= deadline) return { settled, versionsDeleted, rowsFailed, drained: false }
      }

      // A page nothing could be taken from would come back identical for ever.
      // Every row in it belongs to somebody else or is already gone, which is
      // not this run's problem and not a reason to spin. A row that *failed* is
      // one of those too: it was not taken, so a page of nothing but failures
      // ends the pass here rather than being read again for the rest of the
      // run.
      if (taken === 0) break
    }
  }

  return { settled, versionsDeleted, rowsFailed, drained: true }
}

/**
 * One page of what is due, oldest deadline first.
 *
 * The index sorts on the deadline itself, so a run that cannot finish leaves
 * behind exactly the ones that came due last. That is the order the backlog has
 * to drain in if it ever grows: whatever waits, waits behind something that has
 * been waiting longer.
 */
const expired = async (now: string): Promise<{ workspaceObjectId: string; s3Key: string }[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: table('OBJECT_BLOB_TABLE'),
      IndexName: 'byExpiry',
      KeyConditionExpression: 'blobExpiryPk = :pk AND expiresAt <= :now',
      ExpressionAttributeValues: { ':pk': blobExpiryPk(WORKSPACE_ID), ':now': now },
      Limit: WORK_PAGE,
    }),
  )
  return (Items ?? []).map((item) => ({
    workspaceObjectId: String(item.workspaceObjectId),
    s3Key: String(item.s3Key),
  }))
}

/**
 * Takes an expired row, whether or not a previous run had already taken it.
 *
 * `live` is the ordinary case and `reaping` is a run that died between claiming
 * and finishing — its bytes are still there, and re-claiming has to be allowed
 * or they would never go. Nothing else may reach this state: a `live` row
 * carries no reservation key, so the collector for lapsed reservations cannot
 * see it, and this is the only writer that moves one.
 */
const claimExpired = async (workspaceObjectId: string, s3Key: string): Promise<boolean> => {
  try {
    await db.send(
      new UpdateCommand({
        TableName: table('OBJECT_BLOB_TABLE'),
        Key: { workspaceObjectId, s3Key },
        UpdateExpression: 'SET #state = :reaping',
        ConditionExpression: '#state = :live OR #state = :reaping',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: { ':reaping': 'reaping', ':live': 'live' },
      }),
    )
    return true
  } catch (error) {
    if (error instanceof Error && error.name === 'ConditionalCheckFailedException') return false
    throw error
  }
}

/**
 * Deletes the bytes of ephemeral uploads whose week is up.
 *
 * The lifecycle rule on the bucket cannot do this, and the reason is worth
 * stating because the rule looks as though it should. On a versioned bucket an
 * expiration does not delete the current version — it writes a delete marker
 * over it and makes it noncurrent, at which point a *second* clock starts. A
 * rule of seven days and seven noncurrent days therefore keeps the bytes for
 * fourteen, and shortening the second number is not safe either: a destination
 * key can take more than one version, since a `completeUpload` whose
 * transaction failed can be retried and copies again, and the version a
 * revision ends up naming is the one whose transaction won rather than the one
 * written last. A named version can be noncurrent from the moment it lands.
 *
 * So the promise is kept here instead, by deleting every version of the key
 * outright — which is the operation the relation was built to make possible,
 * and the same one that settles a lapsed reservation. The rule stays on the
 * bucket as a backstop, deliberately generous: if this function stops running,
 * bytes go late rather than early.
 *
 * The row goes last and only on the claim it still holds, for the reason it
 * always does: a row deleted before its bytes would take them out of reach.
 *
 * What this guarantees, exactly. Nothing here decides when bytes stop being
 * *readable* — `readWindow` does that, at the deadline, on every read path.
 * This decides when they stop taking up room, and the honest statement is:
 * oldest deadline first, as far as the clock allows, on every run. If more
 * expire in an hour than a run can take, the backlog grows and drains in
 * deadline order, and nothing that became unreadable becomes readable again
 * while it waits.
 */
export const collectExpiredEphemeral = async (
  bucket: string,
  now: string,
  deadline: number,
): Promise<{
  collected: number
  versionsDeleted: number
  rowsFailed: number
  drained: boolean
}> => {
  let collected = 0
  let versionsDeleted = 0
  let rowsFailed = 0

  for (;;) {
    const page = await expired(now)
    if (page.length === 0) break
    let taken = 0

    for (const row of page) {
      // One key's bytes, and whatever goes wrong with them is that key's. The
      // `continue`s inside mean "not this run's row" and have always bypassed
      // the clock check below, which is why they stay in here.
      try {
        if (!(await claimExpired(row.workspaceObjectId, row.s3Key))) continue

        versionsDeleted += await deleteEveryVersion(bucket, row.s3Key)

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
            // Another run finished it. The index that found this row lags the
            // table, so a row already collected still comes back from it, and
            // letting the exception out would end the invocation with every row
            // after this one unprocessed.
            console.log(
              JSON.stringify({ event: 'reconcile.expiry_already_collected', s3Key: row.s3Key }),
            )
            continue
          }
          throw error
        }

        collected += 1
        taken += 1
        console.log(JSON.stringify({ event: 'reconcile.expired_collected', s3Key: row.s3Key }))
      } catch (error) {
        rowsFailed += 1
        rowFailed('ephemeral', { s3Key: row.s3Key }, error)
      }

      // The clock, between rows. A collected row is a deleted row, so what is
      // left is what the next query returns — still oldest first, which is the
      // order a backlog has to shrink in.
      if (Date.now() >= deadline) return { collected, versionsDeleted, rowsFailed, drained: false }
    }

    // A page nothing could be taken from would come back identical for ever,
    // and a row that failed was not taken — so a page of nothing but failures
    // ends the pass rather than being read for the rest of the run.
    if (taken === 0) break
  }

  return { collected, versionsDeleted, rowsFailed, drained: true }
}

/** Files made for an upload that never arrived, oldest deadline first. */
const abandoned = async (cutoff: string): Promise<{ objectId: string }[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: table('OBJECT_TABLE'),
      IndexName: 'byPending',
      KeyConditionExpression: 'pendingPk = :pk AND pendingUntil <= :cutoff',
      ExpressionAttributeValues: { ':pk': pendingPk(WORKSPACE_ID), ':cutoff': cutoff },
      Limit: WORK_PAGE,
    }),
  )
  return (Items ?? []).map((item) => ({ objectId: String(item.objectId) }))
}

/**
 * Buries a file whose bytes never came.
 *
 * A node has to exist before an upload can be reserved against it, and whoever
 * began that upload may never come back. Nothing it left is in a listing — the
 * keys were withheld until the bytes arrived — but the row is a live object all
 * the same, and a live object nobody can reach is one that will confuse
 * whatever reads the tables next.
 *
 * A tombstone, not a removal, for the reason every deletion here is one: no
 * path in this system erases history, and one that appeared for the convenience
 * of a sweeper would be the weakest place to break that. What it becomes is
 * what it would have become had somebody deleted it — gone from the listings,
 * its revisions intact.
 *
 * Not in the feed, though, and that is deliberate: a pending file was never
 * announced there, so there is nothing for a deletion to balance. Adding the
 * feed key here would tell every reader that something they never saw had
 * gone, which is a worse answer than silence.
 *
 * The condition is the claim. Unlike the byte sweeps there is nothing outside
 * DynamoDB to do in between, so the one transaction both takes the row and
 * settles it, and two runs racing means one of them writes and the other finds
 * the deadline already gone.
 */
const buryAbandoned = async (objectId: string, now: string): Promise<boolean> => {
  const { Items: tagRows } = await db.send(
    new QueryCommand({
      TableName: table('OBJECT_TAG_TABLE'),
      KeyConditionExpression: 'workspaceObjectId = :k',
      ExpressionAttributeValues: { ':k': `${WORKSPACE_ID}#${objectId}` },
      ConsistentRead: true,
    }),
  )

  try {
    await db.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: table('OBJECT_TABLE'),
              Key: { workspaceId: WORKSPACE_ID, objectId },
              UpdateExpression:
                'SET deletedAt = :now, updatedAt = :now, tags = :none' +
                ' REMOVE pendingUntil, pendingPk, kindUpdatedPk, kindUpdatedSk, kindTitlePk',
              // Still pending, and not already gone. Whichever of the two is
              // false, this row is not this run's to bury.
              ConditionExpression:
                'attribute_exists(pendingUntil) AND attribute_not_exists(deletedAt)',
              ExpressionAttributeValues: {
                ':now': now,
                ':none': [],
              },
            },
          },
          // The tag rows go with it, as they do on an ordinary delete: they are
          // their own index, and a tombstone left in one is a deleted file that
          // still answers a search.
          ...(tagRows ?? []).map((row) => ({
            Delete: {
              TableName: table('OBJECT_TAG_TABLE'),
              Key: { workspaceObjectId: String(row.workspaceObjectId), tag: String(row.tag) },
            },
          })),
          // And what those rows were counted in, written down here because
          // here is the last moment anything knows. This is the third door on
          // the same rule — `deleteObject` and `deleteNode` are the other two —
          // and it is the same door: the tallies are wrong the instant this
          // commits, and a best-effort correction beside it would be a wrong
          // number nothing ever finds. The job is picked up by the pass after
          // this one, in this same invocation.
          cleanupJobItem({
            jobId: newId(),
            objectId,
            kind: 'vocabulary',
            tags: (tagRows ?? []).map((row) => String(row.tag)),
            now,
          }),
        ],
      }),
    )

    return true
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === 'ConditionalCheckFailedException' ||
        error.name === 'TransactionCanceledException')
    ) {
      // Published while this was being prepared, or buried by another run.
      // Either way it is settled, and settled is what was wanted.
      console.log(JSON.stringify({ event: 'reconcile.pending_settled_elsewhere', objectId }))
      return false
    }
    throw error
  }
}

/**
 * Collects the files that were begun and never finished.
 *
 * The deadline is a reservation's, plus the same grace the other sweeps allow,
 * because that is the point past which the upload this node was made for cannot
 * commit: `completeUpload` needs an `ObjectBlob` row still reserved and still
 * inside its window, and the node's own deadline was set before that row
 * existed.
 */
const collectAbandonedUploads = async (
  cutoff: string,
  now: string,
  deadline: number,
): Promise<{ buried: number; rowsFailed: number; drained: boolean }> => {
  let buried = 0
  let rowsFailed = 0

  for (;;) {
    const page = await abandoned(cutoff)
    if (page.length === 0) break
    let taken = 0

    for (const row of page) {
      // One file, and whatever its burial runs into is its own. The tag listing
      // and the transaction are both per row, so there is nothing in here that
      // another row depends on having happened.
      try {
        if (await buryAbandoned(row.objectId, now)) {
          buried += 1
          taken += 1
          console.log(JSON.stringify({ event: 'reconcile.pending_buried', objectId: row.objectId }))
        }
      } catch (error) {
        rowsFailed += 1
        rowFailed('pending', { objectId: row.objectId }, error)
      }
      // Between rows, and after the row: a run with any budget at all moves.
      // A buried row leaves the index, so what is left is what the next query
      // returns.
      if (Date.now() >= deadline) return { buried, rowsFailed, drained: false }
    }

    // A page nothing could be taken from would come back identical for ever,
    // and a row that failed was not taken — so a page of nothing but failures
    // ends the pass rather than being read again until the budget is gone.
    if (taken === 0) break
  }

  return { buried, rowsFailed, drained: true }
}

/**
 * The vocabulary rows nothing carries any more.
 *
 * A cleanup job lowers a count and leaves the row, deliberately: a create adds
 * to `TagStat` after its own transaction, so an add can be on its way while the
 * job runs, and the negative the job left is what cancels it. Removing the row
 * there would let that add recreate it — a tag in the vocabulary whose only
 * object is a tombstone. So the removal waits here, until nothing can still be
 * on its way to the row.
 *
 * `VOCABULARY_GRACE_MS` is what "nothing can still be on its way" means, and it
 * is derived from the write function's own timeout rather than chosen. The
 * stamp it is measured against is the one every `ADD` writes, so a row somebody
 * touched is a row this leaves alone by construction.
 *
 * A row with no stamp at all is old by definition: every write of these rows
 * sets one, so an unstamped row predates all of them and no add is on its way
 * to it.
 *
 * This is also what finally clears the drift from before any of this existed —
 * counts that fell to zero under the best-effort updates and were never taken
 * away.
 */
const VOCABULARY_SWEEPS = [
  { sweep: 'tagstat', table: 'TAG_STAT_TABLE', key: 'tag', stamp: 'lastUsedAt' },
  { sweep: 'tagpair', table: 'TAG_PAIR_TABLE', key: 'pair', stamp: 'lastSeenAt' },
] as const

/** Where a partition walk carries on from: the last key it finished, which is a key. */
const readVocabularyCursor = async (sweep: string): Promise<string | undefined> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: table('SWEEP_CURSOR_TABLE'),
      Key: { sweep },
      ConsistentRead: true,
    }),
  )
  return Item?.keyMarker ? String(Item.keyMarker) : undefined
}

const saveVocabularyCursor = async (sweep: string, keyMarker: string): Promise<void> => {
  await db.send(
    new PutCommand({
      TableName: table('SWEEP_CURSOR_TABLE'),
      Item: { sweep, keyMarker, updatedAt: new Date().toISOString(), __typename: 'SweepCursor' },
    }),
  )
}

const clearVocabularyCursor = async (sweep: string): Promise<void> => {
  await db.send(new DeleteCommand({ TableName: table('SWEEP_CURSOR_TABLE'), Key: { sweep } }))
}

/**
 * Walks both tallies and takes the rows that are dead and settled.
 *
 * Exported so a test can hand it a deadline and a cutoff of its own; the
 * boundaries worth pinning — a row inside the window, a row written back
 * between the read and the delete — are otherwise only reachable by waiting.
 */
export const collectDeadVocabulary = async (
  cutoff: string,
  deadline: number,
): Promise<{ examined: number; removed: number; rowsFailed: number; drained: boolean }> => {
  let examined = 0
  let removed = 0
  let rowsFailed = 0
  let drained = true

  for (const spec of VOCABULARY_SWEEPS) {
    const from = await readVocabularyCursor(spec.sweep)
    let startKey: Record<string, unknown> | undefined = from
      ? { workspaceId: WORKSPACE_ID, [spec.key]: from }
      : undefined
    let suspended = false

    do {
      const page = await db.send(
        new QueryCommand({
          TableName: table(spec.table),
          KeyConditionExpression: 'workspaceId = :ws',
          ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
          ExclusiveStartKey: startKey,
          Limit: WORK_PAGE,
        }),
      )

      for (const row of page.Items ?? []) {
        examined += 1
        const key = String(row[spec.key])
        const stamp = row[spec.stamp] ? String(row[spec.stamp]) : ''

        // One tally row's delete, isolated from the walk that found it. The
        // place is a key and is saved below whatever happened here, so a row
        // that cannot be removed is passed rather than returned to.
        try {
          if (Number(row.count ?? 0) <= 0 && stamp <= cutoff) {
            try {
              await db.send(
                new DeleteCommand({
                  TableName: table(spec.table),
                  Key: { workspaceId: WORKSPACE_ID, [spec.key]: key },
                  /*
                   * Everything the walk decided, asked again of the row itself.
                   *
                   * Between the read and this, an ordinary write can put the
                   * tag back — a plain `ADD` from any create or edit, outside
                   * every transaction — and a cleanup job can lower it further
                   * while stamping it now. The first leaves a count above zero;
                   * the second leaves the count where it was and moves only the
                   * stamp, which is a row that has just been touched and whose
                   * grace window starts again. Conditioning on the count alone
                   * would take that one, and the window derived from the writing
                   * function's timeout would not be enforced at the moment it
                   * decides anything.
                   *
                   * The same `cutoff` the walk filtered on, so the two cannot
                   * come to different conclusions about the same row.
                   */
                  ConditionExpression:
                    '#count <= :zero AND (attribute_not_exists(#stamp) OR #stamp <= :cutoff)',
                  ExpressionAttributeNames: { '#count': 'count', '#stamp': spec.stamp },
                  ExpressionAttributeValues: { ':zero': 0, ':cutoff': cutoff },
                }),
              )
              removed += 1
            } catch (error) {
              if (!(error instanceof Error && error.name === 'ConditionalCheckFailedException')) {
                throw error
              }
              console.log(JSON.stringify({ event: 'reconcile.vocabulary_spared', key }))
            }
          }
        } catch (error) {
          rowsFailed += 1
          rowFailed('vocabulary', { sweep: spec.sweep, key }, error)
        }

        // After the row, so a run with any budget at all advances by one, and
        // the place saved is a key that outlives whatever it named.
        if (Date.now() >= deadline) {
          await saveVocabularyCursor(spec.sweep, key)
          suspended = true
          break
        }
      }

      startKey = suspended ? undefined : (page.LastEvaluatedKey as Record<string, unknown> | undefined)
    } while (startKey)

    // Reaching the end is said by having no row, as everywhere else here.
    if (!suspended && from) await clearVocabularyCursor(spec.sweep)
    if (suspended) {
      drained = false
      break
    }
  }

  return { examined, removed, rowsFailed, drained }
}

/**
 * The daily sweep: bytes nothing names, from both directions.
 *
 * Six passes, because things stop being wanted in six different ways. A
 * reservation left behind is the writer's own record that it meant to write
 * something and did not, and settling it deletes the key it named. An expired
 * ephemeral upload was wanted and its week is up — that one is a promise being
 * kept rather than a mess being cleaned. And the pass over `committed/` catches
 * what predates reservations entirely; once the backfill has given every one of
 * those a row, it also catches the versions no object can reach at all, which
 * no purge could ever have collected, since a purge starts from an object and
 * these have none.
 *
 * The fourth is one level up from the rest. A file made so that an upload had
 * something to be reserved against, and then abandoned, is a record rather than
 * a stretch of bytes — nothing shows it, because the keys that would were
 * withheld, and nothing removes it either until this does.
 *
 * The fifth is about no bytes at all. A delete records what it owes the
 * vocabulary and the request carries it out; this is where a job whose request
 * died is picked up, which is the only reason a delete is allowed to hand work
 * to somebody who is not there yet.
 *
 * The sixth takes the rows those jobs emptied. It is separate from them, and
 * later than them by a window, because a create's tally lands after its own
 * transaction: the row has to stay to absorb an add that is still on its way,
 * and only time can say that none is.
 *
 * **No pass may end the invocation.** They were awaited in series with nothing
 * around them, so whichever threw first took every pass behind it with it — and
 * on an hourly schedule a cause that does not go away is not a delay but a
 * stop: the same pass throws at the same point every hour, and the five behind
 * it never run again. Each one is now wrapped, and a pass that fails gives back
 * a zero-valued result and its name, so the shape of what this logs and returns
 * is the same whether or not something went wrong.
 *
 * **What that costs is visibility, and it is bought back in the alarms.** A
 * pass that throws no longer reaches the Lambda runtime, so it no longer counts
 * as an invocation error — the metric most monitoring starts from. Isolating
 * the passes without alarming on `reconcile.pass_failed` would therefore make
 * these failures *less* visible than leaving them to end the invocation, which
 * is why `backend.ts` puts a metric filter on that event and why it is not an
 * optional extra.
 */
export const handler = async () => {
  const bucket = table('ARTIFACT_BUCKET')
  const cutoff = new Date(Date.now() - GRACE_MS).toISOString()
  const runDeadline = Date.now() + RUN_BUDGET_MS

  /*
   * Each pass gets its own slice, and the slices are declared rather than
   * implied by the order.
   *
   * Order still matters — the last pass is the one that inherits whatever the
   * others left, so the pass with no natural end goes last. But order alone was
   * never a share: a pass ahead of another that simply had more to do would
   * take the whole invocation, and the one behind it would never run again. A
   * deadline of its own is what stops that, and the shares sum to less than the
   * run so an earlier pass cannot spend a later one's.
   */
  const share = (ms: number) => Math.min(Date.now() + ms, runDeadline)

  /*
   * One pass, and whatever it fails at belongs to it alone.
   *
   * The fallback is the pass's own result shape with nothing in it, so a failed
   * pass is reported as having done nothing rather than as having not been
   * asked. `drained` is false in every one of them for the same reason: a pass
   * that threw did not empty its work list, and a run that claimed it had would
   * be a worse answer than the failure.
   *
   * The names collected here are what says which pass it was. The counts cannot
   * — zero is also what an ordinary quiet hour looks like, which is most hours.
   */
  const failedPasses: string[] = []
  const runPass = async <T>(name: string, fallback: T, pass: () => Promise<T>): Promise<T> => {
    try {
      return await pass()
    } catch (error) {
      failedPasses.push(name)
      console.error(
        JSON.stringify({
          event: 'reconcile.pass_failed',
          pass: name,
          error: error instanceof Error ? error.name : 'Error',
          message: error instanceof Error ? error.message : String(error),
        }),
      )
      return fallback
    }
  }

  // Bytes nobody names, from writes that died before their transaction.
  const reservations = await runPass(
    'reservations',
    { settled: 0, versionsDeleted: 0, rowsFailed: 0, drained: false },
    () => collectLapsedReservations(bucket, cutoff, share(RESERVATION_BUDGET_MS)),
  )

  // No grace period on this one, and none is wanted: the deadline is what every
  // read path already refuses at, and a link issued before it was capped at the
  // seconds it had left. There is no window for these bytes to still be owed to
  // anybody.
  const ephemeral = await runPass(
    'ephemeral',
    { collected: 0, versionsDeleted: 0, rowsFailed: 0, drained: false },
    () => collectExpiredEphemeral(bucket, new Date().toISOString(), share(EPHEMERAL_BUDGET_MS)),
  )

  // Files made for an upload that never came. Nothing outside DynamoDB, which
  // is why it is the cheapest share of the four.
  const pending = await runPass(
    'pending',
    { buried: 0, rowsFailed: 0, drained: false },
    () => collectAbandonedUploads(cutoff, new Date().toISOString(), share(PENDING_BUDGET_MS)),
  )

  // Cleanup jobs whose worker never finished. The lease is what keeps this from
  // walking into one still going: it reads the job, cannot take it, and moves
  // on rather than correcting the same counts a second time.
  //
  // One job's failure was already one job's — `resumeCleanupJobs` counts it in
  // `failed` and carries on, because the collisions it sees are ordinary. The
  // wrapper is for the read that finds the jobs, which is outside that and
  // whose failure is the whole pass.
  const cleanup = await runPass(
    'cleanup',
    { finished: 0, suspended: 0, held: 0, waiting: 0, later: 0, failed: 0, complete: false },
    () => resumeCleanupJobs(db, { now: new Date(), deadline: share(CLEANUP_BUDGET_MS) }),
  )

  // The tallies a cleanup job emptied and left, once nothing can still be on its
  // way to them. It runs after the pass that empties them so that a row settled
  // this hour is judged by this hour's clock, and its own grace window is what
  // keeps it from taking one too early.
  const vocabulary = await runPass(
    'vocabulary',
    { examined: 0, removed: 0, rowsFailed: 0, drained: false },
    () =>
      collectDeadVocabulary(
        new Date(Date.now() - VOCABULARY_GRACE_MS).toISOString(),
        share(VOCABULARY_BUDGET_MS),
      ),
  )

  // The same cutoff the versions are judged by. The rows the backfill wrote have
  // to have had as long to reach the index as the bytes have had to sit there.
  const finishedAt = await backfillFinishedAt(db, table('BACKFILL_STATE_TABLE'))
  const backfillSettled = backfillHasSettled(finishedAt, cutoff)

  // Last, and given the rest of the run. It reads every version under
  // `committed/` and asks DynamoDB about each, so it has no end of its own —
  // and it is the one pass that keeps a cursor, so time spent on it is never
  // time lost. If the two before it overran their shares there may be nothing
  // left, and then it does not begin: an opened page with no time to spend is
  // read and never recorded.
  const committed = await runPass(
    'committed',
    {
      examined: 0,
      deleted: 0,
      ownerless: 0,
      rowsFailed: 0,
      resumed: false,
      suspended: false,
      skipped: false,
    },
    () => collectUnnamedCommitted(bucket, cutoff, runDeadline, backfillSettled),
  )

  console.log(
    JSON.stringify({
      event: 'reconcile.finished',
      failedPasses,
      examined: committed.examined,
      deleted: committed.deleted,
      ownerless: committed.ownerless,
      committedRowsFailed: committed.rowsFailed,
      backfillSettled,
      resumed: committed.resumed,
      suspended: committed.suspended,
      skipped: committed.skipped,
      reservationsSettled: reservations.settled,
      reservationVersionsDeleted: reservations.versionsDeleted,
      reservationsDrained: reservations.drained,
      reservationRowsFailed: reservations.rowsFailed,
      expiredCollected: ephemeral.collected,
      expiredVersionsDeleted: ephemeral.versionsDeleted,
      expiredDrained: ephemeral.drained,
      expiredRowsFailed: ephemeral.rowsFailed,
      pendingBuried: pending.buried,
      pendingDrained: pending.drained,
      pendingRowsFailed: pending.rowsFailed,
      cleanupFinished: cleanup.finished,
      cleanupSuspended: cleanup.suspended,
      cleanupHeld: cleanup.held,
      cleanupFailed: cleanup.failed,
      vocabularyExamined: vocabulary.examined,
      vocabularyRemoved: vocabulary.removed,
      vocabularyDrained: vocabulary.drained,
      vocabularyRowsFailed: vocabulary.rowsFailed,
    }),
  )
  return {
    failedPasses,
    examined: committed.examined,
    deleted: committed.deleted,
    ownerless: committed.ownerless,
    committedRowsFailed: committed.rowsFailed,
    backfillSettled,
    resumed: committed.resumed,
    suspended: committed.suspended,
    skipped: committed.skipped,
    reservationsSettled: reservations.settled,
    reservationVersionsDeleted: reservations.versionsDeleted,
    reservationsDrained: reservations.drained,
    reservationRowsFailed: reservations.rowsFailed,
    expiredCollected: ephemeral.collected,
    expiredVersionsDeleted: ephemeral.versionsDeleted,
    expiredDrained: ephemeral.drained,
    expiredRowsFailed: ephemeral.rowsFailed,
    pendingBuried: pending.buried,
    pendingDrained: pending.drained,
    pendingRowsFailed: pending.rowsFailed,
    cleanupFinished: cleanup.finished,
    cleanupSuspended: cleanup.suspended,
    cleanupHeld: cleanup.held,
    cleanupFailed: cleanup.failed,
    vocabularyExamined: vocabulary.examined,
    vocabularyRemoved: vocabulary.removed,
    vocabularyDrained: vocabulary.drained,
    vocabularyRowsFailed: vocabulary.rowsFailed,
  }
}
