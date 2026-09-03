import { createHash } from 'node:crypto'

import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { EPHEMERAL_RETENTION_DAYS, WORKSPACE_ID } from '../../shared/constants'
import {
  blobStatePk,
  parentNamePk,
  parentNameSk,
  pendingPk,
  workspaceObjectId,
} from '../../shared/keys'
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
      Item: {
        workspaceId: WORKSPACE_ID,
        objectId,
        parentObjectId: 'root',
        normalizedName: objectId,
        // A file somebody can already see carries the keys of its parent's
        // listing. Leaving them off made this a file waiting for its first
        // bytes, which is a different thing and now behaves differently.
        parentNamePk: parentNamePk(WORKSPACE_ID, 'root'),
        parentNameSk: parentNameSk(objectId, objectId),
      },
    }),
  )
  return revisionId
}

/** Reserves an upload and puts the bytes where the presigned PUT would have. */
const initiate = async (objectId: string, body: Buffer, retention?: string) => {
  const checksumSha256 = createHash('sha256').update(body).digest('base64')
  const initiated = await call('initiateUpload', {
    objectId,
    size: body.length,
    checksumSha256,
    retention,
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

    // A sentence, not a cancelled transaction. Every other write here converts
    // one, and a screen deciding whether to go back for a fresher revision has
    // nothing to decide on otherwise — it would send the whole file again and
    // fail on the same stale id.
    await expect(
      call('completeUpload', { artifactId, objectId, expectedRevisionId: 'somebody-elses' }),
    ).rejects.toThrow(/conflict/)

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

describe.skipIf(!available)('how long the bytes are kept', () => {
  const revisionOf = async (objectId: string, revisionId: string) => {
    const { Item } = await db.send(
      new GetCommand({
        TableName: tableName('ObjectRevision', suffix),
        Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId), revisionId },
        ConsistentRead: true,
      }),
    )
    return Item
  }

  const artifactOf = async (artifactId: string) => {
    const { Item } = await db.send(
      new GetCommand({
        TableName: tableName('Artifact', suffix),
        Key: { artifactId },
        ConsistentRead: true,
      }),
    )
    return Item
  }

  it('reserves an ephemeral upload under its own prefix, from the moment it is asked for', async () => {
    const objectId = 'file-ephemeral'
    const revisionId = await makeFile(objectId)
    const artifactId = await initiate(objectId, Buffer.from('hello'), 'ephemeral')

    // The prefix is settled at the reservation, because a lifecycle rule can
    // read nothing else — and the destination is reserved before any byte of it
    // exists, exactly as the permanent path does.
    expect(await blobRow(objectId, `ephemeral/${artifactId}`)).toMatchObject({ state: 'reserved' })
    expect(await blobRow(objectId, `committed/${artifactId}`)).toBeUndefined()

    const committed = await call('completeUpload', {
      artifactId,
      objectId,
      expectedRevisionId: revisionId,
    })
    expect(await blobRow(objectId, `ephemeral/${artifactId}`)).toMatchObject({ state: 'live' })

    const revision = await revisionOf(objectId, String(committed.revisionId))
    // On the revision, not looked up: the artifact row expires, and a revision
    // has to keep meaning what it meant.
    expect(revision?.artifactS3Key).toBe(`ephemeral/${artifactId}`)
    const deadline = Date.parse(String(revision?.artifactExpiresAt))
    expect(deadline - Date.now()).toBeGreaterThan((EPHEMERAL_RETENTION_DAYS - 1) * 86_400_000)
    expect(deadline - Date.now()).toBeLessThanOrEqual(EPHEMERAL_RETENTION_DAYS * 86_400_000)

    // The link has to point at the key the revision recorded. Deriving one from
    // the artifact id was fine while there was a single prefix and is now a way
    // to sign a URL for bytes that were never written there.
    const link = await call('getDownloadUrl', { objectId })
    expect(decodeURIComponent(new URL(String(link.url)).pathname)).toContain(
      `ephemeral/${artifactId}`,
    )
    expect(link.expiresAt).toBe(revision?.artifactExpiresAt)

    // And the relation row now carries the deadline too, which is what puts it
    // in front of the sweep that actually deletes the bytes. Without it the
    // bucket's lifecycle rule is the only thing left, and on a versioned bucket
    // that keeps them for a fortnight rather than a week.
    const live = await blobRow(objectId, `ephemeral/${artifactId}`)
    expect(live?.expiresAt).toBe(revision?.artifactExpiresAt)
    expect(live?.blobExpiryPk).toBeTruthy()

    // Epoch seconds in a Number, which is the only thing a TTL understands.
    const artifact = await artifactOf(artifactId)
    expect(artifact?.retention).toBe('ephemeral')
    expect(artifact?.expiresAtEpoch).toBe(Math.floor(deadline / 1000))
  })

  it('leaves a permanent upload with no deadline to carry', async () => {
    const objectId = 'file-permanent'
    const revisionId = await makeFile(objectId)
    const artifactId = await initiate(objectId, Buffer.from('hello'))

    const committed = await call('completeUpload', {
      artifactId,
      objectId,
      expectedRevisionId: revisionId,
    })
    const revision = await revisionOf(objectId, String(committed.revisionId))

    expect(revision?.artifactS3Key).toBe(`committed/${artifactId}`)
    // Absent rather than distant. A sentinel would be a deadline every reader
    // has to know to disbelieve — and the TTL would sweep the row.
    expect(revision?.artifactExpiresAt).toBeUndefined()
    expect((await artifactOf(artifactId))?.expiresAtEpoch).toBeUndefined()

    // No key in the expiry index either, so the sweep is not trusted to skip
    // these — it cannot see them.
    const live = await blobRow(objectId, `committed/${artifactId}`)
    expect(live?.blobExpiryPk).toBeUndefined()
    expect(live?.expiresAt).toBeUndefined()

    const link = await call('getDownloadUrl', { objectId })
    expect(link.expiresInSeconds).toBe(300)
    expect(link.expiresAt).toBeUndefined()
  })

  it('refuses a value it does not recognise rather than picking one', async () => {
    const objectId = 'file-nonsense'
    await makeFile(objectId)
    await expect(
      call('initiateUpload', {
        objectId,
        size: 3,
        checksumSha256: 'x',
        retention: 'for ever',
      }),
    ).rejects.toThrow(/ephemeral, permanent/)
  })

  it('caps the link at what is left, and refuses once nothing is', async () => {
    const objectId = 'file-expiring'
    const revisionId = await makeFile(objectId)
    const artifactId = await initiate(objectId, Buffer.from('hello'), 'ephemeral')
    const committed = await call('completeUpload', {
      artifactId,
      objectId,
      expectedRevisionId: revisionId,
    })

    // Time is moved by rewriting the deadline the revision recorded, which is
    // the value every read path is supposed to consult. Anything else would be
    // testing a different question.
    const moveDeadlineTo = (deadline: string) =>
      db.send(
        new UpdateCommand({
          TableName: tableName('ObjectRevision', suffix),
          Key: {
            workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId),
            revisionId: String(committed.revisionId),
          },
          UpdateExpression: 'SET artifactExpiresAt = :at',
          ExpressionAttributeValues: { ':at': deadline },
        }),
      )

    await moveDeadlineTo(new Date(Date.now() + 2_000).toISOString())
    const nearly = await call('getDownloadUrl', { objectId })
    // A five-minute link issued two seconds before the bytes go would outlive
    // them by nearly five minutes.
    expect(Number(nearly.expiresInSeconds)).toBeLessThanOrEqual(2)
    expect(Number(nearly.expiresInSeconds)).toBeGreaterThan(0)

    await moveDeadlineTo(new Date(Date.now() - 1_000).toISOString())
    await expect(call('getDownloadUrl', { objectId })).rejects.toThrow(/expired/)

    // What the contract actually promises: the bytes stop being reachable, and
    // everything said about the file stays.
    const revision = await revisionOf(objectId, String(committed.revisionId))
    expect(revision?.artifactId).toBe(artifactId)
    expect(revision?.artifactSize).toBe(5)
    const { Item: object } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        ConsistentRead: true,
      }),
    )
    expect(object?.title).toBeTruthy()
    expect(object?.deletedAt).toBeUndefined()
  })

  it('still reads an older revision that never had a deadline', async () => {
    const objectId = 'file-two-versions'
    const first = await makeFile(objectId)

    const oldArtifact = await initiate(objectId, Buffer.from('one'))
    const older = await call('completeUpload', {
      artifactId: oldArtifact,
      objectId,
      expectedRevisionId: first,
    })

    const newArtifact = await initiate(objectId, Buffer.from('two'), 'ephemeral')
    await call('completeUpload', {
      artifactId: newArtifact,
      objectId,
      expectedRevisionId: String(older.revisionId),
    })

    // Replacing a file with an ephemeral upload does not put a deadline on what
    // it replaced. Retention belongs to the bytes, and those are different
    // bytes.
    const link = await call('getDownloadUrl', { objectId, revisionId: older.revisionId })
    expect(link.expiresAt).toBeUndefined()
    expect(link.expiresInSeconds).toBe(300)
  })
})

describe.skipIf(!available)('a file that appears when its bytes do', () => {
  const facetOf = async (objectId: string) => {
    const { Item } = await db.send(
      new GetCommand({
        TableName: tableName('FileFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        ConsistentRead: true,
      }),
    )
    return Item
  }

  /** A file node made the way an upload makes one: real, and not yet shown. */
  const makeUnlisted = async (objectId: string, parentObjectId: string): Promise<string> => {
    const revisionId = `${objectId}-initial`
    // No kind-listing keys and no title key either, and a deadline it is being
    // waited on by — which is what `createNode(unlisted)` writes.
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
          pendingUntil: '2999-01-01T00:00:00.000Z',
          pendingPk: pendingPk(WORKSPACE_ID),
        },
      }),
    )
    await db.send(
      new PutCommand({
        TableName: tableName('FileFacet', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          objectId,
          parentObjectId,
          normalizedName: objectId,
          // No `parentNamePk` / `parentNameSk`: that absence is what unlisted is.
        },
      }),
    )
    return revisionId
  }

  beforeAll(async () => {
    if (!available) return
    await db.send(
      new PutCommand({
        TableName: tableName('Object', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          objectId: 'holder',
          kind: 'directory',
          title: 'holder',
          currentRevisionId: 'holder-initial',
          createdAt: 'now',
          updatedAt: 'now',
        },
      }),
    )
    await db.send(
      new PutCommand({
        TableName: tableName('FileFacet', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          objectId: 'holder',
          normalizedName: 'holder',
          childCount: 0,
        },
      }),
    )
  })

  it('publishes it in the transaction that records the bytes, and counts it then', async () => {
    const objectId = 'file-unlisted'
    const revisionId = await makeUnlisted(objectId, 'holder')
    const artifactId = await initiate(objectId, Buffer.from('hello'))

    // Still nothing to see: the reservation exists and the bytes are in the
    // bucket, and neither of those is a file anybody was shown.
    expect((await facetOf(objectId))?.parentNamePk).toBeUndefined()
    expect((await facetOf('holder'))?.childCount).toBe(0)
    // Not in the feed either, which is the reader an agent watches. Asserted
    // before the commit because afterwards it is there, and the two together
    // are the claim: invisible until it is a file, visible once it is.
    const { Item: waiting } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        ConsistentRead: true,
      }),
    )
    expect(waiting?.wsUpdatedPk).toBeUndefined()
    expect(waiting?.wsUpdatedSk).toBeUndefined()

    await call('completeUpload', { artifactId, objectId, expectedRevisionId: revisionId })

    // The commit is what shows it — in every listing it was kept out of, not
    // only the tree. Nothing between the two depended on whoever was uploading
    // still being there.
    const { Item: object } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        ConsistentRead: true,
      }),
    )
    expect(object?.kindUpdatedPk).toBeTruthy()
    expect(object?.kindTitlePk).toBeTruthy()
    // The change feed among them. A pending file is not announced there, so
    // this commit is where it enters the feed at all, and it enters as a file
    // with bytes rather than as an empty record somebody would have to ask
    // about.
    expect(object?.wsUpdatedPk).toBeTruthy()
    // And it is no longer being waited for, so the sweep will not bury it.
    expect(object?.pendingUntil).toBeUndefined()
    expect(object?.pendingPk).toBeUndefined()

    const facet = await facetOf(objectId)
    expect(facet?.parentNamePk).toBeTruthy()
    expect(String(facet?.parentNameSk)).toContain(objectId)
    expect((await facetOf('holder'))?.childCount).toBe(1)
  })

  it('does not count a file that was already shown a second time', async () => {
    const objectId = 'file-replaced'
    let revisionId = await makeUnlisted(objectId, 'holder')

    const first = await initiate(objectId, Buffer.from('one'))
    const committed = await call('completeUpload', {
      artifactId: first,
      objectId,
      expectedRevisionId: revisionId,
    })
    revisionId = String(committed.revisionId)
    const counted = Number((await facetOf('holder'))?.childCount)

    const second = await initiate(objectId, Buffer.from('two'))
    await call('completeUpload', { artifactId: second, objectId, expectedRevisionId: revisionId })

    // A replacement is not a new child. The counter decides whether a directory
    // may be deleted, and one that climbed with every upload would refuse for
    // ever.
    expect(Number((await facetOf('holder'))?.childCount)).toBe(counted)
  })
})
