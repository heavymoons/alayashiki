import { createHash } from 'node:crypto'

import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  BACKFILL_COMPLETE_PHASE,
  PURGE_SETTLE_MS,
  SWEEP_GRACE_MS,
  WORKSPACE_ID,
} from '../../shared/constants'
import {
  cleanupOpenPk,
  parentNamePk,
  parentNameSk,
  workspaceObjectId,
  wsUpdatedPk,
} from '../../shared/keys'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbEvent, DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The half of a purge that outlives the request.
 *
 * The request destroys what is bounded — the title, the snippet, the tag rows,
 * the facet — and writes down a job. Everything with no bound is here: every S3
 * version and delete marker of every key the object ever named, every
 * revision's body and artifact snapshot, the tallies the tag strings are keys
 * of, and a re-scan afterwards that has to come back empty before the relation
 * naming those keys is allowed to go.
 *
 * What is asked below is therefore not "did it delete things" but the three
 * properties a destruction that cannot fit in one call has to have:
 *
 * - **It is complete.** Every version, including delete markers, including the
 *   text a body over 64KB was spilled to, including the copy inline in a
 *   revision — while the object row and every revision row stay, saying who
 *   destroyed them and when. "The content is gone" and "there never was any"
 *   have to stay different states.
 * - **It resumes.** A key with more than a thousand versions, a failure forced
 *   at each prefix, a revision walk past DynamoDB's megabyte, and the hourly
 *   sweep arriving while a worker is already going. Nothing may be done twice
 *   and nothing may be skipped.
 * - **It does not believe what it saw.** A presigned PUT handed out before the
 *   fence, or a copy already in flight, puts bytes back after the sweep that
 *   looked for them — so the relation survives until a re-scan taken after a
 *   *computed* moment comes back empty.
 *
 * The worker is driven directly rather than through the hourly function,
 * because what is being pinned is where a run stops and what the next one finds
 * — and that is a deadline and a clock, not a schedule.
 */
const suffix = `pworker${Date.now()}`
const bucket = 'alayashiki-purge-worker-test'
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
type Job = {
  jobId: string
  objectId: string
  kind: string
  phase: string
  tags: string[]
  processed: number
  notBefore?: string
}
type RunJob = (
  client: DynamoDBDocumentClient,
  job: Job,
  options: { now: Date; deadline: number; owner?: string },
) => Promise<string>
type Resume = (
  client: DynamoDBDocumentClient,
  options: { now: Date; deadline: number },
) => Promise<{ finished: number; suspended: number; held: number; waiting: number; failed: number }>

let objects: Handler
let artifacts: Handler
let runCleanupJob: RunJob
let resumeCleanupJobs: Resume
let fake: FakeS3
let proxy: DdbProxy
/** A second worker, so two can be started at once without sharing a client. */
let second: DynamoDBDocumentClient
/** A worker reaching the database through the proxy, for the failures a run has to survive. */
let viaProxy: DynamoDBDocumentClient
/** A client for the fake bucket, for putting bytes back the way a late writer would. */
let bytes: S3Client

const owner = 'member-owner'
const admin = 'member-admin'

const call = (typeName: string, fieldName: string, args: Record<string, unknown>, as = owner) =>
  objects({ typeName, fieldName, arguments: args, identity: { sub: as } })

const askArtifacts = (
  fieldName: string,
  args: Record<string, unknown>,
  typeName = 'Query',
  as = owner,
) => artifacts({ typeName, fieldName, arguments: args, identity: { sub: as } })

type Written = { objectId: string; revisionId: string }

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

const facetRow = async (objectId: string): Promise<Record<string, unknown> | undefined> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('FileFacet', suffix),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  return Item
}

/**
 * Every revision, paged.
 *
 * The paging is not tidiness. A `Query` returns at most a megabyte whatever the
 * `Limit` says, and one of the tests below builds a history well past that on
 * purpose — an assertion made against a single page would be an assertion about
 * the first hundred revisions and silent about the rest, which is exactly the
 * part the walk has to get right.
 */
const revisionRows = async (objectId: string): Promise<Record<string, unknown>[]> => {
  const found: Record<string, unknown>[] = []
  let startKey: Record<string, unknown> | undefined

  do {
    const page = await db.send(
      new QueryCommand({
        TableName: tableName('ObjectRevision', suffix),
        KeyConditionExpression: 'workspaceObjectId = :k',
        ExpressionAttributeValues: { ':k': workspaceObjectId(WORKSPACE_ID, objectId) },
        ExclusiveStartKey: startKey,
        ConsistentRead: true,
      }),
    )
    found.push(...((page.Items ?? []) as Record<string, unknown>[]))
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (startKey)

  return found
}

const blobRows = async (objectId: string): Promise<Record<string, unknown>[]> => {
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

const openJobs = async (objectId?: string): Promise<Record<string, unknown>[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: tableName('CleanupJob', suffix),
      KeyConditionExpression: 'jobPk = :pk',
      ExpressionAttributeValues: { ':pk': cleanupOpenPk(WORKSPACE_ID) },
      ConsistentRead: true,
    }),
  )
  const found = (Items ?? []) as Record<string, unknown>[]
  return objectId ? found.filter((job) => job.objectId === objectId) : found
}

const auditRows = async (objectId: string): Promise<Record<string, unknown>[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: tableName('AuditEvent', suffix),
      KeyConditionExpression: 'workspaceId = :ws',
      ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
      ConsistentRead: true,
    }),
  )
  return ((Items ?? []) as Record<string, unknown>[]).filter((row) => row.objectId === objectId)
}

const tagStat = async (tag: string): Promise<Record<string, unknown> | undefined> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('TagStat', suffix),
      Key: { workspaceId: WORKSPACE_ID, tag },
      ConsistentRead: true,
    }),
  )
  return Item
}

const tagPair = async (a: string, b: string): Promise<Record<string, unknown> | undefined> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('TagPair', suffix),
      Key: { workspaceId: WORKSPACE_ID, pair: [a, b].sort().join('|') },
      ConsistentRead: true,
    }),
  )
  return Item
}

/**
 * A file with bytes, tags, a name and a place in the tree, made the way a
 * writer really makes one.
 *
 * `put_file` and nothing hand-written, for the reason every purge suite here
 * says: a fixture assembled by hand can carry exactly the attributes the
 * assertions look for and none of the ones a real writer produces, and then the
 * test passes against code that missed them. The `ObjectBlob` rows in
 * particular are written by the writer and nowhere else — a purge that walked a
 * hand-made relation would be walking the test's idea of one.
 */
const file = async (args: {
  parent: string
  title: string
  tags?: string[]
  retention?: 'permanent' | 'ephemeral'
  body?: string
}): Promise<Written> =>
  (await call('Mutation', 'putFile', {
    name: args.title,
    bucket: args.parent,
    contentBase64: Buffer.from(args.body ?? `bytes of ${args.title}`).toString('base64'),
    tags: args.tags ?? [],
    declaredMimeType: 'text/plain',
    retention: args.retention ?? 'permanent',
  })) as unknown as Written

/** The artifact the facet says the file is now. */
const currentArtifact = async (objectId: string): Promise<string> =>
  String((await facetRow(objectId))!.currentArtifactId)

/** What an agent writes back after looking at the bytes: a new revision, with text. */
const describe_ = async (written: Written, content: string): Promise<Written> =>
  (await call('Mutation', 'describeFile', {
    objectId: written.objectId,
    artifactId: await currentArtifact(written.objectId),
    expectedRevisionId: written.revisionId,
    content,
  })) as unknown as Written

/**
 * A replacement upload, the long way round, because that is the only way there
 * is one.
 *
 * `put_file` always makes a new node; replacing the bytes of an existing file
 * is `initiateUpload` → PUT → `completeUpload`. It matters here beyond making a
 * second artifact: initiating reserves **two** rows, `pending/` and
 * `committed/`, and the pending one outlives the commit because the presigned
 * PUT it handed out does. A purge that walked only what the facet points at
 * would leave that key untouched.
 */
const replace = async (written: Written, body: string): Promise<string> => {
  const checksumSha256 = createHash('sha256').update(body).digest('base64')
  const initiated = (await askArtifacts(
    'initiateUpload',
    {
      objectId: written.objectId,
      size: Buffer.byteLength(body),
      checksumSha256,
      declaredMimeType: 'text/plain',
      retention: 'permanent',
    },
    'Mutation',
  )) as unknown as { artifactId: string }

  await bytes.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: `pending/${initiated.artifactId}`,
      Body: body,
      ChecksumSHA256: checksumSha256,
    }),
  )
  await askArtifacts(
    'completeUpload',
    {
      artifactId: initiated.artifactId,
      objectId: written.objectId,
      expectedRevisionId: written.revisionId,
    },
    'Mutation',
  )
  return initiated.artifactId
}

const purge = (objectId: string, as = owner) =>
  call('Mutation', 'purgeObject', { objectId }, as) as unknown as Promise<{ jobId: string }>

/**
 * A moment past every reservation the fence has to outlive.
 *
 * The wait is a computed value and the worker holds to it, so a test that
 * wanted a finished purge would otherwise have to sit out an hour. Moving the
 * worker's clock is the honest way to skip it: the moment is still compared,
 * still against the job's own recorded value, and nothing about the comparison
 * is stubbed out.
 */
const settled = (): Date => new Date(Date.now() + PURGE_SETTLE_MS + 60_000)

/** One pass of the hourly sweep, with the clock and the budget said out loud. */
const sweep = (
  options: { now?: Date; deadline?: number; client?: DynamoDBDocumentClient } = {},
) =>
  resumeCleanupJobs(options.client ?? db, {
    now: options.now ?? settled(),
    deadline: options.deadline ?? Date.now() + 120_000,
  })

/** Carries the job to whatever it comes to, with nothing else open to confuse it. */
const workOn = async (
  objectId: string,
  options: { now?: Date; deadline?: number; client?: DynamoDBDocumentClient } = {},
): Promise<string> => {
  const [row] = await openJobs(objectId)
  if (!row) throw new Error(`no open job for ${objectId}`)
  return runCleanupJob(
    options.client ?? db,
    {
      jobId: String(row.jobId),
      objectId,
      kind: String(row.kind),
      phase: String(row.phase),
      tags: ((row.tags ?? []) as unknown[]).map(String),
      processed: Number(row.processed ?? 0),
      notBefore: row.notBefore ? String(row.notBefore) : undefined,
    },
    {
      now: options.now ?? settled(),
      deadline: options.deadline ?? Date.now() + 120_000,
    },
  )
}

/** The lease of a worker that is not coming back. Five minutes is not a wait a test takes. */
const expireLease = (jobId: string) =>
  db.send(
    new UpdateCommand({
      TableName: tableName('CleanupJob', suffix),
      Key: { jobPk: cleanupOpenPk(WORKSPACE_ID), jobId },
      UpdateExpression: 'SET leaseUntil = :past',
      ExpressionAttributeValues: { ':past': '2020-01-01T00:00:00.000Z' },
    }),
  )

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  fake = await startFakeS3(bucket)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment({ ...env, ARTIFACT_BUCKET: bucket })
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
  /*
   * The handlers reach the database through the proxy, and the assertions do
   * not.
   *
   * The proxy is how a failure is injected where a failure really happens —
   * inside a request, between two of its writes — rather than politely between
   * two calls the test chose. A test that then read through the same proxy
   * would be subject to the failure it had arranged, so `db` goes straight to
   * DynamoDB Local and the handlers do not.
   */
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  second = DynamoDBDocumentClient.from(localClient())
  viaProxy = DynamoDBDocumentClient.from(localClient(proxy.endpoint))
  bytes = new S3Client({
    endpoint: fake.endpoint,
    region: 'ap-northeast-1',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    forcePathStyle: true,
  })

  /*
   * Said out loud, as every purge suite but the gates' one does.
   *
   * `PURGE_ENABLED` ships `true` now that this worker exists, so this changes
   * nothing today — and that is exactly why it is here. The day somebody turns
   * it off for a deployment, these tests must fail because the worker broke,
   * never because the request in front of them was refused.
   */
  vi.doMock('../../shared/constants', async () => ({
    ...(await vi.importActual<Record<string, unknown>>('../../shared/constants')),
    PURGE_ENABLED: true,
  }))
  ;({ handler: objects } = (await import('./handler')) as never)
  ;({ handler: artifacts } = (await import('../artifacts/handler')) as never)
  ;({ runCleanupJob, resumeCleanupJobs } = (await import('../shared/cleanup')) as never)

  for (const [memberId, role] of [
    [owner, 'member'],
    [admin, 'admin'],
  ] as const) {
    await db.send(
      new PutCommand({
        TableName: tableName('Member', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          memberId,
          role,
          status: 'active',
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
  // The other gate, satisfied the way a deployment satisfies it: finished, and
  // finished long enough ago to have settled everywhere the worker will look.
  await db.send(
    new PutCommand({
      TableName: tableName('BackfillState', suffix),
      Item: {
        phase: BACKFILL_COMPLETE_PHASE,
        finishedAt: new Date(Date.now() - SWEEP_GRACE_MS - 60_000).toISOString(),
        updatedAt: 'now',
        __typename: 'BackfillState',
      },
    }),
  )
}, 120_000)

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
  await fake.close()
  await proxy.close()
})

describe.skipIf(!available)('what a finished purge leaves', () => {
  it('destroys every version of every stretch of bytes, and leaves the record of it', async () => {
    /*
     * A file with everything a purge has to reach, made by the writers that
     * make each of them.
     *
     * Two uploads, so there is an artifact the current revision does not name
     * and a `committed/` key nothing would find from the facet. A written-back
     * description over the inline limit, so one revision's body is spilled to
     * `content/` and another's is inline. Two topics, so there is a `TagPair`
     * as well as two `TagStat` rows.
     */
    const first = await file({
      parent: 'root',
      title: 'everything.txt',
      tags: ['topic:destroyed-a', 'topic:destroyed-b'],
    })
    const firstArtifact = await currentArtifact(first.objectId)

    const secondArtifact = await replace(first, 'replacement bytes')
    expect(secondArtifact).not.toBe(firstArtifact)
    expect(await currentArtifact(first.objectId)).toBe(secondArtifact)
    const replaced = { objectId: first.objectId, revisionId: String((await objectRow(first.objectId))!.currentRevisionId) }

    const spilled = 'S'.repeat(70_000)
    const described = await describe_(replaced, spilled)
    const inline = await describe_(described, 'a short description, inline in the row')

    const everyKey = (await blobRows(first.objectId)).map((row) => String(row.s3Key))
    expect(everyKey.filter((key) => key.startsWith('content/')).length).toBeGreaterThan(0)
    expect(everyKey).toContain(`committed/${firstArtifact}`)
    expect(everyKey).toContain(`committed/${secondArtifact}`)
    // The reservation that outlives its own commit: the PUT URL handed out at
    // initiate can still put bytes here, so the row stays and the purge has to
    // take the key.
    expect(everyKey).toContain(`pending/${secondArtifact}`)
    // Stated before the purge, so that the assertions below cannot pass by the
    // rows never having been there — which is the way a fixture quietly
    // replaces the thing it was meant to exercise.
    expect(await artifactRow(firstArtifact)).toBeDefined()
    expect(await artifactRow(secondArtifact)).toBeDefined()
    // The delete marker case, put there rather than hoped for: a version left
    // under one is exactly what a walk that stops at the marker leaves behind.
    await bytes.send(new DeleteObjectCommand({ Bucket: bucket, Key: `committed/${firstArtifact}` }))
    expect(fake.versions(`committed/${firstArtifact}`).some((v) => v.deleteMarker)).toBe(true)

    const { jobId } = await purge(first.objectId)
    expect(await workOn(first.objectId)).toBe('finished')

    // Gone: every version and every delete marker of every key it ever named.
    for (const key of everyKey) expect(fake.versions(key)).toEqual([])
    expect(await artifactRow(firstArtifact)).toBeUndefined()
    expect(await artifactRow(secondArtifact)).toBeUndefined()
    expect(await blobRows(first.objectId)).toEqual([])
    expect(await openJobs(first.objectId)).toEqual([])
    expect(await tagStat('topic:destroyed-a')).toBeUndefined()
    expect(await tagPair('topic:destroyed-a', 'topic:destroyed-b')).toBeUndefined()

    // Still there: the object, every revision, and what each of them says
    // happened to it. A revision that had merely lost its body would be
    // indistinguishable from one that never had any.
    expect((await objectRow(first.objectId))?.purgeState).toBe('requested')
    const rows = await revisionRows(first.objectId)
    expect(rows.length).toBeGreaterThanOrEqual(5)
    for (const row of rows) {
      expect(row.content).toBeUndefined()
      expect(row.contentS3Key).toBeUndefined()
      expect(row.contentBytes).toBeUndefined()
      expect(row.artifactId).toBeUndefined()
      expect(row.artifactVersionId).toBeUndefined()
      expect(row.artifactChecksumSha256).toBeUndefined()
      expect(row.artifactSize).toBeUndefined()
      expect(row.artifactDeclaredMimeType).toBeUndefined()
      expect(row.redactedAt).toBeTruthy()
      expect(row.redactedByActorId).toBe(owner)
      expect(row.purgeJobId).toBe(jobId)
      // What was never destroyed, and is what makes the rest honest.
      expect(row.createdByActorId).toBeTruthy()
      expect(row.createdAt).toBeTruthy()
    }
    // The one revision whose body was inline and the one whose body was
    // spilled, both named so that neither case can pass by not existing.
    expect(rows.map((row) => String(row.revisionId))).toEqual(
      expect.arrayContaining([described.revisionId, inline.revisionId]),
    )

    const audit = await auditRows(first.objectId)
    expect(audit).toHaveLength(1)
    expect(audit[0]?.actorId).toBe(owner)
    expect(audit[0]?.jobId).toBe(jobId)
    expect(audit[0]?.occurredAt).toBeTruthy()
  }, 120_000)

  it('fails a link handed out a moment before, once the worker takes that version', async () => {
    const target = await file({ parent: 'root', title: 'about-to-go.txt' })
    const url = String(
      (
        (await askArtifacts('getDownloadUrl', {
          objectId: target.objectId,
          revisionId: target.revisionId,
        })) as unknown as { url: string }
      ).url,
    )
    // It works while the bytes are there, so what changes below is the bytes.
    expect((await fetch(url)).status).toBe(200)

    await purge(target.objectId)
    expect(await workOn(target.objectId)).toBe('finished')

    /*
     * The link is not revoked and cannot be: a presigned URL is a signature
     * over a request, and nothing recalls one. What answers it is the bucket,
     * and the bucket no longer has that version.
     */
    expect((await fetch(url)).status).toBe(404)
  }, 60_000)
})

describe.skipIf(!available)('stopping, and carrying on', () => {
  it('resumes inside a key with more than a thousand versions', async () => {
    const target = await file({ parent: 'root', title: 'many-versions.txt' })
    const key = `committed/${await currentArtifact(target.objectId)}`
    // Past a thousand and past two pages of five hundred, which is what makes
    // this a walk rather than a listing.
    for (let i = 0; i < 1_050; i += 1) {
      await bytes.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: `v${i}` }))
    }
    expect(fake.versions(key).length).toBeGreaterThan(1_000)

    await purge(target.objectId)

    // Killed partway through that one key, twice, at points chosen so that
    // neither lands on a page boundary.
    for (const die of [300, 700]) {
      let deletes = 0
      fake.onRequest = (event) => {
        if (event.operation !== 'delete') return
        deletes += 1
        if (deletes >= die) throw new Error('the worker died')
      }
      expect(await sweep()).toMatchObject({ failed: 1, finished: 0 })
      fake.onRequest = undefined
      // Progress, and it is progress inside the key: what it deleted is gone.
      expect(fake.versions(key).length).toBeLessThan(1_051)
      const [job] = await openJobs(target.objectId)
      expect(job?.phase).toBe('bytes')
      await expireLease(String(job!.jobId))
    }

    expect(await sweep()).toMatchObject({ finished: 1 })
    expect(fake.versions(key)).toEqual([])
    expect(await openJobs(target.objectId)).toEqual([])
    /*
     * And it never asked S3 to carry on from a version it had just deleted.
     *
     * That request is one AWS documents no answer for, and a fake generous
     * enough to answer it would hide the bug in production. Outcomes cannot say
     * this — a caller that recovers from the refusal looks like one that never
     * asked — so the fake records every such request and the claim is that
     * there were none.
     */
    expect(fake.invalidMarkers).toEqual([])
  }, 180_000)

  it('resumes from a failure at each of committed/, ephemeral/ and content/', async () => {
    for (const prefix of ['committed/', 'ephemeral/', 'content/']) {
      const target = await file({
        parent: 'root',
        title: `stage-${prefix.replace('/', '')}.txt`,
        retention: prefix === 'ephemeral/' ? 'ephemeral' : 'permanent',
      })
      // A body over the inline limit is what puts a key under `content/`.
      await describe_(target, 'C'.repeat(70_000))

      const keys = (await blobRows(target.objectId)).map((row) => String(row.s3Key))
      expect(keys.some((key) => key.startsWith(prefix))).toBe(true)

      await purge(target.objectId)

      fake.onRequest = (event) => {
        if (event.operation === 'delete' && event.key.startsWith(prefix)) {
          throw new Error(`the worker died at ${prefix}`)
        }
      }
      expect(await sweep()).toMatchObject({ failed: 1, finished: 0 })
      fake.onRequest = undefined

      const [job] = await openJobs(target.objectId)
      expect(job).toBeDefined()
      await expireLease(String(job!.jobId))

      expect(await sweep()).toMatchObject({ finished: 1 })
      for (const key of keys) expect(fake.versions(key)).toEqual([])
      expect(await blobRows(target.objectId)).toEqual([])
      expect(await openJobs(target.objectId)).toEqual([])
    }
  }, 180_000)

  it('walks past a page of revisions and past DynamoDB’s megabyte', async () => {
    const target = await file({ parent: 'root', title: 'much-history.txt' })
    let head: Written = target
    /*
     * A hundred and twenty revisions of ten kilobytes each.
     *
     * Two boundaries at once, and both matter. A `Query` returns at most one
     * megabyte whatever the `Limit` says, so this walk is paged by DynamoDB
     * rather than by the caller — and a page saved as a place would be a run
     * that could not finish one saving nothing. The count is past a hundred so
     * that the page limit is crossed as well.
     */
    for (let i = 0; i < 120; i += 1) head = await describe_(head, `${'x'.repeat(10_000)}#${i}`)

    const before = await revisionRows(target.objectId)
    expect(before.length).toBeGreaterThan(120)
    expect(before.some((row) => String(row.content ?? '').length > 9_000)).toBe(true)

    await purge(target.objectId)
    expect(await workOn(target.objectId)).toBe('finished')

    // One more than there were: the request writes its own tombstone revision,
    // and the walk has to reach that too rather than stopping at the history it
    // was started against.
    const after = await revisionRows(target.objectId)
    expect(after).toHaveLength(before.length + 1)
    expect(after.filter((row) => row.redactedAt)).toHaveLength(after.length)
    expect(after.filter((row) => row.content !== undefined)).toEqual([])
  }, 180_000)

  it('suspends where the budget runs out and finishes from there', async () => {
    const target = await file({ parent: 'root', title: 'suspending.txt' })
    let head: Written = target
    for (let i = 0; i < 6; i += 1) head = await describe_(head, `pass ${i}`)
    await purge(target.objectId)

    /*
     * A budget already spent, over and over.
     *
     * Every phase stops at its first opportunity, so each run does the least it
     * can do and no more — which is the strongest form of the claim, because
     * what has to be true is that the least is still *something* and that the
     * something is written down. A phase that saved its place per page rather
     * than per item would not move at all under this, and would loop until the
     * attempts ran out.
     */
    const seen = new Set<string>()
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const [row] = await openJobs(target.objectId)
      if (!row) break
      seen.add(String(row.phase))
      await expireLease(String(row.jobId))
      await workOn(target.objectId, { deadline: Date.now() - 1 })
    }

    expect([...seen].sort()).toEqual(['bytes', 'revisions', 'verify', 'vocabulary'])
    expect(await openJobs(target.objectId)).toEqual([])
    expect(await blobRows(target.objectId)).toEqual([])
    expect((await revisionRows(target.objectId)).every((row) => row.redactedAt)).toBe(true)
  }, 180_000)

  /*
   * The lease taken away between the work and the write that records it.
   *
   * A phase has no bound and the claim is five minutes, so a worker that took
   * longer arrives at its own bookkeeping with the job already somebody else's.
   * What it must not do then is write over them: the other worker's place would
   * be replaced by this one's, and the phase would move past work nobody had
   * done. Every write a worker makes to its own job is conditioned on the
   * lease, and a refusal is not a failure — the job belongs to whoever holds
   * it, and this run stops.
   *
   * `UpdateItem` on the job's table, counted: the first is the lease being
   * taken, the second is the phase advancing out of `vocabulary`, and the third
   * is the `bytes` phase writing down the key it has just finished. Each is
   * conditioned separately, so each is arrived at too late separately.
   */
  for (const [nth, write, phase] of [
    [2, 'the phase it has finished', 'vocabulary'],
    [3, 'the key it has emptied', 'bytes'],
  ] as const) {
    it(`does not write down ${write} once its five minutes have run out`, async () => {
      const target = await file({
        parent: 'root',
        title: `lapsing-${phase}.txt`,
        tags: [`topic:lapsing-${phase}`],
      })
      const { jobId } = await purge(target.objectId)

      let updates = 0
      proxy.onRequest = (event: DdbEvent) => {
        if (event.operation !== 'UpdateItem') return undefined
        if (event.table !== tableName('CleanupJob', suffix)) return undefined
        updates += 1
        if (updates !== nth) return undefined
        proxy.onRequest = undefined
        return expireLease(jobId).then(() => undefined)
      }

      expect(await workOn(target.objectId, { client: viaProxy })).toBe('taken')
      proxy.onRequest = undefined

      const [job] = await openJobs(target.objectId)
      expect(job?.phase).toBe(phase)
      if (phase === 'bytes') expect(job?.keyMarker).toBeUndefined()

      // And it is still finishable by whoever comes next.
      await expireLease(jobId)
      expect(await sweep()).toMatchObject({ finished: 1 })
      expect(await openJobs(target.objectId)).toEqual([])
    }, 120_000)
  }

  it('walks the relation and the history strongly, because absence is the answer', async () => {
    /*
     * Asserted on the wire, because it cannot be asserted on the answer.
     *
     * DynamoDB Local replies the same whether or not consistency was asked
     * for, so a test that checked what came back would pass just as happily
     * against a walk that had not asked — and against production, where an
     * index or an eventual read answering "no rows" for bytes it has not caught
     * up with is exactly how a purge finishes with every version still in the
     * bucket. The same is true of the revisions: a page short of one revision
     * is a revision whose body is never destroyed. No index, either: reading
     * nothing from one proves nothing, which is the question both of these ask.
     */
    const target = await file({ parent: 'root', title: 'read-strongly.txt' })
    await purge(target.objectId)

    const queries: DdbEvent[] = []
    proxy.onRequest = (event: DdbEvent) => {
      if (event.operation === 'Query') queries.push(event)
    }
    expect(await workOn(target.objectId, { client: viaProxy })).toBe('finished')
    proxy.onRequest = undefined

    for (const model of ['ObjectBlob', 'ObjectRevision'] as const) {
      const asked = queries.filter((event) => event.table === tableName(model, suffix))
      expect(asked.length).toBeGreaterThan(0)
      expect(asked.every((event) => event.consistentRead === true)).toBe(true)
      expect(asked.every((event) => event.index === undefined)).toBe(true)
    }
  }, 120_000)

  it('redacts no revision once its five minutes have run out', async () => {
    /*
     * The same rule where the write is a transaction rather than an update.
     *
     * The redaction and the place move together, so a lost lease has to take
     * both — the revision must not be stripped by a worker whose successor will
     * not know it happened, and the cursor must not move past a revision
     * somebody else is about to do. A cancelled transaction says so inside
     * `CancellationReasons` and never as its own name, which is a second way to
     * get this wrong and the reason the check is not on the exception's name.
     */
    const target = await file({ parent: 'root', title: 'lapsing-revisions.txt' })
    const { jobId } = await purge(target.objectId)

    proxy.onRequest = (event: DdbEvent) => {
      if (event.operation !== 'TransactWriteItems') return undefined
      if (!event.transactTables?.includes(tableName('ObjectRevision', suffix))) return undefined
      proxy.onRequest = undefined
      return expireLease(jobId).then(() => undefined)
    }

    expect(await workOn(target.objectId, { client: viaProxy })).toBe('taken')
    proxy.onRequest = undefined

    const [job] = await openJobs(target.objectId)
    expect(job?.phase).toBe('revisions')
    expect(job?.cursor).toBeUndefined()
    expect((await revisionRows(target.objectId)).filter((row) => row.redactedAt)).toEqual([])

    await expireLease(jobId)
    expect(await sweep()).toMatchObject({ finished: 1 })
    expect((await revisionRows(target.objectId)).every((row) => row.redactedAt)).toBe(true)
  }, 120_000)

  it('lets the hourly sweep and a worker run at once without either doing anything twice', async () => {
    // A tag on something else as well, so a decrement applied twice would show
    // as another object's count being wrong rather than as this one's.
    await file({ parent: 'root', title: 'bystander.txt', tags: ['topic:shared-count'] })
    const target = await file({
      parent: 'root',
      title: 'contended.txt',
      tags: ['topic:shared-count', 'topic:contended'],
    })
    expect(Number((await tagStat('topic:shared-count'))?.count)).toBe(2)

    await purge(target.objectId)

    /*
     * Two runs of the same pass, started together.
     *
     * This is the ordinary case rather than a contrived one: the hourly sweep
     * arrives while a worker started by a previous hour is still going, and the
     * lease is what decides between them. Whichever loses says `held`, and
     * neither may have corrected anything the other also corrected.
     */
    const [a, b] = await Promise.all([sweep({ client: db }), sweep({ client: second })])
    const outcomes = [a, b]
    expect(outcomes.filter((run) => run.finished === 1)).toHaveLength(1)
    expect(outcomes.filter((run) => run.held === 1 || run.failed === 1)).toHaveLength(1)

    // One decrement, not two: the bystander still carries it.
    expect(Number((await tagStat('topic:shared-count'))?.count)).toBe(1)
    expect(await tagStat('topic:contended')).toBeUndefined()
    expect(await openJobs(target.objectId)).toEqual([])
  }, 120_000)
})

describe.skipIf(!available)('what appears after the sweep that looked for it', () => {
  it('picks up a copy that lands after the bytes phase, and only then drops the relation', async () => {
    const target = await file({ parent: 'root', title: 'reappearing.txt' })
    const key = `committed/${await currentArtifact(target.objectId)}`

    await purge(target.objectId)

    /*
     * The first run, taken before the wait is over.
     *
     * Every phase but the last runs — that is the point of the wait being
     * asked at completion rather than at the door — and the job holds at
     * `verify` with the relation still in place.
     */
    expect(await workOn(target.objectId, { now: new Date() })).toBe('waiting')
    expect(fake.versions(key)).toEqual([])
    const held = await blobRows(target.objectId)
    expect(held.length).toBeGreaterThan(0)
    expect(held.map((row) => String(row.s3Key))).toContain(key)

    /*
     * And then bytes appear again.
     *
     * A presigned PUT handed out before the fence, or a `completeUpload` copy
     * already in flight when its transaction was refused. Nothing about the
     * bucket says these are not wanted, and nothing about DynamoDB would ever
     * find them again — the only thing that does is the row the phase above
     * deliberately did not delete.
     */
    for (const body of ['late arrival', 'later still', 'later again']) {
      await bytes.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body }))
    }
    expect(fake.versions(key)).toHaveLength(3)

    /*
     * A re-scan that ran out of budget partway through the key keeps the row.
     *
     * "The re-scan succeeded" is the whole condition for releasing it, and a
     * scan that stopped is not one that succeeded — the key it stopped inside
     * may still have versions under it, and the row is the only thing that
     * names the key at all. Releasing it here would leave those bytes with
     * nothing in the workspace able to find them again.
     */
    const [first] = await openJobs(target.objectId)
    await expireLease(String(first!.jobId))
    expect(await workOn(target.objectId, { deadline: Date.now() })).toBe('suspended')
    expect(fake.versions(key).length).toBeGreaterThan(0)
    expect((await blobRows(target.objectId)).map((row) => String(row.s3Key))).toContain(key)

    const [job] = await openJobs(target.objectId)
    await expireLease(String(job!.jobId))
    expect(await workOn(target.objectId)).toBe('finished')

    expect(fake.versions(key)).toEqual([])
    expect(await blobRows(target.objectId)).toEqual([])
    expect(await openJobs(target.objectId)).toEqual([])
  }, 120_000)

  it('will not finish before the moment the request worked out, whatever it can see', async () => {
    const target = await file({ parent: 'root', title: 'not-yet.txt' })
    await purge(target.objectId)

    const [job] = await openJobs(target.objectId)
    expect(job?.notBefore).toBeTruthy()

    /*
     * Everything is destroyed and every query comes back empty, and that is
     * still not a reason to finish.
     *
     * An empty answer is what an eventually consistent read gives for bytes it
     * has not caught up with, and a presigned PUT issued before the fence is
     * outstanding whether or not anything can see it. So the condition is a
     * moment the request computed, and nothing observed may stand in for it.
     */
    expect(await workOn(target.objectId, { now: new Date() })).toBe('waiting')
    expect(await openJobs(target.objectId)).toHaveLength(1)

    await expireLease(String(job!.jobId))
    expect(
      await workOn(target.objectId, {
        now: new Date(new Date(String(job!.notBefore)).getTime() - 1_000),
      }),
    ).toBe('waiting')

    await expireLease(String(job!.jobId))
    expect(await workOn(target.objectId, { now: settled() })).toBe('finished')
  }, 120_000)
})

describe.skipIf(!available)('a delete whose vocabulary job never finished', () => {
  /**
   * The case that is not covered by "a deleted file has no tags left".
   *
   * `deleteNode` empties `ObjectTag` and the cache on the object in its own
   * transaction, so after it nothing in the workspace says which counts became
   * wrong — except the job it wrote. If that job failed and stayed open, the
   * tag strings are in its copy and in `TagStat`'s keys with nothing else
   * naming them, and a purge that started beside it would complete with both
   * still there. So the request takes the job over, and the worker has to
   * finish what it inherited before it may call the purge done.
   *
   * Retrying the delete's own job into success first would not go through this
   * path at all, which is why it is failed and left.
   */
  it('inherits it, corrects the tallies and takes the rows, the copy and the position', async () => {
    const secret = 'topic:the-secret-itself'
    const beside = 'topic:beside-the-secret'
    const target = await file({
      parent: 'root',
      title: 'deleted-first.txt',
      tags: [secret, beside],
    })
    expect(await tagStat(secret)).toBeDefined()
    expect(await tagPair(secret, beside)).toBeDefined()

    /*
     * The delete's own job, killed in its first chunk and left open.
     *
     * Through the proxy, because what has to be true afterwards is where a
     * crash leaves the database — a test that stopped the code politely
     * between two calls would be testing an order it had chosen itself.
     */
    proxy.onRequest = (event: DdbEvent) => {
      const corrects =
        event.transactTables?.some((named) =>
          [tableName('TagStat', suffix), tableName('TagPair', suffix)].includes(named),
        ) ?? false
      if (event.operation === 'TransactWriteItems' && corrects) {
        throw new Error('the delete’s worker died')
      }
    }
    await call('Mutation', 'deleteNode', {
      objectId: target.objectId,
      expectedRevisionId: target.revisionId,
    })
    proxy.onRequest = undefined

    const [stranded] = await openJobs(target.objectId)
    expect(stranded?.kind).toBe('vocabulary')
    expect(((stranded?.tags ?? []) as string[]).includes(secret)).toBe(true)
    // Left open and left wrong, which is the state this test is about.
    expect(await tagStat(secret)).toBeDefined()

    await expireLease(String(stranded!.jobId))
    const { jobId } = await purge(target.objectId)
    // The same job, taken over rather than a second one beside it.
    expect(jobId).toBe(String(stranded!.jobId))
    const [inherited] = await openJobs(target.objectId)
    expect(inherited?.kind).toBe('purge')

    expect(await workOn(target.objectId)).toBe('finished')

    // The strings, everywhere they were: the tallies, the job's copy and the
    // job itself, whose `processed` is the position that copy was walked by.
    expect(await tagStat(secret)).toBeUndefined()
    expect(await tagStat(beside)).toBeUndefined()
    expect(await tagPair(secret, beside)).toBeUndefined()
    expect(await openJobs(target.objectId)).toEqual([])
    expect(await blobRows(target.objectId)).toEqual([])
    for (const row of await revisionRows(target.objectId)) {
      expect(row.content).toBeUndefined()
      expect(row.redactedAt).toBeTruthy()
    }
  }, 120_000)
})
