import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  BACKFILL_COMPLETE_PHASE,
  PURGE_STATE_REQUESTED,
  SWEEP_GRACE_MS,
  WORKSPACE_ID,
} from '../../shared/constants'
import type { TransferKind } from '../../shared/constants'
import { cleanupOpenPk, parentNamePk, parentNameSk, workspaceObjectId, wsUpdatedPk } from '../../shared/keys'
import { acquireTransferHold, advanceTransferHold, releaseTransferHold } from '../shared/transfer'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbEvent, DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * A purge while an export or import holds the workspace.
 *
 * The hold is what keeps a purge from destroying the bytes the deployment
 * tracks while a copy of them sits in an archive nothing walks. So what is
 * asked here is whether the purge's own transaction refuses on it — on a live
 * file, where the hold shares an action with `treeVersion`, and on a tombstone,
 * where it has an action of its own — whether that refusal leaves every row as
 * it was, and whether it is told apart from the tree moving, which is the other
 * reason the same action can fail and which asking again does fix.
 *
 * The hold is taken, moved and released with the commands the transfer Lambdas
 * will use, sent straight to DynamoDB Local, so that the conditions the purge
 * depends on are the conditions the transfer actually writes.
 */
const suffix = `transfer${Date.now()}`
const bucket = 'alayashiki-transfer-test'
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let objects: Handler
let fake: FakeS3
let proxy: DdbProxy

const owner = 'member-owner'

const call = (typeName: string, fieldName: string, args: Record<string, unknown>) =>
  objects({ typeName, fieldName, arguments: args, identity: { sub: owner } })

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise
    return 'it was allowed'
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** The name `amplify/functions/objects/purge.integration.test.ts` uses for the purge's transaction. */
const isPurgeTransaction = (event: DdbEvent): boolean => {
  const named = event.transactTables ?? []
  return (
    event.operation === 'TransactWriteItems' &&
    named.includes(tableName('Object', suffix)) &&
    named.includes(tableName('CleanupJob', suffix))
  )
}

/**
 * The request, and nothing after it — killed at the lease its own run takes,
 * exactly as `purge.integration.test.ts` does, so that what is asserted is what
 * the transaction wrote rather than how far a worker got.
 */
const requestPurge = async (objectId: string): Promise<Record<string, unknown>> => {
  const before = proxy.onRequest
  proxy.onRequest = (event: DdbEvent) => {
    if (event.operation === 'UpdateItem' && event.table === tableName('CleanupJob', suffix)) {
      throw new Error('the request’s own run could not take the job')
    }
  }
  try {
    return await call('Mutation', 'purgeObject', { objectId })
  } finally {
    proxy.onRequest = before
  }
}

const workspaceRow = async (): Promise<Record<string, unknown> | undefined> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('Workspace', suffix),
      Key: { workspaceId: WORKSPACE_ID },
      ConsistentRead: true,
    }),
  )
  return Item
}

const partition = async (model: string, key: string, value: string) => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: tableName(model, suffix),
      KeyConditionExpression: `${key} = :k`,
      ExpressionAttributeValues: { ':k': value },
      ConsistentRead: true,
    }),
  )
  return (Items ?? []) as Record<string, unknown>[]
}

const get = async (model: string, objectId: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName(model, suffix),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  return Item
}

/**
 * Everything a purge request writes, read whole, so "nothing changed" is one
 * comparison rather than a list of the attributes somebody remembered.
 */
const everything = async (objectId: string, parentObjectId: string) => ({
  object: await get('Object', objectId),
  facet: await get('FileFacet', objectId),
  parent: await get('FileFacet', parentObjectId),
  revisions: await partition('ObjectRevision', 'workspaceObjectId', workspaceObjectId(WORKSPACE_ID, objectId)),
  tags: await partition('ObjectTag', 'workspaceObjectId', workspaceObjectId(WORKSPACE_ID, objectId)),
  jobs: await partition('CleanupJob', 'jobPk', cleanupOpenPk(WORKSPACE_ID)),
  audit: await partition('AuditEvent', 'workspaceId', WORKSPACE_ID),
  workspace: await workspaceRow(),
})

const file = async (title: string): Promise<{ objectId: string; revisionId: string; parentObjectId: string }> => {
  const home = `transfer-${title}`
  const dropped = (await call('Mutation', 'putFile', {
    name: title,
    bucket: home,
    contentBase64: Buffer.from(`bytes of ${title}`).toString('base64'),
    tags: [`topic:${title}`],
    declaredMimeType: 'text/plain',
    retention: 'permanent',
  })) as unknown as { objectId: string; revisionId: string }
  return { ...dropped, parentObjectId: home }
}

const tombstone = async (title: string) => {
  const target = await file(title)
  await call('Mutation', 'deleteNode', {
    objectId: target.objectId,
    expectedRevisionId: target.revisionId,
  })
  return target
}

/**
 * A hold whose writer has already gone: the lease is in the past, so the phase
 * moves below are not held up by it. What these tests are about is the purge's
 * own condition, which asks only whether a hold exists at all.
 */
const hold = (kind: TransferKind, transferId: string) =>
  db.send(
    new UpdateCommand(
      acquireTransferHold({
        kind,
        transferId,
        since: new Date().toISOString(),
        leaseUntil: '2020-01-01T00:00:00.000Z',
        leaseOwner: 'a-writer-that-has-gone',
      }),
    ),
  )

/** Now, for the moves that have to wait out a writer's lease. */
const past = () => new Date().toISOString()

/** Whatever a test left behind, taken off without going through the phases. */
const clearHold = () =>
  db.send(
    new UpdateCommand({
      TableName: tableName('Workspace', suffix),
      Key: { workspaceId: WORKSPACE_ID },
      UpdateExpression: 'REMOVE transferKind, transferId, transferSince, transferPhase',
    }),
  )

const conditionFailed = async (promise: Promise<unknown>): Promise<boolean> => {
  try {
    await promise
    return false
  } catch (error) {
    return error instanceof Error && error.name === 'ConditionalCheckFailedException'
  }
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  fake = await startFakeS3(bucket)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment({ ...env, ARTIFACT_BUCKET: bucket })
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
  // Turned on out loud, as every purge suite but the gates' own does.
  vi.doMock('../../shared/constants', async () => ({
    ...(await vi.importActual<Record<string, unknown>>('../../shared/constants')),
    PURGE_ENABLED: true,
  }))
  ;({ handler: objects } = (await import('./handler')) as never)

  await db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: { workspaceId: WORKSPACE_ID, memberId: owner, role: 'admin', status: 'active', createdAt: 'now', updatedAt: 'now' },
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
  await db.send(
    new PutCommand({
      TableName: tableName('BackfillState', suffix),
      Item: {
        phase: BACKFILL_COMPLETE_PHASE,
        finishedAt: new Date(Date.now() - SWEEP_GRACE_MS - 60_000).toISOString(),
      },
    }),
  )
})

afterEach(async () => {
  if (!available) return
  proxy.onRequest = undefined
  await clearHold()
})

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
  await fake.close()
  await proxy.close()
})

describe.skipIf(!available)('a purge while a transfer holds the workspace', () => {
  it('refuses a live file by the hold, and changes nothing', async () => {
    const target = await file('held-live.txt')
    await hold('export', 'export-live')
    const before = await everything(target.objectId, target.parentObjectId)

    const said = await refusal(call('Mutation', 'purgeObject', { objectId: target.objectId }))

    expect(said).toMatch(/^purge is held by a workspace transfer: export export-live \(phase exporting\)/)
    expect(said).toContain('delete')
    expect(said).not.toMatch(/changed while the purge was being prepared/)
    expect(await everything(target.objectId, target.parentObjectId)).toEqual(before)
  })

  it('refuses a tombstone by the hold, and changes nothing', async () => {
    const target = await tombstone('held-tombstone.txt')
    await hold('import', 'import-tombstone')
    const before = await everything(target.objectId, target.parentObjectId)

    const said = await refusal(call('Mutation', 'purgeObject', { objectId: target.objectId }))

    expect(said).toMatch(/^purge is held by a workspace transfer: import import-tombstone \(phase settling\)/)
    expect(said).toContain('run to completion')
    expect(await everything(target.objectId, target.parentObjectId)).toEqual(before)
  })

  it('logs the refusal with its own reason', async () => {
    const target = await file('held-logged.txt')
    await hold('export', 'export-logged')
    const logged: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logged.push(String(line))
    })
    try {
      await refusal(call('Mutation', 'purgeObject', { objectId: target.objectId }))
    } finally {
      spy.mockRestore()
    }
    const refused = logged
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>
        } catch {
          return undefined
        }
      })
      .find((entry) => entry?.event === 'purge.refused')
    expect(refused).toMatchObject({
      reason: 'transfer-held',
      objectId: target.objectId,
      transferId: 'export-logged',
      transferKind: 'export',
      transferPhase: 'exporting',
    })
  })

  it('says the hold rather than the tree when both refuse at once', async () => {
    const target = await file('held-and-moved.txt')
    /*
     * The hold and a structural write both land between the purge's read of
     * `treeVersion` and its transaction. The one condition fails for two
     * reasons; the one that lasts is the one to say.
     */
    let reached = false
    proxy.onRequest = async (event: DdbEvent) => {
      if (!isPurgeTransaction(event)) return
      proxy.onRequest = undefined
      reached = true
      await db.send(
        new UpdateCommand({
          TableName: tableName('Workspace', suffix),
          Key: { workspaceId: WORKSPACE_ID },
          UpdateExpression: 'ADD treeVersion :one',
          ExpressionAttributeValues: { ':one': 1 },
        }),
      )
      await hold('export', 'export-raced')
    }
    const objectBefore = await get('Object', target.objectId)

    const said = await refusal(call('Mutation', 'purgeObject', { objectId: target.objectId }))

    expect(reached).toBe(true)
    expect(said).toMatch(/^purge is held by a workspace transfer: export export-raced/)
    expect(await get('Object', target.objectId)).toEqual(objectBefore)
  })
})

describe.skipIf(!available)('a purge with no hold, when the tree moved', () => {
  it('is the tree conflict it always was, not a hold', async () => {
    const target = await file('moved-unheld.txt')
    let reached = false
    proxy.onRequest = async (event: DdbEvent) => {
      if (!isPurgeTransaction(event)) return
      proxy.onRequest = undefined
      reached = true
      await db.send(
        new UpdateCommand({
          TableName: tableName('Workspace', suffix),
          Key: { workspaceId: WORKSPACE_ID },
          UpdateExpression: 'ADD treeVersion :one',
          ExpressionAttributeValues: { ':one': 1 },
        }),
      )
    }
    const objectBefore = await get('Object', target.objectId)

    const said = await refusal(call('Mutation', 'purgeObject', { objectId: target.objectId }))

    expect(reached).toBe(true)
    expect(said).toBe('this file changed while the purge was being prepared; read it again and retry')
    expect(await get('Object', target.objectId)).toEqual(objectBefore)
  })
})

describe.skipIf(!available)('the hold itself', () => {
  it('is taken once, moved only from the phase it is in, and released only from the last', async () => {
    await hold('export', 'export-a')
    expect(await workspaceRow()).toMatchObject({
      transferKind: 'export',
      transferId: 'export-a',
      transferPhase: 'exporting',
    })
    // Nobody else takes it while it is held — not an import, not the same export.
    expect(await conditionFailed(hold('import', 'import-b'))).toBe(true)
    expect(await conditionFailed(hold('export', 'export-a'))).toBe(true)

    // Not released from a phase that still guards a partial archive.
    expect(
      await conditionFailed(db.send(new UpdateCommand(releaseTransferHold({ kind: 'export', transferId: 'export-a' })))),
    ).toBe(true)
    // Not moved by a different transfer, nor from a phase it is not in.
    expect(
      await conditionFailed(
        db.send(new UpdateCommand(advanceTransferHold({ transferId: 'export-b', step: 'exporting->exported' }))),
      ),
    ).toBe(true)
    expect(
      await conditionFailed(
        db.send(new UpdateCommand(advanceTransferHold({ transferId: 'export-a', step: 'exported->deleting', now: past() }))),
      ),
    ).toBe(true)
    expect((await workspaceRow())?.transferPhase).toBe('exporting')

    await db.send(new UpdateCommand(advanceTransferHold({ transferId: 'export-a', step: 'exporting->exported' })))
    expect((await workspaceRow())?.transferPhase).toBe('exported')
    // The same move again is a restart that already happened, and it fails.
    expect(
      await conditionFailed(
        db.send(new UpdateCommand(advanceTransferHold({ transferId: 'export-a', step: 'exporting->exported' }))),
      ),
    ).toBe(true)
    await db.send(new UpdateCommand(advanceTransferHold({ transferId: 'export-a', step: 'exported->deleting', now: past() })))

    // An import's release does not match an export's phase, nor another id.
    expect(
      await conditionFailed(db.send(new UpdateCommand(releaseTransferHold({ kind: 'import', transferId: 'export-a' })))),
    ).toBe(true)
    expect(
      await conditionFailed(db.send(new UpdateCommand(releaseTransferHold({ kind: 'export', transferId: 'export-b' })))),
    ).toBe(true)

    await db.send(new UpdateCommand(releaseTransferHold({ kind: 'export', transferId: 'export-a' })))
    const released = await workspaceRow()
    expect(released?.transferKind).toBeUndefined()
    expect(released?.transferId).toBeUndefined()
    expect(released?.transferSince).toBeUndefined()
    expect(released?.transferPhase).toBeUndefined()
    // And the rest of the row is untouched by any of it.
    expect(released?.adminCount).toBe(1)
  })

  it('runs an import through its phases the same way', async () => {
    await hold('import', 'import-a')
    expect(
      await conditionFailed(db.send(new UpdateCommand(releaseTransferHold({ kind: 'import', transferId: 'import-a' })))),
    ).toBe(true)
    // An export's move is not an import's.
    expect(
      await conditionFailed(
        db.send(new UpdateCommand(advanceTransferHold({ transferId: 'import-a', step: 'exporting->deleting', now: past() }))),
      ),
    ).toBe(true)
    // An import's hold goes up in `settling`, and `cleanup` is two moves away:
    // the phase is what says whether the deployment has been asked yet whether
    // it is empty, so nothing may skip past it.
    expect(
      await conditionFailed(
        db.send(new UpdateCommand(advanceTransferHold({ transferId: 'import-a', step: 'importing->cleanup' }))),
      ),
    ).toBe(true)
    expect((await workspaceRow())?.transferPhase).toBe('settling')

    await db.send(new UpdateCommand(advanceTransferHold({ transferId: 'import-a', step: 'settling->importing' })))
    expect((await workspaceRow())?.transferPhase).toBe('importing')
    await db.send(new UpdateCommand(advanceTransferHold({ transferId: 'import-a', step: 'importing->cleanup' })))
    await db.send(new UpdateCommand(releaseTransferHold({ kind: 'import', transferId: 'import-a' })))
    expect((await workspaceRow())?.transferId).toBeUndefined()
  })

  it('lets both kinds of purge through once released', async () => {
    const live = await file('released-live.txt')
    const gone = await tombstone('released-tombstone.txt')

    await hold('export', 'export-released')
    expect(await refusal(call('Mutation', 'purgeObject', { objectId: live.objectId }))).toMatch(/held by a workspace transfer/)
    expect(await refusal(call('Mutation', 'purgeObject', { objectId: gone.objectId }))).toMatch(/held by a workspace transfer/)

    await db.send(new UpdateCommand(advanceTransferHold({ transferId: 'export-released', step: 'exporting->deleting', now: past() })))
    await db.send(new UpdateCommand(releaseTransferHold({ kind: 'export', transferId: 'export-released' })))

    const treeBefore = Number((await workspaceRow())?.treeVersion)
    const first = await requestPurge(live.objectId)
    expect(first.alreadyRequested).toBe(false)
    expect((await get('Object', live.objectId))?.purgeState).toBe(PURGE_STATE_REQUESTED)
    // The live branch still moves the tree, now from index 0.
    expect(Number((await workspaceRow())?.treeVersion)).toBe(treeBefore + 1)

    const second = await requestPurge(gone.objectId)
    expect(second.alreadyRequested).toBe(false)
    expect((await get('Object', gone.objectId))?.purgeState).toBe(PURGE_STATE_REQUESTED)
    // And the tombstone branch still does not.
    expect(Number((await workspaceRow())?.treeVersion)).toBe(treeBefore + 1)
  })
})
