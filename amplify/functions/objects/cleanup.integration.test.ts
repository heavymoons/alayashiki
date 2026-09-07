import {
  BatchWriteCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { MAX_OPEN_CLEANUP_PAGES, OPEN_CLEANUP_PAGE, WORKSPACE_ID } from '../../shared/constants'
import { cleanupOpenPk } from '../../shared/keys'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbEvent, DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Deletion's second half, which used to be attempted and forgotten.
 *
 * `updateTagStats` and `bumpTagPairs` ran beside the delete under
 * `Promise.allSettled`: a failure was logged, the request answered, and the
 * count stayed wrong for ever — as did every row that fell to zero, since
 * neither of them removed one. What replaces it is a job written by the same
 * transaction that empties the tags, and everything worth checking here is
 * about the seams in that: whether the job can exist without the delete,
 * whether a run cut in half applies anything twice, whether a reader can see
 * counts that are known to be wrong, and whether the copy of the tags the job
 * holds outlives the job.
 *
 * The failures are injected through the proxy rather than by calling internals,
 * because what is being tested is where a crash leaves the database — and a
 * test that stopped the code politely between two calls would be testing an
 * order it had chosen itself.
 */
const suffix = `clean${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
type Resume = (
  client: DynamoDBDocumentClient,
  options: { now: Date; deadline: number },
) => Promise<{ finished: number; suspended: number; held: number; waiting: number; later: number; complete: boolean }>
type JobItem = (args: {
  jobId: string
  objectId: string
  kind: 'vocabulary' | 'purge'
  tags: readonly string[]
  now: string
}) => { Put?: { TableName: string; Item: Record<string, unknown> } }
type Withheld = (
  client: DynamoDBDocumentClient,
) => Promise<{ tags: Set<string>; complete: boolean }>

let handler: Handler
let resumeCleanupJobs: Resume
let cleanupJobItem: JobItem
let withheldTags: Withheld
let proxy: DdbProxy

const member = 'member-1'
const identity = { sub: member }

const call = (typeName: string, fieldName: string, args: Record<string, unknown>) =>
  handler({ typeName, fieldName, arguments: args, identity })

type Written = { objectId: string; revisionId: string }

const create = (title: string, tags: string[]) =>
  call('Mutation', 'createObject', { kind: 'note', title, content: 'body', tags }) as unknown as Promise<Written>

const remove = (written: Written) =>
  call('Mutation', 'deleteObject', {
    objectId: written.objectId,
    expectedRevisionId: written.revisionId,
  })

const tagRow = async (tag: string): Promise<Record<string, unknown> | undefined> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('TagStat', suffix),
      Key: { workspaceId: WORKSPACE_ID, tag },
      ConsistentRead: true,
    }),
  )
  return Item
}

const tagCount = async (tag: string): Promise<number | undefined> => {
  const row = await tagRow(tag)
  return row ? Number(row.count ?? 0) : undefined
}

const pairCount = async (a: string, b: string): Promise<number | undefined> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('TagPair', suffix),
      Key: { workspaceId: WORKSPACE_ID, pair: [a, b].sort().join('|') },
      ConsistentRead: true,
    }),
  )
  return Item ? Number(Item.count ?? 0) : undefined
}

const openJobs = async (): Promise<Record<string, unknown>[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: tableName('CleanupJob', suffix),
      KeyConditionExpression: 'jobPk = :pk',
      ExpressionAttributeValues: { ':pk': cleanupOpenPk(WORKSPACE_ID) },
      ConsistentRead: true,
    }),
  )
  return (Items ?? []) as Record<string, unknown>[]
}

/** Forty-one subjects: 41 tag rows and 820 pairs, so the worker needs more than one chunk. */
const manySubjects = (mark: string): string[] =>
  Array.from({ length: 11 }, (_, i) => `topic:${mark}-${String(i).padStart(2, '0')}`)

/**
 * Kills the worker at a named chunk, and keeps it dead.
 *
 * Everything from that moment on fails, including the retries the SDK makes on
 * its own, which is what makes the run really stop rather than pause. The
 * request swallows it — the delete has committed — and the job is left open for
 * the sweep, which is the state each of these tests then examines.
 *
 * **Which chunk matters more than it looks.** Dying at the first leaves a job
 * that has corrected nothing, so its counts are still what they were and the
 * rows are still in the vocabulary — which is the only state in which a reader
 * excluding them can be told apart from a reader that never saw them. Dying at
 * the second leaves a job half applied, which is where being resumed twice
 * would show.
 */
const dieAtChunk = (chunk: number) => kill(chunk, 'at')

/**
 * Kills it in the gap a separate marker would live in: after a chunk's
 * corrections have committed, before the next request of any kind.
 *
 * This is the injection the exactly-once guard needs and the only one that
 * finds it. Stopping *at* a chunk leaves the same state whether the position
 * moved with the arithmetic or just after it — both lose the whole chunk — so
 * a resumption applies it once either way. Stopping immediately after the
 * chunk is where the two part company: with the position inside the
 * transaction it is already recorded, and with it outside the recording is the
 * very request that never happens.
 */
const dieAfterChunk = (chunk: number) => kill(chunk, 'after')

const kill = (chunk: number, when: 'at' | 'after') => {
  let seen = 0
  proxy.onRequest = (event: DdbEvent) => {
    if (seen >= chunk) throw new Error('the worker died')
    // Either tally: a chunk past the tags is all pairs, and a matcher that
    // watched only the first table would let the second chunk through and
    // never fire at all.
    const corrects =
      event.transactTables?.some((named) =>
        [tableName('TagStat', suffix), tableName('TagPair', suffix)].includes(named),
      ) ?? false
    if (event.operation === 'TransactWriteItems' && corrects) {
      seen += 1
      if (when === 'at' && seen >= chunk) throw new Error('the worker died')
    }
  }
}

const resume = () =>
  resumeCleanupJobs(db, { now: new Date(), deadline: Date.now() + 30_000 })

/**
 * The lease of a worker that is not coming back.
 *
 * A request killed mid-job leaves its claim behind — that is what a lease is
 * for — so the schedule cannot take the job until the claim lapses. Five
 * minutes is the real interval; a test that waited it out would be a test
 * nobody runs.
 */
const expireLease = (jobId: string) =>
  db.send(
    new UpdateCommand({
      TableName: tableName('CleanupJob', suffix),
      Key: { jobPk: cleanupOpenPk(WORKSPACE_ID), jobId },
      UpdateExpression: 'SET leaseUntil = :past',
      ExpressionAttributeValues: { ':past': '2020-01-01T00:00:00.000Z' },
    }),
  )

/** Leaves the partition as the next test expects to find it: empty. */
const drain = async () => {
  for (const job of await openJobs()) {
    if (String(job.kind) === 'vocabulary') {
      await expireLease(String(job.jobId))
      continue
    }
    // Nothing can run one of these yet, so it is removed rather than finished.
    await db.send(
      new DeleteCommand({
        TableName: tableName('CleanupJob', suffix),
        Key: { jobPk: cleanupOpenPk(WORKSPACE_ID), jobId: String(job.jobId) },
      }),
    )
  }
  await resume()
}

/**
 * A delete whose worker died partway, with its claim already lapsed.
 *
 * The state the scheduled sweep really finds: a job with some of its list
 * applied, holding a copy of the tags, and nobody working on it.
 */
const stalled = async (title: string, tags: string[]): Promise<string> => {
  const doomed = await create(title, tags)
  dieAtChunk(1)
  await remove(doomed)
  proxy.onRequest = undefined

  const open = await openJobs()
  expect(open).toHaveLength(1)
  const jobId = String(open[0]!.jobId)
  await expireLease(jobId)
  return jobId
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(env)
  // The handler builds its client at import, so the proxy has to be the
  // endpoint before that. The sweep is driven through `db`, which talks to
  // DynamoDB Local directly: a resumption must not be subject to the failure
  // that produced the job it is resuming.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  ;({ handler } = (await import('./handler')) as never)
  ;({ resumeCleanupJobs, cleanupJobItem, withheldTags } = (await import('../shared/cleanup')) as never)

  await db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        memberId: member,
        role: 'admin',
        status: 'active',
        createdAt: 'now',
        updatedAt: 'now',
      },
    }),
  )
  await db.send(
    new PutCommand({
      TableName: tableName('Workspace', suffix),
      Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now' },
    }),
  )
}, 120_000)

afterEach(async () => {
  proxy.onRequest = undefined
  if (available) await drain()
})

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await dropTables(client, suffix)
}, 60_000)

describe.skipIf(!available)('a delete corrects what it made wrong', () => {
  it('takes a shared count down and takes an emptied row away', async () => {
    const kept = await create('kept', ['topic:shared', 'topic:kept-only'])
    const doomed = await create('doomed', ['topic:shared', 'topic:doomed-only'])
    expect(await tagCount('topic:shared')).toBe(2)

    await remove(doomed)

    expect(await tagCount('topic:shared')).toBe(1)
    // Nothing carries it now, and the row that counted it is gone rather than
    // left sitting at zero — which is what the best-effort updates never did.
    expect(await tagRow('topic:doomed-only')).toBeUndefined()
    expect(await pairCount('topic:shared', 'topic:doomed-only')).toBeUndefined()
    // The other object's pair is untouched: a shared tag outlives one object.
    expect(await pairCount('topic:shared', 'topic:kept-only')).toBe(1)
    expect(kept.objectId).toBeTruthy()
  })

  it('leaves no job behind, because a finished job is one with no row', async () => {
    const doomed = await create('transient', ['topic:transient'])
    await remove(doomed)
    expect(await openJobs()).toEqual([])
  })
})

describe.skipIf(!available)('the job is part of the delete, not a step after it', () => {
  it('writes the job in the same transaction as the tag rows it accounts for', async () => {
    const doomed = await create('together', ['topic:together'])
    const writes: DdbEvent[] = []
    proxy.onRequest = (event) => {
      if (event.operation === 'TransactWriteItems' || event.operation === 'PutItem') writes.push(event)
    }

    await remove(doomed)

    // The first write that mentions the job at all has to be the delete's own
    // transaction. After it there is nothing left in the workspace that says
    // which counts became wrong — the tag rows are gone and the cache on the
    // object is empty — so a job written a moment later is a job that is not
    // written whenever the moment does not arrive.
    const first = writes.find((event) =>
      [event.table, ...(event.transactTables ?? [])].includes(tableName('CleanupJob', suffix)),
    )
    expect(first?.operation).toBe('TransactWriteItems')
    expect(first?.transactTables).toContain(tableName('ObjectTag', suffix))
  })

  it('writes no job when the delete is refused', async () => {
    const survivor = await create('survivor', ['topic:survivor'])
    await expect(
      call('Mutation', 'deleteObject', {
        objectId: survivor.objectId,
        expectedRevisionId: 'not-the-revision',
      }),
    ).rejects.toThrow(/conflict/)

    expect(await openJobs()).toEqual([])
    expect(await tagCount('topic:survivor')).toBe(1)
  })
})

describe.skipIf(!available)('a run cut in half', () => {
  it('does not correct the same count twice when it is resumed', async () => {
    const subjects = manySubjects('twice')
    // Carried by something else too, so a second decrement would corrupt a
    // count that has nothing to do with this deletion.
    await create('bystander', [subjects[0]!])
    const doomed = await create('interrupted', subjects)
    expect(await tagCount(subjects[0]!)).toBe(2)

    dieAfterChunk(1)
    await remove(doomed)
    proxy.onRequest = undefined

    const suspended = await openJobs()
    expect(suspended).toHaveLength(1)
    expect(Number(suspended[0]!.processed)).toBeGreaterThan(0)

    await expireLease(String(suspended[0]!.jobId))
    expect(await resume()).toMatchObject({ finished: 1 })
    expect(await openJobs()).toEqual([])
    // Once, however many times the walk was interrupted. Whether the emptied
    // rows are gone or sitting at zero is another test's claim; this one is
    // that nothing was taken off twice.
    expect(await tagCount(subjects[0]!)).toBe(1)
    for (const subject of subjects.slice(1)) expect((await tagCount(subject)) ?? 0).toBe(0)
  })

  it('marks its place with a position and never with a tag', async () => {
    const subjects = manySubjects('opaque')
    await stalled('secretive', subjects)

    const [job] = await openJobs()
    expect(job).toBeDefined()
    expect(typeof job!.processed).toBe('number')
    // Everything but the copy of the tags, which the job openly holds and drops
    // when its phase ends. A marker naming what is being erased would be a
    // second copy of it, in a row nothing is watching.
    const withoutTheCopy = { ...job, tags: undefined }
    for (const subject of subjects) {
      expect(JSON.stringify(withoutTheCopy)).not.toContain(subject)
    }
  })
})

describe.skipIf(!available)('what a reader is told while a job is open', () => {

  it('leaves the tags out of listTags', async () => {
    const subjects = manySubjects('listing')
    await stalled('withheld', subjects)

    const listed = (await call('Query', 'listTags', {})) as unknown as { items: { tag: string }[] }
    const named = listed.items.map((item) => item.tag)
    for (const subject of subjects) expect(named).not.toContain(subject)
  })

  it('leaves the tags out of orient', async () => {
    const subjects = manySubjects('orienting')
    await stalled('withheld', subjects)

    const oriented = (await call('Query', 'orient', {})) as unknown as {
      vocabulary: { namespace: string; tags: { tag: string }[] }[]
    }
    const named = oriented.vocabulary.flatMap((group) => group.tags.map((entry) => entry.tag))
    for (const subject of subjects) expect(named).not.toContain(subject)
  })

  it('leaves the tags and their pairs out of reviewVocabulary', async () => {
    const subjects = manySubjects('reviewing')
    await stalled('withheld', subjects)

    const review = (await call('Query', 'reviewVocabulary', {})) as unknown as {
      signals: { tags: string[] }[]
    }
    const named = review.signals.flatMap((signal) => signal.tags)
    for (const subject of subjects) expect(named).not.toContain(subject)
  })

  it('leaves a pair that names a withheld tag out of the signals', async () => {
    // A pair's row is as wrong as either of its tags, and it can be reported
    // without either being: redundancy names both sides of a pair, so a pair
    // kept for its surviving side puts the withheld one in the answer anyway.
    for (let i = 0; i < 5; i += 1) await create(`pairing ${i}`, ['topic:aay', 'topic:cee'])
    await stalled('the sixth', ['topic:aay', 'topic:zed'])

    const review = (await call('Query', 'reviewVocabulary', {})) as unknown as {
      complete: boolean
      signals: { kind: string; tags: string[] }[]
    }
    expect(review.complete).toBe(true)
    // The redundancy signal, which is the one a pair produces. Whether a
    // withheld tag reaches the other signals is what the test above it says.
    const fromPairs = review.signals
      .filter((signal) => signal.kind === 'redundant')
      .flatMap((signal) => signal.tags)
    expect(fromPairs).not.toContain('topic:aay')
  })

  it('says it could not see the whole list rather than answering from part of it', async () => {
    // One more job than the read will look at. A reader that excluded from half
    // a list would answer with a tag it had simply not reached, which is the
    // same failure as a share measured against a partial count — and this
    // report already refuses to make that one.
    const total = MAX_OPEN_CLEANUP_PAGES * OPEN_CLEANUP_PAGE + 1
    for (let from = 0; from < total; from += 25) {
      await db.send(
        new BatchWriteCommand({
          RequestItems: {
            [tableName('CleanupJob', suffix)]: Array.from(
              { length: Math.min(25, total - from) },
              (_, i) => ({
                PutRequest: {
                  Item: cleanupJobItem({
                    jobId: `crowd-${String(from + i).padStart(5, '0')}`,
                    objectId: 'obj-crowded',
                    kind: 'purge',
                    tags: ['topic:crowded'],
                    now: new Date().toISOString(),
                  }).Put!.Item,
                },
              }),
            ),
          },
        }),
      )
    }

    const review = (await call('Query', 'reviewVocabulary', {})) as unknown as {
      complete: boolean
      signals: unknown[]
    }
    expect(review.complete).toBe(false)
    expect(review.signals).toEqual([])

    for (let from = 0; from < total; from += 25) {
      await db.send(
        new BatchWriteCommand({
          RequestItems: {
            [tableName('CleanupJob', suffix)]: Array.from(
              { length: Math.min(25, total - from) },
              (_, i) => ({
                DeleteRequest: {
                  Key: {
                    jobPk: cleanupOpenPk(WORKSPACE_ID),
                    jobId: `crowd-${String(from + i).padStart(5, '0')}`,
                  },
                },
              }),
            ),
          },
        }),
      )
    }
  }, 60_000)

  it('asks the open jobs strongly consistently, because absence is the answer', async () => {
    const reads: DdbEvent[] = []
    proxy.onRequest = (event) => {
      if (event.table === tableName('CleanupJob', suffix)) reads.push(event)
    }
    await call('Query', 'listTags', {})

    const query = reads.find((event) => event.operation === 'Query')
    expect(query).toBeDefined()
    // An index would be cheaper and would say nothing: reading no rows from one
    // that lags is exactly the answer this cannot afford to be wrong about.
    expect(query?.index).toBeUndefined()
    expect(query?.consistentRead).toBe(true)
  })

  it('withholds the tags of a purge job too, though it cannot run one yet', async () => {
    // Purge's later phases are not written. Its first phase is the same
    // correction, and until it has happened the rows still count what is being
    // destroyed — so the exclusion is about there being an open job, not about
    // which kind it is.
    const action = cleanupJobItem({
      jobId: 'purge-job-1',
      objectId: 'some-object',
      kind: 'purge',
      tags: ['topic:not-yours'],
      now: new Date().toISOString(),
    })
    await db.send(new PutCommand({ TableName: tableName('CleanupJob', suffix), Item: action.Put!.Item }))
    await db.send(
      new UpdateCommand({
        TableName: tableName('TagStat', suffix),
        Key: { workspaceId: WORKSPACE_ID, tag: 'topic:not-yours' },
        UpdateExpression: 'SET #count = :one',
        ExpressionAttributeNames: { '#count': 'count' },
        ExpressionAttributeValues: { ':one': 1 },
      }),
    )

    // Asked of what every vocabulary reader asks, rather than of one of them:
    // what this is about is that the kind of job is not what decides.
    expect([...(await withheldTags(db)).tags]).toContain('topic:not-yours')

    // The sweep leaves it where it is rather than taking a lease it cannot use.
    expect(await resume()).toMatchObject({ later: 1, finished: 0 })
    expect((await openJobs()).map((job) => job.jobId)).toContain('purge-job-1')
  })
})

describe.skipIf(!available)('two workers, one job', () => {
  it('leaves a job alone while somebody holds its lease', async () => {
    const subjects = manySubjects('leased')
    await create('bystander-leased', [subjects[0]!])
    const doomed = await create('leased', subjects)

    dieAtChunk(1)
    await remove(doomed)
    proxy.onRequest = undefined

    // The request died holding the lease, which is exactly the state the
    // schedule arrives in the middle of. It reads the job, cannot take it, and
    // corrects nothing.
    const before = await tagCount(subjects[0]!)
    expect(await resume()).toMatchObject({ held: 1, finished: 0 })
    expect(await tagCount(subjects[0]!)).toBe(before)

    // Lapsed, and now it is anybody's — which is what makes a worker that
    // stopped existing recoverable at all.
    const [job] = await openJobs()
    await expireLease(String(job!.jobId))
    expect(await resume()).toMatchObject({ finished: 1 })
    // What the count comes to is the exactly-once test's to say. This one is
    // about who may work on the job, and it ends where the lease does.
    expect(await openJobs()).toEqual([])
  })

  it('waits for a job that has said it may not be finished yet', async () => {
    const jobId = await stalled('not-yet', manySubjects('waiting'))
    await db.send(
      new UpdateCommand({
        TableName: tableName('CleanupJob', suffix),
        Key: { jobPk: cleanupOpenPk(WORKSPACE_ID), jobId },
        UpdateExpression: 'SET notBefore = :ahead',
        ExpressionAttributeValues: { ':ahead': '2999-01-01T00:00:00.000Z' },
      }),
    )

    expect(await resume()).toMatchObject({ waiting: 1, finished: 0 })
    expect(await openJobs()).toHaveLength(1)

    await db.send(
      new UpdateCommand({
        TableName: tableName('CleanupJob', suffix),
        Key: { jobPk: cleanupOpenPk(WORKSPACE_ID), jobId },
        UpdateExpression: 'REMOVE notBefore',
      }),
    )
    expect(await resume()).toMatchObject({ finished: 1 })
  })
})

describe.skipIf(!available)('a deleted file owes the same as a deleted note', () => {
  it('corrects the vocabulary when a node goes', async () => {
    await db.send(
      new PutCommand({
        TableName: tableName('Object', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          objectId: 'root',
          kind: 'directory',
          title: 'root',
          currentRevisionId: 'root-initial',
          createdAt: 'now',
          updatedAt: 'now',
        },
      }),
    )
    await db.send(
      new PutCommand({
        TableName: tableName('FileFacet', suffix),
        Item: { workspaceId: WORKSPACE_ID, objectId: 'root', normalizedName: 'root', childCount: 0 },
      }),
    )

    await create('a note about the same subject', ['topic:filed-away'])
    const node = (await call('Mutation', 'createNode', {
      kind: 'file',
      parentObjectId: 'root',
      title: 'notes.txt',
      tags: ['topic:filed-away'],
    })) as unknown as Written
    expect(await tagCount('topic:filed-away')).toBe(2)

    await call('Mutation', 'deleteNode', {
      objectId: node.objectId,
      expectedRevisionId: node.revisionId,
    })

    // The tree's delete is a different transaction with different actions in
    // it — the facet, the parent's counter, the workspace's version — and the
    // job has to be in that one too.
    expect(await tagCount('topic:filed-away')).toBe(1)
    expect(await openJobs()).toEqual([])
  })
})
