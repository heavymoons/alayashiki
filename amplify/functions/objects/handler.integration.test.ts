import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { workspaceObjectId } from '../../shared/keys'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The write transactions, against a real DynamoDB.
 *
 * What is tested here is what conditions do, which is the part that cannot be
 * checked by reading the code: whether a compare-and-swap actually refuses a
 * stale write, whether a child counter keeps a non-empty directory alive, and
 * whether the rows that must move together move together.
 */
const suffix = `obj${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler

const member = 'member-1'
const identity = { sub: member }

const call = (fieldName: string, args: Record<string, unknown>) =>
  handler({ typeName: 'Mutation', fieldName, arguments: args, identity })

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(env)
  ;({ handler } = (await import('./handler')) as never)

  // The rows every operation resolves before it does anything: an active
  // member, and the workspace whose tree version serialises structural change.
  await db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        memberId: member,
        role: 'admin',
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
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
      },
    }),
  )
  await db.send(
    new PutCommand({
      TableName: tableName('FileFacet', suffix),
      Item: { workspaceId: WORKSPACE_ID, objectId: 'root', normalizedName: 'root', childCount: 0 },
    }),
  )
}, 60_000)

afterAll(async () => {
  if (available) await dropTables(client, suffix)
})

describe.skipIf(!available)('writing an object', () => {
  it('refuses a second write against the revision the first replaced', async () => {
    const created = await call('createObject', { kind: 'note', title: 'first', content: 'one' })
    const stale = String(created.revisionId)

    await call('updateObject', {
      objectId: created.objectId,
      expectedRevisionId: stale,
      content: 'two',
    })

    // The second caller read the same revision and is now behind. A lost update
    // here would be silent, which is why this is a condition and not a check.
    await expect(
      call('updateObject', {
        objectId: created.objectId,
        expectedRevisionId: stale,
        content: 'three',
      }),
    ).rejects.toThrow(/conflict/)
  })

  it('moves every tag row when the object moves', async () => {
    const created = await call('createObject', {
      kind: 'note',
      title: 'tagged',
      content: 'x',
      tags: ['project:alpha'],
    })
    const key = workspaceObjectId(WORKSPACE_ID, String(created.objectId))

    const before = await db.send(
      new QueryCommand({
        TableName: tableName('ObjectTag', suffix),
        KeyConditionExpression: 'workspaceObjectId = :k',
        ExpressionAttributeValues: { ':k': key },
      }),
    )
    const firstSk = before.Items?.find((i) => i.tag === 'project:alpha')?.tagSk

    await call('updateObject', {
      objectId: created.objectId,
      expectedRevisionId: created.revisionId,
      content: 'y',
    })

    const after = await db.send(
      new QueryCommand({
        TableName: tableName('ObjectTag', suffix),
        KeyConditionExpression: 'workspaceObjectId = :k',
        ExpressionAttributeValues: { ':k': key },
      }),
    )
    // `byTag` orders by this key. A surviving row left behind would page the
    // object into the position it held a week ago.
    expect(after.Items?.find((i) => i.tag === 'project:alpha')?.tagSk).not.toBe(firstSk)
  })

  it('takes a deleted object out of the listings but leaves it in the feed', async () => {
    const created = await call('createObject', { kind: 'note', title: 'doomed', content: 'x' })
    await call('deleteObject', {
      objectId: created.objectId,
      expectedRevisionId: created.revisionId,
    })

    const { Item } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: created.objectId },
      }),
    )
    expect(Item?.deletedAt).toBeTruthy()
    // Gone from the kind listing because that index's keys are gone — no filter
    // expression anywhere in the read path.
    expect(Item?.kindUpdatedPk).toBeUndefined()
    // Still in the change feed: a feed that omitted deletions would force every
    // agent to reconcile against a full listing to notice one.
    expect(Item?.wsUpdatedPk).toBeTruthy()
    // The tombstone is a revision, and the object points at it.
    expect(Item?.currentRevisionId).not.toBe(created.revisionId)
  })
})

describe.skipIf(!available)('the tree', () => {
  it('keeps a directory alive while anything is inside it', async () => {
    const dir = await call('createNode', {
      kind: 'directory',
      parentObjectId: 'root',
      title: 'holder',
    })
    const file = await call('createNode', {
      kind: 'file',
      parentObjectId: dir.objectId,
      title: 'inside.txt',
      content: 'x',
    })

    const { Item: counted } = await db.send(
      new GetCommand({
        TableName: tableName('FileFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: dir.objectId },
      }),
    )
    expect(counted?.childCount).toBe(1)

    // `byParentName` is a GSI and cannot be read consistently, so a query
    // returning nothing would not prove the directory is empty. The counter,
    // maintained in these same transactions, does.
    await expect(
      call('deleteNode', { objectId: dir.objectId, expectedRevisionId: dir.revisionId }),
    ).rejects.toThrow(/not empty|changed/)

    await call('deleteNode', { objectId: file.objectId, expectedRevisionId: file.revisionId })

    const { Item: afterRemoval } = await db.send(
      new GetCommand({
        TableName: tableName('FileFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: dir.objectId },
      }),
    )
    expect(afterRemoval?.childCount).toBe(0)
  })

  it('refuses to move a directory inside its own descendant', async () => {
    const outer = await call('createNode', { kind: 'directory', parentObjectId: 'root', title: 'outer' })
    const inner = await call('createNode', {
      kind: 'directory',
      parentObjectId: outer.objectId,
      title: 'inner',
    })

    await expect(
      call('moveNode', {
        objectId: outer.objectId,
        expectedRevisionId: outer.revisionId,
        newParentObjectId: inner.objectId,
      }),
    ).rejects.toThrow(/inside itself/)
  })

  it('advances the tree version on every structural change', async () => {
    const before = await db.send(
      new GetCommand({
        TableName: tableName('Workspace', suffix),
        Key: { workspaceId: WORKSPACE_ID },
      }),
    )
    await call('createNode', { kind: 'directory', parentObjectId: 'root', title: 'counted' })
    const after = await db.send(
      new GetCommand({
        TableName: tableName('Workspace', suffix),
        Key: { workspaceId: WORKSPACE_ID },
      }),
    )
    // Two moves that each read the old tree would both pass an ancestor walk.
    // Committing against the version that walk saw is what closes that window.
    expect(Number(after.Item?.treeVersion)).toBe(Number(before.Item?.treeVersion) + 1)
  })

  it('refuses to touch the root', async () => {
    await expect(
      call('deleteNode', { objectId: 'root', expectedRevisionId: 'root-initial' }),
    ).rejects.toThrow(/root/)
    await expect(
      call('renameNode', { objectId: 'root', expectedRevisionId: 'root-initial', title: 'new' }),
    ).rejects.toThrow(/root/)
  })
})
