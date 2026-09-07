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
 */
import {
  BatchGetCommand,
  DeleteCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb'

import {
  CLEANUP_CHUNK_ITEMS,
  CLEANUP_LEASE_MS,
  MAX_OPEN_CLEANUP_PAGES,
  OPEN_CLEANUP_PAGE,
  WORKSPACE_ID,
} from '../../shared/constants'
import type { CleanupKind } from '../../shared/constants'
import { newId } from '../../shared/ids'
import { cleanupOpenPk } from '../../shared/keys'
import { vocabularyTargets } from '../../shared/vocabulary'
import type { VocabularyTarget } from '../../shared/vocabulary'
import { batchGetAll } from './batches'
import type { BatchKey } from './batches'
import { tagPairDelta, tagStatDelta } from './tagstats'

type Action = NonNullable<TransactWriteCommandInput['TransactItems']>[number]

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

const jobs = (): string => table('CLEANUP_JOB_TABLE')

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
 * Removes the rows whose last carrier has gone.
 *
 * Separate from the decrements, and idempotent, which is what lets it have no
 * marker of its own: deleting a row that counts nothing is the same act however
 * many times it happens, and a run cut off partway leaves the rest for the next
 * one. The condition is what keeps it honest — a tag written again between the
 * read and the delete has a count above zero, and its row stays.
 *
 * Reading is batched and deleting is not, deliberately. Every row is read and
 * almost none is deleted: a tag on this object is usually on others too, and
 * what falls to zero is the handful nothing else carries.
 */
const dropEmptied = async (
  client: DynamoDBDocumentClient,
  targets: readonly VocabularyTarget[],
): Promise<number> => {
  const remove = async (tableName: string, keys: BatchKey[], keyOf: (row: Record<string, unknown>) => BatchKey) => {
    if (keys.length === 0) return 0
    const rows = await batchGetAll(
      keys,
      async (chunk) => {
        const answer = await client.send(
          new BatchGetCommand({
            RequestItems: { [tableName]: { Keys: chunk as Record<string, unknown>[], ConsistentRead: true } },
          }),
        )
        return {
          found: (answer.Responses?.[tableName] ?? []) as Record<string, unknown>[],
          unprocessed: (answer.UnprocessedKeys?.[tableName]?.Keys ?? []) as BatchKey[],
        }
      },
      `vocabulary rows of ${tableName}`,
    )

    let dropped = 0
    for (const row of rows) {
      if (Number(row.count ?? 0) > 0) continue
      try {
        await client.send(
          new DeleteCommand({
            TableName: tableName,
            Key: keyOf(row),
            ConditionExpression: '#count <= :zero',
            ExpressionAttributeNames: { '#count': 'count' },
            ExpressionAttributeValues: { ':zero': 0 },
          }),
        )
        dropped += 1
      } catch (error) {
        // Something carries it again. The row is right as it stands.
        if (error instanceof Error && error.name === 'ConditionalCheckFailedException') continue
        throw error
      }
    }
    return dropped
  }

  const tags = targets.filter((target) => target.kind === 'tag')
  const pairs = targets.filter((target) => target.kind === 'pair')

  return (
    (await remove(
      table('TAG_STAT_TABLE'),
      tags.map((target) => ({ workspaceId: WORKSPACE_ID, tag: target.key })),
      (row) => ({ workspaceId: WORKSPACE_ID, tag: String(row.tag) }),
    )) +
    (await remove(
      table('TAG_PAIR_TABLE'),
      pairs.map((target) => ({ workspaceId: WORKSPACE_ID, pair: target.key })),
      (row) => ({ workspaceId: WORKSPACE_ID, pair: String(row.pair) }),
    ))
  )
}

/**
 * What one attempt at a job came to.
 *
 * `taken` is somebody else's lease and not a failure; `waiting` is a job whose
 * `notBefore` has not come; `later` is a kind whose remaining phases do not
 * exist yet. None of the three is an error, and all three leave the job exactly
 * where it was.
 */
export type CleanupOutcome = 'finished' | 'suspended' | 'taken' | 'waiting' | 'later'

/**
 * Carries one job as far as the clock allows.
 *
 * The caller hands over the row it read; the lease hands back the row that
 * counts. Everything after that is the vocabulary phase: the list is rebuilt
 * from the job's own copy of the tags — the same list every time, because
 * `vocabularyTargets` fixes the order — and worked through from wherever
 * `processed` says.
 *
 * A `vocabulary` job that finishes its first phase is finished altogether, and
 * a finished job is one with no row. That single conditional delete is the
 * transaction that ends the phase: it takes the copy of the tags and the
 * position with it, so nothing is left holding either.
 */
export const runCleanupJob = async (
  client: DynamoDBDocumentClient,
  job: CleanupJob,
  options: { now: Date; deadline: number; owner?: string },
): Promise<CleanupOutcome> => {
  const now = options.now
  const stamp = now.toISOString()

  if (job.kind !== 'vocabulary') {
    // Purge's later phases are not written yet, and taking its lease would only
    // hide it from the sweep that will run them. Its copy of the tags is
    // withheld from readers meanwhile, which is what the copy is for.
    console.log(JSON.stringify({ event: 'cleanup.kind_not_runnable', jobId: job.jobId, kind: job.kind }))
    return 'later'
  }
  if (job.notBefore && job.notBefore > stamp) return 'waiting'

  const owner = options.owner ?? newId()
  const held = await acquire(client, job.jobId, owner, now)
  if (!held) return 'taken'

  const targets = vocabularyTargets(held.tags)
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

  const dropped = await dropEmptied(client, targets)

  try {
    await client.send(
      new DeleteCommand({
        TableName: jobs(),
        Key: jobKey(held.jobId),
        // Every part of it. Still ours, and every correction accounted for —
        // a job closed short of its own list would leave counts wrong with
        // nothing left that says which.
        ConditionExpression: 'leaseOwner = :me AND leaseUntil > :now AND #processed = :total',
        ExpressionAttributeNames: { '#processed': 'processed' },
        ExpressionAttributeValues: { ':me': owner, ':now': stamp, ':total': targets.length },
      }),
    )
  } catch (error) {
    if (error instanceof Error && error.name === 'ConditionalCheckFailedException') return 'taken'
    throw error
  }

  console.log(
    JSON.stringify({
      event: 'cleanup.finished',
      jobId: held.jobId,
      objectId: held.objectId,
      corrected: targets.length,
      dropped,
    }),
  )
  return 'finished'
}

/**
 * Carries on whatever stopped, which is what the schedule is for.
 *
 * Nothing in the ordinary case: the request that deleted the object runs its
 * own job to the end, so a job still here is one whose Lambda died, whose
 * budget ran out, or whose kind has phases nobody has written yet. The lease is
 * what keeps this from walking into a worker still going — it finds the job,
 * cannot take it, and says so.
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
