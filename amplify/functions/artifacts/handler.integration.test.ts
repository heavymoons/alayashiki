import { createHash } from 'node:crypto'

import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { blobStatePk, workspaceObjectId } from '../../shared/keys'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Uploading, against a real DynamoDB and a bucket that behaves like one.
 *
 * What is checked here is the ordering rule and nothing else: that no key is
 * written to before a strongly consistent row names it, that the row moves only
 * when the transaction naming the bytes commits, and that a collector and a
 * writer cannot both believe they won. None of that can be read off the code —
 * it is entirely a question of what the conditions do.
 */
const suffix = `art${Date.now()}`
const bucket = 'alayashiki-artifacts-test'
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler
let fake: FakeS3
let s3: S3Client

const member = 'member-1'
const identity = { sub: member }

const call = (fieldName: string, args: Record<string, unknown>) =>
  handler({ typeName: 'Mutation', fieldName, arguments: args, identity })

const blobRow = async (objectId: string, s3Key: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('ObjectBlob', suffix),
      Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId), s3Key },
      ConsistentRead: true,
    }),
  )
  return Item
}

/** A file with a revision to compare against, made directly: this handler writes revisions but never files. */
const makeFile = async (objectId: string): Promise<string> => {
  const revisionId = `${objectId}-initial`
  await db.send(
    new PutCommand({
      TableName: tableName('Object', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        objectId,
        kind: 'file',
        title: `${objectId}.bin`,
        currentRevisionId: revisionId,
        createdAt: 'now',
        updatedAt: 'now',
      },
    }),
  )
  await db.send(
    new PutCommand({
      TableName: tableName('FileFacet', suffix),
      Item: { workspaceId: WORKSPACE_ID, objectId, parentObjectId: 'root', normalizedName: objectId },
    }),
  )
  return revisionId
}

/** Reserves an upload and puts the bytes where the presigned PUT would have. */
const initiate = async (objectId: string, body: Buffer) => {
  const checksumSha256 = createHash('sha256').update(body).digest('base64')
  const initiated = await call('initiateUpload', {
    objectId,
    size: body.length,
    checksumSha256,
  })
  const artifactId = String(initiated.artifactId)
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: `pending/${artifactId}`,
      Body: body,
      ChecksumSHA256: checksumSha256,
    }),
  )
  return artifactId
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  fake = await startFakeS3(bucket)
  useLocalEnvironment({ ...env, ARTIFACT_BUCKET: bucket })
  // Read by the SDK itself, and read at construction — so it has to be here,
  // before the handler builds the client it will use for the whole run.
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
  ;({ handler } = (await import('./handler')) as never)
  s3 = new S3Client({})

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
}, 60_000)

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
  await fake.close()
})

describe.skipIf(!available)('reserving an upload', () => {
  it('reserves the key it hands out and the key it will copy to', async () => {
    const objectId = 'file-reserve'
    await makeFile(objectId)

    const initiated = await call('initiateUpload', {
      objectId,
      size: 3,
      checksumSha256: createHash('sha256').update('abc').digest('base64'),
    })
    const artifactId = String(initiated.artifactId)

    // Two rows, because they are two stretches of bytes. Reserving `pending/`
    // alone would leave the copy `completeUpload` makes named by nothing every
    // time the transaction after it failed.
    expect(await blobRow(objectId, `pending/${artifactId}`)).toMatchObject({ state: 'reserved' })
    expect(await blobRow(objectId, `committed/${artifactId}`)).toMatchObject({ state: 'reserved' })
  })

  it('refuses to reserve anything for a file that is gone', async () => {
    const objectId = 'file-deleted'
    await makeFile(objectId)
    await db.send(
      new UpdateCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        UpdateExpression: 'SET deletedAt = :now',
        ExpressionAttributeValues: { ':now': new Date().toISOString() },
      }),
    )

    await expect(call('initiateUpload', { objectId, size: 3, checksumSha256: 'x' })).rejects.toThrow(
      /no such file/,
    )
  })
})

describe.skipIf(!available)('committing an upload', () => {
  it('makes the destination live and leaves the source reserved', async () => {
    const objectId = 'file-commit'
    const revisionId = await makeFile(objectId)
    const artifactId = await initiate(objectId, Buffer.from('hello'))

    await call('completeUpload', { artifactId, objectId, expectedRevisionId: revisionId })

    const committed = await blobRow(objectId, `committed/${artifactId}`)
    expect(committed).toMatchObject({ state: 'live' })
    // Out of the collector's work list, which is the sparse index's whole job.
    expect(committed?.blobStatePk).toBeUndefined()
    expect(committed?.reservedUntil).toBeUndefined()

    // The PUT URL handed out at initiate is still good and can put these bytes
    // back after this commit, so the row that names them has to outlive the
    // upload. Collection takes it once the window closes.
    const pending = await blobRow(objectId, `pending/${artifactId}`)
    expect(pending).toMatchObject({ state: 'reserved', blobStatePk: blobStatePk(WORKSPACE_ID, 'reserved') })
  })

  it('leaves both rows reserved when the transaction that would name the bytes fails', async () => {
    const objectId = 'file-conflict'
    await makeFile(objectId)
    const artifactId = await initiate(objectId, Buffer.from('hello'))

    await expect(
      call('completeUpload', { artifactId, objectId, expectedRevisionId: 'somebody-elses' }),
    ).rejects.toThrow()

    // The copy already happened — this is exactly the case the reservation
    // exists for. The bytes are in `committed/`, where the lifecycle rule cannot
    // reach, and the row is what will eventually take them away.
    expect(fake.versions(`committed/${artifactId}`)).toHaveLength(1)
    expect(await blobRow(objectId, `committed/${artifactId}`)).toMatchObject({ state: 'reserved' })
    expect(await blobRow(objectId, `pending/${artifactId}`)).toMatchObject({ state: 'reserved' })
  })

  it('refuses to commit a reservation collection has already claimed', async () => {
    const objectId = 'file-claimed'
    const revisionId = await makeFile(objectId)
    const artifactId = await initiate(objectId, Buffer.from('hello'))

    // What the sweeper does to a lapsed row before it touches the bucket.
    await db.send(
      new UpdateCommand({
        TableName: tableName('ObjectBlob', suffix),
        Key: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId),
          s3Key: `committed/${artifactId}`,
        },
        UpdateExpression: 'SET #state = :reaping',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: { ':reaping': 'reaping' },
      }),
    )

    // Exactly one of the two may win. Without the condition the writer would
    // record bytes the collector is in the middle of deleting.
    await expect(
      call('completeUpload', { artifactId, objectId, expectedRevisionId: revisionId }),
    ).rejects.toThrow()
    expect(await blobRow(objectId, `committed/${artifactId}`)).toMatchObject({ state: 'reaping' })
  })

  it('refuses to commit a reservation whose window has closed', async () => {
    const objectId = 'file-lapsed'
    const revisionId = await makeFile(objectId)
    const artifactId = await initiate(objectId, Buffer.from('hello'))

    await db.send(
      new UpdateCommand({
        TableName: tableName('ObjectBlob', suffix),
        Key: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId),
          s3Key: `committed/${artifactId}`,
        },
        UpdateExpression: 'SET reservedUntil = :past',
        ExpressionAttributeValues: { ':past': '2020-01-01T00:00:00.000Z' },
      }),
    )

    // Past the deadline the key belongs to whoever collects it, so a writer
    // arriving late must not be able to say these bytes are live.
    await expect(
      call('completeUpload', { artifactId, objectId, expectedRevisionId: revisionId }),
    ).rejects.toThrow()
  })
})
