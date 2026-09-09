import { createHash } from 'node:crypto'

import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { BACKFILL_COMPLETE_PHASE, SWEEP_GRACE_MS, WORKSPACE_ID } from '../../shared/constants'
import { parentNamePk, parentNameSk, workspaceObjectId, wsUpdatedPk } from '../../shared/keys'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbEvent, DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * What happens when a purge lands in the middle of somebody else's write.
 *
 * The reason a purge cannot be a read check at the door: every one of these
 * mutations reads the object, decides, and *then* writes, and a purge that
 * arrives inside that gap has already been answered "yes, this is fine" by the
 * read. Worse, some of the gap is spent in S3 — `completeUpload` copies bytes
 * to `committed/` before its transaction, and `putFile` writes them before its
 * own — so the question is not only whether a revision is born but whether the
 * bytes left behind are reachable by anything that will later have to delete
 * them.
 *
 * So the purge is committed from inside the interval, through a proxy in front
 * of DynamoDB, and against the real handlers. Asserting afterwards would pass
 * just as happily against a check made before the call: afterwards the rows
 * agree either way.
 */
const suffix = `fence${Date.now()}`
const bucket = 'alayashiki-fence-test'
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let objects: Handler
let artifacts: Handler
let fake: FakeS3
let proxy: DdbProxy
let s3: S3Client

const member = 'member-1'
const identity = { sub: member }

const call = (fieldName: string, args: Record<string, unknown>) =>
  objects({ typeName: 'Mutation', fieldName, arguments: args, identity })

const callArtifacts = (fieldName: string, args: Record<string, unknown>) =>
  artifacts({ typeName: 'Mutation', fieldName, arguments: args, identity })

type Written = { objectId: string; revisionId: string }

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise
    return 'it was allowed'
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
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

const blobs = async (objectId: string): Promise<Record<string, unknown>[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: tableName('ObjectBlob', suffix),
      KeyConditionExpression: 'workspaceObjectId = :k',
      ExpressionAttributeValues: { ':k': workspaceObjectId(WORKSPACE_ID, objectId) },
      ConsistentRead: true,
    }),
  )
  return (Items ?? []) as Record<string, unknown>[]
}

const artifactRow = async (artifactId: string): Promise<Record<string, unknown> | undefined> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('Artifact', suffix),
      Key: { artifactId },
      ConsistentRead: true,
    }),
  )
  return Item
}

/** A file with bytes and a place in the tree, made the way an agent makes one. */
const drop = async (name: string, bucketId: string): Promise<Written & { artifactId: string }> => {
  const dropped = (await call('putFile', {
    name,
    bucket: bucketId,
    contentBase64: Buffer.from(`bytes of ${name}`).toString('base64'),
    tags: [`topic:${bucketId}`],
    declaredMimeType: 'text/plain',
    retention: 'permanent',
  })) as unknown as Written
  const found = (await revisions(dropped.objectId)).find(
    (revision) => revision.revisionId === dropped.revisionId,
  )
  return { ...dropped, artifactId: String(found?.artifactId) }
}

/**
 * Commits the purge from inside somebody else's request, once.
 *
 * The hook clears itself before doing anything: the purge makes calls of its
 * own, and they come straight back through the proxy otherwise. `when` picks
 * the request to act before — a read the mutation makes after it has decided
 * and before it writes.
 */
/**
 * The request, and nothing after it.
 *
 * `purgeObject` runs the job it writes before it answers, and on a small file
 * that run destroys the bytes and redacts the revisions while the caller is
 * still waiting. That is the point of it and it is tested where the worker is.
 * Here it would answer the question instead of leaving it: what these tests are
 * about is the fence — a write refused, a copy left behind, a link refused
 * *while its bytes are still there* — and none of that can be seen once the
 * worker has been through.
 *
 * So the run is killed at the one write between the transaction and the work,
 * the `UpdateItem` that takes the lease. The handler swallows and logs it, as
 * it does in life, and the job is left for the sweep.
 */
const requestPurge = async (objectId: string): Promise<void> => {
  const before = proxy.onRequest
  proxy.onRequest = (event: DdbEvent) => {
    if (event.operation === 'UpdateItem' && event.table === tableName('CleanupJob', suffix)) {
      throw new Error('the request’s own run could not take the job')
    }
  }
  try {
    await call('purgeObject', { objectId })
  } finally {
    proxy.onRequest = before
  }
}

const purgeDuring = (when: (event: DdbEvent) => boolean, objectId: string): { done: () => boolean } => {
  const state = { fired: false }
  proxy.onRequest = async (event) => {
    if (!when(event)) return
    proxy.onRequest = undefined
    state.fired = true
    // Through the same wrapper as everywhere here: the purge injected into
    // somebody else's write must leave the copy that write made behind, and a
    // request that carried its own job to the end would have collected it.
    await requestPurge(objectId)
  }
  return { done: () => state.fired }
}

/** The tag query every one of these mutations makes just before it writes. */
const beforeTheWrite = (event: DdbEvent): boolean =>
  event.operation === 'Query' && event.table === tableName('ObjectTag', suffix)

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
  ;({ handler: objects } = (await import('../objects/handler')) as never)
  ;({ handler: artifacts } = (await import('./handler')) as never)
  s3 = new S3Client({ endpoint: fake.endpoint })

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

describe.skipIf(!available)('an upload being committed while the purge lands', () => {
  it('gives birth to no revision, and leaves the copy where the collector will find it', async () => {
    const file = await drop('replaceable.txt', 'fence-complete')
    const body = Buffer.from('bytes that arrive too late')
    const checksumSha256 = createHash('sha256').update(body).digest('base64')
    const initiated = (await callArtifacts('initiateUpload', {
      objectId: file.objectId,
      size: body.length,
      checksumSha256,
      retention: 'permanent',
    })) as { artifactId: string }
    const artifactId = String(initiated.artifactId)
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: `pending/${artifactId}`,
        Body: body,
        ChecksumSHA256: checksumSha256,
      }),
    )

    /*
     * The purge lands after `CopyObject` and before the transaction.
     *
     * `completeUpload` heads the pending object, copies that exact version to
     * `committed/`, reads the destination version out of the reply, and only
     * then writes. The tag query is inside that last stretch, so acting on it
     * puts the purge exactly where the bytes are already in the bucket and
     * nothing yet names them as history.
     */
    const before = (await revisions(file.objectId)).length
    const injected = purgeDuring(beforeTheWrite, file.objectId)

    const said = await refusal(
      callArtifacts('completeUpload', {
        artifactId,
        objectId: file.objectId,
        expectedRevisionId: file.revisionId,
      }),
    )

    expect(injected.done()).toBe(true)
    expect(said).toContain('conflict')
    // No new revision, and the object still points at the purge's tombstone
    // rather than at an upload that arrived behind it.
    expect(await revisions(file.objectId)).toHaveLength(before + 1)
    expect(
      (await revisions(file.objectId)).some((revision) => revision.artifactId === artifactId),
    ).toBe(false)
    expect((await artifactRow(artifactId))?.state).toBe('pending')

    /*
     * And the bytes the copy really did write.
     *
     * They are in the bucket — the copy succeeded — so what matters is whether
     * anything can still find them. The destination was reserved at initiate
     * for exactly this: the row is still `reserved`, still carries
     * `blobStatePk`, and is therefore both in the collector's work list and in
     * the partition the purge's own worker walks.
     */
    expect(fake.versions(`committed/${artifactId}`)).toHaveLength(1)
    const destination = (await blobs(file.objectId)).find(
      (row) => row.s3Key === `committed/${artifactId}`,
    )
    expect(destination).toBeDefined()
    expect(destination?.state).toBe('reserved')
    expect(destination?.blobStatePk).toBeTruthy()
  })
})

describe.skipIf(!available)('a link asked for after the purge has committed', () => {
  it('is refused for the revision the caller names, not only for the current one', async () => {
    /*
     * The window this closes, and why naming the revision is the whole test.
     *
     * `revisionId` is the caller's argument. The purge writes an empty
     * tombstone and strips the facet, so asking for the *current* revision is
     * refused — but by "this revision has no uploaded body", which is a side
     * effect of there being nothing to point at rather than anything refusing.
     * Name the revision from a moment before the purge and the snapshot is
     * still perfectly good: it resolves to an artifact version the worker has
     * not reached yet, and it would go on resolving, freshly signed, for as
     * long as that takes.
     *
     * Asserting on the current revision would therefore be asserting the side
     * effect. This asks the way the bytes were actually reachable.
     */
    const file = await drop('still-readable.txt', 'fence-download')

    const before = (await callArtifacts('getDownloadUrl', {
      objectId: file.objectId,
      revisionId: file.revisionId,
    })) as { url: string }
    expect(before.url).toContain(`committed/${file.artifactId}`)

    await requestPurge(file.objectId)

    const named = await refusal(
      callArtifacts('getDownloadUrl', {
        objectId: file.objectId,
        revisionId: file.revisionId,
      }),
    )
    expect(named).toContain('purged')
    // In its own words, distinguishable from the expiry refusal beside it: a
    // caller told the bytes had expired would wait, and there is nothing to
    // wait for.
    expect(named).not.toContain('expired')

    // And the current one too, which was already refused — for a different
    // reason, and now for this one as well, since the object is asked first.
    expect(
      await refusal(callArtifacts('getDownloadUrl', { objectId: file.objectId })),
    ).toContain('purged')

    // The bytes are still there. That is the point: the link is refused while
    // the version the worker has not reached still exists.
    expect(fake.versions(`committed/${file.artifactId}`)).toHaveLength(1)
  })

  it('still answers about a file that was only deleted', async () => {
    /*
     * `purgeState` and not `deletedAt`, checked by the case that separates
     * them. A tombstone's history is meant to stay reachable — its revisions
     * still say what they said and still name their bytes — so an ordinary
     * delete must not close the link.
     */
    const file = await drop('deleted-not-purged.txt', 'fence-deleted-download')
    await call('deleteNode', { objectId: file.objectId, expectedRevisionId: file.revisionId })

    const link = (await callArtifacts('getDownloadUrl', {
      objectId: file.objectId,
      revisionId: file.revisionId,
    })) as { url: string }
    expect(link.url).toContain(`committed/${file.artifactId}`)
  })
})

describe.skipIf(!available)('an upload being reserved while the purge lands', () => {
  it('reserves nothing, because reading the object first is not the check', async () => {
    const file = await drop('reservable.txt', 'fence-initiate')
    const before = (await blobs(file.objectId)).length

    /*
     * "Read the object, then put the pending rows" is the ordering the fence
     * exists for: between the two the purge completes and the reservation is a
     * promise about bytes nothing on this object's behalf will collect again.
     * The read is a `GetItem` on the object; the write is the transaction after
     * it.
     */
    const injected = purgeDuring(
      (event) => event.operation === 'GetItem' && event.table === tableName('Object', suffix),
      file.objectId,
    )

    const body = Buffer.from('bytes nobody may reserve for')
    const said = await refusal(
      callArtifacts('initiateUpload', {
        objectId: file.objectId,
        size: body.length,
        checksumSha256: createHash('sha256').update(body).digest('base64'),
        retention: 'permanent',
      }),
    )

    expect(injected.done()).toBe(true)
    expect(said).not.toBe('it was allowed')
    // Neither key was reserved, so no PUT URL was ever signed for them.
    expect(await blobs(file.objectId)).toHaveLength(before)
  })
})

describe.skipIf(!available)('a drop being recorded while the purge lands', () => {
  it('records nothing, and leaves its own bytes reserved rather than live', async () => {
    /*
     * `put_file` writes the bytes before the transaction that names them, which
     * is why it reserves the key first. A purge in between has to stop the
     * transaction: what is left then is a reservation the collector takes,
     * rather than a revision naming bytes the purge already walked past.
     *
     * The object here is the one `put_file` itself creates, so the purge is
     * aimed at it as soon as the tag query says it exists.
     */
    let objectId: string | undefined
    proxy.onRequest = async (event) => {
      if (!beforeTheWrite(event)) return
      proxy.onRequest = undefined
      const { Items } = await db.send(
        new QueryCommand({
          TableName: tableName('Object', suffix),
          IndexName: 'byKindUpdated',
          KeyConditionExpression: 'kindUpdatedPk = :pk',
          ExpressionAttributeValues: { ':pk': `WS#${WORKSPACE_ID}#KIND#file` },
          ScanIndexForward: false,
        }),
      )
      const dropped = (Items ?? []).find((item) => item.title === 'interrupted.txt')
      objectId = dropped ? String(dropped.objectId) : undefined
      if (objectId) await call('purgeObject', { objectId })
    }

    const said = await refusal(
      call('putFile', {
        name: 'interrupted.txt',
        bucket: 'fence-put',
        contentBase64: Buffer.from('bytes recorded too late').toString('base64'),
        declaredMimeType: 'text/plain',
        retention: 'permanent',
      }),
    )

    expect(objectId).toBeDefined()
    expect(said).not.toBe('it was allowed')

    // The node's own creation revision and the purge's tombstone, and nothing
    // naming the bytes.
    const written = await revisions(objectId!)
    expect(written.some((revision) => revision.artifactId)).toBe(false)
    const reserved = await blobs(objectId!)
    expect(reserved).toHaveLength(1)
    expect(reserved[0]?.state).toBe('reserved')
    expect(reserved[0]?.blobStatePk).toBeTruthy()
    expect(await artifactRow(String(reserved[0]?.artifactId))).toBeUndefined()
  })
})

describe.skipIf(!available)('the writes that revise a file while the purge lands', () => {
  /*
   * Four mutations, one condition.
   *
   * `describeFile`, `renameNode` and `moveNode` all write through
   * `writeRevision`, whose compare-and-swap on the object carries the fence;
   * `deleteNode` writes its own. Each is driven separately because each has its
   * own door read, and a fence that held for one and not another would look
   * exactly like this if they were driven together.
   */
  const settings: {
    name: string
    field: string
    args: (file: Written & { artifactId: string }, extra: string) => Record<string, unknown>
    needs?: 'directory'
  }[] = [
    {
      name: 'describeFile',
      field: 'describeFile',
      args: (file) => ({
        objectId: file.objectId,
        artifactId: file.artifactId,
        expectedRevisionId: file.revisionId,
        content: 'what these bytes turned out to be',
      }),
    },
    {
      name: 'renameNode',
      field: 'renameNode',
      args: (file) => ({
        objectId: file.objectId,
        expectedRevisionId: file.revisionId,
        title: 'renamed-behind-the-purge.txt',
      }),
    },
    {
      name: 'moveNode',
      field: 'moveNode',
      args: (file, extra) => ({
        objectId: file.objectId,
        expectedRevisionId: file.revisionId,
        newParentObjectId: extra,
      }),
      needs: 'directory',
    },
    {
      name: 'deleteNode',
      field: 'deleteNode',
      args: (file) => ({ objectId: file.objectId, expectedRevisionId: file.revisionId }),
    },
  ]

  it.each(settings.map((setting) => [setting.name, setting] as const))(
    '%s writes no revision behind it',
    async (name, setting) => {
      const file = await drop(`${name}.txt`, `fence-${name.toLowerCase()}`)
      let extra = ''
      if (setting.needs === 'directory') {
        const made = (await call('createNode', {
          kind: 'directory',
          parentObjectId: 'root',
          title: `${name}-elsewhere`,
        })) as unknown as Written
        extra = made.objectId
      }

      const before = (await revisions(file.objectId)).length
      const injected = purgeDuring(beforeTheWrite, file.objectId)

      const said = await refusal(call(setting.field, setting.args(file, extra)))

      expect(injected.done()).toBe(true)
      expect(said).not.toBe('it was allowed')
      // One more revision than there were, and it is the purge's tombstone: the
      // object points at it, and nothing was written after.
      const written = await revisions(file.objectId)
      expect(written).toHaveLength(before + 1)
      const row = await objectRow(file.objectId)
      expect(row?.purgeState).toBe('requested')
      expect(written.some((revision) => revision.parentRevisionId === row?.currentRevisionId)).toBe(
        false,
      )
    },
  )
})
