import { createHash, randomUUID } from 'node:crypto'

import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import {
  actorPk,
  actorSk,
  kindUpdatedSk,
  normalizeName,
  parentNamePk,
  parentNameSk,
  workspaceObjectId,
  wsUpdatedPk,
  wsUpdatedSk,
} from '../../shared/keys'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * What can change between two of one function's reads.
 *
 * `getDownloadUrl` reads the object, and then — for a file whose current
 * revision names no bytes — the facet that says which bytes it does name.
 * Strong reads make each of those current when it happens and say nothing about
 * each other, so a commit landing in between yields the old revision beside the
 * new artifact, and a link that answers about one revision with another's bytes.
 *
 * That interval cannot be observed from outside: afterwards the rows agree
 * whether or not they were read together. So the commit is driven from inside
 * it, through a proxy in front of DynamoDB, and the commit itself is a real
 * `initiate → PUT → complete` rather than rows written by hand — a fixture
 * moving one of the two would be a fixture asserting the thing under test.
 */
const suffix = `race${Date.now()}`
const bucket = 'alayashiki-race-test'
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

/** A file with bytes behind it, made the way an agent makes one. */
const drop = async (name: string) => {
  const dropped = await call('putFile', {
    name,
    contentBase64: Buffer.from(`bytes of ${name}`).toString('base64'),
    retention: 'permanent',
  })
  const objectId = String(dropped.objectId)
  const revisionId = String(dropped.revisionId)
  const revision = await revisionRow(objectId, revisionId)
  return { objectId, revisionId, artifactId: String(revision?.artifactId) }
}

/** A rename as the code before this branch performed it: no artifact fields at all. */
const legacyRename = async (
  file: { objectId: string; revisionId: string },
  title: string,
): Promise<string> => {
  const revisionId = randomUUID()
  const now = new Date().toISOString()
  await db.send(
    new PutCommand({
      TableName: tableName('ObjectRevision', suffix),
      Item: {
        workspaceObjectId: workspaceObjectId(WORKSPACE_ID, file.objectId),
        revisionId,
        workspaceId: WORKSPACE_ID,
        objectId: file.objectId,
        parentRevisionId: file.revisionId,
        content: '',
        contentBytes: 0,
        createdByActorId: member,
        createdAt: now,
        actorPk: actorPk(WORKSPACE_ID, member),
        actorSk: actorSk(now, revisionId),
        __typename: 'ObjectRevision',
      },
    }),
  )
  await db.send(
    new UpdateCommand({
      TableName: tableName('Object', suffix),
      Key: { workspaceId: WORKSPACE_ID, objectId: file.objectId },
      UpdateExpression:
        'SET currentRevisionId = :rev, title = :title, normalizedTitle = :norm,' +
        ' updatedAt = :now, wsUpdatedSk = :wsSk, kindUpdatedSk = :kindSk',
      ExpressionAttributeValues: {
        ':rev': revisionId,
        ':title': title,
        ':norm': normalizeName(title),
        ':now': now,
        ':wsSk': wsUpdatedSk(now, file.objectId),
        ':kindSk': kindUpdatedSk(now, file.objectId),
      },
    }),
  )
  return revisionId
}

/** Replaces a file's bytes through the real upload path, which moves both fields at once. */
const replaceBytes = async (objectId: string, expectedRevisionId: string) => {
  const body = Buffer.from('bytes nobody asked this link about')
  const checksumSha256 = createHash('sha256').update(body).digest('base64')
  const initiated = await callArtifacts('initiateUpload', {
    objectId,
    size: body.length,
    checksumSha256,
    retention: 'permanent',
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
  const committed = await callArtifacts('completeUpload', {
    artifactId,
    objectId,
    expectedRevisionId,
  })
  return { artifactId, revisionId: String(committed.revisionId) }
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  fake = await startFakeS3(bucket)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment({ ...env, ARTIFACT_BUCKET: bucket })
  // Both endpoints are read by the SDK when it builds a client, and the handlers
  // build theirs at import. The proxy has to be in place before that; `db` above
  // talks to the real endpoint directly, so the test's own reads are never the
  // ones being hooked.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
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
  await proxy.close()
})

describe.skipIf(!available)('a link made while the file is being replaced', () => {
  it('never answers about one revision with another revision\'s bytes', async () => {
    const file = await drop('raced.png')
    const legacy = await legacyRename(file, 'raced-renamed.png')

    /*
     * The replacement is committed from inside the interval.
     *
     * The revision read sits between the object read and the facet read, which
     * is exactly the window: by the time the facet is read, `completeUpload` has
     * moved both `currentRevisionId` and `currentArtifactId` on, and a reader
     * holding the object from before sees the old revision beside the new
     * artifact.
     *
     * The hook clears itself before doing anything, or the calls it makes come
     * straight back through it.
     */
    let replaced: { artifactId: string; revisionId: string } | undefined
    proxy.onRequest = async (event) => {
      if (event.operation !== 'GetItem' || event.table !== tableName('ObjectRevision', suffix)) {
        return
      }
      proxy.onRequest = undefined
      replaced = await replaceBytes(file.objectId, legacy)
    }

    const link = await callArtifacts('getDownloadUrl', { objectId: file.objectId })
      .then((value) => ({ ok: true as const, value }))
      .catch((error: unknown) => ({ ok: false as const, error }))
    proxy.onRequest = undefined

    // The interleaving really happened, or this test proves nothing at all.
    expect(replaced, 'the replacement never ran inside the interval').toBeDefined()
    expect(replaced!.artifactId).not.toBe(file.artifactId)

    if (link.ok) {
      // Answering is allowed — but only about a pair that was true at one
      // instant. The pair this rejects is the old revision with the new bytes.
      expect(link.value.revisionId).toBe(legacy)
      expect(link.value.artifactId).toBe(file.artifactId)
    } else {
      // Or it says the file moved, which is the honest answer to a question
      // about a revision that stopped being current while it was being answered.
      expect(String((link.error as Error).message)).toMatch(/changed while the link was being made/)
    }
  })

  it('still answers normally when nothing is racing it', async () => {
    const file = await drop('unraced.png')
    const legacy = await legacyRename(file, 'unraced-renamed.png')

    // The same recovery, with no commit in the way. Without this, the case
    // above would pass just as well against a version that refused everything.
    const link = await callArtifacts('getDownloadUrl', { objectId: file.objectId })
    expect(link.revisionId).toBe(legacy)
    expect(link.artifactId).toBe(file.artifactId)
  })
})
