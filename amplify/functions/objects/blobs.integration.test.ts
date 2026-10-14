import { ScanCommand } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  EPHEMERAL_RETENTION_DAYS,
  INLINE_CONTENT_LIMIT_BYTES,
  WORKSPACE_ID,
} from '../../shared/constants'
import { tagSk, workspaceObjectId } from '../../shared/keys'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The order in which this writer touches the bucket and the tables.
 *
 * The rule is that no bytes reach S3 that a strongly consistent row does not
 * already name, and the only way to check it is to look at the database at the
 * moment the bytes arrive — which is what the fake bucket's request hook is
 * for. Asserting afterwards would pass just as happily against the old order,
 * because afterwards both rows and bytes exist either way.
 */
const suffix = `blob${Date.now()}`
const bucket = 'alayashiki-bodies-test'
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
/** The sweep that settles reservations nothing ever went live with. */
type ReservationSweep = (
  bucket: string,
  cutoff: string,
  deadline: number,
) => Promise<{ settled: number; versionsDeleted: number; drained: boolean }>
let handler: Handler
let collectLapsedReservations: ReservationSweep
let fake: FakeS3

const member = 'member-1'
const identity = { sub: member }

/** Bigger than the inline limit, so the body has to go to the bucket. */
const large = 'あ'.repeat(INLINE_CONTENT_LIMIT_BYTES)

/**
 * Bigger than a DynamoDB item, which is the half of this that is not a
 * preference.
 *
 * A body between the inline limit and 400KB stored inline twice is waste; one
 * past 400KB cannot be stored inline at all, so a tombstone that tried made an
 * object that could be written and never deleted.
 */
const huge = 'B'.repeat(420 * 1024)

const call = (fieldName: string, args: Record<string, unknown>) =>
  handler({ typeName: 'Mutation', fieldName, arguments: args, identity })

/**
 * Every blob row there is.
 *
 * A `Scan`, which nothing in production does: this asks "what exists right
 * now", and the answer has to be complete rather than answerable from an index
 * whose keys the question does not know.
 */
const allBlobRows = async (): Promise<Record<string, string>[]> => {
  const { Items } = await client.send(
    new ScanCommand({ TableName: tableName('ObjectBlob', suffix), ConsistentRead: true }),
  )
  return (Items ?? []).map((item) => ({
    s3Key: String(item.s3Key?.S),
    state: String(item.state?.S),
    objectId: String(item.objectId?.S),
  }))
}

/** Everything in one table, for the cases that are about what does *not* exist. */
const allRows = async (model: string): Promise<Record<string, unknown>[]> => {
  const { Items } = await client.send(
    new ScanCommand({ TableName: tableName(model, suffix), ConsistentRead: true }),
  )
  return Items ?? []
}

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

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  fake = await startFakeS3(bucket)
  useLocalEnvironment({ ...env, ARTIFACT_BUCKET: bucket })
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
  ;({ handler } = (await import('./handler')) as never)
  ;({ collectLapsedReservations } = (await import('../reconcile/handler')) as never)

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
})

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
  await fake.close()
})

describe.skipIf(!available)('dropping a file', () => {
  it('has the row in place before the bytes arrive, and live once they matter', async () => {
    const seen: Record<string, string>[] = []
    fake.onRequest = async (event) => {
      if (event.operation === 'put' && event.key.startsWith('committed/')) {
        seen.push(...(await allBlobRows()).filter((row) => row.s3Key === event.key))
      }
    }

    const dropped = await call('putFile', {
      // Permanent, so this watches the prefix nothing collects — the one where
      // a version no row names would stay forever. The ephemeral default is
      // covered separately, and the ordering rule is the same for both.
      retention: 'permanent',
      name: 'drop.txt',
      contentBase64: Buffer.from('bytes').toString('base64'),
    })
    fake.onRequest = undefined

    // Reversed, a failure between the two leaves a version of `committed/` that
    // no row names, in the one prefix the lifecycle rule cannot reach.
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ state: 'reserved', objectId: String(dropped.objectId) })

    const key = seen[0]!.s3Key!
    expect(await blobRow(String(dropped.objectId), key)).toMatchObject({ state: 'live' })
  })

  it('moves the tag rows with the object when the bytes land', async () => {
    const dropped = await call('putFile', {
      name: 'tagged-drop.txt',
      contentBase64: Buffer.from('bytes').toString('base64'),
      tags: ['repo:tag-move'],
    })

    const { Item: object } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: dropped.objectId },
        ConsistentRead: true,
      }),
    )
    const { Item: row } = await db.send(
      new GetCommand({
        TableName: tableName('ObjectTag', suffix),
        Key: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, String(dropped.objectId)),
          tag: 'repo:tag-move',
        },
        ConsistentRead: true,
      }),
    )

    // The node is written first and the bytes are recorded after, so the second
    // write moves `updatedAt`. A tag row left at the first time sorts this file
    // where it was rather than where it is — and, worse, disagrees with the
    // object it names, which is the one signal a reader has for telling a
    // projection that is still catching up from one that is current.
    expect(row?.tagSk).toBe(tagSk(String(object?.updatedAt), String(dropped.objectId)))
  })
})

describe.skipIf(!available)('a body too large to ride in the item', () => {
  it('reserves the content key before writing it, and confirms it with the revision', async () => {
    const seen: Record<string, string>[] = []
    fake.onRequest = async (event) => {
      if (event.operation === 'put' && event.key.startsWith('content/')) {
        seen.push(...(await allBlobRows()).filter((row) => row.s3Key === event.key))
      }
    }

    const created = await call('createObject', { kind: 'note', title: 'long', content: large })
    fake.onRequest = undefined

    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ state: 'reserved' })

    const key = `content/${String(created.objectId)}/${String(created.revisionId)}`
    expect(seen[0]!.s3Key).toBe(key)
    expect(await blobRow(String(created.objectId), key)).toMatchObject({ state: 'live' })
  })

  it('leaves the reservation behind when the write it was for loses a conflict', async () => {
    const created = await call('createObject', { kind: 'note', title: 'contested', content: 'x' })

    await expect(
      call('updateObject', {
        objectId: created.objectId,
        expectedRevisionId: 'somebody-elses',
        content: large,
      }),
    ).rejects.toThrow(/conflict/)

    // The bytes are already in the bucket and no revision names them. This is
    // the ordinary outcome of a lost compare-and-swap, not a fault — and the row
    // is what lets the sweeper find those bytes later.
    const orphaned = (await allBlobRows()).filter(
      (row) => row.objectId === String(created.objectId) && row.state === 'reserved',
    )
    expect(orphaned).toHaveLength(1)
    expect(fake.versions(orphaned[0]!.s3Key!)).toHaveLength(1)
  })

  it('writes no row at all for a body that rides inline', async () => {
    const created = await call('createObject', { kind: 'note', title: 'short', content: 'small' })

    // A row per key, and an inline body has no key. Writing one anyway would put
    // work in the collector's list that has nothing to collect.
    const rows = (await allBlobRows()).filter((row) => row.objectId === String(created.objectId))
    expect(rows).toEqual([])
  })
})

describe.skipIf(!available)('how long a dropped file\'s bytes are kept', () => {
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

  it('drops them under the expiring prefix by default', async () => {
    const dropped = await call('putFile', {
      name: 'passing-through.txt',
      contentBase64: Buffer.from('bytes').toString('base64'),
    })
    const revision = await revisionOf(String(dropped.objectId), String(dropped.revisionId))

    // This path asks for no placement, and that only costs nothing to use if
    // what is dropped goes away on its own. A drop that lived forever would
    // make the absent decision a decision after all, taken by default.
    expect(String(revision?.artifactS3Key)).toMatch(/^ephemeral\//)
    const deadline = Date.parse(String(revision?.artifactExpiresAt))
    expect(deadline - Date.now()).toBeGreaterThan((EPHEMERAL_RETENTION_DAYS - 1) * 86_400_000)

    // What stays: the file, its name, its revision, and everything that will
    // later be written about it. Only the bytes go.
    const { Item: object } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: dropped.objectId },
        ConsistentRead: true,
      }),
    )
    expect(object?.title).toBe('passing-through.txt')
    expect(revision?.artifactSize).toBe(5)
  })

  it('creates nothing at all when the retention makes no sense', async () => {
    const before = {
      objects: (await allRows('Object')).length,
      facets: (await allRows('FileFacet')).length,
    }

    await expect(
      call('putFile', {
        name: 'never-existed.txt',
        contentBase64: Buffer.from('bytes').toString('base64'),
        retention: 'for ever',
      }),
    ).rejects.toThrow(/ephemeral, permanent/)

    // The directories and the file node are separate transactions that nothing
    // rolls back, so an argument refused after them leaves a visible, empty file
    // nobody asked for. The MCP schema constrains this to two values and
    // constrains it only for callers arriving that way — the GraphQL argument
    // is a string.
    expect((await allRows('Object')).length).toBe(before.objects)
    expect((await allRows('FileFacet')).length).toBe(before.facets)
  })

  it('keeps them when the caller says to keep them', async () => {
    const dropped = await call('putFile', {
      name: 'worth-keeping.txt',
      contentBase64: Buffer.from('bytes').toString('base64'),
      retention: 'permanent',
    })
    const revision = await revisionOf(String(dropped.objectId), String(dropped.revisionId))

    expect(String(revision?.artifactS3Key)).toMatch(/^committed\//)
    expect(revision?.artifactExpiresAt).toBeUndefined()
  })

  it('names the key it wrote in the row it reserved beforehand', async () => {
    const seen: Record<string, string>[] = []
    fake.onRequest = async (event) => {
      if (event.operation === 'put' && event.key.startsWith('ephemeral/')) {
        seen.push(...(await allBlobRows()).filter((row) => row.s3Key === event.key))
      }
    }

    const dropped = await call('putFile', {
      name: 'reserved-first.txt',
      contentBase64: Buffer.from('bytes').toString('base64'),
    })
    fake.onRequest = undefined

    // The reservation follows the retention, because the rule is about the key
    // and the key is what the retention chose.
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ state: 'reserved', objectId: String(dropped.objectId) })
    expect(await blobRow(String(dropped.objectId), seen[0]!.s3Key!)).toMatchObject({
      state: 'live',
    })
  })
})

/**
 * Deleting something whose body is in the bucket.
 *
 * A tombstone is a revision like any other, and every other writer puts a body
 * over the inline limit in the bucket and keeps a key. The delete paths read
 * the text and wrote it straight back into the item, which stored the same
 * bytes twice for anything over 64KB and could not store them at all past
 * DynamoDB's own item limit — an object that could be written and never
 * deleted. So what is checked here is the key, the row behind it and the
 * absence of the text, rather than that the call returned.
 */
describe.skipIf(!available)('a delete whose body cannot ride in the item', () => {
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

  const contentKey = (objectId: string, revisionId: string) => `content/${objectId}/${revisionId}`

  it('spills the tombstone to a key of its own and goes live with it', async () => {
    const created = await call('createObject', { kind: 'note', title: 'long then gone', content: large })
    const deleted = await call('deleteObject', {
      objectId: created.objectId,
      expectedRevisionId: created.revisionId,
    })

    const tombstone = await revisionOf(String(created.objectId), String(deleted.revisionId))
    // The text is not in the item. Reading it back into `content` is what the
    // bug was, and it looks like success from every angle but this one.
    expect(tombstone?.content).toBeUndefined()
    const key = contentKey(String(created.objectId), String(deleted.revisionId))
    expect(tombstone?.contentS3Key).toBe(key)
    // Its own key, not the one the previous revision named. A purge deletes
    // keys, and a revision's body is fixed once written; sharing one key
    // between two revisions breaks both of those at once.
    expect(key).not.toBe(contentKey(String(created.objectId), String(created.revisionId)))
    expect(Buffer.from(fake.versions(key)[0]!.body).toString('utf-8')).toBe(large)
    // Live, not reserved: the bytes and the revision that names them committed
    // together, so no sweep is entitled to the key.
    expect(await blobRow(String(created.objectId), key)).toMatchObject({ state: 'live' })
  })

  it('deletes a body too large to have ever fitted in a transaction', async () => {
    const created = await call('createObject', { kind: 'note', title: 'enormous', content: huge })

    // The one case where the old behaviour was not waste but a wall: the
    // tombstone's item came to more than 400KB and the transaction was
    // refused, leaving an object that could be created and not deleted.
    const deleted = await call('deleteObject', {
      objectId: created.objectId,
      expectedRevisionId: created.revisionId,
    })

    const tombstone = await revisionOf(String(created.objectId), String(deleted.revisionId))
    expect(tombstone?.content).toBeUndefined()
    expect(tombstone?.contentS3Key).toBe(
      contentKey(String(created.objectId), String(deleted.revisionId)),
    )
  })

  it('leaves a small body inline, and names no key for it', async () => {
    const created = await call('createObject', { kind: 'note', title: 'short then gone', content: 'small' })
    const deleted = await call('deleteObject', {
      objectId: created.objectId,
      expectedRevisionId: created.revisionId,
    })

    const tombstone = await revisionOf(String(created.objectId), String(deleted.revisionId))
    expect(tombstone?.content).toBe('small')
    expect(tombstone?.contentS3Key).toBeUndefined()
    // A row per key, and this delete made no key.
    const rows = (await allBlobRows()).filter((row) => row.objectId === String(created.objectId))
    expect(rows).toEqual([])
  })

  it('does the same for a file, which is the other path that takes content', async () => {
    const created = await call('createNode', {
      kind: 'file',
      parentObjectId: 'root',
      title: 'described-then-gone.txt',
      content: large,
    })
    const deleted = await call('deleteNode', {
      objectId: created.objectId,
      expectedRevisionId: created.revisionId,
    })

    const tombstone = await revisionOf(String(created.objectId), String(deleted.revisionId))
    expect(tombstone?.content).toBeUndefined()
    const key = contentKey(String(created.objectId), String(deleted.revisionId))
    expect(tombstone?.contentS3Key).toBe(key)
    expect(await blobRow(String(created.objectId), key)).toMatchObject({ state: 'live' })
  })

  it('keeps the tombstone bytes through the sweep that settles reservations', async () => {
    const created = await call('createObject', { kind: 'note', title: 'swept past', content: large })
    const deleted = await call('deleteObject', {
      objectId: created.objectId,
      expectedRevisionId: created.revisionId,
    })
    const key = contentKey(String(created.objectId), String(deleted.revisionId))

    /*
     * A cutoff past every reservation there is, which is what makes this a
     * claim about the row rather than about a clock.
     *
     * The sweep's work list is the `reserved` index, and a row that went live
     * carries no key in it. A tombstone whose bytes were put and never
     * confirmed would therefore be in that list, and this pass would delete
     * the only copy of the text its own revision names.
     */
    const swept = await collectLapsedReservations(bucket, '2999-01-01T00:00:00.000Z', Date.now() + 60_000)
    expect(swept.drained).toBe(true)

    expect(fake.versions(key)).toHaveLength(1)
    expect(await blobRow(String(created.objectId), key)).toMatchObject({ state: 'live' })
  })
})
