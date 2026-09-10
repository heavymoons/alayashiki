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
import { cleanupOpenPk, tagPk } from '../../shared/keys'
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
/** The worker, driven directly but reaching the database through the proxy. */
let viaProxy: DynamoDBDocumentClient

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
type WithheldAround = <T>(
  client: DynamoDBDocumentClient,
  read: () => Promise<T>,
) => Promise<{ value: T; tags: Set<string>; complete: boolean }>
type VocabularySweep = (
  cutoff: string,
  deadline: number,
) => Promise<{ examined: number; removed: number; drained: boolean }>

let handler: Handler
let resumeCleanupJobs: Resume
let cleanupJobItem: JobItem
let withheldTags: Withheld
let withheldAround: WithheldAround
let collectDeadVocabulary: VocabularySweep
let proxy: DdbProxy

const member = 'member-1'
const identity = { sub: member }

const call = (typeName: string, fieldName: string, args: Record<string, unknown>) =>
  handler({ typeName, fieldName, arguments: args, identity })

/**
 * The same call made by an agent rather than by a person at a screen.
 *
 * The block of recent activity and vocabulary is answered only to a caller
 * whose one window on the workspace is this answer — an agent, reaching the API
 * under an IAM identity no browser can obtain. The two tests below are about
 * what that block may name, so they have to be made by somebody who gets one.
 */
const asAgent = (fieldName: string, args: Record<string, unknown>) =>
  handler({
    typeName: 'Mutation',
    fieldName,
    arguments: { ...args, actorId: member },
    identity: { userArn: 'arn:aws:sts::111122223333:assumed-role/alayashiki-mcp/session' },
  })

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

const objectRow = async (objectId: string): Promise<Record<string, unknown> | undefined> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('Object', suffix),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  return Item
}

/**
 * Waits for the object a held create has already committed.
 *
 * The create's own answer cannot be waited for — that is the point of the test,
 * the request is still inside its tally — so the object is found the way
 * anything else would find it: by the tag row its transaction wrote.
 */
const untilTagged = async (tag: string): Promise<Written> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const { Items } = await db.send(
      new QueryCommand({
        TableName: tableName('ObjectTag', suffix),
        IndexName: 'byTag',
        KeyConditionExpression: 'tagPk = :pk',
        ExpressionAttributeValues: { ':pk': tagPk(WORKSPACE_ID, tag) },
      }),
    )
    const found = Items?.[0]
    if (found) {
      const object = await objectRow(String(found.objectId))
      if (object) {
        return {
          objectId: String(object.objectId),
          revisionId: String(object.currentRevisionId),
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`nothing was tagged ${tag}`)
}

/**
 * A create's tally, on the wire, told apart from every other write of the same
 * rows.
 *
 * It used to be an `UpdateItem` per tag and is a `TransactWriteItems` now,
 * because the add has to be refusable once the object it belongs to has been
 * purged and a condition about the object can only be evaluated beside the
 * write it guards. So a tally is recognised the other way round: it is a
 * transaction touching a tally table that does *not* touch the job table. The
 * cleanup's corrections move `processed` in the same breath and always name it.
 *
 * Deliberately not "names the `Object` table", which the fence would satisfy: a
 * matcher keyed on the guard stops matching when the guard is taken away, so
 * removing the guard would silence these tests instead of failing them.
 */
const isTallyAdd = (event: DdbEvent, tally: 'TagStat' | 'TagPair'): boolean => {
  if (event.operation !== 'TransactWriteItems') return false
  const named = event.transactTables ?? []
  return named.includes(tableName(tally, suffix)) && !named.includes(tableName('CleanupJob', suffix))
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

/**
 * Eleven subjects: with the `userId:` tag every object carries, 12 tag rows and
 * the 55 pairs the topics make — 67 corrections against a chunk of 50, so the
 * worker takes two of them and a run can be cut off between.
 */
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
  viaProxy = DynamoDBDocumentClient.from(localClient(proxy.endpoint))
  ;({ handler } = (await import('./handler')) as never)
  ;({ resumeCleanupJobs, cleanupJobItem, withheldTags, withheldAround } = (await import(
    '../shared/cleanup'
  )) as never)
  // The sweep that takes the emptied rows lives with the other sweeps, and this
  // is the suite that has the writers and the readers it races with.
  ;({ collectDeadVocabulary } = (await import('../reconcile/handler')) as never)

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
  it('takes a shared count down and leaves the emptied row at nothing', async () => {
    const kept = await create('kept', ['topic:shared', 'topic:kept-only'])
    const doomed = await create('doomed', ['topic:shared', 'topic:doomed-only'])
    expect(await tagCount('topic:shared')).toBe(2)

    await remove(doomed)

    expect(await tagCount('topic:shared')).toBe(1)
    // Nothing carries it now, and nothing answers with it. Whether the row is
    // still there at nothing is the resurrection test's claim — this one is
    // that the count came down and the name went quiet.
    expect((await tagCount('topic:doomed-only')) ?? 0).toBe(0)
    expect((await pairCount('topic:shared', 'topic:doomed-only')) ?? 0).toBe(0)
    const listed = (await call('Query', 'listTags', {})) as unknown as { items: { tag: string }[] }
    expect(listed.items.map((item) => item.tag)).not.toContain('topic:doomed-only')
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

describe.skipIf(!available)('an add that was still on its way', () => {
  it('does not put a deleted tag back into the vocabulary', async () => {
    /*
     * The order the owner found, driven through the real handlers.
     *
     * A create commits its object and its tag rows and *then* adds to the
     * tallies, outside that transaction. Hold the add: the delete goes through,
     * the cleanup takes a count that was never raised down to minus one, and
     * the job closes. Then the add lands. What has to be true afterwards is
     * that the vocabulary does not name a tag whose object is a tombstone —
     * which is why the correction leaves the row rather than removing it: the
     * minus one is what the add cancels against.
     */
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    proxy.onRequest = (event) => (isTallyAdd(event, 'TagStat') ? held : undefined)

    const creating = create('resurrectable', ['topic:resurrect'])

    // The object and its tag rows are committed by the time the first add is on
    // the wire, so the delete has everything it needs while the add is held.
    const doomed = await untilTagged('topic:resurrect')
    await remove(doomed)

    expect(await openJobs()).toEqual([])
    expect(await tagCount('topic:resurrect')).toBe(-1)

    release()
    await creating
    proxy.onRequest = undefined

    // The add landed on the row the cleanup left, and cancelled against it.
    expect(await tagCount('topic:resurrect')).toBe(0)

    const object = await objectRow(doomed.objectId)
    expect(object?.deletedAt).toBeTruthy()
    expect(object?.tags).toEqual([])
    const listed = (await call('Query', 'listTags', {})) as unknown as { items: { tag: string }[] }
    expect(listed.items.map((item) => item.tag)).not.toContain('topic:resurrect')
  })
})

describe.skipIf(!available)('a sweep that decided before the row moved', () => {
  it('does not take a row that was written again while it waited', async () => {
    /*
     * The order the owner found, with the real writers, the real cleanup and
     * the real sweep.
     *
     * The sweep reads a row that is dead and settled and stops before its
     * delete. In that gap the tag is used again and deleted again: the cleanup
     * writes the count further down and stamps the row *now*, which starts its
     * grace window over. The count is still not above zero, so a delete
     * conditioned on the count alone takes it — and the create's add, still on
     * its way, then writes the row back at one for an object that is a
     * tombstone with no open job. What has to be asked of the row is everything
     * the walk decided about it, the stamp included.
     */
    const ancient = '2020-01-01T00:00:00.000Z'
    const cutoff = '2021-01-01T00:00:00.000Z'
    await db.send(
      new PutCommand({
        TableName: tableName('TagStat', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          tag: 'topic:stamped',
          count: 0,
          lastUsedAt: ancient,
          namespace: 'topic',
        },
      }),
    )

    let releaseDelete = () => {}
    let releaseAdd = () => {}
    const heldDelete = new Promise<void>((resolve) => {
      releaseDelete = resolve
    })
    const heldAdd = new Promise<void>((resolve) => {
      releaseAdd = resolve
    })
    let deleteReached = false
    proxy.onRequest = (event) => {
      // The sweep's own delete, held after it decided and before it acts.
      if (event.operation === 'DeleteItem' && event.table === tableName('TagStat', suffix)) {
        deleteReached = true
        return heldDelete
      }
      // A create's tally, which lands after the transaction that ordered it —
      // the whole reason the row has to survive to absorb it.
      if (isTallyAdd(event, 'TagStat')) return heldAdd
      return undefined
    }

    // Old enough only for the row this test seeded: every other dead row in the
    // table was stamped by this suite, minutes ago at most.
    const sweeping = collectDeadVocabulary(cutoff, Date.now() + 30_000)
    for (let waited = 0; waited < 200 && !deleteReached; waited += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(deleteReached).toBe(true)

    const creating = create('stamped again', ['topic:stamped'])
    const doomed = await untilTagged('topic:stamped')
    await remove(doomed)
    // The cleanup took it further down and stamped it now: not above zero, and
    // touched a moment ago.
    expect(await tagCount('topic:stamped')).toBe(-1)
    expect(await openJobs()).toEqual([])

    releaseDelete()
    await sweeping
    releaseAdd()
    await creating
    proxy.onRequest = undefined

    // The add landed on the row that was still there, and cancelled against it.
    expect(await tagCount('topic:stamped')).toBe(0)
    const listed = (await call('Query', 'listTags', {})) as unknown as { items: { tag: string }[] }
    expect(listed.items.map((item) => item.tag)).not.toContain('topic:stamped')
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

  /**
   * The newest route to this table, and the one nobody asks for.
   *
   * The block a write answers with carries the vocabulary unasked, to every
   * agent, on every write. A tag that leaked through it would be handed out by
   * the widest reader this table has — and for a purge job it is the string
   * itself that is being destroyed, so the leak would be the thing the purge
   * exists to prevent, arriving through a door opened after it.
   */
  it('leaves the tags out of the block a write answers with', async () => {
    const subjects = manySubjects('lately')
    await create('a tag nothing is destroying', ['topic:lately-survivor'])
    await stalled('withheld', subjects)

    const answer = (await asAgent('createObject', {
      kind: 'note',
      title: 'a write while a job is open',
      content: 'body',
    })) as unknown as { objectId: string; lately?: { vocabulary?: { tags: { tag: string }[] }[] } }

    const named = (answer.lately?.vocabulary ?? []).flatMap((group) =>
      group.tags.map((entry) => entry.tag),
    )
    // The block really is answering with a vocabulary here — otherwise every
    // assertion below would hold against an answer that named nothing at all.
    expect(named).toContain('topic:lately-survivor')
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

  it('stops naming a tag once its last carrier is gone', async () => {
    // Rows outlive their last carrier now, so this is what keeps a dead name
    // out of the report: two names spelt alike and never used together are a
    // near-duplicate worth merging, and one of them being on nothing at all
    // makes that advice unfollowable.
    await create('one spelling', ['topic:duplicate-alpha'])
    const other = await create('another spelling', ['topic:duplicate-alpho'])
    const before = (await call('Query', 'reviewVocabulary', { limit: 200 })) as unknown as {
      signals: { tags: string[] }[]
    }
    expect(before.signals.flatMap((signal) => signal.tags)).toContain('topic:duplicate-alpho')

    await remove(other)

    const after = (await call('Query', 'reviewVocabulary', { limit: 200 })) as unknown as {
      signals: { tags: string[] }[]
    }
    expect(after.signals.flatMap((signal) => signal.tags)).not.toContain('topic:duplicate-alpho')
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

  /**
   * More open jobs than one read of the list will look at, and the tag that
   * matters on the far side of the last page.
   *
   * The last job is the only one naming `topic:beyond`, and it sits past the
   * tenth page — so a reader that takes what it reached and answers from that
   * hands the tag straight back. Every job naming the same tag would hide
   * that: the one on page one answers for the thousand behind it, and the
   * fixture, not the guard, is what keeps the tag out of the answer.
   */
  const crowd = async (): Promise<() => Promise<void>> => {
    const total = MAX_OPEN_CLEANUP_PAGES * OPEN_CLEANUP_PAGE + 1
    const jobId = (n: number) => `crowd-${String(n).padStart(5, '0')}`

    for (let from = 0; from < total; from += 25) {
      await db.send(
        new BatchWriteCommand({
          RequestItems: {
            [tableName('CleanupJob', suffix)]: Array.from(
              { length: Math.min(25, total - from) },
              (_, i) => ({
                PutRequest: {
                  Item: cleanupJobItem({
                    jobId: jobId(from + i),
                    objectId: 'obj-crowded',
                    kind: 'purge',
                    tags: [from + i === total - 1 ? 'topic:beyond' : 'topic:crowded'],
                    now: new Date().toISOString(),
                  }).Put!.Item,
                },
              }),
            ),
          },
        }),
      )
    }
    await db.send(
      new PutCommand({
        TableName: tableName('TagStat', suffix),
        Item: { workspaceId: WORKSPACE_ID, tag: 'topic:beyond', count: 1, namespace: 'topic' },
      }),
    )

    return async () => {
      for (let from = 0; from < total; from += 25) {
        await db.send(
          new BatchWriteCommand({
            RequestItems: {
              [tableName('CleanupJob', suffix)]: Array.from(
                { length: Math.min(25, total - from) },
                (_, i) => ({
                  DeleteRequest: {
                    Key: { jobPk: cleanupOpenPk(WORKSPACE_ID), jobId: jobId(from + i) },
                  },
                }),
              ),
            },
          }),
        )
      }
      await db.send(
        new DeleteCommand({
          TableName: tableName('TagStat', suffix),
          Key: { workspaceId: WORKSPACE_ID, tag: 'topic:beyond' },
        }),
      )
    }
  }

  it('says it could not see the whole list rather than answering from part of it', async () => {
    // A reader that excluded from half a list would answer with a tag it had
    // simply not reached, which is the same failure as a share measured against
    // a partial count — and this report already refuses to make that one.
    const done = await crowd()

    const review = (await call('Query', 'reviewVocabulary', {})) as unknown as {
      complete: boolean
      signals: unknown[]
    }
    expect(review.complete).toBe(false)
    expect(review.signals).toEqual([])

    await done()
  }, 60_000)

  it('answers listTags with nothing rather than with what it reached', async () => {
    // There is no field on this answer to say the list was short, and
    // `suggest_tags` stands on this call: a tag that leaks here comes back to
    // an agent as a name the workspace already uses.
    const done = await crowd()

    const listed = (await call('Query', 'listTags', {})) as unknown as { items: { tag: string }[] }
    expect(listed.items.map((item) => item.tag)).not.toContain('topic:beyond')
    expect(listed.items).toEqual([])

    await done()
  }, 60_000)

  it('drops the vocabulary out of orient rather than naming part of it', async () => {
    // Orientation is what every session starts from, so a name that leaks here
    // reaches further than from anywhere else that reads this table. The rest
    // of the answer — the guides, what is owed, what changed — is unaffected.
    const done = await crowd()

    const oriented = (await call('Query', 'orient', {})) as unknown as {
      vocabulary: { namespace: string; tags: { tag: string }[] }[]
      inbox: unknown
    }
    expect(oriented.vocabulary).toEqual([])
    expect(oriented.inbox).toBeDefined()

    await done()
  }, 60_000)

  it('drops the vocabulary out of a write\'s block rather than naming part of it', async () => {
    // The same choice `orient` and `listTags` make, on the route that reaches
    // furthest. What must not happen beside it is the write losing its answer:
    // the news is optional and the revision id is not.
    const done = await crowd()

    const answer = (await asAgent('createObject', {
      kind: 'note',
      title: 'a write while the list is too long to read',
      content: 'body',
    })) as unknown as {
      objectId: string
      revisionId: string
      lately?: { recent: unknown[]; vocabulary?: unknown }
    }

    expect(answer.objectId).toBeDefined()
    expect(answer.revisionId).toBeDefined()
    // Absent, not empty: half a list is what this refuses to send.
    expect(answer.lately?.vocabulary).toBeUndefined()
    // And the other half is unaffected — this is one part of an answer giving
    // way, not the answer.
    expect(answer.lately?.recent.length).toBeGreaterThan(0)

    await done()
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

  it('withholds the tags of a purge job too, and stops when the sweep has run it', async () => {
    // The first phase is the same correction whichever kind asked for it, and
    // until it has happened the rows still count what is being destroyed — so
    // the exclusion is about there being an open job, not about which kind it
    // is. And it ends where the copy does.
    const action = cleanupJobItem({
      jobId: 'purge-job-1',
      objectId: 'some-object',
      kind: 'purge',
      tags: ['topic:not-yours'],
      now: new Date().toISOString(),
    })
    /*
     * `notBefore`, because a purge request always writes one and this row has
     * to be a row a request would write.
     *
     * `cleanupJobItem` does not add it — a `vocabulary` job owes no such wait,
     * and `purgeObject` puts it on afterwards on both of its branches. A purge
     * job without one is a shape production never produces, and the worker now
     * refuses to finish it rather than reading a missing deadline as "nothing
     * to wait for". Past, because what this test is about is a job whose wait
     * is over: that is the state the sweep finds seventy minutes after the
     * request, and it is what lets the run below close it.
     */
    await db.send(
      new PutCommand({
        TableName: tableName('CleanupJob', suffix),
        Item: { ...action.Put!.Item, notBefore: '2020-01-01T00:00:00.000Z' },
      }),
    )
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

    // And then the sweep runs it. The object names no bytes and no revisions,
    // so every phase after the first has nothing to do — which is the shape
    // that makes this about the vocabulary phase and its copy.
    expect(await resume()).toMatchObject({ finished: 1 })
    expect((await openJobs()).map((job) => job.jobId)).not.toContain('purge-job-1')
    expect([...(await withheldTags(db)).tags]).not.toContain('topic:not-yours')
    /*
     * The row itself, and not merely its count.
     *
     * This is the one place a purge's vocabulary phase differs from an ordinary
     * delete's. A delete leaves the emptied row so that a create's late tally
     * has a negative to be cancelled by; a purge cannot, because the tag string
     * is in the key and leaving the row leaves the string. The fence on the
     * object is what stops a late add putting it back.
     */
    expect(await tagRow('topic:not-yours')).toBeUndefined()
  })
})

describe.skipIf(!available)('a job that moves while a reader is reading', () => {
  /**
   * Runs something once, in the gap between a reader's own query and whatever
   * it does next.
   *
   * The rows are in the reader's hand by then and the exclusion set is not, so
   * this is the window a set read on one side of the query cannot cover.
   */
  const duringTheRead = (act: () => Promise<unknown>) => {
    proxy.onRequest = (event) => {
      if (event.operation !== 'Query') return undefined
      if (event.table !== tableName('TagStat', suffix)) return undefined
      proxy.onRequest = undefined
      return act().then(() => undefined)
    }
  }

  it('still withholds a tag whose job finished mid-read', async () => {
    /*
     * The set read after the rows no longer mentions the tag; the one read
     * before them does. Without both, a reader answers with a tag an open job
     * was still holding when it started reading — and `suggest_tags` stands on
     * `list_tags`, so the name reaches an agent.
     *
     * The tag is one another object still carries, and that is not incidental:
     * a tag whose count reached nothing is kept out by every reader anyway, so
     * a test using one would pass whether or not the set was read on both
     * sides. A shared tag is the case where the union is the only thing
     * standing between the answer and the name.
     */
    const finishTheJob = async () => {
      for (const job of await openJobs()) await expireLease(String(job.jobId))
      await resume()
    }
    const shared = (mark: string) => [`topic:${mark}`, `topic:${mark}-solo`]

    await create('bystander-listing', ['topic:closing-list'])
    await stalled('closing', shared('closing-list'))
    duringTheRead(finishTheJob)
    const listed = (await call('Query', 'listTags', {})) as unknown as { items: { tag: string }[] }
    expect(listed.items.map((item) => item.tag)).not.toContain('topic:closing-list')

    await create('bystander-orient', ['topic:closing-orient'])
    await stalled('closing-orient', shared('closing-orient'))
    duringTheRead(finishTheJob)
    const oriented = (await call('Query', 'orient', {})) as unknown as {
      vocabulary: { tags: { tag: string }[] }[]
    }
    expect(oriented.vocabulary.flatMap((group) => group.tags.map((entry) => entry.tag))).not.toContain(
      'topic:closing-orient',
    )

    await create('bystander-review', ['topic:closing-review'])
    await stalled('closing-review', shared('closing-review'))
    duringTheRead(finishTheJob)
    const review = (await call('Query', 'reviewVocabulary', { limit: 200 })) as unknown as {
      signals: { tags: string[] }[]
    }
    expect(review.signals.flatMap((signal) => signal.tags)).not.toContain('topic:closing-review')
  })

  it('withholds a tag whose job opened mid-read', async () => {
    /*
     * The other side of the same window, and the reason reversing the order
     * would only move the hole rather than close it.
     *
     * Asked of the union itself rather than of a reader: what a reader does
     * with the set is its own filter's business, and that filter is what a
     * reader-level assertion here would really be testing. The job is written
     * by the delete's own builder, which is what a delete would have put there.
     */
    const openAJob = () =>
      db.send(
        new PutCommand({
          TableName: tableName('CleanupJob', suffix),
          Item: cleanupJobItem({
            jobId: 'job-opened-mid-read',
            objectId: 'obj-opened',
            kind: 'vocabulary',
            tags: ['topic:opening'],
            now: new Date().toISOString(),
          }).Put!.Item,
        }),
      )

    duringTheRead(openAJob)
    const around = await withheldAround(viaProxy, () =>
      viaProxy.send(
        new QueryCommand({
          TableName: tableName('TagStat', suffix),
          KeyConditionExpression: 'workspaceId = :ws',
          ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
        }),
      ),
    )
    expect([...around.tags]).toContain('topic:opening')

    await db.send(
      new DeleteCommand({
        TableName: tableName('CleanupJob', suffix),
        Key: { jobPk: cleanupOpenPk(WORKSPACE_ID), jobId: 'job-opened-mid-read' },
      }),
    )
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

  /**
   * The wait is on being finished, and it is asked where a job is finished.
   *
   * `notBefore` is the moment a purge may *complete* — the presigned PUTs it
   * has to outlive. Asked at the door instead, it would have been the moment a
   * purge may *begin*, and the correction below would have sat out the whole
   * reservation window with the tag strings a purge went to destroy still in
   * `TagStat`'s keys. So what this pins is not that the job waits — it is that
   * everything except the last step happened anyway.
   */
  it('does the work of a job that may not be finished yet, and then waits', async () => {
    const subjects = manySubjects('waiting')
    const jobId = await stalled('not-yet', subjects)
    await db.send(
      new UpdateCommand({
        TableName: tableName('CleanupJob', suffix),
        Key: { jobPk: cleanupOpenPk(WORKSPACE_ID), jobId },
        UpdateExpression: 'SET notBefore = :ahead, kind = :purge',
        ExpressionAttributeValues: { ':ahead': '2999-01-01T00:00:00.000Z', ':purge': 'purge' },
      }),
    )

    expect(await resume()).toMatchObject({ waiting: 1, finished: 0 })
    expect(await openJobs()).toHaveLength(1)

    // The vocabulary was corrected and the rows taken, and the job is holding
    // at `verify` with no copy of the tags left on it.
    const [held] = await openJobs()
    expect(held?.phase).toBe('verify')
    expect(held?.tags).toBeUndefined()
    for (const subject of subjects) expect(await tagRow(subject)).toBeUndefined()
    expect([...(await withheldTags(db)).tags]).not.toContain(subjects[0]!)

    /*
     * The moment passes, which is the only thing that ends this wait.
     *
     * Moved rather than removed. A purge job with no `notBefore` is a request
     * that never happened properly, and the worker refuses to finish one — so
     * taking the attribute away would not be "the hour is up", it would be the
     * other thing this phase must never do.
     */
    await db.send(
      new UpdateCommand({
        TableName: tableName('CleanupJob', suffix),
        Key: { jobPk: cleanupOpenPk(WORKSPACE_ID), jobId },
        UpdateExpression: 'SET notBefore = :past',
        ExpressionAttributeValues: { ':past': '2020-01-01T00:00:00.000Z' },
      }),
    )
    // A job that did work held the lease while it did, and still holds it when
    // it stops at the wait. In life the next sweep is an hour later; here the
    // hour is skipped.
    await expireLease(jobId)
    expect(await resume()).toMatchObject({ finished: 1 })
  })
})

describe.skipIf(!available)('what a worker may still do when its five minutes are up', () => {
  it('does not close a job whose lease lapsed while it was finishing', async () => {
    const jobId = await stalled('lapsing', ['topic:lapsing'])

    // Every chunk is applied — the loop consults the deadline and not the lease,
    // so a run whose corrections take longer than five minutes arrives at the
    // closing with nothing left to close with. Somebody else may have taken the
    // job by then, so what this run must not do is close it.
    proxy.onRequest = (event) => {
      if (event.operation !== 'DeleteItem') return undefined
      if (event.table !== tableName('CleanupJob', suffix)) return undefined
      proxy.onRequest = undefined
      return expireLease(jobId).then(() => undefined)
    }

    expect(
      await resumeCleanupJobs(viaProxy, { now: new Date(), deadline: Date.now() + 30_000 }),
    ).toMatchObject({ held: 1, finished: 0 })
    // Still open, for whoever holds it now. The corrections are all made and
    // repeating them costs nothing: what is refused is the closing.
    expect((await openJobs()).map((job) => job.jobId)).toContain(jobId)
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
