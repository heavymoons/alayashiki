import { DynamoDBDocumentClient, DeleteCommand, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  BACKFILL_COMPLETE_PHASE,
  PURGE_ENABLED,
  SWEEP_GRACE_MS,
  WORKSPACE_ID,
} from '../../shared/constants'
import { cleanupOpenPk, parentNamePk, parentNameSk, wsUpdatedPk } from '../../shared/keys'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The two things that have to be true before a purge may begin, and which of
 * them said no.
 *
 * They refuse for different reasons and a reader has to be able to tell them
 * apart. **The switch** is about this deployment's code: without a worker, the
 * request commits and there is no second half — the title and the tags are
 * gone, the job never closes, and the bytes stay in the bucket for ever. The
 * worker exists now, so the shipped value lets the request through; the
 * refusal is still here, tested against a handler with the switch put back, for
 * the deployment that has reason to turn it off. **The backfill gate** is about
 * this deployment's data: a file stored before `ObjectBlob` existed names no
 * bytes, so a worker walking the relation reads zero and completes with
 * everything still in S3.
 *
 * Both are exercised here against the real handler, and this is the only file
 * that asserts anything about `PURGE_ENABLED` as it ships. Every other purge
 * suite turns it on for itself and says so, so that a gate being closed can
 * never quietly turn the rest of them into tests of the gate.
 */
const suffix = `gates${Date.now()}`
const bucket = 'alayashiki-gates-test'
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
/** The handler as it ships: the switch off. */
let shipped: Handler
let fake: FakeS3

const member = 'member-1'
const identity = { sub: member }

const callWith = (handler: Handler, fieldName: string, args: Record<string, unknown>) =>
  handler({ typeName: 'Mutation', fieldName, arguments: args, identity })

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise
    return 'it was allowed'
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

type Written = { objectId: string; revisionId: string }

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

/*
 * Both scoped to the object under test, and that is not tidiness.
 *
 * A gate removed lets an *earlier* test's request through, and a whole-table
 * count would then fail every test after it — so removing one guard would look
 * like four broken claims instead of the one it broke. What each test asserts
 * has to be about its own object.
 */
const openJobs = async (objectId: string): Promise<Record<string, unknown>[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: tableName('CleanupJob', suffix),
      KeyConditionExpression: 'jobPk = :pk',
      ExpressionAttributeValues: { ':pk': cleanupOpenPk(WORKSPACE_ID) },
      ConsistentRead: true,
    }),
  )
  return ((Items ?? []) as Record<string, unknown>[]).filter((job) => job.objectId === objectId)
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

/** What the backfill writes when it is done, or nothing at all. */
const backfillFinished = async (finishedAt?: string): Promise<void> => {
  if (!finishedAt) {
    await db.send(
      new DeleteCommand({
        TableName: tableName('BackfillState', suffix),
        Key: { phase: BACKFILL_COMPLETE_PHASE },
      }),
    )
    return
  }
  await db.send(
    new PutCommand({
      TableName: tableName('BackfillState', suffix),
      Item: { phase: BACKFILL_COMPLETE_PHASE, finishedAt },
    }),
  )
}

const file = async (handler: Handler, title: string): Promise<Written> =>
  (await callWith(handler, 'putFile', {
    name: title,
    bucket: `gates-${title}`,
    contentBase64: Buffer.from(`bytes of ${title}`).toString('base64'),
    tags: ['topic:gated'],
    declaredMimeType: 'text/plain',
    retention: 'permanent',
  })) as unknown as Written

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  fake = await startFakeS3(bucket)
  useLocalEnvironment({ ...env, ARTIFACT_BUCKET: bucket })
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
  ;({ handler: shipped } = (await import('./handler')) as never)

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
}, 60_000)

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
  await fake.close()
})

describe.skipIf(!available)('the switch the rollout flips', () => {
  it('is on in what ships, because the worker is here', () => {
    // Stated as its own claim, because it changed: the request had no second
    // half until the worker landed, and the shipped value refused. It runs all
    // four phases now, so a request that commits has something that finishes
    // it.
    expect(PURGE_ENABLED).toBe(true)
  })

  it('lets the request through, with only the backfill left to answer', async () => {
    const target = await file(shipped, 'switched-on.txt')
    // Everything the *other* gate wants is in place, so what answers here can
    // only be the switch — and it does not.
    await backfillFinished(new Date(Date.now() - SWEEP_GRACE_MS - 60_000).toISOString())

    await callWith(shipped, 'purgeObject', { objectId: target.objectId })

    const row = await objectRow(target.objectId)
    expect(row?.purgeState).toBe('requested')
    expect(await openJobs(target.objectId)).toHaveLength(1)
    expect(await auditRows(target.objectId)).toHaveLength(1)
  })
})

describe.skipIf(!available)('the switch, turned back off', () => {
  /**
   * The same handler with the switch as it was, and nothing else changed.
   *
   * Not a museum piece. A deployment that has not run step 3 of the rollout, or
   * that has found something wrong with the worker, refuses purges by moving
   * this one constant rather than by taking the code out — and what it gets
   * when it does has to be a refusal that says so, before anything is written.
   */
  let disabled: Handler

  beforeAll(async () => {
    if (!available) return
    vi.resetModules()
    vi.doMock('../../shared/constants', async () => ({
      ...(await vi.importActual<Record<string, unknown>>('../../shared/constants')),
      PURGE_ENABLED: false,
    }))
    ;({ handler: disabled } = (await import('./handler')) as never)
  })

  it('refuses the request outright, and says it is the worker that is missing', async () => {
    const target = await file(disabled, 'switched-off.txt')
    await backfillFinished(new Date(Date.now() - SWEEP_GRACE_MS - 60_000).toISOString())

    const said = await refusal(callWith(disabled, 'purgeObject', { objectId: target.objectId }))

    expect(said).toContain('not enabled')
    expect(said).toContain('worker')
    // Not the other refusal: the backfill has settled for this deployment.
    expect(said).not.toContain('backfill')
    /*
     * And nothing was written, which is the point of refusing first.
     *
     * A request that got as far as its transaction would be a purge with no
     * second half: the content unreachable, the job open for ever, the bytes
     * in the bucket, and that object's tags withheld from the vocabulary until
     * somebody noticed.
     */
    const row = await objectRow(target.objectId)
    expect(row?.purgeState).toBeUndefined()
    expect(row?.title).toBe('switched-off.txt')
    expect(await openJobs(target.objectId)).toEqual([])
    expect(await auditRows(target.objectId)).toEqual([])
  })
})

describe.skipIf(!available)('the backfill gate, with the switch on', () => {
  /** The same handler with the switch flipped, and nothing else changed. */
  let enabled: Handler

  beforeAll(async () => {
    if (!available) return
    vi.resetModules()
    vi.doMock('../../shared/constants', async () => ({
      ...(await vi.importActual<Record<string, unknown>>('../../shared/constants')),
      PURGE_ENABLED: true,
    }))
    ;({ handler: enabled } = (await import('./handler')) as never)
  })

  it('refuses while the backfill has never finished, and says which gate that is', async () => {
    const target = await file(enabled, 'no-backfill.txt')
    await backfillFinished(undefined)

    const said = await refusal(callWith(enabled, 'purgeObject', { objectId: target.objectId }))

    expect(said).toContain('backfill')
    // Not the other refusal: the switch is on for this handler.
    expect(said).not.toContain('not enabled')
    expect((await objectRow(target.objectId))?.purgeState).toBeUndefined()
    expect(await openJobs(target.objectId)).toEqual([])
  })

  it('refuses while it has finished but not settled', async () => {
    /*
     * The half of the decision a flag alone cannot make.
     *
     * The backfill raises the flag the moment the base table agrees, while the
     * rows it wrote seconds earlier may not be in the index a reader asks — and
     * those rows name exactly the keys nothing else does. So the flag has to
     * have stood for the grace period, which is the same one the daily sweep
     * waits out before it deletes on an absence.
     */
    const target = await file(enabled, 'unsettled-backfill.txt')
    await backfillFinished(new Date(Date.now() - 60_000).toISOString())

    const said = await refusal(callWith(enabled, 'purgeObject', { objectId: target.objectId }))

    expect(said).toContain('backfill')
    expect((await objectRow(target.objectId))?.purgeState).toBeUndefined()
    expect(await openJobs(target.objectId)).toEqual([])
  })

  it('lets the request through once it has settled', async () => {
    const target = await file(enabled, 'settled-backfill.txt')
    await backfillFinished(new Date(Date.now() - SWEEP_GRACE_MS - 60_000).toISOString())

    await callWith(enabled, 'purgeObject', { objectId: target.objectId })

    expect((await objectRow(target.objectId))?.purgeState).toBe('requested')
    expect(await openJobs(target.objectId)).toHaveLength(1)
  })
})
