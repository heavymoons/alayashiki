/**
 * The half of a deletion that does not fit in the deletion.
 *
 * Removing an object is bounded: a revision, the row, its facet, its tag rows.
 * Correcting what those tag rows were counted in is not — forty tags are seven
 * hundred and eighty pairs — and until now it was attempted beside the
 * transaction with `Promise.allSettled`, which logs what failed and carries on.
 * So counts drift downward-short and rows that fell to zero stay in the
 * vocabulary for ever, and nothing ever finds out.
 *
 * What replaces it is a job: the transaction that empties the tags writes down
 * what is owed, in the same transaction, because afterwards the tag rows are
 * gone and nothing could reconstruct the list. A worker carries it out, holds a
 * lease while it does, records its progress in the same `TransactWriteItems` as
 * the corrections it accounts for, and can be picked up by the scheduled sweep
 * wherever it stopped.
 *
 * **A decrement is not idempotent, and that is the whole design.** Applying one
 * twice takes a shared tag's count below what its objects say — another
 * object's count, corrupted by this object's cleanup. So the position and the
 * arithmetic commit together or not at all, and the position is a position:
 * `processed` is how far into the job's own list the job has got, never a copy
 * of what is in it. A marker naming the tags would be a second copy of exactly
 * what a purge exists to destroy.
 *
 * **A purge is the same job with three more phases**, and it is one mechanism
 * rather than two on purpose. `vocabulary` → `bytes` → `revisions` → `verify`,
 * held by the same lease, resumed by the same schedule, ended by the same
 * conditional delete. What is unbounded is what is here: every S3 version and
 * delete marker of every key the object ever named, every revision's content
 * and artifact snapshot, and a re-scan afterwards that has to come back empty
 * before the relation naming those keys is allowed to go. The bounded half —
 * the title, the snippet, the tag rows, the facet — was done by the request, so
 * that nothing is readable while this runs.
 *
 * **Each phase keeps one place, and the place is per item and never per page.**
 * A page saved as a place is a run that could not finish one saving nothing,
 * and the next run reading the same page for ever. That fault has been found
 * five times in this area, which is why `bytes` writes down the last key it
 * emptied whole, `revisions` moves its cursor in the same transaction as the
 * redaction it accounts for, and `verify` keeps no place at all because it
 * deletes the rows it walks.
 */
import { DeleteObjectCommand, ListObjectVersionsCommand, S3Client } from '@aws-sdk/client-s3'
import {
  DeleteCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb'

import {
  CLEANUP_CHUNK_ITEMS,
  CLEANUP_LEASE_MS,
  CLEANUP_VERSION_PAGE,
  CLEANUP_WALK_PAGE,
  MAX_OPEN_CLEANUP_PAGES,
  OPEN_CLEANUP_PAGE,
  WORKSPACE_ID,
} from '../../shared/constants'
import type { CleanupKind, CleanupPhase } from '../../shared/constants'
import { newId } from '../../shared/ids'
import { cleanupOpenPk, workspaceObjectId } from '../../shared/keys'
import { vocabularyTargets } from '../../shared/vocabulary'
import type { VocabularyTarget } from '../../shared/vocabulary'
import { isConflict } from './conflict'
import { tagPairDelta, tagStatDelta } from './tagstats'

type Action = NonNullable<TransactWriteCommandInput['TransactItems']>[number]

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

const jobs = (): string => table('CLEANUP_JOB_TABLE')

/**
 * The bucket, asked for only where bytes are actually touched.
 *
 * A `vocabulary` job never reaches S3, and the function that carries one out
 * inside the delete request is not the one the purge phases run in. Reading the
 * variable at module load would make every one of those callers declare a
 * bucket they will never use.
 */
const bucketName = (): string => table('ARTIFACT_BUCKET')

const s3 = new S3Client({})

/** A job as its row says it is. */
export type CleanupJob = {
  jobId: string
  objectId: string
  kind: string
  phase: string
  /** The job's copy of the tags. Empty once the vocabulary phase has ended. */
  tags: string[]
  processed: number
  notBefore?: string
  requestedByActorId?: string
  /** The `revisions` phase's place: `LastEvaluatedKey`, verbatim. */
  cursor?: Record<string, unknown>
  /** The `bytes` phase's place: the last key emptied whole. */
  keyMarker?: string
  leaseOwner?: string
  leaseUntil?: string
}

const asJob = (item: Record<string, unknown> | undefined): CleanupJob | undefined => {
  if (!item) return undefined
  return {
    jobId: String(item.jobId),
    objectId: String(item.objectId),
    kind: String(item.kind),
    phase: String(item.phase),
    tags: ((item.tags ?? []) as unknown[]).map(String),
    processed: Number(item.processed ?? 0),
    notBefore: item.notBefore ? String(item.notBefore) : undefined,
    requestedByActorId: item.requestedByActorId ? String(item.requestedByActorId) : undefined,
    cursor: (item.cursor as Record<string, unknown> | undefined) ?? undefined,
    keyMarker: item.keyMarker ? String(item.keyMarker) : undefined,
    leaseOwner: item.leaseOwner ? String(item.leaseOwner) : undefined,
    leaseUntil: item.leaseUntil ? String(item.leaseUntil) : undefined,
  }
}

const jobKey = (jobId: string) => ({ jobPk: cleanupOpenPk(WORKSPACE_ID), jobId })

/**
 * The action that records what a delete leaves owed.
 *
 * It belongs to the delete's own transaction and to no other write. After that
 * transaction the `ObjectTag` rows are gone and `Object.tags` is empty, so
 * there is no longer anything in the workspace that says which counts are now
 * wrong: a job written a moment later is a job that is not written at all
 * whenever the moment does not arrive.
 *
 * `attribute_not_exists` on a freshly minted id is not a race anybody expects
 * to lose — it is there because a `Put` that silently replaced a job would
 * discard its progress, and this is the one row whose progress is the point.
 */
export const cleanupJobItem = (args: {
  jobId: string
  objectId: string
  kind: CleanupKind
  tags: readonly string[]
  now: string
}): Action => ({
  Put: {
    TableName: jobs(),
    Item: {
      ...jobKey(args.jobId),
      workspaceId: WORKSPACE_ID,
      objectId: args.objectId,
      kind: args.kind,
      phase: 'vocabulary',
      tags: [...args.tags],
      // Written as a number from the start, so every later advance is the same
      // compare-and-swap and none of them has to allow for an absent attribute.
      processed: 0,
      attempts: 0,
      createdAt: args.now,
      updatedAt: args.now,
      __typename: 'CleanupJob',
    },
    ConditionExpression: 'attribute_not_exists(jobId)',
  },
})

/**
 * Every open job, read from the one place that can prove there are none.
 *
 * A base-table `Query` with `ConsistentRead`, over the partition every job is
 * written into. The alternative — a sparse index keyed on "unfinished" — is
 * what this repository has been caught by before: an index is eventually
 * consistent, so reading nothing from it says nothing, and the callers below
 * ask exactly that question.
 *
 * `complete` is false when the pages ran out before the jobs did. It is
 * reported rather than swallowed because a reader that excludes the tags of
 * open jobs is only as truthful as its list of them.
 */
export const openCleanupJobs = async (
  client: DynamoDBDocumentClient,
): Promise<{ jobs: CleanupJob[]; complete: boolean }> => {
  const found: CleanupJob[] = []
  let startKey: Record<string, unknown> | undefined

  for (let page = 0; page < MAX_OPEN_CLEANUP_PAGES; page += 1) {
    const { Items, LastEvaluatedKey } = await client.send(
      new QueryCommand({
        TableName: jobs(),
        KeyConditionExpression: 'jobPk = :pk',
        ExpressionAttributeValues: { ':pk': cleanupOpenPk(WORKSPACE_ID) },
        Limit: OPEN_CLEANUP_PAGE,
        ExclusiveStartKey: startKey,
        ConsistentRead: true,
      }),
    )
    for (const item of Items ?? []) {
      const job = asJob(item as Record<string, unknown>)
      if (job) found.push(job)
    }
    startKey = LastEvaluatedKey as Record<string, unknown> | undefined
    if (!startKey) return { jobs: found, complete: true }
  }

  console.error(JSON.stringify({ event: 'cleanup.open_jobs_truncated', read: found.length }))
  return { jobs: found, complete: false }
}

/**
 * The tags a reader of the vocabulary must not answer with yet.
 *
 * Between the delete and the end of the job's first phase, `TagStat` and
 * `TagPair` still count rows that are gone. Answering from them would name a
 * tag whose object no longer exists, with a count that is wrong — and for a
 * purge it would name the thing being destroyed, from a table the destruction
 * has not reached. So the copy each open job holds is what a reader subtracts,
 * whatever the job's kind: what matters is that a correction is outstanding,
 * not which kind of correction it is.
 *
 * A job past its vocabulary phase holds no copy, and contributes none: by then
 * the rows are right, and the exclusion is over.
 */
export const withheldTags = async (
  client: DynamoDBDocumentClient,
): Promise<{ tags: Set<string>; complete: boolean }> => {
  const open = await openCleanupJobs(client)
  const tags = new Set<string>()
  for (const job of open.jobs) for (const tag of job.tags) tags.add(tag)
  return { tags, complete: open.complete }
}

/**
 * The same, read on both sides of the answer's own query, and united.
 *
 * One read cannot bracket a query it happens before or after. A job that closes
 * while the rows are being fetched leaves an exclusion set that no longer
 * mentions the tag those rows carry — the reader then answers with a tag whose
 * object is a tombstone. Reading afterwards instead only moves the hole: a job
 * that *opens* during the fetch is missing from a set read before it.
 *
 * So both, and their union. The cost of subtracting a tag that turns out not to
 * need it is one name missing from one answer, which the next call restores;
 * the cost of the hole is a name handed to an agent as one the workspace uses.
 *
 * Either read coming up short makes the whole thing short, for the same reason
 * a partial list is not a list.
 */
export const withheldAround = async <T>(
  client: DynamoDBDocumentClient,
  read: () => Promise<T>,
): Promise<{ value: T; tags: Set<string>; complete: boolean }> => {
  const before = await withheldTags(client)
  const value = await read()
  const after = await withheldTags(client)
  return {
    value,
    tags: new Set([...before.tags, ...after.tags]),
    complete: before.complete && after.complete,
  }
}

/** Whether a pair mentions a tag being withheld. Its row is as wrong as the tag's. */
export const pairWithheld = (pair: string, withheld: ReadonlySet<string>): boolean =>
  pair.split('|').some((tag) => withheld.has(tag))

/**
 * Takes the job, or does not.
 *
 * Two workers reach for the same job in the ordinary course of things: the
 * request that deleted the object starts one, and the scheduled sweep finds
 * whatever that did not finish. The lease decides between them without either
 * having to know the other exists, and it lapses on its own, because the holder
 * is a Lambda that may stop existing between two writes.
 *
 * The row it returns is the authority on the job, not the one the caller
 * brought: `ALL_NEW` is read back inside the same conditional write, so the
 * tags and the position a worker acts on are the ones the lease was taken
 * against.
 */
const acquire = async (
  client: DynamoDBDocumentClient,
  jobId: string,
  owner: string,
  now: Date,
): Promise<CleanupJob | undefined> => {
  try {
    const { Attributes } = await client.send(
      new UpdateCommand({
        TableName: jobs(),
        Key: jobKey(jobId),
        UpdateExpression:
          'SET leaseOwner = :me, leaseUntil = :until, updatedAt = :now ADD attempts :one',
        ConditionExpression:
          'attribute_exists(jobId) AND (attribute_not_exists(leaseUntil) OR leaseUntil <= :now)',
        ExpressionAttributeValues: {
          ':me': owner,
          ':until': new Date(now.getTime() + CLEANUP_LEASE_MS).toISOString(),
          ':now': now.toISOString(),
          ':one': 1,
        },
        ReturnValues: 'ALL_NEW',
      }),
    )
    return asJob(Attributes as Record<string, unknown> | undefined)
  } catch (error) {
    // Somebody holds it, or it is already finished and gone. Neither is this
    // caller's to do anything about.
    if (error instanceof Error && error.name === 'ConditionalCheckFailedException') return undefined
    throw error
  }
}

/** The correction one target needs, as one action of a transaction. */
const correction = (target: VocabularyTarget, now: string): Action =>
  target.kind === 'tag'
    ? {
        Update: {
          TableName: table('TAG_STAT_TABLE'),
          Key: { workspaceId: WORKSPACE_ID, tag: target.key },
          ...tagStatDelta(target.key, -1, now),
        },
      }
    : {
        Update: {
          TableName: table('TAG_PAIR_TABLE'),
          Key: { workspaceId: WORKSPACE_ID, pair: target.key },
          ...tagPairDelta(-1, now),
        },
      }

/**
 * Applies one stretch of the list, and says so in the same breath.
 *
 * The advance of `processed` is an action of this transaction and not a write
 * after it. Between a decrement and a place saved separately there is a moment
 * in which the workspace has been changed and nothing knows it — and a
 * resumption from that moment decrements a second time. On a tag this object
 * shares with another, that is another object's count made wrong by this
 * object's deletion, permanently and invisibly.
 *
 * What the condition really turns on is the owner and the position. The lease's
 * deadline is compared against the run's own `now` — the same one `acquire`
 * measured the lease from — so for the run that took it, that half is an
 * assertion rather than a check. It is enough: a lease lost is a lease held by
 * a different owner, and `leaseOwner = :me` is what says so.
 */
const applyChunk = async (
  client: DynamoDBDocumentClient,
  jobId: string,
  owner: string,
  targets: readonly VocabularyTarget[],
  from: number,
  to: number,
  now: Date,
): Promise<void> => {
  const stamp = now.toISOString()
  await client.send(
    new TransactWriteCommand({
      TransactItems: [
        ...targets.slice(from, to).map((target) => correction(target, stamp)),
        {
          Update: {
            TableName: jobs(),
            Key: jobKey(jobId),
            UpdateExpression: 'SET #processed = :to, updatedAt = :now',
            ConditionExpression:
              '#processed = :from AND leaseOwner = :me AND leaseUntil > :now',
            // `processed` is a reserved word in an expression, as `count` and
            // `cursor` are everywhere else in this schema.
            ExpressionAttributeNames: { '#processed': 'processed' },
            ExpressionAttributeValues: {
              ':to': to,
              ':from': from,
              ':me': owner,
              ':now': stamp,
            },
          },
        },
      ],
    }),
  )
}

/**
 * A conditional write of the job row, and whether the condition still held.
 *
 * Every write a worker makes to its own job asks the same question — is this
 * still ours — and a "no" is not an error. The lease deadline is five minutes
 * and the phases below have no bound, so a run that took longer than its claim
 * finds somebody else already working. What it must not do then is carry on
 * writing over them; what it must not do either is report a failure, because
 * nothing failed. It stops, and the job belongs to whoever has it.
 */
const stillOurs = async (write: () => Promise<unknown>): Promise<boolean> => {
  try {
    await write()
    return true
  } catch (error) {
    // `isConflict` rather than the exception name, because one of these writes
    // is a transaction: a cancelled one carries the refusal inside
    // `CancellationReasons` and never as its own name, so a caller matching on
    // the name would report a lost lease as an internal error depending on
    // which shape its write happened to take.
    if (isConflict(error)) return false
    throw error
  }
}

/**
 * Moving the job from one phase to the next, and only from the one it is in.
 *
 * The condition is the lease *and* the phase it is leaving. The lease is what
 * stops two workers. The phase is what stops one worker from applying an
 * advance twice — a run overtaken between its work and this write would
 * otherwise push a job that had already moved on one phase further, past work
 * nobody had done.
 *
 * **The phase half of it is not observable today**, and that is said here
 * rather than left to be rediscovered: a worker only reaches this holding the
 * lease, and the lease half refuses first in every arrangement the production
 * code can produce. It stays because it is the condition this advance is really
 * about, and because the day the lease stops being the only way in is not the
 * day to find out this was resting on it.
 *
 * Whatever the phase being left used as a place goes with it. A position is
 * only meaningful inside the phase that wrote it, and a stale one left behind
 * would be read by the next phase as its own.
 */
const enterPhase = (
  client: DynamoDBDocumentClient,
  jobId: string,
  owner: string,
  from: CleanupPhase,
  to: CleanupPhase,
  stamp: string,
  /** Attributes this transition also takes away — the tags copy, for one. */
  alsoRemove: readonly string[] = [],
): Promise<boolean> =>
  stillOurs(() =>
    client.send(
      new UpdateCommand({
        TableName: jobs(),
        Key: jobKey(jobId),
        UpdateExpression:
          'SET #phase = :to, updatedAt = :now REMOVE #cursor, keyMarker, versionIdMarker' +
          alsoRemove.map((name) => `, ${name}`).join(''),
        ConditionExpression: '#phase = :from AND leaseOwner = :me AND leaseUntil > :now',
        // `cursor` is a reserved word, as `processed` and `count` are elsewhere
        // here. `phase` is aliased beside it so the two read the same way.
        ExpressionAttributeNames: { '#phase': 'phase', '#cursor': 'cursor' },
        ExpressionAttributeValues: { ':to': to, ':from': from, ':me': owner, ':now': stamp },
      }),
    ),
  )

/**
 * Where the `bytes` phase carries on from, written as it finishes each key.
 *
 * One key rather than one page, and the difference is the fault this repository
 * has already made five times: a page of blobs is a hundred keys, and a run
 * that could not finish the page would save nothing and read the same hundred
 * again. It is the `ObjectBlob` sort key, so the next `Query` starts after it
 * with no filtering and no set of what has been seen.
 *
 * Nothing is written for a key that was left part-emptied. The place stays at
 * the previous key so that one is read again — and re-reading it costs one
 * listing, because what was deleted is gone.
 */
const saveKeyMarker = (
  client: DynamoDBDocumentClient,
  jobId: string,
  owner: string,
  keyMarker: string,
  stamp: string,
): Promise<boolean> =>
  stillOurs(() =>
    client.send(
      new UpdateCommand({
        TableName: jobs(),
        Key: jobKey(jobId),
        UpdateExpression: 'SET keyMarker = :key, updatedAt = :now',
        ConditionExpression: 'leaseOwner = :me AND leaseUntil > :now',
        ExpressionAttributeValues: { ':key': keyMarker, ':me': owner, ':now': stamp },
      }),
    ),
  )

/**
 * Every version and every delete marker of one key, gone.
 *
 * **The listing is asked again from the key's start after every round, and that
 * is the resume position inside a key.** Paging through it would mean handing
 * S3 a `VersionIdMarker` naming an entry this had just deleted, which is a
 * request AWS documents no answer for; re-asking terminates because what came
 * back the last time is no longer there, and costs one listing per round, which
 * is what paging would have cost anyway. So a key with ten thousand versions
 * makes progress across as many invocations as it takes, without anything
 * having to be written down about where inside it the last one stopped.
 *
 * Delete markers count. In a versioned bucket the versions live *under* one,
 * and leaving it behind leaves them.
 *
 * The entries are filtered to an exact match because a prefix is the nearest S3
 * offers to "this one key", and `committed/ab` is a prefix of `committed/abc`.
 * **No key this system writes is a prefix of another** — every one of them ends
 * in a fixed-length id — so removing the filter fails no test, and it stays
 * because what it protects against is a key shape nobody has chosen yet.
 */
const emptyKey = async (
  key: string,
  deadline: number,
): Promise<{ deleted: number; done: boolean }> => {
  const bucket = bucketName()
  let deleted = 0

  for (;;) {
    const page = await s3.send(
      new ListObjectVersionsCommand({ Bucket: bucket, Prefix: key, MaxKeys: CLEANUP_VERSION_PAGE }),
    )
    const entries = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])].filter(
      (entry) => entry.Key === key && entry.VersionId,
    )
    if (entries.length === 0) return { deleted, done: true }

    for (const entry of entries) {
      await s3.send(
        new DeleteObjectCommand({ Bucket: bucket, Key: key, VersionId: String(entry.VersionId) }),
      )
      deleted += 1
      // After the delete rather than before it, so a run with any budget at all
      // takes at least one version — and the version it took is gone, which is
      // the whole of what the next run needs to know.
      if (Date.now() >= deadline) return { deleted, done: false }
    }
  }
}

/**
 * The artifact row for a stretch of bytes that no longer exists. Absent is fine.
 *
 * Called from two phases, and neither call can be removed on its own without
 * every test still passing — which is worth writing down rather than reading as
 * "one of them is spare". An ordinary artifact is named by an `ObjectBlob` row
 * *and* by a revision's snapshot, so either phase covers it; what each one is
 * there for is the case the other cannot see. `bytes` reaches an upload that
 * was reserved and never became a revision, and `revisions` reaches a snapshot
 * whose blob row is missing. Remove both and the rows survive the purge, which
 * one test says in one sentence.
 */
const dropArtifact = async (
  client: DynamoDBDocumentClient,
  artifactId: string | undefined,
): Promise<void> => {
  if (!artifactId) return
  await client.send(new DeleteCommand({ TableName: table('ARTIFACT_TABLE'), Key: { artifactId } }))
}

/** One page of the object's blob relation, read the only way absence can be read. */
const blobPage = async (
  client: DynamoDBDocumentClient,
  objectId: string,
  after: string | undefined,
): Promise<{ rows: Record<string, unknown>[]; more: boolean }> => {
  const partition = workspaceObjectId(WORKSPACE_ID, objectId)
  const { Items, LastEvaluatedKey } = await client.send(
    new QueryCommand({
      TableName: table('OBJECT_BLOB_TABLE'),
      KeyConditionExpression: 'workspaceObjectId = :k',
      ExpressionAttributeValues: { ':k': partition },
      ExclusiveStartKey: after ? { workspaceObjectId: partition, s3Key: after } : undefined,
      Limit: CLEANUP_WALK_PAGE,
      // Strong, and it is the reason this relation exists. A secondary index
      // would answer "no rows" for bytes it had not caught up with, and a purge
      // that read that would finish with those versions still in the bucket.
      ConsistentRead: true,
    }),
  )
  return {
    rows: (Items ?? []) as Record<string, unknown>[],
    more: Boolean(LastEvaluatedKey),
  }
}

/**
 * The tally rows a purge has taken to nothing, removed rather than left.
 *
 * **This is the one place a purge's vocabulary phase differs from an ordinary
 * delete's, and the difference is one condition.** An ordinary delete leaves
 * the row sitting at or below zero, because a create's tally lands after its
 * own transaction and the negative is exactly what cancels an add still on its
 * way; the sweep takes the row later, once none can be. A purge cannot wait
 * that out, because what it is destroying is the tag *string* and the string is
 * in the row's key — leaving the row leaves the secret. So the row goes now,
 * and what stops a late add from writing the string back is the fence the
 * request put up: `updateTagStats` and `bumpTagPairs` carry a `ConditionCheck`
 * on `attribute_not_exists(purgeState)`, so an add belonging to this object is
 * refused rather than absorbed.
 *
 * `#count <= :zero` and nothing else. A tag this object shared with another is
 * still above zero after its decrement and stays, which is the difference
 * between "nothing carries this word" and "one fewer thing does".
 *
 * Idempotent, which is what lets it be re-run from the start rather than
 * carrying a place of its own: deleting a row that is already gone succeeds,
 * and one that has since risen above zero refuses.
 *
 * **It keeps no place and consults no clock**, and that is a decision rather
 * than an omission. It is bounded by the same limit the request's own
 * transaction is bounded by — forty tags is eight hundred and twenty rows — so
 * it is work that fits, like the title and the tag rows before it. A deadline
 * here without a place would be worse than none: with no budget it would take
 * one row, start again from the beginning next time, and never advance, because
 * what it re-reads is the list rather than what is left of it. A run cut off
 * mid-pass leaves the phase where it was and the next one makes the pass again,
 * against rows that are already gone.
 */
const dropEmptied = async (
  client: DynamoDBDocumentClient,
  targets: readonly VocabularyTarget[],
): Promise<number> => {
  let removed = 0

  for (const target of targets) {
    try {
      await client.send(
        new DeleteCommand({
          TableName: table(target.kind === 'tag' ? 'TAG_STAT_TABLE' : 'TAG_PAIR_TABLE'),
          Key:
            target.kind === 'tag'
              ? { workspaceId: WORKSPACE_ID, tag: target.key }
              : { workspaceId: WORKSPACE_ID, pair: target.key },
          ConditionExpression: '#count <= :zero',
          ExpressionAttributeNames: { '#count': 'count' },
          ExpressionAttributeValues: { ':zero': 0 },
        }),
      )
      removed += 1
    } catch (error) {
      // Still carried by something else. That is the ordinary outcome for a
      // shared tag and not a failure of anything.
      if (!(error instanceof Error && error.name === 'ConditionalCheckFailedException')) throw error
    }
  }

  return removed
}

/**
 * Every stretch of bytes the object ever named, deleted version by version.
 *
 * The walk is over `ObjectBlob` and not over the bucket, because the question
 * is which keys belong to this object and the bucket cannot answer it. Reading
 * it strongly is what makes an empty answer mean something.
 *
 * The rows themselves stay. They are what the last phase re-walks after
 * `notBefore`, and a relation dropped here would leave bytes that reappeared —
 * from a presigned PUT handed out before the fence, or a copy in flight — with
 * nothing left that names them.
 */
const runBytes = async (
  client: DynamoDBDocumentClient,
  job: CleanupJob,
  owner: string,
  stamp: string,
  deadline: number,
): Promise<{ deleted: number; outcome: 'done' | 'suspended' | 'taken' }> => {
  let after = job.keyMarker
  let deleted = 0

  for (;;) {
    const page = await blobPage(client, job.objectId, after)
    if (page.rows.length === 0) return { deleted, outcome: 'done' }

    for (const row of page.rows) {
      const key = String(row.s3Key)
      const emptied = await emptyKey(key, deadline)
      deleted += emptied.deleted
      if (!emptied.done) {
        console.log(
          JSON.stringify({ event: 'cleanup.bytes_suspended', jobId: job.jobId, key, deleted }),
        )
        return { deleted, outcome: 'suspended' }
      }
      // The row named an upload as well as a key on the artifact prefixes, and
      // that row is one more copy of what the bytes were.
      await dropArtifact(client, row.artifactId ? String(row.artifactId) : undefined)

      // The key is whole, so it is a place. Saved before the clock is
      // consulted, so a suspension always names the last key actually finished.
      after = key
      if (!(await saveKeyMarker(client, job.jobId, owner, key, stamp))) {
        return { deleted, outcome: 'taken' }
      }
      if (Date.now() >= deadline) return { deleted, outcome: 'suspended' }
    }

    if (!page.more) return { deleted, outcome: 'done' }
  }
}

/**
 * Every revision's content destroyed, and every revision saying so.
 *
 * The order inside one revision is the order a crash has to survive: the bytes
 * it points at first, then the artifact row, and the revision itself last. Each
 * of the first two is idempotent, so a run that died between them repeats them;
 * the redaction is last because it is what removes the pointers, and a revision
 * redacted before its bytes were taken is a revision that can no longer say
 * where they are.
 *
 * The redaction and the place move in one `TransactWriteItems`, for the reason
 * `applyChunk` does: a place saved separately is a place that can disagree with
 * the work. Here the work happens to be idempotent, so the cost of disagreeing
 * would be a repeat rather than a corruption — but a repeat would restamp
 * `redactedAt` with a later run's clock, and the moment content was destroyed
 * is the one thing this phase exists to record truthfully.
 *
 * **Addition, not overwrite.** The body, the spilled key and the artifact
 * snapshot go; `redactedAt`, `redactedByActorId` and `purgeJobId` arrive. A
 * revision that had merely lost those fields would be indistinguishable from
 * one that never had any — and "the content is gone" and "there never was any"
 * are the two things a history must never confuse.
 */
const runRevisions = async (
  client: DynamoDBDocumentClient,
  job: CleanupJob,
  owner: string,
  stamp: string,
  deadline: number,
): Promise<{ redacted: number; outcome: 'done' | 'suspended' | 'taken' }> => {
  const partition = workspaceObjectId(WORKSPACE_ID, job.objectId)
  let cursor = job.cursor
  let redacted = 0

  for (;;) {
    const page = await client.send(
      new QueryCommand({
        TableName: table('REVISION_TABLE'),
        KeyConditionExpression: 'workspaceObjectId = :k',
        ExpressionAttributeValues: { ':k': partition },
        ExclusiveStartKey: cursor,
        Limit: CLEANUP_WALK_PAGE,
        ConsistentRead: true,
      }),
    )

    for (const item of (page.Items ?? []) as Record<string, unknown>[]) {
      const revisionId = String(item.revisionId)

      if (item.contentS3Key) {
        // The `bytes` phase has already taken this one — every spilled body has
        // an `ObjectBlob` row naming it — so this ordinarily lists nothing. It
        // is asked anyway because the revision is the other thing that names
        // the key, and a purge that trusted one relation to be complete is the
        // shape of the fault the relation was built to remove.
        const emptied = await emptyKey(String(item.contentS3Key), deadline)
        if (!emptied.done) {
          console.log(
            JSON.stringify({ event: 'cleanup.revisions_suspended', jobId: job.jobId, revisionId }),
          )
          return { redacted, outcome: 'suspended' }
        }
      }
      await dropArtifact(client, item.artifactId ? String(item.artifactId) : undefined)

      const next = { workspaceObjectId: partition, revisionId }
      const ours = await stillOurs(() =>
        client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: table('REVISION_TABLE'),
                Key: next,
                UpdateExpression:
                  'SET redactedAt = :now, purgeJobId = :job' +
                  (job.requestedByActorId ? ', redactedByActorId = :actor' : '') +
                  ' REMOVE #content, contentBytes, contentS3Key, artifactId, artifactVersionId,' +
                  ' artifactChecksumSha256, artifactSize, artifactDeclaredMimeType, artifactS3Key,' +
                  ' artifactExpiresAt',
                ExpressionAttributeNames: { '#content': 'content' },
                ExpressionAttributeValues: {
                  ':now': stamp,
                  ':job': job.jobId,
                  ...(job.requestedByActorId ? { ':actor': job.requestedByActorId } : {}),
                },
              },
            },
            {
              Update: {
                TableName: jobs(),
                Key: jobKey(job.jobId),
                UpdateExpression: 'SET #cursor = :next, updatedAt = :now',
                ConditionExpression: 'leaseOwner = :me AND leaseUntil > :now',
                ExpressionAttributeNames: { '#cursor': 'cursor' },
                ExpressionAttributeValues: { ':next': next, ':me': owner, ':now': stamp },
              },
            },
          ],
        }),
        ),
      )
      // The redaction and the place were one transaction, so a lost lease took
      // both: nothing was written and this revision is still to do.
      if (!ours) return { redacted, outcome: 'taken' }
      cursor = next
      redacted += 1

      if (Date.now() >= deadline) return { redacted, outcome: 'suspended' }
    }

    cursor = page.LastEvaluatedKey as Record<string, unknown> | undefined
    if (!cursor) return { redacted, outcome: 'done' }
  }
}

/**
 * The scan that has to come back empty, and the relation it finally releases.
 *
 * Everything before this was a sweep of what was there at the time. This one is
 * about what has appeared since: `initiateUpload` hands out a presigned PUT
 * good for its window, and a `completeUpload` copy already in flight lands
 * after the fence refuses its transaction — either can put a version back under
 * a key the `bytes` phase had already emptied. So every key is walked again,
 * and only a key that comes back with nothing releases its row.
 *
 * No cursor. Each row is deleted as its key is confirmed empty, so what is left
 * to do is what is left in the partition — the walk resumes by being a walk of
 * a shorter list, which is a place that cannot be stale.
 *
 * **And no lease condition, which is the one phase without one.** `bytes`
 * conditions on the lease per key and `revisions` per revision, because both
 * write down a place and a place written by a worker that has been overtaken is
 * a place the new one did not reach. This phase writes no place, so there is
 * nothing to be stale: two workers here are both in `verify`, both delete only
 * a row whose key they have just seen come back empty, and deleting a row that
 * is already gone succeeds. What must happen exactly once is the closing, and
 * that is `finish`, which is conditioned. The asymmetry is worth reading twice,
 * so the reason it is not the fault it looks like is written here rather than
 * inferred.
 */
const runVerify = async (
  client: DynamoDBDocumentClient,
  job: CleanupJob,
  deadline: number,
): Promise<{ deleted: number; released: number; done: boolean }> => {
  let deleted = 0
  let released = 0

  for (;;) {
    const page = await blobPage(client, job.objectId, undefined)
    if (page.rows.length === 0) return { deleted, released, done: true }

    for (const row of page.rows) {
      const key = String(row.s3Key)
      const emptied = await emptyKey(key, deadline)
      deleted += emptied.deleted
      // The row stays. It is the only thing that names this key, and a key that
      // was not seen empty is a key that may still have bytes under it.
      if (!emptied.done) return { deleted, released, done: false }
      if (emptied.deleted > 0) {
        // Bytes after the phase that was supposed to have taken them. Not an
        // error — it is the case this phase exists for — but the one thing
        // worth knowing happened.
        console.log(
          JSON.stringify({
            event: 'cleanup.verify_reappeared',
            jobId: job.jobId,
            key,
            versions: emptied.deleted,
          }),
        )
      }
      /*
       * No artifact row is taken here, and the absence is deliberate.
       *
       * Bytes can come back — that is what this phase is for — but an
       * `Artifact` row cannot: nothing writes one for a key that already
       * exists, and the fence refuses the transactions that would. The two
       * phases that do take them are the two that can meet one, and repeating
       * it here would be a third place to keep in step with them.
       */
      await client.send(
        new DeleteCommand({
          TableName: table('OBJECT_BLOB_TABLE'),
          Key: { workspaceObjectId: String(row.workspaceObjectId), s3Key: key },
        }),
      )
      released += 1
      if (Date.now() >= deadline) return { deleted, released, done: false }
    }
  }
}

/**
 * What one attempt at a job came to.
 *
 * `taken` is somebody else's lease and not a failure; `waiting` is a purge
 * whose `notBefore` has not come, which is a job that has done everything it
 * may do and is holding at the last step; `later` is a kind this build has no
 * phases for. None of the three is an error, and all three leave the job where
 * it was.
 */
export type CleanupOutcome = 'finished' | 'suspended' | 'taken' | 'waiting' | 'later'

/**
 * Carries one job as far as the clock allows.
 *
 * The caller hands over the row it read; the lease hands back the row that
 * counts. What happens after that is decided by the job's phase, and the phases
 * run one after another inside a single invocation for as long as there is
 * budget — a job that can be finished now is finished now, and one that cannot
 * leaves its phase and its place written down.
 *
 * **The vocabulary phase is one piece of code and one stated difference.** The
 * list is rebuilt from the job's own copy of the tags — the same list every
 * time, because `vocabularyTargets` fixes the order — and worked through from
 * wherever `processed` says, whatever the kind. Then:
 *
 * - a `vocabulary` job is finished altogether, and **leaves the rows it
 *   emptied**. A create adds to the tallies after its own transaction, so an
 *   add can still be on its way, and the negative left behind is exactly what
 *   cancels it when it lands. Delete the row instead and that add recreates it,
 *   at one, for an object that is a tombstone with no tags and no open job.
 *   Readers hide anything not above zero, so nothing shows meanwhile, and the
 *   sweep takes the row once nothing can still be on its way to it.
 * - a `purge` job **removes them**, because what it is destroying is the tag
 *   string and the string is in the row's key. It can do that because the fence
 *   the request put up refuses the late add outright rather than absorbing it.
 *
 * A finished job is one with no row, for both kinds. That conditional delete is
 * the transaction that ends the job: it takes the copy of the tags, the
 * position and every marker with it, so nothing is left holding any of them.
 */
export const runCleanupJob = async (
  client: DynamoDBDocumentClient,
  job: CleanupJob,
  options: { now: Date; deadline: number; owner?: string },
): Promise<CleanupOutcome> => {
  const now = options.now
  const stamp = now.toISOString()

  if (job.kind !== 'vocabulary' && job.kind !== 'purge') {
    // A kind this build has no phases for. Taking its lease would only hide it
    // from whatever does, and its copy of the tags is withheld from readers
    // meanwhile, which is what the copy is for.
    console.log(JSON.stringify({ event: 'cleanup.kind_not_runnable', jobId: job.jobId, kind: job.kind }))
    return 'later'
  }

  const owner = options.owner ?? newId()
  const held = await acquire(client, job.jobId, owner, now)
  if (!held) return 'taken'

  /**
   * The one write that ends a job, and what it asks before it does.
   *
   * Still ours, always — a lease lost is a lease held by somebody else, and a
   * job closed out from under them would take their progress with it. Beyond
   * that the two kinds are asked different questions, because they finish for
   * different reasons.
   *
   * A `vocabulary` job is its list, so what proves it done is having reached
   * the end of it: closing one short would leave counts wrong with nothing left
   * that says which. A `purge` job's list belongs to its first phase and is
   * gone by the last — its `processed` counts a list the row no longer holds —
   * so what proves it done is being in the phase that comes after everything.
   *
   * That last one is not observable today, for the reason `enterPhase`'s phase
   * half is not: only the lease holder reaches here, and the lease refuses
   * first. It is the condition this delete is about, and it stays.
   */
  const finish = async (
    guard: { expression: string; values: Record<string, unknown>; names?: Record<string, string> },
    reached: number,
  ): Promise<CleanupOutcome> => {
    try {
      await client.send(
        new DeleteCommand({
          TableName: jobs(),
          Key: jobKey(held.jobId),
          ConditionExpression: `leaseOwner = :me AND leaseUntil > :now AND ${guard.expression}`,
          ...(guard.names ? { ExpressionAttributeNames: guard.names } : {}),
          ExpressionAttributeValues: { ':me': owner, ':now': stamp, ...guard.values },
        }),
      )
    } catch (error) {
      if (isConflict(error)) return 'taken'
      throw error
    }
    console.log(
      JSON.stringify({
        event: 'cleanup.finished',
        jobId: held.jobId,
        objectId: held.objectId,
        kind: held.kind,
        corrected: reached,
      }),
    )
    return 'finished'
  }

  const targets = vocabularyTargets(held.tags)
  let phase = held.phase

  if (phase === 'vocabulary') {
    let processed = held.processed

    while (processed < targets.length) {
      const to = Math.min(processed + CLEANUP_CHUNK_ITEMS, targets.length)
      await applyChunk(client, held.jobId, owner, targets, processed, to, now)
      processed = to
      // After the work rather than before it, so a run with any budget at all
      // advances by a chunk. What it advanced is written down, so stopping here
      // costs nothing but the next invocation.
      if (processed < targets.length && Date.now() >= options.deadline) {
        console.log(
          JSON.stringify({ event: 'cleanup.suspended', jobId: held.jobId, processed, of: targets.length }),
        )
        return 'suspended'
      }
    }

    if (held.kind === 'vocabulary') {
      return finish(
        {
          expression: '#processed = :total',
          names: { '#processed': 'processed' },
          values: { ':total': targets.length },
        },
        targets.length,
      )
    }

    const removed = await dropEmptied(client, targets)
    console.log(
      JSON.stringify({ event: 'cleanup.vocabulary_dropped', jobId: held.jobId, removed }),
    )

    // The copy of the tags goes with the phase that needed it. Every later
    // phase destroys bytes, and none of them has any use for the strings — so
    // a job stopped in one of them is not a job holding a copy of what it went
    // to destroy.
    if (!(await enterPhase(client, held.jobId, owner, 'vocabulary', 'bytes', stamp, ['tags']))) {
      return 'taken'
    }
    phase = 'bytes'
    if (Date.now() >= options.deadline) return 'suspended'
  }

  if (phase === 'bytes') {
    // The place, only if this phase is where the row said the job was. A marker
    // left by an earlier phase has just been removed from the row, and reading
    // one out of the snapshot the lease returned would start this walk after a
    // key that means nothing to it.
    const from = held.phase === 'bytes' ? held.keyMarker : undefined
    const bytes = await runBytes(
      client,
      { ...held, phase, keyMarker: from },
      owner,
      stamp,
      options.deadline,
    )
    if (bytes.outcome !== 'done') return bytes.outcome
    if (!(await enterPhase(client, held.jobId, owner, 'bytes', 'revisions', stamp))) return 'taken'
    phase = 'revisions'
    if (Date.now() >= options.deadline) return 'suspended'
  }

  if (phase === 'revisions') {
    // Whatever the row said when the lease was taken, minus the place the
    // phase before it used: a position belongs to the phase that wrote it, and
    // `enterPhase` has just taken the previous one away.
    const from = held.phase === 'revisions' ? held.cursor : undefined
    const revisions = await runRevisions(
      client,
      { ...held, phase, cursor: from },
      owner,
      stamp,
      options.deadline,
    )
    if (revisions.outcome !== 'done') return revisions.outcome
    if (!(await enterPhase(client, held.jobId, owner, 'revisions', 'verify', stamp))) return 'taken'
    phase = 'verify'
    if (Date.now() >= options.deadline) return 'suspended'
  }

  /*
   * The wait, here rather than at the door.
   *
   * `notBefore` is the moment a purge may be *finished* — the reservations it
   * has to outlive — and asking it before any phase ran made it the moment a
   * purge may *begin*. That is a different and much worse promise: the
   * correction of `TagStat` and `TagPair` would sit out the whole reservation
   * window with the tag strings a purge went to destroy still in their keys,
   * and the bytes would stay in the bucket for the same hour for no reason at
   * all. Everything above may run the moment the request commits. Only this may
   * not, and only because a presigned PUT issued before the fence can still put
   * bytes back until it lapses.
   *
   * It is a computed moment and never an observation. A query that comes back
   * empty and a row that is not visible are not evidence that nothing is
   * coming — that is precisely what an eventually consistent read cannot tell
   * you — so the job carries a time the request worked out from the fence.
   *
   * **And a job carrying none does not finish.** Only a purge reaches this
   * line — a `vocabulary` job ends at its first phase — and every purge request
   * writes the moment, on both of its branches. So there is no such row today;
   * what there could be is one written by something that has not been told, and
   * reading a missing deadline as "nothing to wait for" would be the one
   * direction this phase cannot fail in. The absence of a reason to wait is not
   * a reason to stop waiting. It is refused rather than passed, and loudly,
   * because nothing else will ever notice: the job simply stays open.
   */
  if (!held.notBefore) {
    console.error(
      JSON.stringify({
        event: 'cleanup.no_deadline',
        jobId: held.jobId,
        objectId: held.objectId,
        kind: held.kind,
      }),
    )
    return 'waiting'
  }
  if (held.notBefore > stamp) {
    console.log(
      JSON.stringify({ event: 'cleanup.waiting', jobId: held.jobId, until: held.notBefore }),
    )
    return 'waiting'
  }

  const verified = await runVerify(client, held, options.deadline)
  if (!verified.done) return 'suspended'

  return finish(
    { expression: '#phase = :verify', names: { '#phase': 'phase' }, values: { ':verify': 'verify' } },
    verified.released,
  )
}

/**
 * Carries on whatever stopped, which is what the schedule is for.
 *
 * Nothing in the ordinary case for an ordinary delete: the request that deleted
 * the object runs its own job to the end, so a `vocabulary` job still here is
 * one whose Lambda died or whose budget ran out. **A `purge` job is always
 * here**, because the request that made one destroys what a reader can see and
 * then leaves — every phase after that is this schedule's, and the last of them
 * cannot even begin until the reservations the fence outlives have lapsed.
 *
 * The lease is what keeps this from walking into a worker still going — it
 * finds the job, cannot take it, and says so.
 */
export const resumeCleanupJobs = async (
  client: DynamoDBDocumentClient,
  options: { now: Date; deadline: number },
): Promise<{
  finished: number
  suspended: number
  held: number
  waiting: number
  later: number
  failed: number
  complete: boolean
}> => {
  const open = await openCleanupJobs(client)
  const tally = {
    finished: 0,
    suspended: 0,
    held: 0,
    waiting: 0,
    later: 0,
    failed: 0,
    complete: open.complete,
  }

  for (const job of open.jobs) {
    let outcome: CleanupOutcome
    try {
      outcome = await runCleanupJob(client, job, {
        now: options.now,
        deadline: options.deadline,
      })
    } catch (error) {
      /*
       * One job's failure is one job's, which is the rule every other pass of
       * the sweep already follows.
       *
       * The ordinary way to get here is not a bug: two deletions sharing a
       * `topic:` tag land close together, both transactions touch that
       * `TagStat` row, and one is cancelled with `TransactionConflict` — which
       * nothing retries. Letting it out would end the invocation, and the pass
       * that walks `committed/` runs after this one, so an hour's sweep would
       * go with it. It is also the wrong way round: jobs pile up when the sweep
       * is failing, and piled-up jobs are what collide.
       */
      tally.failed += 1
      console.error(
        JSON.stringify({
          event: 'cleanup.job_failed',
          jobId: job.jobId,
          objectId: job.objectId,
          message: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        }),
      )
      if (Date.now() >= options.deadline) break
      continue
    }

    if (outcome === 'finished') tally.finished += 1
    else if (outcome === 'suspended') tally.suspended += 1
    else if (outcome === 'taken') tally.held += 1
    else if (outcome === 'waiting') tally.waiting += 1
    else tally.later += 1

    // Between jobs, and after one rather than before it: a run with any budget
    // moves. A finished job leaves the partition, so what is left is what the
    // next run reads.
    if (Date.now() >= options.deadline) break
  }

  return tally
}
