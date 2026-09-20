/**
 * One deployment's worth of tables, a bucket, and the real handlers, for the
 * export suites.
 *
 * Shared by the two export suites because both need the same thing built the
 * same way, and the way matters: every row an export reads is written by the
 * handler that writes it in production — `createObject`, `putFile`,
 * `completeUpload`, `purgeObject` and the purge worker — because an export
 * tested against hand-made rows is tested against the test's idea of what a
 * writer leaves behind.
 *
 * The handlers reach DynamoDB through the proxy, so a suite can act between two
 * of an export's requests; the assertions go straight to DynamoDB Local, so the
 * failure a suite arranges never lands on its own reads.
 */
import { createHash } from 'node:crypto'

import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { vi } from 'vitest'

import {
  BACKFILL_COMPLETE_PHASE,
  DUE_DATE_COMPLETE_PHASE,
  PURGE_SETTLE_MS,
  SWEEP_GRACE_MS,
  WORKSPACE_ID,
} from '../../shared/constants'
import { cleanupOpenPk, parentNamePk, parentNameSk, wsUpdatedPk } from '../../shared/keys'
import { verifyArchive } from '../../shared/export-format'
import type { VerifyResult } from '../../shared/export-format'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'
import type { ExportEvent, ExportResult } from './handler'

type Handler = (event: unknown) => Promise<Record<string, unknown>>
type RunExport = (event: ExportEvent, deadline: number) => Promise<ExportResult>
type RunCleanupJob = (
  client: DynamoDBDocumentClient,
  job: Record<string, unknown>,
  options: { now: Date; deadline: number },
) => Promise<string>

export type Written = { objectId: string; revisionId: string }

export const OWNER = 'member-owner'

export type ExportFixture = {
  suffix: string
  bucket: string
  db: DynamoDBDocumentClient
  fake: FakeS3
  proxy: DdbProxy
  /** A client for the fake bucket, for putting bytes where a presigned PUT would. */
  bytes: S3Client
  runExport: RunExport
  call: (fieldName: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
  askArtifacts: (fieldName: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
  table: (model: string) => string
  close: () => Promise<void>
}

export const startExportFixture = async (name: string): Promise<ExportFixture> => {
  const suffix = `${name}${Date.now()}`
  const bucket = `alayashiki-${name}-test`
  const client = localClient()
  const db = DynamoDBDocumentClient.from(client)
  await createTables(client, suffix)
  const fake = await startFakeS3(bucket)
  const proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment({ ...tableEnvironment(suffix), ARTIFACT_BUCKET: bucket })
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint

  vi.doMock('../../shared/constants', async () => ({
    ...(await vi.importActual<Record<string, unknown>>('../../shared/constants')),
    PURGE_ENABLED: true,
  }))
  const { handler: objects } = (await import('../objects/handler')) as unknown as { handler: Handler }
  const { handler: artifacts } = (await import('../artifacts/handler')) as unknown as { handler: Handler }
  const { runExport } = (await import('./handler')) as unknown as { runExport: RunExport }

  const bytes = new S3Client({
    endpoint: fake.endpoint,
    region: 'ap-northeast-1',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    forcePathStyle: true,
  })

  const now = new Date().toISOString()
  await db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        memberId: OWNER,
        cognitoSub: OWNER,
        role: 'admin',
        status: 'active',
        displayName: 'Owner',
        email: 'owner@example.com',
        createdAt: now,
        updatedAt: now,
      },
    }),
  )
  await db.send(
    new PutCommand({
      TableName: tableName('Workspace', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        workspaceRef: `ref-${suffix}`,
        label: 'mine',
        purpose: 'personal',
        projectScope: ['alayashiki'],
        describedBy: OWNER,
        describedAt: now,
        adminCount: 1,
        treeVersion: 0,
        createdAt: now,
      },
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
        createdAt: now,
        updatedAt: now,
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
  for (const phase of [BACKFILL_COMPLETE_PHASE, DUE_DATE_COMPLETE_PHASE]) {
    await db.send(
      new PutCommand({
        TableName: tableName('BackfillState', suffix),
        Item: {
          phase,
          finishedAt: new Date(Date.now() - SWEEP_GRACE_MS - 60_000).toISOString(),
          updatedAt: now,
        },
      }),
    )
  }

  return {
    suffix,
    bucket,
    db,
    fake,
    proxy,
    bytes,
    runExport,
    call: (fieldName, args) =>
      objects({ typeName: 'Mutation', fieldName, arguments: args, identity: { sub: OWNER } }),
    askArtifacts: (fieldName, args) =>
      artifacts({ typeName: 'Mutation', fieldName, arguments: args, identity: { sub: OWNER } }),
    table: (model) => tableName(model, suffix),
    close: async () => {
      await dropTables(client, suffix)
      await fake.close()
      await proxy.close()
    },
  }
}

// ---------------------------------------------------------------------------
// Writing the workspace, the way writers do
// ---------------------------------------------------------------------------

export const note = async (fx: ExportFixture, title: string, content: string, tags: string[] = []) =>
  (await fx.call('createObject', { kind: 'note', title, content, tags })) as unknown as Written

export const task = async (fx: ExportFixture, title: string, args: { status?: string; dueAt?: string } = {}) =>
  (await fx.call('createObject', { kind: 'task', title, content: `do ${title}`, ...args })) as unknown as Written

export const directory = async (fx: ExportFixture, title: string, parentObjectId = 'root') =>
  (await fx.call('createNode', { kind: 'directory', parentObjectId, title })) as unknown as Written

/** A listed file with no bytes yet, as the web UI makes one before its first upload. */
export const fileNode = async (fx: ExportFixture, title: string, parentObjectId: string, unlisted = false) =>
  (await fx.call('createNode', { kind: 'file', parentObjectId, title, unlisted })) as unknown as Written

/** A file dropped in one call, ephemeral unless said otherwise. */
export const dropFile = async (
  fx: ExportFixture,
  title: string,
  body: string,
  retention: 'ephemeral' | 'permanent' = 'permanent',
) =>
  (await fx.call('putFile', {
    name: title,
    contentBase64: Buffer.from(body).toString('base64'),
    declaredMimeType: 'text/plain',
    retention,
  })) as unknown as Written

/** New bytes for an existing file: initiate, PUT, complete. The only Replace there is. */
export const upload = async (fx: ExportFixture, file: Written, body: string): Promise<Written> => {
  const checksumSha256 = createHash('sha256').update(body).digest('base64')
  const initiated = (await fx.askArtifacts('initiateUpload', {
    objectId: file.objectId,
    size: Buffer.byteLength(body),
    checksumSha256,
    declaredMimeType: 'text/plain',
    retention: 'permanent',
  })) as unknown as { artifactId: string }
  await fx.bytes.send(
    new PutObjectCommand({
      Bucket: fx.bucket,
      Key: `pending/${initiated.artifactId}`,
      Body: body,
      ChecksumSHA256: checksumSha256,
    }),
  )
  const completed = await fx.askArtifacts('completeUpload', {
    artifactId: initiated.artifactId,
    objectId: file.objectId,
    expectedRevisionId: file.revisionId,
  })
  return { objectId: file.objectId, revisionId: String(completed.revisionId) }
}

const openJobs = async (fx: ExportFixture) => {
  const { Items } = await fx.db.send(
    new QueryCommand({
      TableName: fx.table('CleanupJob'),
      KeyConditionExpression: 'jobPk = :pk',
      ExpressionAttributeValues: { ':pk': cleanupOpenPk(WORKSPACE_ID) },
      ConsistentRead: true,
    }),
  )
  return (Items ?? []) as Record<string, unknown>[]
}

/**
 * A purge carried all the way through: the request, then the worker, with the
 * clock moved past the settle window and the request's own lease let go.
 */
export const purgeCompletely = async (fx: ExportFixture, objectId: string): Promise<void> => {
  await fx.call('purgeObject', { objectId })
  const { runCleanupJob } = (await import('../shared/cleanup')) as unknown as { runCleanupJob: RunCleanupJob }
  for (let round = 0; round < 20; round += 1) {
    const [job] = (await openJobs(fx)).filter((row) => row.objectId === objectId)
    if (!job) return
    await fx.db.send(
      new UpdateCommand({
        TableName: fx.table('CleanupJob'),
        Key: { jobPk: cleanupOpenPk(WORKSPACE_ID), jobId: job.jobId },
        UpdateExpression: 'SET leaseUntil = :past',
        ExpressionAttributeValues: { ':past': '2020-01-01T00:00:00.000Z' },
      }),
    )
    await runCleanupJob(
      fx.db,
      {
        jobId: String(job.jobId),
        objectId,
        kind: String(job.kind),
        phase: String(job.phase),
        tags: ((job.tags ?? []) as unknown[]).map(String),
        processed: Number(job.processed ?? 0),
        notBefore: job.notBefore ? String(job.notBefore) : undefined,
      },
      { now: new Date(Date.now() + PURGE_SETTLE_MS + 60_000), deadline: Date.now() + 60_000 },
    )
  }
  throw new Error(`the purge of ${objectId} did not finish`)
}

// ---------------------------------------------------------------------------
// Reading the result
// ---------------------------------------------------------------------------

/**
 * An invocation that was killed without handing its lease back.
 *
 * The only case anybody has to wait a lease out, since an invocation that
 * returns at all gives it up — so it is the one a test has to arrange, and the
 * way to arrange it is to put a live lease on the row under somebody else's
 * name.
 */
export const leaveALeaseBehind = async (fx: ExportFixture, until: string): Promise<string> => {
  const owner = `killed-invocation-${until}`
  await fx.db.send(
    new UpdateCommand({
      TableName: fx.table('Workspace'),
      Key: { workspaceId: WORKSPACE_ID },
      UpdateExpression: 'SET transferLeaseUntil = :until, transferLeaseOwner = :owner',
      ConditionExpression: 'attribute_exists(transferId)',
      ExpressionAttributeValues: { ':until': until, ':owner': owner },
    }),
  )
  return owner
}

/** Writes away the wait, for a lease a killed invocation left behind. */
export const expireWriterLease = async (fx: ExportFixture): Promise<void> => {
  await fx.db
    .send(
      new UpdateCommand({
        TableName: fx.table('Workspace'),
        Key: { workspaceId: WORKSPACE_ID },
        UpdateExpression: 'SET transferLeaseUntil = :past',
        ConditionExpression: 'attribute_exists(transferId)',
        ExpressionAttributeValues: { ':past': '2020-01-01T00:00:00.000Z' },
      }),
    )
    .catch((error: unknown) => {
      // No hold, so no lease to wait out.
      if (!(error instanceof Error && error.name === 'ConditionalCheckFailedException')) throw error
    })
}

export const workspaceRow = async (fx: ExportFixture) =>
  (
    await fx.db.send(
      new GetCommand({ TableName: fx.table('Workspace'), Key: { workspaceId: WORKSPACE_ID }, ConsistentRead: true }),
    )
  ).Item as Record<string, unknown> | undefined

/** The archive as `aws s3 sync` would bring it home: the current version of every key under the prefix. */
export const archiveOf = (fx: ExportFixture, exportId: string): Map<string, Buffer> => {
  const prefix = `exports/${exportId}/`
  const files = new Map<string, Buffer>()
  for (const key of fx.fake.keys()) {
    if (!key.startsWith(prefix)) continue
    const current = fx.fake.versions(key).at(-1)
    if (current && !current.deleteMarker) files.set(key.slice(prefix.length), current.body)
  }
  return files
}

/** Every version and delete marker left under an export's prefix. */
export const versionsUnder = (fx: ExportFixture, exportId: string): number =>
  fx.fake
    .keys()
    .filter((key) => key.startsWith(`exports/${exportId}/`))
    .reduce((n, key) => n + fx.fake.versions(key).length, 0)

export const verifyFiles = (files: Map<string, Buffer>): Promise<VerifyResult> =>
  verifyArchive(async (path) => files.get(path))

export const json = <T = Record<string, unknown>>(files: Map<string, Buffer>, path: string): T =>
  JSON.parse(files.get(path)!.toString('utf8')) as T

/** Invokes until complete, as an operator would, and says how many invocations it took. */
export const exportToCompletion = async (
  fx: ExportFixture,
  deadline: () => number = () => Date.now() + 60_000,
): Promise<{ exportId: string; invocations: number; last: ExportResult }> => {
  let last = await fx.runExport({ mode: 'export' }, deadline())
  let invocations = 1
  while (!last.complete) {
    if (invocations > 500) throw new Error('the export did not finish in 500 invocations')
    last = await fx.runExport({ mode: 'export', exportId: last.exportId }, deadline())
    invocations += 1
  }
  return { exportId: last.exportId, invocations, last }
}

export const deleteToCompletion = async (
  fx: ExportFixture,
  exportId: string,
  deadline: () => number = () => Date.now() + 60_000,
): Promise<{ invocations: number; last: ExportResult }> => {
  let invocations = 0
  let last: ExportResult
  do {
    last = await fx.runExport({ mode: 'delete', exportId }, deadline())
    invocations += 1
    if (invocations > 500) throw new Error('the delete did not finish in 500 invocations')
  } while (!last.complete)
  return { invocations, last }
}

export const failureOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise
    return 'it succeeded'
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}
