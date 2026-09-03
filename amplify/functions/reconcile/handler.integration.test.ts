import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { blobStatePk, workspaceObjectId } from '../../shared/keys'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Settling reservations nothing went live with.
 *
 * The sweeper's whole value is in what it declines to touch, so that is what
 * these check: a live row is not in its work list at all, a reservation still
 * inside its window is left alone, and a key that merely starts with another
 * key's name is a different key.
 */
const suffix = `rec${Date.now()}`
const bucket = 'alayashiki-reconcile-test'
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = () => Promise<Record<string, number>>
let handler: Handler
let fake: FakeS3
let s3: S3Client

const longAgo = '2020-01-01T00:00:00.000Z'
const wellAhead = '2999-01-01T00:00:00.000Z'

const reserve = async (args: {
  objectId: string
  s3Key: string
  state: 'reserved' | 'reaping' | 'live'
  reservedUntil?: string
}) =>
  db.send(
    new PutCommand({
      TableName: tableName('ObjectBlob', suffix),
      Item: {
        workspaceObjectId: workspaceObjectId(WORKSPACE_ID, args.objectId),
        s3Key: args.s3Key,
        workspaceId: WORKSPACE_ID,
        objectId: args.objectId,
        state: args.state,
        createdAt: longAgo,
        // A live row carries neither, which is what keeps it out of the index
        // the sweeper drives on.
        ...(args.state === 'live'
          ? {}
          : {
              reservedUntil: args.reservedUntil ?? longAgo,
              blobStatePk: blobStatePk(WORKSPACE_ID, args.state),
            }),
      },
    }),
  )

const rowExists = async (objectId: string, s3Key: string): Promise<boolean> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('ObjectBlob', suffix),
      Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId), s3Key },
      ConsistentRead: true,
    }),
  )
  return Boolean(Item)
}

const write = (key: string) =>
  s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: Buffer.from(key) }))

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  fake = await startFakeS3(bucket)
  useLocalEnvironment({ ...env, ARTIFACT_BUCKET: bucket })
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
  ;({ handler } = (await import('./handler')) as never)
  s3 = new S3Client({})
}, 60_000)

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
  await fake.close()
})

describe.skipIf(!available)('settling lapsed reservations', () => {
  it('takes every version and delete marker of a key nothing went live with', async () => {
    const key = 'content/obj-lapsed/rev-1'
    await write(key)
    await write(key)
    // A delete marker hides the versions under it; leaving one behind leaves
    // them, which is why they are collected together.
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
    await reserve({ objectId: 'obj-lapsed', s3Key: key, state: 'reserved' })

    await handler()

    expect(fake.versions(key)).toEqual([])
    // The row goes last, and only after its bytes: deleted first, those bytes
    // would have nothing left to find them by.
    expect(await rowExists('obj-lapsed', key)).toBe(false)
  })

  it('finishes what a run that died halfway had already claimed', async () => {
    const key = 'content/obj-reaping/rev-1'
    await write(key)
    await reserve({ objectId: 'obj-reaping', s3Key: key, state: 'reaping' })

    await handler()

    expect(fake.versions(key)).toEqual([])
    expect(await rowExists('obj-reaping', key)).toBe(false)
  })

  it('leaves a reservation whose window is still open', async () => {
    const key = 'content/obj-open/rev-1'
    await write(key)
    await reserve({ objectId: 'obj-open', s3Key: key, state: 'reserved', reservedUntil: wellAhead })

    await handler()

    // An upload in flight looks exactly like an abandoned one; the deadline is
    // the only thing that tells them apart.
    expect(fake.versions(key)).toHaveLength(1)
    expect(await rowExists('obj-open', key)).toBe(true)
  })

  it('never reads a live row, let alone deletes what it names', async () => {
    const key = 'content/obj-live/rev-1'
    await write(key)
    await reserve({ objectId: 'obj-live', s3Key: key, state: 'live' })

    await handler()

    expect(fake.versions(key)).toHaveLength(1)
    expect(await rowExists('obj-live', key)).toBe(true)
  })

  it('does not mistake a longer key for the one it is settling', async () => {
    // `ListObjectVersions` takes a prefix, and a prefix is not a key.
    await write('committed/ab')
    await write('committed/abc')
    await reserve({ objectId: 'obj-prefix', s3Key: 'committed/ab', state: 'reserved' })
    await reserve({ objectId: 'obj-prefix', s3Key: 'committed/abc', state: 'live' })

    await handler()

    expect(fake.versions('committed/ab')).toEqual([])
    expect(fake.versions('committed/abc')).toHaveLength(1)
  })
})
