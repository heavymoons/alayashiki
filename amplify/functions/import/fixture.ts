/**
 * Two deployments in one process, so that an archive can actually be carried
 * from one to the other.
 *
 * A round trip is the only test that can say an import restored a workspace
 * rather than merely written rows that look plausible, and it needs a source to
 * export from and a destination to import into — different tables, different
 * bucket, different owner. The handlers build their DynamoDB and S3 clients when
 * their module loads, from the environment, so "a deployment" here is a module
 * graph of its own: `vi.resetModules()` between the two, and each one's handlers
 * keep the clients they were built with. Table names are read per call rather
 * than at load, so those are swapped by `use()` before every call.
 *
 * Everything the source contains is written by the handlers that write it in
 * production. A round trip against hand-made rows would be a round trip against
 * the test's idea of what a writer leaves behind.
 */
import { createHash } from 'node:crypto'

import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { vi } from 'vitest'

import {
  BACKFILL_COMPLETE_PHASE,
  PURGE_SETTLE_MS,
  SWEEP_GRACE_MS,
  WORKSPACE_ID,
} from '../../shared/constants'
import { cleanupOpenPk, parentNamePk, parentNameSk, wsUpdatedPk } from '../../shared/keys'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'
import type { ExportEvent, ExportResult } from '../export/handler'
import type { ImportEvent, ImportResult } from './handler'
import { actorTagPrefix } from './actors'

type Handler = (event: unknown) => Promise<Record<string, unknown>>
type RunExport = (event: ExportEvent, deadline: number) => Promise<ExportResult>
type RunImport = (event: ImportEvent, deadline: number) => Promise<ImportResult>
type RunPhase = (deadline: number) => Promise<{ complete: boolean }>
type RunCleanupJob = (
  client: DynamoDBDocumentClient,
  job: Record<string, unknown>,
  options: { now: Date; deadline: number },
) => Promise<string>

export type Written = { objectId: string; revisionId: string }

export type Deployment = {
  name: string
  suffix: string
  bucket: string
  owner: string
  db: DynamoDBDocumentClient
  fake: FakeS3
  proxy: DdbProxy
  /** A client for this deployment's fake bucket, for putting bytes where a presigned PUT would. */
  bytes: S3Client
  /** Points the table names and the endpoints at this deployment. Called before every call. */
  use: () => void
  call: (fieldName: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
  query: (fieldName: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
  askArtifacts: (fieldName: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
  runExport: RunExport
  runImport: RunImport
  runBackfill: () => Promise<void>
  purgeCompletely: (objectId: string) => Promise<void>
  table: (model: string) => string
  close: () => Promise<void>
}

/**
 * One deployment: its tables, its bucket, its owner, and its own copy of every
 * handler this suite drives.
 */
export const startDeployment = async (
  name: string,
  owner: string,
  options: {
    /**
     * Whether the `ObjectBlob` backfill is already up and settled on this
     * deployment.
     *
     * A purge refuses to run until it is, so a deployment that has to purge
     * something starts with the flag down long enough ago to count as settled.
     * A deployment whose backfill this suite wants to *watch* run starts
     * without it.
     */
    backfillSettled?: boolean
    /**
     * How long an import waits, after taking the hold, for writers that were
     * already running to stop.
     *
     * Zero here, and in every suite but the one that is about the wait itself.
     * `IMPORT_SETTLE_MS` is twice the life of a writing request, which is a
     * minute of wall clock; a suite that sat out a minute per import would be
     * spending real time proving something it is not testing, and the whole
     * integration run is already the thing that goes flaky when it gets slow.
     *
     * A suite that *is* about the wait says so by passing a number of its own.
     */
    settleMs?: number
  } = {},
): Promise<Deployment> => {
  const suffix = `${name}${Date.now()}`
  const bucket = `alayashiki-${name}-test`
  const client = localClient()
  const db = DynamoDBDocumentClient.from(client)
  await createTables(client, suffix)
  const fake = await startFakeS3(bucket)
  const proxy = await startDdbProxy(LOCAL_ENDPOINT)

  const environment = { ...tableEnvironment(suffix), ARTIFACT_BUCKET: bucket }
  const use = () => {
    useLocalEnvironment(environment)
    process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
    process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
    process.env.IMPORT_SETTLE_MS_OVERRIDE = String(options.settleMs ?? 0)
  }
  use()

  // A module graph of this deployment's own, whose clients hold this
  // deployment's endpoints. Without the reset the second deployment's handlers
  // would be the first one's, writing into the first one's bucket.
  vi.resetModules()
  vi.doMock('../../shared/constants', async () => ({
    ...(await vi.importActual<Record<string, unknown>>('../../shared/constants')),
    PURGE_ENABLED: true,
  }))
  const { handler: objects } = (await import('../objects/handler')) as unknown as { handler: Handler }
  const { handler: artifacts } = (await import('../artifacts/handler')) as unknown as { handler: Handler }
  const { runExport } = (await import('../export/handler')) as unknown as { runExport: RunExport }
  const { runImport } = (await import('./handler')) as unknown as { runImport: RunImport }
  const backfill = (await import('../backfill/handler')) as unknown as {
    runBackfill: RunPhase
    runFindingIndexBackfill: RunPhase
    runDueDateBackfill: RunPhase
  }
  const { runCleanupJob } = (await import('../shared/cleanup')) as unknown as { runCleanupJob: RunCleanupJob }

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
        memberId: owner,
        cognitoSub: owner,
        role: 'admin',
        status: 'active',
        displayName: `Owner of ${name}`,
        email: `${name}@example.com`,
        createdAt: now,
        updatedAt: now,
      },
    }),
  )
  // As `bootstrap` leaves it: a ref of its own and nothing the archive decides.
  await db.send(
    new PutCommand({
      TableName: tableName('Workspace', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        workspaceRef: `ref-${suffix}`,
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

  if (options.backfillSettled) {
    await db.send(
      new PutCommand({
        TableName: tableName('BackfillState', suffix),
        Item: {
          phase: BACKFILL_COMPLETE_PHASE,
          finishedAt: new Date(Date.now() - SWEEP_GRACE_MS - 60_000).toISOString(),
          updatedAt: now,
        },
      }),
    )
  }

  const openJobs = async () => {
    const { Items } = await db.send(
      new QueryCommand({
        TableName: tableName('CleanupJob', suffix),
        KeyConditionExpression: 'jobPk = :pk',
        ExpressionAttributeValues: { ':pk': cleanupOpenPk(WORKSPACE_ID) },
        ConsistentRead: true,
      }),
    )
    return (Items ?? []) as Record<string, unknown>[]
  }

  const wrap =
    <T>(run: (...args: never[]) => Promise<T>) =>
    async (...args: never[]): Promise<T> => {
      use()
      return run(...args)
    }

  return {
    name,
    suffix,
    bucket,
    owner,
    db,
    fake,
    proxy,
    bytes,
    use,
    call: (fieldName, args) => {
      use()
      return objects({ typeName: 'Mutation', fieldName, arguments: args, identity: { sub: owner } })
    },
    query: (fieldName, args) => {
      use()
      return objects({ typeName: 'Query', fieldName, arguments: args, identity: { sub: owner } })
    },
    askArtifacts: (fieldName, args) => {
      use()
      return artifacts({ typeName: 'Mutation', fieldName, arguments: args, identity: { sub: owner } })
    },
    runExport: wrap(runExport) as RunExport,
    runImport: wrap(runImport) as RunImport,
    runBackfill: async () => {
      use()
      for (let round = 0; round < 50; round += 1) {
        const deadline = Date.now() + 60_000
        const blobs = await backfill.runBackfill(deadline)
        const findings = await backfill.runFindingIndexBackfill(deadline)
        const dates = await backfill.runDueDateBackfill(deadline)
        if (blobs.complete && findings.complete && dates.complete) return
      }
      throw new Error(`the backfill of ${name} did not finish in 50 invocations`)
    },
    /** A purge carried all the way through, request and worker, as the export fixture does it. */
    purgeCompletely: async (objectId: string) => {
      use()
      await objects({
        typeName: 'Mutation',
        fieldName: 'purgeObject',
        arguments: { objectId },
        identity: { sub: owner },
      })
      for (let round = 0; round < 20; round += 1) {
        use()
        const [job] = (await openJobs()).filter((row) => row.objectId === objectId)
        if (!job) return
        await db.send(
          new UpdateCommand({
            TableName: tableName('CleanupJob', suffix),
            Key: { jobPk: cleanupOpenPk(WORKSPACE_ID), jobId: job.jobId },
            UpdateExpression: 'SET leaseUntil = :past',
            ExpressionAttributeValues: { ':past': '2020-01-01T00:00:00.000Z' },
          }),
        )
        await runCleanupJob(
          db,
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
    },
    table: (model) => tableName(model, suffix),
    close: async () => {
      await dropTables(client, suffix)
      await fake.close()
      await proxy.close()
    },
  }
}

// ---------------------------------------------------------------------------
// Writing the source workspace, the way writers do
// ---------------------------------------------------------------------------

export const note = async (d: Deployment, title: string, content: string, tags: string[] = []) =>
  (await d.call('createObject', { kind: 'note', title, content, tags })) as unknown as Written

export const task = async (
  d: Deployment,
  title: string,
  args: { status?: string; dueAt?: string; tags?: string[] } = {},
) => (await d.call('createObject', { kind: 'task', title, content: `do ${title}`, ...args })) as unknown as Written

export const directory = async (d: Deployment, title: string, parentObjectId = 'root') =>
  (await d.call('createNode', { kind: 'directory', parentObjectId, title })) as unknown as Written

export const fileNode = async (d: Deployment, title: string, parentObjectId: string, unlisted = false) =>
  (await d.call('createNode', { kind: 'file', parentObjectId, title, unlisted })) as unknown as Written

export const dropFile = async (
  d: Deployment,
  title: string,
  body: string,
  retention: 'ephemeral' | 'permanent' = 'permanent',
) =>
  (await d.call('putFile', {
    name: title,
    contentBase64: Buffer.from(body).toString('base64'),
    declaredMimeType: 'text/plain',
    retention,
  })) as unknown as Written

/** New bytes for an existing file: initiate, PUT, complete. The only Replace there is. */
export const upload = async (d: Deployment, file: Written, body: string): Promise<Written> => {
  const checksumSha256 = createHash('sha256').update(body).digest('base64')
  const initiated = (await d.askArtifacts('initiateUpload', {
    objectId: file.objectId,
    size: Buffer.byteLength(body),
    checksumSha256,
    declaredMimeType: 'text/plain',
    retention: 'permanent',
  })) as unknown as { artifactId: string }
  await d.bytes.send(
    new PutObjectCommand({
      Bucket: d.bucket,
      Key: `pending/${initiated.artifactId}`,
      Body: body,
      ChecksumSHA256: checksumSha256,
    }),
  )
  const completed = await d.askArtifacts('completeUpload', {
    artifactId: initiated.artifactId,
    objectId: file.objectId,
    expectedRevisionId: file.revisionId,
  })
  return { objectId: file.objectId, revisionId: String(completed.revisionId) }
}

// ---------------------------------------------------------------------------
// Moving an archive between the two, and reading the result
// ---------------------------------------------------------------------------

/** The files under a prefix as `aws s3 sync` would bring them home. */
export const filesUnder = (d: Deployment, prefix: string): Map<string, Buffer> => {
  const files = new Map<string, Buffer>()
  for (const key of d.fake.keys()) {
    if (!key.startsWith(prefix)) continue
    const current = d.fake.versions(key).at(-1)
    if (current && !current.deleteMarker) files.set(key.slice(prefix.length), current.body)
  }
  return files
}

export const archiveOf = (d: Deployment, exportId: string): Map<string, Buffer> =>
  filesUnder(d, `exports/${exportId}/`)

export const versionsUnder = (d: Deployment, prefix: string): number =>
  d.fake
    .keys()
    .filter((key) => key.startsWith(prefix))
    .reduce((n, key) => n + d.fake.versions(key).length, 0)

/**
 * The archive, into the destination's bucket, exactly as `aws s3 sync` would
 * leave it — the export's own `progress.json` included, because that is what a
 * person syncing a directory ends up copying.
 */
export const placeArchive = async (
  files: ReadonlyMap<string, Buffer>,
  into: Deployment,
  importId: string,
): Promise<void> => {
  for (const [path, data] of files) {
    await into.bytes.send(
      new PutObjectCommand({ Bucket: into.bucket, Key: `imports/${importId}/${path}`, Body: data }),
    )
  }
}

export const json = <T = Record<string, unknown>>(files: ReadonlyMap<string, Buffer>, path: string): T =>
  JSON.parse(files.get(path)!.toString('utf8')) as T

/**
 * Takes every backfill flag down, so that the next run is a real recount.
 *
 * A purge insists the `ObjectBlob` flag is up and settled, so a source
 * workspace that contains a purged file has that flag up before it is built —
 * and a backfill that finds a flag up does nothing at all. Clearing the rows
 * afterwards is what lets the tallies on both sides of a round trip be two
 * recounts rather than a live count against a rebuilt one.
 */
export const clearBackfillState = async (d: Deployment): Promise<void> => {
  d.use()
  for (const row of await scanAll(d, 'BackfillState')) {
    await d.db.send(
      new DeleteCommand({ TableName: d.table('BackfillState'), Key: { phase: String(row.phase) } }),
    )
  }
}

/**
 * What `describeWorkspace` leaves on the row, put there directly.
 *
 * That resolver is in another function, and what these suites are about is
 * whether the five fields survive a round trip rather than which mutation wrote
 * them. An export also refuses a workspace whose purpose is not `personal`, so
 * every source needs this before it can be exported at all.
 */
export const describeWorkspaceRow = async (
  d: Deployment,
  fields: { label: string; purpose: string; projectScope: string[] },
): Promise<void> => {
  d.use()
  await d.db.send(
    new UpdateCommand({
      TableName: d.table('Workspace'),
      Key: { workspaceId: WORKSPACE_ID },
      UpdateExpression:
        'SET label = :label, purpose = :purpose, projectScope = :scope, describedBy = :by, describedAt = :at',
      ExpressionAttributeValues: {
        ':label': fields.label,
        ':purpose': fields.purpose,
        ':scope': fields.projectScope,
        ':by': d.owner,
        ':at': new Date().toISOString(),
      },
    }),
  )
}

/**
 * Lets go of the lease a killed invocation left behind, as time would.
 *
 * An invocation that returns — finished, out of budget, refused — hands its
 * lease back on the way out, so the next one need not wait. One that is *killed*
 * cannot, and the next invocation is refused until the twenty minutes are up.
 * A test that injects a failure broad enough to catch the hand-back itself is
 * simulating exactly that, so it waits the window out here rather than in real
 * time.
 */
export const expireLease = async (d: Deployment): Promise<void> => {
  d.use()
  await d.db.send(
    new UpdateCommand({
      TableName: d.table('Workspace'),
      Key: { workspaceId: WORKSPACE_ID },
      UpdateExpression: 'REMOVE transferLeaseUntil, transferLeaseOwner',
      ConditionExpression: 'attribute_exists(transferId)',
    }),
  )
}

export const workspaceRow = async (d: Deployment) => {
  d.use()
  return (
    await d.db.send(
      new GetCommand({ TableName: d.table('Workspace'), Key: { workspaceId: WORKSPACE_ID }, ConsistentRead: true }),
    )
  ).Item as Record<string, unknown> | undefined
}

export const scanAll = async (d: Deployment, model: string): Promise<Record<string, unknown>[]> => {
  d.use()
  const rows: Record<string, unknown>[] = []
  let startKey: Record<string, unknown> | undefined
  do {
    const page = await d.db.send(new ScanCommand({ TableName: d.table(model), ExclusiveStartKey: startKey }))
    rows.push(...((page.Items ?? []) as Record<string, unknown>[]))
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (startKey)
  return rows
}

/** Invokes until complete, as an operator would, and says how many invocations it took. */
export const exportToCompletion = async (
  d: Deployment,
  deadline: () => number = () => Date.now() + 60_000,
): Promise<{ exportId: string; invocations: number; last: ExportResult }> => {
  let last = await d.runExport({ mode: 'export' }, deadline())
  let invocations = 1
  while (!last.complete) {
    if (invocations > 500) throw new Error('the export did not finish in 500 invocations')
    last = await d.runExport({ mode: 'export', exportId: last.exportId }, deadline())
    invocations += 1
  }
  return { exportId: last.exportId, invocations, last }
}

export const deleteToCompletion = async (d: Deployment, exportId: string): Promise<ExportResult> => {
  let last: ExportResult
  let invocations = 0
  do {
    last = await d.runExport({ mode: 'delete', exportId }, Date.now() + 60_000)
    invocations += 1
    if (invocations > 500) throw new Error('the delete did not finish in 500 invocations')
  } while (!last.complete)
  return last
}

export const importToCompletion = async (
  d: Deployment,
  importId: string,
  deadline: () => number = () => Date.now() + 60_000,
): Promise<{ invocations: number; last: ImportResult }> => {
  let invocations = 0
  let last: ImportResult
  do {
    last = await d.runImport({ importId }, deadline())
    invocations += 1
    if (invocations > 1000) throw new Error('the import did not finish in 1000 invocations')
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

// ---------------------------------------------------------------------------
// Comparing two archives
// ---------------------------------------------------------------------------

/**
 * What "the same workspace" means across a round trip.
 *
 * Two things in an archive legitimately differ on the far side and are put to
 * one side here rather than asserted on:
 *
 * - **Every actor id.** An import writes the whole archive as the destination's
 *   owner, deliberately, because the ids in it belong to a user pool that is not
 *   this one. So `createdByActorId`, `lastEditedByActorId`, `redactedByActorId`,
 *   an audit row's `actorId` and `workspace.describedBy` are each replaced with
 *   the same marker on both sides — which checks that the field is *there* on
 *   both, and that it names the deployment's own owner, without asking the two
 *   deployments to share an id.
 * - **An S3 version id.** The bytes are copied into a different bucket and come
 *   back with a version of their own. The `sha256` beside it is the claim that
 *   matters, and it is compared.
 *
 * Nothing else is normalised. Ids, timestamps, chains, tags, facets, child
 * counts, the names of the files under `bytes/` — all of those are compared as
 * they are.
 */
export const ACTOR = '<owner>'

/**
 * One tag with its actor named `<owner>`, having first insisted that it is this
 * deployment's owner it names.
 *
 * `userId:` is on every object, `user:` says who holds a task and `finishedBy:`
 * who finished one, and all three are built out of a member id — so they are
 * actor fields stored as strings and are normalised exactly as the actor fields
 * beside them. The insistence is the assertion: a destination whose tags still
 * carried the *source's* member id would compare equal to the source under a
 * plain replacement, which is the bug this is here to catch.
 */
export const normaliseActorTag = (tag: string, owner: string): string => {
  const prefix = actorTagPrefix(tag)
  if (prefix === undefined) return tag
  const named = tag.slice(prefix.length)
  if (named !== owner) throw new Error(`tag ${tag} names ${named}, not this deployment's owner ${owner}`)
  return `${prefix}${ACTOR}`
}

const normaliseActors = (value: unknown, owner: string): unknown => {
  if (Array.isArray(value)) return value.map((item) => normaliseActors(item, owner))
  if (!value || typeof value !== 'object') return value
  const row = { ...(value as Record<string, unknown>) }
  for (const field of ['createdByActorId', 'lastEditedByActorId', 'redactedByActorId', 'actorId', 'describedBy']) {
    if (row[field] !== undefined) {
      if (row[field] !== owner) throw new Error(`${field} is ${String(row[field])}, not this deployment's owner`)
      row[field] = ACTOR
    }
  }
  if (Array.isArray(row.tags)) {
    row.tags = (row.tags as unknown[]).map((tag) => normaliseActorTag(String(tag), owner))
  }
  if (row.artifact && typeof row.artifact === 'object') {
    const artifact = { ...(row.artifact as Record<string, unknown>) }
    delete artifact.versionId
    row.artifact = artifact
  }
  for (const [key, nested] of Object.entries(row)) {
    if (key === 'artifact' || key === 'tags') continue
    if (nested && typeof nested === 'object') row[key] = normaliseActors(nested, owner)
  }
  return row
}

export const comparable = (files: ReadonlyMap<string, Buffer>, path: string, owner: string): unknown =>
  normaliseActors(json<unknown>(files, path), owner)

// ---------------------------------------------------------------------------
// The destination, as a whole, so two runs of the same import can be compared
// ---------------------------------------------------------------------------

/** Tables an import writes. `BackfillState` is left out: nothing here runs a backfill. */
const IMPORTED_TABLES = [
  'Object',
  'ObjectRevision',
  'TaskFacet',
  'FileFacet',
  'ObjectTag',
  'FindingCurrent',
  'Artifact',
  'ObjectBlob',
  'AuditEvent',
] as const

/**
 * Everything an import left behind, in a form two runs can be compared in.
 *
 * Three things differ between two runs of the same import and say nothing about
 * whether they ended up the same: the S3 version ids of bytes copied afresh, the
 * moment a reservation was made, and how long it was made for. Everything else
 * — every row of every table an import writes, and every key in the bucket with
 * the hash of what is under it — is compared exactly.
 */
export const snapshot = async (d: Deployment): Promise<Record<string, unknown>> => {
  const scrub = (row: Record<string, unknown>): Record<string, unknown> => {
    const copy = { ...row }
    delete copy.versionId
    delete copy.artifactVersionId
    if (copy.__typename === 'ObjectBlob') {
      delete copy.createdAt
      delete copy.reservedUntil
    }
    // The root directory is the destination's own, made when it was
    // bootstrapped, so its timestamps say when this deployment was made rather
    // than anything about the import. Its child count is not scrubbed: that one
    // the import does move.
    if (copy.objectId === 'root') {
      delete copy.createdAt
      delete copy.updatedAt
    }
    return copy
  }
  const sorted = (rows: Record<string, unknown>[]) =>
    rows.map(scrub).map((row) => JSON.stringify(row, Object.keys(row).sort())).sort()

  const state: Record<string, unknown> = {}
  for (const model of IMPORTED_TABLES) state[model] = sorted(await scanAll(d, model))

  const workspace = (await workspaceRow(d)) ?? {}
  state.Workspace = {
    label: workspace.label,
    purpose: workspace.purpose,
    projectScope: workspace.projectScope,
    describedBy: workspace.describedBy,
    describedAt: workspace.describedAt,
    transferId: workspace.transferId,
    transferPhase: workspace.transferPhase,
  }

  const bytes: Record<string, string> = {}
  for (const key of d.fake.keys()) {
    if (!/^(committed|ephemeral|content)\//.test(key)) continue
    const current = d.fake.versions(key).at(-1)
    if (current && !current.deleteMarker) bytes[key] = createHash('sha256').update(current.body).digest('hex')
  }
  state.bytes = bytes
  return state
}
