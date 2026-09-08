import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  BACKFILL_COMPLETE_PHASE,
  PURGED_TITLE,
  PURGE_STATE_REQUESTED,
  SWEEP_GRACE_MS,
  WORKSPACE_ID,
} from '../../shared/constants'
import { cleanupOpenPk, parentNamePk, parentNameSk, tagPk, workspaceObjectId, wsUpdatedPk } from '../../shared/keys'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbEvent, DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The half of a purge that happens while the caller is still waiting.
 *
 * A purge is a job — the bytes and the revisions have no bound — but the part
 * with a bound is done by the request itself, and that is the whole subject
 * here. `listChanges` answers from the object row without opening a revision,
 * the directory listing answers from a sparse key on the facet, and the tag
 * index answers from rows the delete would take. Leave any of those to a worker
 * and the content stays readable for as long as the worker takes, from feed
 * keys the design deliberately keeps.
 *
 * So what is asked below is: after the request has returned and before anything
 * else has run at all, does the old title, the old body's snippet or a tag come
 * back from any reader — and are the two shapes of the request, a live file and
 * a tombstone, each doing the arithmetic their own state calls for. The worker
 * is deliberately never invoked: every one of these has to hold without it.
 *
 * **The request now carries its own job before it answers**, exactly as
 * `deleteNode` does, so "before anything else has run" has to be arranged
 * rather than assumed — `requestPurge` below kills that run where a worker
 * really dies, at the write that takes the lease. What the run gets through
 * when it is allowed to is a different claim with a suite of its own.
 */
const suffix = `purge${Date.now()}`
const bucket = 'alayashiki-purge-test'
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let objects: Handler
let fake: FakeS3
let proxy: DdbProxy

/** The creator of everything below, and not an admin. */
const owner = 'member-owner'
/** An admin who created none of it. */
const admin = 'member-admin'
/** Neither. */
const stranger = 'member-stranger'

const call = (typeName: string, fieldName: string, args: Record<string, unknown>, as = owner) =>
  objects({ typeName, fieldName, arguments: args, identity: { sub: as } })

/** A caller reaching the API the way the MCP handler does: IAM, and no subject. */
const asAgent = (fieldName: string, args: Record<string, unknown>) =>
  objects({
    typeName: 'Mutation',
    fieldName,
    arguments: { ...args, actorId: owner },
    identity: { userArn: 'arn:aws:sts::1:assumed-role/mcp/agent' },
  })

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise
    return 'it was allowed'
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

type Written = { objectId: string; revisionId: string }

/**
 * The request, and nothing after it.
 *
 * `purgeObject` runs the job it writes before it answers — the vocabulary
 * correction cannot wait an hour, because until it has run the tag strings a
 * purge exists to destroy are still in `TagStat`'s keys. On a small file that
 * run gets a good deal further than the vocabulary, which would answer half the
 * questions below before they were asked: the job's phase, its copy of the
 * tags, and whether a revision the request wrote is still the way it wrote it.
 *
 * So it is killed at the one write that stands between the transaction and the
 * work — the `UpdateItem` that takes the lease. Nothing after it happens, the
 * job is left exactly as the transaction wrote it, and a failure there is
 * swallowed and logged by the handler, which is what it does in life too.
 */
const requestPurge = async (objectId: string, as = owner): Promise<{ jobId: string }> => {
  const before = proxy.onRequest
  proxy.onRequest = (event: DdbEvent) => {
    if (event.operation === 'UpdateItem' && event.table === tableName('CleanupJob', suffix)) {
      throw new Error('the request’s own run could not take the job')
    }
  }
  try {
    return (await call('Mutation', 'purgeObject', { objectId }, as)) as unknown as { jobId: string }
  } finally {
    proxy.onRequest = before
  }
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

const facetRow = async (objectId: string): Promise<Record<string, unknown> | undefined> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('FileFacet', suffix),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  return Item
}

const tagRows = async (objectId: string): Promise<Record<string, unknown>[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: tableName('ObjectTag', suffix),
      KeyConditionExpression: 'workspaceObjectId = :k',
      ExpressionAttributeValues: { ':k': workspaceObjectId(WORKSPACE_ID, objectId) },
      ConsistentRead: true,
    }),
  )
  return (Items ?? []) as Record<string, unknown>[]
}

const revisions = async (objectId: string): Promise<Record<string, unknown>[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: tableName('ObjectRevision', suffix),
      KeyConditionExpression: 'workspaceObjectId = :k',
      ExpressionAttributeValues: { ':k': workspaceObjectId(WORKSPACE_ID, objectId) },
      ConsistentRead: true,
    }),
  )
  return (Items ?? []) as Record<string, unknown>[]
}

const openJobs = async (objectId?: string): Promise<Record<string, unknown>[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: tableName('CleanupJob', suffix),
      KeyConditionExpression: 'jobPk = :pk',
      ExpressionAttributeValues: { ':pk': cleanupOpenPk(WORKSPACE_ID) },
      ConsistentRead: true,
    }),
  )
  const found = (Items ?? []) as Record<string, unknown>[]
  return objectId ? found.filter((job) => job.objectId === objectId) : found
}

const auditRows = async (objectId: string): Promise<Record<string, unknown>[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: tableName('AuditEvent', suffix),
      KeyConditionExpression: 'workspaceId = :ws',
      ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
      ConsistentRead: true,
    }),
  )
  return ((Items ?? []) as Record<string, unknown>[]).filter((row) => row.objectId === objectId)
}

const tagStat = async (tag: string): Promise<Record<string, unknown> | undefined> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('TagStat', suffix),
      Key: { workspaceId: WORKSPACE_ID, tag },
      ConsistentRead: true,
    }),
  )
  return Item
}

const tagPair = async (a: string, b: string): Promise<Record<string, unknown> | undefined> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('TagPair', suffix),
      Key: { workspaceId: WORKSPACE_ID, pair: [a, b].sort().join('|') },
      ConsistentRead: true,
    }),
  )
  return Item
}

const treeVersion = async (): Promise<number> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('Workspace', suffix),
      Key: { workspaceId: WORKSPACE_ID },
      ConsistentRead: true,
    }),
  )
  return Number(Item?.treeVersion ?? 0)
}

/**
 * Waits for the object a held create has already committed.
 *
 * The create's own answer cannot be waited for — that is the point, the request
 * is still inside its tally — so the object is found the way anything else
 * would find it: by the tag row its transaction wrote.
 */
const untilTagged = async (tag: string): Promise<string> => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const { Items } = await db.send(
      new QueryCommand({
        TableName: tableName('ObjectTag', suffix),
        IndexName: 'byTag',
        KeyConditionExpression: 'tagPk = :pk',
        ExpressionAttributeValues: { ':pk': tagPk(WORKSPACE_ID, tag) },
      }),
    )
    const found = Items?.[0]
    if (found) return String(found.objectId)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`nothing was tagged ${tag}`)
}

/**
 * A file with bytes, tags, a name and a place in the tree — made by the path
 * production makes one by.
 *
 * `put_file` and nothing hand-written. Every fixture in this suite has to be a
 * shape a writer really produces, because what is being asserted is that a
 * purge takes particular attributes off it: a facet assembled by hand could
 * carry exactly the attributes the assertions look for and none of the ones a
 * real one has, and the test would pass against code that missed them.
 *
 * The directory is named rather than dated so that `childCount` is a claim
 * about one file.
 */
const file = async (args: {
  bucket: string
  title: string
  tags: string[]
  as?: string
}): Promise<Written & { parentObjectId: string }> => {
  const dropped = (await call(
    'Mutation',
    'putFile',
    {
      name: args.title,
      bucket: args.bucket,
      contentBase64: Buffer.from(`bytes of ${args.title}`).toString('base64'),
      tags: args.tags,
      declaredMimeType: 'text/plain',
      // Permanent, because ephemeral bytes are the case retention already
      // answers and purge is explicitly not retention.
      retention: 'permanent',
    },
    args.as ?? owner,
  )) as unknown as Written
  return { ...dropped, parentObjectId: args.bucket }
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  fake = await startFakeS3(bucket)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment({ ...env, ARTIFACT_BUCKET: bucket })
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
  /*
   * The switch flipped for this file, and only for this file.
   *
   * `PURGE_ENABLED` is `false` until the worker lands, and a request without a
   * worker is worse than no purge at all — so the shipped value refuses. These
   * tests are about what the request does when it is allowed to run, which
   * means turning it on out loud rather than leaving the suite to pass because
   * a gate answered first. The gates have their own file, and their own tests.
   */
  vi.doMock('../../shared/constants', async () => ({
    ...(await vi.importActual<Record<string, unknown>>('../../shared/constants')),
    PURGE_ENABLED: true,
  }))
  ;({ handler: objects } = (await import('./handler')) as never)

  for (const [memberId, role] of [
    [owner, 'member'],
    [admin, 'admin'],
    [stranger, 'member'],
  ] as const) {
    await db.send(
      new PutCommand({
        TableName: tableName('Member', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          memberId,
          role,
          status: 'active',
          createdAt: 'now',
          updatedAt: 'now',
        },
      }),
    )
  }
  await db.send(
    new PutCommand({
      TableName: tableName('Workspace', suffix),
      Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now' },
    }),
  )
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
        wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID),
      },
    }),
  )
  await db.send(
    new PutCommand({
      TableName: tableName('FileFacet', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        objectId: 'root',
        normalizedName: 'root',
        childCount: 0,
        parentNamePk: parentNamePk(WORKSPACE_ID, 'root'),
        parentNameSk: parentNameSk('root', 'root'),
      },
    }),
  )
  /*
   * The other gate, satisfied the way a real deployment satisfies it.
   *
   * `purgeObject` refuses until the `ObjectBlob` backfill has finished *and*
   * settled, because a file stored before those rows existed would be purged
   * with its bytes still in the bucket. The row is the backfill's own, and the
   * moment is old enough to have settled.
   */
  await db.send(
    new PutCommand({
      TableName: tableName('BackfillState', suffix),
      Item: {
        phase: BACKFILL_COMPLETE_PHASE,
        finishedAt: new Date(Date.now() - SWEEP_GRACE_MS - 60_000).toISOString(),
      },
    }),
  )
}, 60_000)

afterEach(() => {
  if (available) proxy.onRequest = undefined
})

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
  await fake.close()
  await proxy.close()
})

describe.skipIf(!available)('a purge requested on a live file', () => {
  it('leaves nothing for any reader to answer with, before a worker has run', async () => {
    const secret = 'hunter2-in-the-name.txt'
    const secretTag = 'topic:hunter2-in-the-tag'
    const target = await file({ bucket: 'purge-live', title: secret, tags: [secretTag] })
    const parent = target.parentObjectId
    const before = await treeVersion()

    const requested = (await requestPurge(target.objectId)) as {
      objectId: string
      jobId: string
      alreadyRequested: boolean
    }
    expect(requested.alreadyRequested).toBe(false)

    /*
     * The object row, which is what `listChanges` answers from.
     *
     * The title is a fixed string rather than nothing: it is required here and
     * on `ObjectSummary`, so a purge that dropped it would break the contract
     * for every reader instead of only for this row.
     */
    const row = await objectRow(target.objectId)
    expect(row?.title).toBe(PURGED_TITLE)
    expect(row?.normalizedTitle).toBeUndefined()
    expect(row?.snippet).toBeUndefined()
    expect(row?.tags).toEqual([])
    expect(row?.kindTitlePk).toBeUndefined()
    expect(row?.kindUpdatedPk).toBeUndefined()
    expect(row?.kindUpdatedSk).toBeUndefined()
    expect(row?.deletedAt).toBeTruthy()
    expect(row?.purgeState).toBe(PURGE_STATE_REQUESTED)
    // The feed keys stay, on purpose: a reader who saw it appear has to see it go.
    expect(row?.wsUpdatedPk).toBeTruthy()

    // The facet: the file's own name, and everything it said the bytes were.
    const facet = await facetRow(target.objectId)
    expect(facet?.normalizedName).toBeUndefined()
    expect(facet?.currentArtifactId).toBeUndefined()
    expect(facet?.size).toBeUndefined()
    expect(facet?.declaredMimeType).toBeUndefined()
    expect(facet?.parentNamePk).toBeUndefined()
    expect(facet?.parentNameSk).toBeUndefined()

    // The tag rows, because a tag is any string somebody chose to type.
    expect(await tagRows(target.objectId)).toEqual([])

    // The tree: one child fewer, and a version somebody else can compare against.
    expect(Number((await facetRow(parent))?.childCount ?? -1)).toBe(0)
    expect(await treeVersion()).toBe(before + 1)

    /*
     * Every reader, asked in the same breath, and asked for the strings rather
     * than for a shape. The name and the tag are unique to this test, so a
     * search of the whole answer is a stronger claim than any field-by-field
     * one — and it is the claim that matters: not that a particular attribute
     * moved, but that nothing anywhere still says it.
     */
    const answers = JSON.stringify([
      await call('Query', 'listChanges', {}),
      await call('Query', 'listObjectsByKind', { kind: 'file' }),
      await call('Query', 'listDirectory', { parentObjectId: parent }),
      await call('Query', 'findContext', { anchors: [secretTag], kinds: ['note', 'task', 'file'] }),
      await call('Query', 'listTags', {}),
    ])
    expect(answers).not.toContain(secret)
    expect(answers).not.toContain(secretTag)

    // And the feed still carries the row, saying what a feed is for.
    const feed = (await call('Query', 'listChanges', {})) as unknown as {
      items: { objectId: string; title: string; snippet?: string; tags: string[]; deleted: boolean }[]
    }
    const entry = feed.items.find((item) => item.objectId === target.objectId)
    expect(entry).toBeDefined()
    expect(entry?.title).toBe(PURGED_TITLE)
    expect(entry?.snippet).toBeUndefined()
    expect(entry?.tags).toEqual([])
    expect(entry?.deleted).toBe(true)
  })

  it('writes the audit row and the job in the same transaction as the destruction', async () => {
    const target = await file({
      bucket: 'purge-audited',
      title: 'audited.txt',
      tags: ['topic:audited-alpha', 'topic:audited-beta'],
    })

    const requested = (await requestPurge(target.objectId)) as {
      jobId: string
      requestedAt: string
    }

    const audit = await auditRows(target.objectId)
    expect(audit).toHaveLength(1)
    expect(audit[0]?.action).toBe('purge')
    // From the caller's own subject, never from an argument.
    expect(audit[0]?.actorId).toBe(owner)
    expect(audit[0]?.jobId).toBe(requested.jobId)
    expect(audit[0]?.eventSk).toBe(`${audit[0]?.occurredAt}#${audit[0]?.eventId}`)

    const jobs = await openJobs(target.objectId)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]?.jobId).toBe(requested.jobId)
    expect(jobs[0]?.kind).toBe('purge')
    expect(jobs[0]?.phase).toBe('vocabulary')
    expect(jobs[0]?.processed).toBe(0)
    /*
     * The job carries the tag strings, and it has to: this transaction has just
     * deleted the rows that held them, so afterwards nothing else in the
     * workspace could say which counts became wrong.
     */
    expect(jobs[0]?.tags).toEqual(
      expect.arrayContaining(['topic:audited-alpha', 'topic:audited-beta']),
    )
    // The last phase's clock, fixed when the fence went up rather than worked
    // out later from whatever a worker happens to see.
    expect(String(jobs[0]?.notBefore) > String(jobs[0]?.createdAt)).toBe(true)
  })

  it('writes an empty tombstone revision rather than one more copy of the body', async () => {
    const target = await file({
      bucket: 'purge-tombstone',
      title: 'body-carrier.txt',
      tags: ['topic:tombstoned'],
    })

    const wasThere = await revisions(target.objectId)
    await requestPurge(target.objectId)

    const now = await revisions(target.objectId)
    expect(now).toHaveLength(wasThere.length + 1)
    const row = await objectRow(target.objectId)
    const tombstone = now.find((revision) => revision.revisionId === row?.currentRevisionId)
    expect(tombstone?.content).toBe('')
    expect(tombstone?.contentBytes).toBe(0)
    // The chain is not broken: the revision that was current is still its parent.
    expect(tombstone?.parentRevisionId).toBe(target.revisionId)
  })
})

describe.skipIf(!available)('a purge requested on a file that was already deleted', () => {
  it('does not take the parent down a second time', async () => {
    const target = await file({
      bucket: 'purge-already-deleted',
      title: 'already-gone.txt',
      tags: ['topic:already-gone'],
    })
    const parent = target.parentObjectId
    expect(Number((await facetRow(parent))?.childCount ?? -1)).toBe(1)

    await call('Mutation', 'deleteNode', {
      objectId: target.objectId,
      expectedRevisionId: target.revisionId,
    })
    expect(Number((await facetRow(parent))?.childCount ?? -1)).toBe(0)
    const afterDelete = await treeVersion()
    const revisionsAfterDelete = (await revisions(target.objectId)).length

    await requestPurge(target.objectId)

    /*
     * The whole reason the two shapes are separate.
     *
     * `deleteNode`'s object update requires `attribute_not_exists(deletedAt)`
     * and always takes one off the parent's count. Reusing it here would either
     * fail the transaction or, with the condition dropped, discount the same
     * child twice — and that count is what decides whether the parent may ever
     * be deleted. A directory stuck at minus one can never be emptied.
     */
    expect(Number((await facetRow(parent))?.childCount ?? -1)).toBe(0)
    expect(await treeVersion()).toBe(afterDelete)
    expect(await revisions(target.objectId)).toHaveLength(revisionsAfterDelete)

    const row = await objectRow(target.objectId)
    expect(row?.title).toBe(PURGED_TITLE)
    expect(row?.snippet).toBeUndefined()
    expect(row?.normalizedTitle).toBeUndefined()
    expect(row?.kindTitlePk).toBeUndefined()
    expect(row?.purgeState).toBe(PURGE_STATE_REQUESTED)
  })
})

describe.skipIf(!available)('two requests that pass the same read', () => {
  it('lets exactly one of them through, from the transaction rather than the read', async () => {
    /*
     * The half of "do not make a second job" that the early answer cannot make.
     *
     * Answering a repeat with the first job is a read: it looks at
     * `purgeState`, and between that look and the transaction another request
     * can commit the whole purge. On a live file the tombstone would stop the
     * second one anyway — `deletedAt` appears, and the branch requires it
     * absent. On a file that was *already* a tombstone nothing else moves, so
     * the fence in the transaction's own condition is the only thing between
     * this and a second job, a second audit row and a second copy of the tags.
     */
    const target = await file({
      bucket: 'purge-raced',
      title: 'raced.txt',
      tags: ['topic:raced'],
    })
    await call('Mutation', 'deleteNode', {
      objectId: target.objectId,
      expectedRevisionId: target.revisionId,
    })
    // The delete's own job ran to the end, so there is none to inherit and both
    // requests would otherwise mint their own.
    expect(await openJobs(target.objectId)).toEqual([])

    // Committed from between the losing request's read of `purgeState` and its
    // transaction: the tag query it makes on the way there.
    let inner: string | undefined
    proxy.onRequest = async (event: DdbEvent) => {
      if (event.operation !== 'Query' || event.table !== tableName('ObjectTag', suffix)) return
      proxy.onRequest = undefined
      inner = String(
        ((await call('Mutation', 'purgeObject', { objectId: target.objectId })) as { jobId: string })
          .jobId,
      )
    }

    const said = await refusal(call('Mutation', 'purgeObject', { objectId: target.objectId }))

    expect(inner).toBeTruthy()
    expect(said).not.toBe('it was allowed')
    const jobs = await openJobs(target.objectId)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]?.jobId).toBe(inner)
    expect(await auditRows(target.objectId)).toHaveLength(1)
  })
})

describe.skipIf(!available)('a file that was never shown', () => {
  it('is purged without taking its parent below what it holds', async () => {
    /*
     * A node made for an upload that never arrived.
     *
     * `createNode` keeps it out of every listing and out of its parent's count
     * — it exists so an upload can be reserved against it, and one that can be
     * seen and not opened is worse than one that cannot be seen. So a purge has
     * to discount it only if it was ever counted; taking one off regardless
     * leaves the directory at minus one, and that number is what decides
     * whether it may ever be deleted.
     */
    const home = (await call('Mutation', 'createNode', {
      kind: 'directory',
      parentObjectId: 'root',
      title: 'never-shown-home',
    })) as unknown as Written
    const waiting = (await call('Mutation', 'createNode', {
      kind: 'file',
      parentObjectId: home.objectId,
      title: 'never-arrived.txt',
      tags: ['topic:never-arrived'],
      unlisted: true,
    })) as unknown as Written
    expect(Number((await facetRow(home.objectId))?.childCount ?? -1)).toBe(0)

    await requestPurge(waiting.objectId)

    expect((await objectRow(waiting.objectId))?.purgeState).toBe(PURGE_STATE_REQUESTED)
    expect(Number((await facetRow(home.objectId))?.childCount ?? -1)).toBe(0)
  })
})

describe.skipIf(!available)('the same request, sent again', () => {
  it('answers with the job the first one made and makes no second', async () => {
    const target = await file({
      bucket: 'purge-resent',
      title: 'resent.txt',
      tags: ['topic:resent'],
    })

    const first = (await requestPurge(target.objectId)) as {
      jobId: string
      alreadyRequested: boolean
    }
    const second = (await requestPurge(target.objectId)) as {
      jobId: string
      alreadyRequested: boolean
    }

    expect(first.alreadyRequested).toBe(false)
    expect(second.alreadyRequested).toBe(true)
    expect(second.jobId).toBe(first.jobId)
    // Two jobs over one object would each hold a copy of what the other is
    // destroying, and the second would outlive the first.
    expect(await openJobs(target.objectId)).toHaveLength(1)
    // And one record of one act.
    expect(await auditRows(target.objectId)).toHaveLength(1)
  })
})

describe.skipIf(!available)('a delete whose vocabulary job failed and stayed open', () => {
  it('is taken over rather than left beside a second job', async () => {
    const secretTag = 'topic:secret-left-in-a-job'
    const target = await file({
      bucket: 'purge-inherited',
      title: 'inherited.txt',
      tags: [secretTag],
    })

    /*
     * The delete's own worker, killed where a worker really dies.
     *
     * Every request of any kind fails from the first correction onward, which
     * is what leaves the job open with its copy of the tags in it — the state
     * this test needs and the one a retry would destroy. Retrying the job to
     * success first and purging afterwards does not go through this path at
     * all: the strings would already be gone.
     */
    proxy.onRequest = (event: DdbEvent) => {
      const named = event.transactTables ?? []
      if (
        event.operation === 'TransactWriteItems' &&
        named.includes(tableName('CleanupJob', suffix)) &&
        named.includes(tableName('TagStat', suffix))
      ) {
        throw new Error('the worker died')
      }
    }
    await call('Mutation', 'deleteNode', {
      objectId: target.objectId,
      expectedRevisionId: target.revisionId,
    })
    proxy.onRequest = undefined

    const stranded = await openJobs(target.objectId)
    expect(stranded).toHaveLength(1)
    expect(stranded[0]?.kind).toBe('vocabulary')
    expect(stranded[0]?.tags).toContain(secretTag)
    // Its worker took a lease before it died, and the lease is still on the row.
    expect(stranded[0]?.leaseOwner).toBeTruthy()
    // The strings are in `TagStat`'s key, which is where a purge has to reach.
    expect(await tagStat(secretTag)).toBeDefined()

    const requested = (await requestPurge(target.objectId)) as {
      jobId: string
    }

    const taken = await openJobs(target.objectId)
    expect(taken).toHaveLength(1)
    // The same row, so its position in its own list survives: `processed` is a
    // high-water mark and a job that started over would decrement twice.
    expect(taken[0]?.jobId).toBe(stranded[0]?.jobId)
    expect(requested.jobId).toBe(stranded[0]?.jobId)
    expect(taken[0]?.kind).toBe('purge')
    expect(taken[0]?.tags).toContain(secretTag)
    expect(taken[0]?.notBefore).toBeTruthy()
    /*
     * And the lease is gone, which is what evicts whoever held it.
     *
     * `applyChunk` and the delete that ends a vocabulary job both condition on
     * `leaseOwner = :me`. Without this, a worker that came back would finish
     * the job it thought it had and take the purge's own row with it.
     */
    expect(taken[0]?.leaseOwner).toBeUndefined()
    expect(taken[0]?.leaseUntil).toBeUndefined()

    // Until the phase ends, every reader of the vocabulary subtracts the copy
    // the job holds — whatever kind of job it has become.
    const listed = (await call('Query', 'listTags', {})) as unknown as { items: { tag: string }[] }
    expect(listed.items.map((item) => item.tag)).not.toContain(secretTag)
  })
})

describe.skipIf(!available)('a tally still on its way when the purge lands', () => {
  it('cannot put the tag string back after the object has been purged', async () => {
    /*
     * The hazard PR #46 found, in the form a purge gives it.
     *
     * A create commits its transaction and adds to the tallies *afterwards*, so
     * an add can still be in flight when something else changes the object. An
     * ordinary delete absorbs that: the cleanup leaves a negative in the row and
     * the late add cancels against it. A purge cannot, because what it destroys
     * is the tag *string* and the string is the row's key — leave the row and
     * the secret stays, take it and the late add writes the secret back.
     *
     * So the add is held here until the purge has committed, and then released
     * against the real handler. What has to be true afterwards is that nothing
     * in `TagStat` or `TagPair` names either tag.
     */
    const first = 'topic:delayed-secret-one'
    const second = 'topic:delayed-secret-two'
    const home = (await call('Mutation', 'createNode', {
      kind: 'directory',
      parentObjectId: 'root',
      title: 'delayed-home',
    })) as unknown as Written

    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    proxy.onRequest = (event: DdbEvent) => {
      const named = event.transactTables ?? []
      if (
        event.operation === 'TransactWriteItems' &&
        named.includes(tableName('Object', suffix)) &&
        (named.includes(tableName('TagStat', suffix)) || named.includes(tableName('TagPair', suffix)))
      ) {
        return held
      }
      return undefined
    }

    const creating = call('Mutation', 'createNode', {
      kind: 'file',
      parentObjectId: home.objectId,
      title: 'delayed.txt',
      tags: [first, second],
    })

    // The object and its tag rows are committed by the time the first add is on
    // the wire, so the purge has everything it needs while the add is held.
    const objectId = await untilTagged(first)
    await call('Mutation', 'purgeObject', { objectId })
    expect((await objectRow(objectId))?.purgeState).toBe(PURGE_STATE_REQUESTED)

    release()
    await creating
    proxy.onRequest = undefined

    expect(await tagStat(first)).toBeUndefined()
    expect(await tagStat(second)).toBeUndefined()
    expect(await tagPair(first, second)).toBeUndefined()

    const listed = (await call('Query', 'listTags', {})) as unknown as { items: { tag: string }[] }
    expect(listed.items.map((item) => item.tag)).not.toContain(first)
    expect(listed.items.map((item) => item.tag)).not.toContain(second)
  })
})

describe.skipIf(!available)('a write that lands while the purge is being prepared', () => {
  it('refuses rather than leaving behind the tag it never saw', async () => {
    const target = await file({ bucket, title: 'straddled.txt', tags: ['topic:straddled'] })
    const artifactId = String((await facetRow(target.objectId))?.currentArtifactId)

    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let reached = false
    /*
     * The purge's own transaction, held on its way out.
     *
     * Named by the two tables only it writes together. Nothing else in this
     * test writes `Object` and `CleanupJob` in one transaction, so the hook
     * cannot fire on the `describeFile` below or on the tallies either of them
     * sends.
     */
    proxy.onRequest = (event: DdbEvent) => {
      const named = event.transactTables ?? []
      if (
        event.operation === 'TransactWriteItems' &&
        named.includes(tableName('Object', suffix)) &&
        named.includes(tableName('CleanupJob', suffix))
      ) {
        reached = true
        proxy.onRequest = undefined
        return held
      }
      return undefined
    }

    const purging = call('Mutation', 'purgeObject', { objectId: target.objectId })
    for (let attempt = 0; attempt < 200 && !reached; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    // Waited for rather than assumed: releasing before the hook was reached
    // would test nothing and still pass.
    expect(reached).toBe(true)

    /*
     * Somebody else describes the file, which is an ordinary thing for an
     * ordinary member to do.
     *
     * It writes a revision and adds `userId:member-stranger` — a tag the purge
     * read before it existed, so nothing in the transaction being held deletes
     * that row or carries it into the job. `treeVersion` does not move, so the
     * workspace CAS does not see it either.
     */
    await call(
      'Mutation',
      'describeFile',
      {
        objectId: target.objectId,
        artifactId,
        expectedRevisionId: target.revisionId,
        content: 'what somebody else saw in it',
      },
      stranger,
    )

    release()
    expect(await refusal(purging)).toMatch(/changed while the purge was being prepared/)

    // Refused whole. A half-applied purge is the thing this is for: the title
    // and the tag cache gone while a row nothing will delete stays behind.
    const after = await objectRow(target.objectId)
    expect(after?.purgeState).toBeUndefined()
    expect(after?.title).toBe('straddled.txt')
    expect((await tagRows(target.objectId)).map((row) => String(row.tag))).toContain(
      `userId:${stranger}`,
    )
    expect(await openJobs(target.objectId)).toHaveLength(0)

    // And asking again, which is what the refusal says to do, destroys all of
    // it — the stranger's tag included.
    await requestPurge(target.objectId)
    expect(await tagRows(target.objectId)).toHaveLength(0)
    expect((await objectRow(target.objectId))?.purgeState).toBe(PURGE_STATE_REQUESTED)
  })
})

describe.skipIf(!available)('who may destroy content', () => {
  it('refuses an agent, whoever its key belongs to', async () => {
    const target = await file({ bucket: 'purge-agent', title: 'agent.txt', tags: ['topic:agent'] })

    /*
     * The key here belongs to the creator, and the call is still refused.
     *
     * The caller is `identity.sub`, which a person's session carries and an
     * IAM-signed call does not, and there is no `actorId` argument on this
     * mutation to fall back to — the one sent above is ignored by the handler
     * because nothing reads it. That makes who is asking a fact about the
     * request rather than a claim inside it.
     */
    expect(await refusal(asAgent('purgeObject', { objectId: target.objectId }))).toContain(
      'a person',
    )
    expect((await objectRow(target.objectId))?.purgeState).toBeUndefined()
    expect(await openJobs(target.objectId)).toEqual([])
  })

  it('refuses somebody who is neither the creator nor an admin', async () => {
    const target = await file({
      bucket: 'purge-stranger',
      title: 'not-yours.txt',
      tags: ['topic:not-yours'],
    })

    expect(
      await refusal(call('Mutation', 'purgeObject', { objectId: target.objectId }, stranger)),
    ).toContain('administrator')
    expect((await objectRow(target.objectId))?.purgeState).toBeUndefined()
  })

  it('allows an admin who created none of it', async () => {
    const target = await file({
      bucket: 'purge-admin',
      title: 'admin-can.txt',
      tags: ['topic:admin-can'],
    })

    await call('Mutation', 'purgeObject', { objectId: target.objectId }, admin)

    expect((await objectRow(target.objectId))?.purgeState).toBe(PURGE_STATE_REQUESTED)
    // The record says who asked, and it is the admin rather than the creator.
    expect((await auditRows(target.objectId))[0]?.actorId).toBe(admin)
  })

  it('refuses anything that is not a file', async () => {
    const note = (await call('Mutation', 'createObject', {
      kind: 'note',
      title: 'a note',
      content: 'body',
      tags: ['topic:note'],
    })) as unknown as Written

    expect(await refusal(call('Mutation', 'purgeObject', { objectId: note.objectId }))).toContain(
      'only a file',
    )
    expect((await objectRow(note.objectId))?.purgeState).toBeUndefined()
  })
})
