import { createHash } from 'node:crypto'

import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { parentNamePk, parentNameSk, pendingPk } from '../../shared/keys'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * A directory's count, and the file in it whose bytes never came.
 *
 * `createNode(unlisted)` deliberately leaves a file out of its parent's listing
 * and out of its parent's `childCount`, because a node has to exist before an
 * upload can be reserved against it and one that is listed in between can be
 * seen and cannot be opened. Everything here is about the three doors that
 * state leaves by — published, moved, collected — and the one number they all
 * have to keep true: `childCount` is what decides whether a directory may be
 * deleted, so a count lower than what the directory holds is a directory that
 * deletes cleanly with files still under it, reachable by nothing that walks
 * the tree.
 *
 * Three handlers, because the doors are in three of them, and the races are
 * driven through a proxy in front of DynamoDB: what is worth testing about a
 * read and the write it decides is whether anything can get between them, and
 * that cannot be observed from outside.
 */
const suffix = `pend${Date.now()}`
const bucket = 'alayashiki-pending-tree-test'
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
type Sweeper = () => Promise<Record<string, unknown>>

let objects: Handler
let artifacts: Handler
let reconcile: Sweeper
let fake: FakeS3
let proxy: DdbProxy
let s3: S3Client

const member = 'member-1'
const identity = { sub: member }

const call = (fieldName: string, args: Record<string, unknown>) =>
  objects({ typeName: 'Mutation', fieldName, arguments: args, identity })

const callArtifacts = (fieldName: string, args: Record<string, unknown>) =>
  artifacts({ typeName: 'Mutation', fieldName, arguments: args, identity })

type Placed = { objectId: string; revisionId: string }

const node = async (
  args: Record<string, unknown>,
): Promise<Placed> => {
  const written = await call('createNode', args)
  return { objectId: String(written.objectId), revisionId: String(written.revisionId) }
}

const directory = (title: string, parentObjectId = 'root') =>
  node({ kind: 'directory', parentObjectId, title })

const file = (title: string, parentObjectId: string) =>
  node({ kind: 'file', parentObjectId, title, content: 'x' })

/** A file made the way an upload makes one: real, waited for, listed nowhere. */
const waiting = (title: string, parentObjectId: string) =>
  node({ kind: 'file', parentObjectId, title, unlisted: true })

const objectRow = async (objectId: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('Object', suffix),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  return Item
}

const facetRow = async (objectId: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('FileFacet', suffix),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  return Item
}

const childCount = async (objectId: string) => Number((await facetRow(objectId))?.childCount)

/**
 * What the directory actually holds, read the way a listing reads it.
 *
 * The counter is checked against this rather than against a number the test
 * remembers: the defect was the two disagreeing, so the assertion has to be
 * the comparison and not either side of it.
 */
const listed = async (parentObjectId: string): Promise<string[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: tableName('FileFacet', suffix),
      IndexName: 'byParentName',
      KeyConditionExpression: 'parentNamePk = :pk',
      ExpressionAttributeValues: { ':pk': parentNamePk(WORKSPACE_ID, parentObjectId) },
    }),
  )
  return (Items ?? []).map((item) => String(item.objectId)).sort()
}

const countMatchesListing = async (parentObjectId: string) => {
  expect(await childCount(parentObjectId)).toBe((await listed(parentObjectId)).length)
}

/** The bytes arriving, through the real reserve → PUT → commit path. */
const upload = async (target: Placed): Promise<Placed> => {
  const body = Buffer.from(`bytes of ${target.objectId}`)
  const checksumSha256 = createHash('sha256').update(body).digest('base64')
  const initiated = await callArtifacts('initiateUpload', {
    objectId: target.objectId,
    size: body.length,
    checksumSha256,
    retention: 'permanent',
  })
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: `pending/${String(initiated.artifactId)}`,
      Body: body,
      ChecksumSHA256: checksumSha256,
    }),
  )
  const committed = await callArtifacts('completeUpload', {
    artifactId: String(initiated.artifactId),
    objectId: target.objectId,
    expectedRevisionId: target.revisionId,
  })
  return { objectId: target.objectId, revisionId: String(committed.revisionId) }
}

/**
 * Moves a deadline into the past, which is the one thing a test cannot ask the
 * code for: `createNode` sets it a reservation's length ahead, and nothing
 * shortens it.
 */
const giveUpOn = (objectId: string, pendingUntil: string) =>
  db.send(
    new UpdateCommand({
      TableName: tableName('Object', suffix),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      UpdateExpression: 'SET pendingUntil = :until',
      ExpressionAttributeValues: { ':until': pendingUntil },
    }),
  )

/** The sweep's work list, as the sweep itself drives it. */
const pendingWorkList = async (): Promise<string[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: tableName('Object', suffix),
      IndexName: 'byPending',
      KeyConditionExpression: 'pendingPk = :pk',
      ExpressionAttributeValues: { ':pk': pendingPk(WORKSPACE_ID) },
    }),
  )
  return (Items ?? []).map((item) => String(item.objectId))
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  fake = await startFakeS3(bucket)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment({ ...env, ARTIFACT_BUCKET: bucket })
  // Both endpoints are read by the SDK when it builds a client, and the handlers
  // build theirs at import. The proxy has to be in place before that; `db` above
  // talks to the real endpoint, so the test's own reads are never hooked.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
  ;({ handler: objects } = (await import('./handler')) as never)
  ;({ handler: artifacts } = (await import('../artifacts/handler')) as never)
  ;({ handler: reconcile } = (await import('../reconcile/handler')) as never)
  s3 = new S3Client({ endpoint: fake.endpoint })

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
})

afterEach(() => {
  proxy.onRequest = undefined
  proxy.rewriteRequest = undefined
})

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await dropTables(client, suffix)
  await fake.close()
})

describe.skipIf(!available)('a file whose bytes have not arrived yet', () => {
  it('cannot be moved out of the directory it is waiting in', async () => {
    const from = await directory('holding')
    const keeper = await file('kept.txt', from.objectId)
    const pending = await waiting('coming.bin', from.objectId)
    const to = await directory('elsewhere')

    // The move the defect went through. It is refused at the door, naming what
    // the caller can do about it rather than reporting a conflict.
    await expect(
      call('moveNode', {
        objectId: pending.objectId,
        expectedRevisionId: pending.revisionId,
        newParentObjectId: to.objectId,
      }),
    ).rejects.toThrow(/still waiting for its upload/)

    // The counter still says what the directory holds — one ordinary file —
    // and nothing was credited to the destination either.
    expect(await childCount(from.objectId)).toBe(1)
    expect(await listed(from.objectId)).toEqual([keeper.objectId])
    await countMatchesListing(from.objectId)
    await countMatchesListing(to.objectId)

    // The waiting file did not move, and gained no listing key on the way: a
    // file with `pendingUntil` still on it that appears in a directory is one
    // a reader can see and cannot open.
    const facet = await facetRow(pending.objectId)
    expect(facet?.parentObjectId).toBe(from.objectId)
    expect(facet?.parentNamePk).toBeUndefined()
    expect((await objectRow(pending.objectId))?.pendingUntil).toBeTruthy()

    // And the whole point of the count: the directory holding `kept.txt` is
    // not deletable. This is what succeeded before, leaving an ordinary file
    // under a tombstone with nothing that walks the tree able to reach it.
    await expect(
      call('deleteNode', { objectId: from.objectId, expectedRevisionId: from.revisionId }),
    ).rejects.toThrow(/not empty|changed/)
  })

  it('moves like any other file once its bytes are there', async () => {
    const from = await directory('publishes')
    const pending = await waiting('arriving.bin', from.objectId)
    const to = await directory('receives')

    const published = await upload(pending)
    expect(await childCount(from.objectId)).toBe(1)
    await countMatchesListing(from.objectId)

    const moved = await call('moveNode', {
      objectId: published.objectId,
      expectedRevisionId: published.revisionId,
      newParentObjectId: to.objectId,
    })
    expect(await childCount(from.objectId)).toBe(0)
    expect(await listed(to.objectId)).toEqual([published.objectId])
    await countMatchesListing(from.objectId)
    await countMatchesListing(to.objectId)

    // The ordinary paths beside it, unchanged: a rename keeps the file in the
    // listing it is in, and the directory it left is empty enough to delete.
    await call('renameNode', {
      objectId: published.objectId,
      expectedRevisionId: String(moved.revisionId),
      title: 'arrived.bin',
    })
    expect(await listed(to.objectId)).toEqual([published.objectId])
    await countMatchesListing(to.objectId)
    await call('deleteNode', { objectId: from.objectId, expectedRevisionId: from.revisionId })
    expect((await objectRow(from.objectId))?.deletedAt).toBeTruthy()
  })

  it('leaves nothing behind in the sweep\'s work list when it is deleted instead', async () => {
    const parent = await directory('abandoned-and-deleted')
    const deleted = await waiting('never-came.bin', parent.objectId)
    // Its deadline is in the past, where the sweep looks. A deleted row that
    // kept `pendingPk` sits in that index for ever: the burial is conditioned
    // on `attribute_not_exists(deletedAt)`, so it fails every run, and the
    // failure is read as "somebody else settled it".
    await giveUpOn(deleted.objectId, '2020-01-01T00:00:00.000Z')
    await call('deleteNode', {
      objectId: deleted.objectId,
      expectedRevisionId: deleted.revisionId,
    })

    const buried = await objectRow(deleted.objectId)
    expect(buried?.deletedAt).toBeTruthy()
    expect(buried?.pendingUntil).toBeUndefined()
    expect(buried?.pendingPk).toBeUndefined()
    expect(await pendingWorkList()).not.toContain(deleted.objectId)

    /*
     * And the backlog it would have made, at the size a test can build.
     *
     * The sweep reads one page of the work list oldest-deadline-first and
     * stops when a page yields nothing — so rows that can never be taken fill
     * that page and no genuinely abandoned upload behind them is ever buried.
     * Two hundred rows is the real threshold and nobody waits for a test that
     * writes them, so the page is made small instead, which is what
     * `rewriteRequest` is for: the walk under test stays the walk that runs.
     */
    const stillWaiting = await waiting('gave-up.bin', parent.objectId)
    await giveUpOn(stillWaiting.objectId, '2021-01-01T00:00:00.000Z')
    proxy.rewriteRequest = (event, body) => {
      if (event.operation !== 'Query' || event.index !== 'byPending') return undefined
      return { ...body, Limit: 1 }
    }
    const swept = await reconcile()
    proxy.rewriteRequest = undefined

    // The one row that is the sweep's to take, taken — which it is not if the
    // deleted row is still ahead of it in the page.
    expect(Number(swept.pendingBuried)).toBe(1)
    const settled = await objectRow(stillWaiting.objectId)
    expect(settled?.deletedAt).toBeTruthy()
    expect(settled?.pendingPk).toBeUndefined()
    // Neither of them was ever counted, so neither comes off the count.
    expect(await childCount(parent.objectId)).toBe(0)
    await countMatchesListing(parent.objectId)
  })
})

describe.skipIf(!available)('two of those doors at once', () => {
  it('counts the file once when its upload commits inside a move', async () => {
    const from = await directory('racing-publish')
    const keeper = await file('kept.txt', from.objectId)
    const pending = await waiting('racing.bin', from.objectId)
    const to = await directory('racing-destination')

    /*
     * The commit is driven from inside the move's own reads.
     *
     * `moveNode` decides from the facet whether this node is in a listing at
     * all, and that decision is what the two counters rest on. So the publish
     * is made to land on the facet read itself: whichever side of it the move
     * ends up on, the count has to equal what the directory holds.
     *
     * The hook clears itself first, or the calls it makes come straight back
     * through it.
     */
    let published: Placed | undefined
    proxy.onRequest = async (event) => {
      if (event.operation !== 'GetItem' || event.table !== tableName('FileFacet', suffix)) return
      proxy.onRequest = undefined
      published = await upload(pending)
    }

    const move = await call('moveNode', {
      objectId: pending.objectId,
      expectedRevisionId: pending.revisionId,
      newParentObjectId: to.objectId,
    })
      .then(() => ({ ok: true as const }))
      .catch((error: unknown) => ({ ok: false as const, error }))
    proxy.onRequest = undefined

    // The interleaving really happened, or this test proves nothing at all.
    expect(published, 'the upload never committed inside the move').toBeDefined()

    if (!move.ok) {
      // Refused is a fine answer — the move was prepared against a revision the
      // commit replaced, and asking again works.
      expect(String((move.error as Error).message)).toMatch(/waiting for its upload|changed|conflict/)
    }

    // Either way: both directories' counters say what they hold, and the file
    // is in exactly one of them.
    await countMatchesListing(from.objectId)
    await countMatchesListing(to.objectId)
    const here = await listed(from.objectId)
    const there = await listed(to.objectId)
    expect(here).toContain(keeper.objectId)
    expect([...here, ...there].filter((id) => id === pending.objectId)).toHaveLength(1)
  })

  it('counts nothing when the sweep buries the file inside its own upload', async () => {
    const parent = await directory('racing-sweep')
    const keeper = await file('kept.txt', parent.objectId)
    const pending = await waiting('too-late.bin', parent.objectId)
    // Past its deadline, so the sweep considers it the moment it runs.
    await giveUpOn(pending.objectId, '2020-01-01T00:00:00.000Z')

    /*
     * The burial is driven from inside the commit, after it has read the facet
     * and decided it is the one publishing this file — which is the interval
     * where the two could both act on it.
     *
     * `completeUpload`'s object condition is what settles it: a row the sweep
     * has tombstoned is not one this publishes, and the increment that would
     * have gone with the publishing does not happen either.
     */
    let swept: Record<string, unknown> | undefined
    proxy.onRequest = async (event) => {
      if (event.operation !== 'Query' || event.table !== tableName('ObjectTag', suffix)) return
      proxy.onRequest = undefined
      swept = await reconcile()
    }

    const commit = await upload(pending)
      .then(() => ({ ok: true as const }))
      .catch((error: unknown) => ({ ok: false as const, error }))
    proxy.onRequest = undefined

    expect(swept, 'the sweep never ran inside the commit').toBeDefined()
    expect(Number(swept!.pendingBuried)).toBeGreaterThan(0)

    // The publish lost, and said so rather than failing as a fault.
    expect(commit.ok).toBe(false)
    if (!commit.ok) {
      expect(String((commit.error as Error).message)).toMatch(/conflict/)
    }

    // A buried file is in no listing, so it is in no count — and the ordinary
    // file beside it is still both.
    expect(await listed(parent.objectId)).toEqual([keeper.objectId])
    expect(await childCount(parent.objectId)).toBe(1)
    const row = await objectRow(pending.objectId)
    expect(row?.deletedAt).toBeTruthy()
    expect(row?.pendingPk).toBeUndefined()
  })
})
