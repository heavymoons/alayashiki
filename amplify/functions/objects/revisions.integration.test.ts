import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { INLINE_CONTENT_LIMIT_BYTES, WORKSPACE_ID } from '../../shared/constants'
import { workspaceObjectId } from '../../shared/keys'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Reading a revision back.
 *
 * The history has always been written down and, until this, only ever counted:
 * `listRevisions` said that twenty versions existed and nothing said what any
 * of them held. What is asked here is the part that cannot be read off the
 * code — that the body comes back from wherever that revision put it, that a
 * tombstone's history is reachable while the tombstone itself still is not, and
 * that a revision id is answered inside one object's history and not across
 * the workspace.
 */
const suffix = `revread${Date.now()}`
const bucket = 'alayashiki-revisions-test'
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler
let fake: FakeS3

const member = 'member-1'
const banned = 'member-banned'
const stranger = 'member-stranger'

/** Bigger than the inline limit, so the body has to go to the bucket. */
const large = 'あ'.repeat(INLINE_CONTENT_LIMIT_BYTES)

const write = (fieldName: string, args: Record<string, unknown>, as = member) =>
  handler({ typeName: 'Mutation', fieldName, arguments: args, identity: { sub: as } })

type Read = {
  objectId: string
  title: string
  content: string
  revisionId?: string
  currentRevisionId: string
  redactedAt?: string
  deletedAt?: string
}

const read = (args: Record<string, unknown>, as = member) =>
  handler({
    typeName: 'Query',
    fieldName: 'readObject',
    arguments: args,
    identity: { sub: as },
  }) as unknown as Promise<Read>

const revisionRow = async (objectId: string, revisionId: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('ObjectRevision', suffix),
      Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId), revisionId },
      ConsistentRead: true,
    }),
  )
  return Item
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  fake = await startFakeS3(bucket)
  useLocalEnvironment({ ...env, ARTIFACT_BUCKET: bucket })
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
  ;({ handler } = (await import('./handler')) as never)

  for (const [memberId, status] of [
    [member, 'active'],
    [banned, 'banned'],
  ] as const) {
    await db.send(
      new PutCommand({
        TableName: tableName('Member', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          memberId,
          role: 'admin',
          status,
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
})

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
  await fake.close()
})

describe.skipIf(!available)('reading an older revision', () => {
  it('answers with what that revision said, not with what the object says now', async () => {
    const created = await write('createObject', { kind: 'note', title: 'kept', content: 'first' })
    const updated = await write('updateObject', {
      objectId: created.objectId,
      expectedRevisionId: created.revisionId,
      content: 'second',
    })

    const older = await read({ objectId: created.objectId, revisionId: created.revisionId })
    expect(older.content).toBe('first')
    // Which revision the body came from, and which one an update would have to
    // pass back: a reader holding an older body must not take it for the head.
    expect(older.revisionId).toBe(created.revisionId)
    expect(older.currentRevisionId).toBe(updated.revisionId)
    expect(older.redactedAt).toBeUndefined()

    // And the default is untouched: no revision named is still the current body.
    const current = await read({ objectId: created.objectId })
    expect(current.content).toBe('second')
    expect(current.revisionId).toBe(updated.revisionId)
  })

  it('reads a body that was too large to ride in the item', async () => {
    const created = await write('createObject', { kind: 'note', title: 'long', content: large })
    await write('updateObject', {
      objectId: created.objectId,
      expectedRevisionId: created.revisionId,
      content: 'short now',
    })

    // Stated rather than assumed: this case only exercises the bucket if the
    // revision really spilled, and the limit it crosses is a constant.
    const row = await revisionRow(String(created.objectId), String(created.revisionId))
    expect(row?.contentS3Key).toBeTruthy()
    expect(row?.content).toBeUndefined()

    const older = await read({ objectId: created.objectId, revisionId: created.revisionId })
    expect(older.content).toBe(large)
  })

  it('reads the history of a deleted object, which is what deletion promises', async () => {
    const created = await write('createObject', { kind: 'note', title: 'gone', content: 'the text' })
    await write('deleteObject', {
      objectId: created.objectId,
      expectedRevisionId: created.revisionId,
    })

    // The tombstone itself is still not an object anybody can read, which is
    // what keeps it out of every ordinary path.
    await expect(read({ objectId: created.objectId })).rejects.toThrow(/object not found/)

    const older = await read({ objectId: created.objectId, revisionId: created.revisionId })
    expect(older.content).toBe('the text')
    // Said out loud, so a recovered body cannot be mistaken for a live object.
    expect(older.deletedAt).toBeTruthy()
  })

  it('refuses a revision of some other object, and one that never existed', async () => {
    const mine = await write('createObject', { kind: 'note', title: 'mine', content: 'mine' })
    const theirs = await write('createObject', { kind: 'note', title: 'theirs', content: 'theirs' })

    // The revision is fetched inside this object's partition, so another
    // object's id is a miss rather than a body belonging to someone else's note.
    await expect(
      read({ objectId: mine.objectId, revisionId: theirs.revisionId }),
    ).rejects.toThrow(/no such revision/)
    await expect(
      read({ objectId: mine.objectId, revisionId: 'never-written' }),
    ).rejects.toThrow(/no such revision/)
  })

  it('refuses a banned member and an account with no membership at all', async () => {
    const created = await write('createObject', { kind: 'note', title: 'guarded', content: 'x' })

    // The same door as every other read. A revision is history, and history is
    // what stands in place of access control — for members of this workspace.
    await expect(
      read({ objectId: created.objectId, revisionId: created.revisionId }, banned),
    ).rejects.toThrow(/not an active member/)
    await expect(
      read({ objectId: created.objectId, revisionId: created.revisionId }, stranger),
    ).rejects.toThrow(/not an active member/)
  })
})
