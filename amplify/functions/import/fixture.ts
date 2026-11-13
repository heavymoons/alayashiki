/**
 * Deployments in one process, so that an archive can actually be carried from
 * one to another.
 *
 * A round trip is the only test that can say an import restored a workspace
 * rather than merely written rows that look plausible, and it needs a source to
 * export from and a destination to import into — different tables, different
 * bucket, different owner. The handlers build their DynamoDB and S3 clients when
 * their module loads, from the environment, so "a deployment" here is a module
 * graph of its own: `vi.resetModules()` between them, and each one's handlers
 * keep the clients they were built with. Table names are read per call rather
 * than at load, so those are swapped by `use()` before every call.
 *
 * Everything a source contains is written by the page fields that write it in
 * production, through the objects handler. A round trip against hand-made rows
 * would be a round trip against the test's idea of what a writer leaves
 * behind. The export suites use one deployment of the same kind.
 */
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { vi } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { verifyArchive } from '../../shared/export-format'
import type { VerifyResult } from '../../shared/export-format'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'
import type { ExportEvent, ExportResult } from '../export/handler'
import type { ImportEvent, ImportResult } from './handler'

type Handler = (event: unknown) => Promise<Record<string, unknown>>
type RunExport = (event: ExportEvent, deadline: number) => Promise<ExportResult>
type RunImport = (event: ImportEvent, deadline: number) => Promise<ImportResult>
type Converge = (client: DynamoDBDocumentClient, pageId: string) => Promise<{ outcome: string }>

export type Written = { pageId: string; revisionId: string; issueNumber?: number }

export type Deployment = {
  name: string
  suffix: string
  bucket: string
  owner: string
  db: DynamoDBDocumentClient
  fake: FakeS3
  proxy: DdbProxy
  /** A client for this deployment's fake bucket. */
  bytes: S3Client
  /** Points the table names and the endpoints at this deployment. Called before every call. */
  use: () => void
  call: (fieldName: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
  query: (fieldName: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
  runExport: RunExport
  runImport: RunImport
  /** Brings one page's keyword rows up to its current revision, as the reconcile sweep would. */
  converge: (pageId: string) => Promise<string>
  table: (model: string) => string
  close: () => Promise<void>
}

/**
 * One deployment: its tables, its bucket, its owner, and its own copy of every
 * handler a suite drives.
 */
export const startDeployment = async (
  name: string,
  owner: string,
  options: {
    /**
     * How long an import waits, after taking the hold, for writers that were
     * already running to stop.
     *
     * Zero here, and in every suite but the one that is about the wait itself.
     * `IMPORT_SETTLE_MS` is twice the life of a writing request, which is a
     * minute of wall clock; a suite that sat out a minute per import would be
     * spending real time proving something it is not testing.
     */
    settleMs?: number
  } = {},
): Promise<Deployment> => {
  const suffix = `${name}${Date.now()}`
  const bucket = `alayashiki-${name.toLowerCase()}-test`
  const client = localClient()
  const db = DynamoDBDocumentClient.from(client)
  await createTables(client, suffix)
  const fake = await startFakeS3(bucket)
  const proxy = await startDdbProxy(LOCAL_ENDPOINT)

  // One bucket for both, as the deployment has: archives under `exports/` and
  // `imports/`, page files under `files/`.
  const environment = { ...tableEnvironment(suffix), ARTIFACT_BUCKET: bucket, FILES_BUCKET: bucket }
  const use = () => {
    useLocalEnvironment(environment)
    process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
    process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
    process.env.IMPORT_SETTLE_MS_OVERRIDE = String(options.settleMs ?? 0)
    // Room for a shared, loaded DynamoDB Local when the counts are compared (#178).
    process.env.COMMENTS_SINCE_BODY_DEADLINE_MS_OVERRIDE = '30000'
  }
  use()

  // A module graph of this deployment's own, whose clients hold this
  // deployment's endpoints. Without the reset the second deployment's handlers
  // would be the first one's, writing into the first one's bucket.
  vi.resetModules()
  const { handler: objects } = (await import('../objects/handler')) as unknown as { handler: Handler }
  const { runExport } = (await import('../export/handler')) as unknown as { runExport: RunExport }
  const { runImport } = (await import('./handler')) as unknown as { runImport: RunImport }
  const { convergeKeywords } = (await import('../shared/pages')) as unknown as { convergeKeywords: Converge }
  const writer = DynamoDBDocumentClient.from(localClient(proxy.endpoint))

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
    runExport: wrap(runExport) as RunExport,
    runImport: wrap(runImport) as RunImport,
    converge: async (pageId) => {
      use()
      return (await convergeKeywords(writer, pageId)).outcome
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
// Writing pages, the way the page fields do
// ---------------------------------------------------------------------------

export const createPage = async (d: Deployment, title: string, content: string, type = 'document') =>
  (await d.call('writePage', { title, content, type })) as unknown as Written

export const editPage = async (
  d: Deployment,
  page: Written,
  args: {
    content?: string
    title?: string
    type?: string
    status?: string
    resolvesComments?: string[]
    comment?: string
  },
) => {
  const written = (await d.call('writePage', {
    pageId: page.pageId,
    expectedRevisionId: page.revisionId,
    ...args,
  })) as unknown as Written
  return { ...written, pageId: page.pageId }
}

export const commentOn = async (d: Deployment, pageId: string, body: string, status?: string) =>
  String((await d.call('commentOnPage', { pageId, body, ...(status ? { status } : {}) })).commentSk)

export const setStatus = (d: Deployment, pageId: string, status: string) =>
  d.call('setPageStatus', { pageId, status })

export const setCommentStatus = (d: Deployment, pageId: string, commentSks: string[], status: string) =>
  d.call('setCommentStatus', { pageId, commentSks, status })

export const deletePage = (d: Deployment, page: Written) =>
  d.call('deletePage', { pageId: page.pageId, expectedRevisionId: page.revisionId })

export type Uploaded = { fileId: string; pageId: string }

/**
 * A file on a page, the way an agent adds one: `requestFileUpload`, then the
 * `PUT` with the headers it named. `confirm` then asks `fileUrl`, which is what
 * moves the row to `ready`; without it the row stays `pending` with its bytes
 * in place. `send: false` stops after the request — a pending row with no bytes.
 */
export const uploadFile = async (
  d: Deployment,
  pageId: string,
  name: string,
  body: Buffer,
  options: { contentType?: string; send?: boolean; confirm?: boolean } = {},
): Promise<Uploaded> => {
  const upload = (await d.call('requestFileUpload', {
    pageId,
    name,
    sizeBytes: body.length,
    ...(options.contentType ? { contentType: options.contentType } : {}),
  })) as unknown as Uploaded & { uploadUrl: string; uploadHeaders: { name: string; value: string }[] }
  if (options.send === false) return { fileId: upload.fileId, pageId }
  const sent = await fetch(upload.uploadUrl, {
    method: 'PUT',
    headers: Object.fromEntries(
      upload.uploadHeaders.filter((header) => header.name !== 'Content-Length').map((h) => [h.name, h.value]),
    ),
    body: new Uint8Array(body),
  })
  if (!sent.ok) throw new Error(`the upload of ${name} answered ${sent.status}`)
  if (options.confirm !== false) await d.query('fileUrl', { fileId: upload.fileId })
  return { fileId: upload.fileId, pageId }
}

/** The bytes at `files/{fileId}` in a deployment's bucket, as its current version has them. */
export const fileBytes = (d: Deployment, fileId: string): Buffer | undefined => {
  const current = d.fake.versions(`files/${fileId}`).at(-1)
  return current && !current.deleteMarker ? current.body : undefined
}

/** What `describeWorkspace` leaves on the row; an export refuses a workspace that is not personal. */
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

// ---------------------------------------------------------------------------
// Moving an archive between deployments, and reading the result
// ---------------------------------------------------------------------------

/** The files under a prefix as `aws s3 sync` would bring them home: the current version of every key. */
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

export const verifyFiles = (files: ReadonlyMap<string, Buffer>): Promise<VerifyResult> =>
  verifyArchive(async (path) => files.get(path))

/**
 * Lets go of the lease a killed invocation left behind, as time would.
 *
 * An invocation that returns hands its lease back on the way out; one that is
 * *killed* cannot, and the next invocation is refused until the window is up.
 * A test that injects a failure broad enough to catch the hand-back itself is
 * simulating exactly that, so it waits the window out here.
 */
export const expireLease = async (d: Deployment): Promise<void> => {
  d.use()
  await d.db
    .send(
      new UpdateCommand({
        TableName: d.table('Workspace'),
        Key: { workspaceId: WORKSPACE_ID },
        UpdateExpression: 'REMOVE transferLeaseUntil, transferLeaseOwner',
        ConditionExpression: 'attribute_exists(transferId)',
      }),
    )
    .catch((error: unknown) => {
      // No hold, so no lease to wait out.
      if (!(error instanceof Error && error.name === 'ConditionalCheckFailedException')) throw error
    })
}

/** A live lease under somebody else's name: an invocation killed without handing it back. */
export const leaveALeaseBehind = async (d: Deployment, until: string): Promise<string> => {
  const owner = `killed-invocation-${until}`
  await d.db.send(
    new UpdateCommand({
      TableName: d.table('Workspace'),
      Key: { workspaceId: WORKSPACE_ID },
      UpdateExpression: 'SET transferLeaseUntil = :until, transferLeaseOwner = :owner',
      ConditionExpression: 'attribute_exists(transferId)',
      ExpressionAttributeValues: { ':until': until, ':owner': owner },
    }),
  )
  return owner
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
    const page = await d.db.send(
      new ScanCommand({ TableName: d.table(model), ExclusiveStartKey: startKey, ConsistentRead: true }),
    )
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
    if (invocations > 2000) throw new Error('the export did not finish in 2000 invocations')
    last = await d.runExport({ mode: 'export', exportId: last.exportId }, deadline())
    invocations += 1
  }
  return { exportId: last.exportId, invocations, last }
}

/** Invokes one export, by id, until it says it is done. */
export const exportOnFrom = async (
  d: Deployment,
  exportId: string,
  deadline: () => number = () => Date.now() + 60_000,
): Promise<{ invocations: number; last: ExportResult }> => {
  for (let invocation = 1; invocation <= 2000; invocation += 1) {
    const last = await d.runExport({ mode: 'export', exportId }, deadline())
    if (last.complete) return { last, invocations: invocation }
  }
  throw new Error('the export did not finish')
}

export const deleteToCompletion = async (
  d: Deployment,
  exportId: string,
  deadline: () => number = () => Date.now() + 60_000,
): Promise<{ invocations: number; last: ExportResult }> => {
  let invocations = 0
  let last: ExportResult
  do {
    last = await d.runExport({ mode: 'delete', exportId }, deadline())
    invocations += 1
    if (invocations > 2000) throw new Error('the delete did not finish in 2000 invocations')
  } while (!last.complete)
  return { invocations, last }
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
    if (invocations > 5000) throw new Error('the import did not finish in 5000 invocations')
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
// Comparing two sides
// ---------------------------------------------------------------------------

export const ACTOR = '<owner>'

/**
 * A value with every mention of a deployment's owner named `<owner>`, having
 * first insisted that no other member is mentioned.
 *
 * An import writes the whole archive as the destination's owner, deliberately,
 * because the ids in it belong to a user pool that is not this one. So the two
 * sides of a round trip are compared with each side's owner replaced by the
 * same marker — which checks that the field is *there* on both, and that it
 * names that deployment's own owner, without asking the two to share an id.
 * Nothing else is normalised.
 */
export const normalise = (value: unknown, owner: string): unknown => {
  if (Array.isArray(value)) return value.map((item) => normalise(item, owner))
  if (typeof value === 'string') return value === owner ? ACTOR : value
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, nested]) => [key, normalise(nested, owner)]),
  )
}

export const comparable = (files: ReadonlyMap<string, Buffer>, path: string, owner: string): unknown =>
  normalise(json<unknown>(files, path), owner)

/** The tables an import writes. */
export const IMPORTED_TABLES = [
  'Page',
  'PageName',
  'PageRevision',
  'PageKeyword',
  'Comment',
  'KeywordStat',
  'Sequence',
  'PageFile',
] as const

/**
 * Everything an import left behind, in a form two runs can be compared in:
 * every row of every table it writes, sorted, and what the workspace calls
 * itself. Two imports of one archive by owners of the same id must leave the
 * same rows exactly, however many times either was interrupted.
 */
export const snapshot = async (d: Deployment): Promise<Record<string, unknown>> => {
  const sorted = (rows: Record<string, unknown>[]) =>
    rows.map((row) => JSON.stringify(row, Object.keys(row).sort())).sort()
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
  }
  return state
}
