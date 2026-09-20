import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb'
import { createHash } from 'node:crypto'

import {
  IMPORT_SETTLE_MS,
  MAX_TRANSACT_ACTIONS,
  RESERVATION_MS,
  ROOT_OBJECT_ID,
  WORKSPACE_ID,
} from '../../shared/constants'
import type { ObjectKind, TaskStatus, TransferPhase } from '../../shared/constants'
import { findingIndexFits, findingKeysOf } from '../../shared/decisions'
import {
  AUDIT_PATH,
  FORMAT_VERSION,
  MANIFEST_PATH,
  WORKSPACE_PATH,
  bytesPath,
  objectPath,
  verifyArchive,
} from '../../shared/export-format'
import type {
  ArchiveAuditEvent,
  ArchiveObject,
  ArchiveRevision,
  ArchiveWorkspace,
  Manifest,
} from '../../shared/export-format'
import { newId, snippetOf } from '../../shared/ids'
import {
  actorPk,
  actorSk,
  blobExpiryPk,
  blobStatePk,
  findingCurrentPk,
  kindTitlePk,
  kindUpdatedPk,
  kindUpdatedSk,
  normalizeName,
  parentNamePk,
  parentNameSk,
  statusDuePk,
  statusDueSk,
  tagPk,
  tagSk,
  workspaceObjectId,
  wsUpdatedPk,
  wsUpdatedSk,
} from '../../shared/keys'
import { epochSeconds } from '../../shared/retention'
import {
  acquireTransferHold,
  advanceTransferHold,
  releaseTransferHold,
  releaseUnstartedImport,
  standDownTransferLease,
  transferLease,
  transferLeaseUntil,
} from '../shared/transfer'
import { rewriteActorTags } from './actors'
import { PRESENT, blobStep, commitStep, orderObjects, rowStep } from './replay'
import type { Expected } from './replay'

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const s3 = new S3Client({})

/**
 * Taking an archive back into a deployment that has nothing in it.
 *
 * **What makes it safe to run twice.** No journal. Every key this writes is
 * derived from an id the archive carries, and the deployment it writes into was
 * empty and is held, so nothing else can name those keys. Before each step it
 * reads what is actually there, strongly, builds what it would have written, and
 * goes on only when the two are identical; anything else stops the run. The
 * rules for that comparison are in `replay.ts`, once, so the table in the plan
 * and the code cannot drift apart.
 *
 * **What a restart reads to learn where it was.** The phase on the transfer
 * hold, never the archive — the archive is what the last step deletes.
 * `importing` needs the archive back if it has gone, and says so rather than
 * calling a half-restored deployment finished; `cleanup` carries on emptying
 * whether or not anything is left to empty.
 *
 * **Why the order within an object is what it is.** Bytes are reserved before
 * they are put, because the sweep only walks `committed/` and a version nothing
 * names under that prefix is a version nothing will ever collect. The `Artifact`
 * rows that describe those bytes go in beside them, for the same reason and one
 * more: there is no bound on how many a much-replaced file has, and anything
 * unbounded has to be outside the transaction below. Revisions come next, oldest
 * first, so a chain is never briefly broken. The commit — the object row, its
 * facet, its tags, its finding rows and the tick on its parent's child count —
 * is one transaction, and that transaction is the object's completion point.
 *
 * **Who wrote all of it.** The owner of this deployment, for every actor the
 * archive records — in the actor fields and equally in the three tag namespaces
 * that are a member id by another name (`actors.ts`). The originals are in the
 * manifest and stay there; there is nowhere in a new user pool for them to
 * resolve to.
 */

/** How long one invocation works before stopping at the next object. */
const BUDGET_MS = 13 * 60 * 1000

/** One listing's worth of versions to delete, before asking again from the start. */
const DELETE_PAGE = 1000

/** Object files read per invocation of the ordering pass before the place is saved. */
const ORDER_PAGE = 50

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

const bucket = (): string => table('ARTIFACT_BUCKET')

/**
 * The ids this accepts.
 *
 * An id is spliced into the prefix the archive is read from and the prefix the
 * last step empties, so one containing a slash would read — and then delete —
 * somewhere else entirely.
 */
const IMPORT_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/

const prefixOf = (importId: string): string => `imports/${importId}/`

/**
 * Where an import keeps its place, and why it is not called `progress.json`.
 *
 * An archive arrives by `aws s3 sync` from a directory somebody synced out of
 * `exports/{exportId}/`, and the export's own `progress.json` is in there. Under
 * that name this would read the export's place as its own on the very first
 * invocation. The manifest does not list either file, so a name of its own costs
 * nothing and removes the collision entirely.
 */
const PROGRESS = 'import-progress.json'

export type ImportEvent = { mode?: string; importId?: string }

export type ImportResult = {
  complete: boolean
  importId: string
  phase: string
  /** Where an unfinished import stopped: `settling`, `order`, `objects`, `finish` or `cleanup`. */
  step?: string
  /**
   * When the settling window closes, on a reply that stopped inside it. Nothing
   * has been read or written, the hold is kept, and invoking again after this
   * moment carries on.
   */
  settlingUntil?: string
  objectsWritten?: number
  counts?: ImportCounts
  versionsDeleted?: number
  released?: boolean
}

type ImportCounts = {
  objects: number
  revisions: number
  bytes: number
  artifacts: number
  auditEvents: number
  expiredBytes: number
}

const zeroCounts = (): ImportCounts => ({
  objects: 0,
  revisions: 0,
  bytes: 0,
  artifacts: 0,
  auditEvents: 0,
  expiredBytes: 0,
})

/**
 * The three ways an invocation ends without doing what was asked.
 *
 * - **refused**: nothing was taken and nothing was written. The condition is
 *   about the deployment or the archive, and fixing it is what to do next.
 * - **conflict**: what is already there is not what this import would write, or
 *   the archive it needs has gone. The hold stays exactly as it was, because a
 *   half-restored deployment is still a deployment a purge must not run in.
 * - **failed**: the archive said something this will not paper over.
 */
const refuse = (reason: string, detail: Record<string, unknown> = {}): Error => {
  console.error(JSON.stringify({ event: 'import.refused', reason, ...detail }))
  return new Error(`import refused: ${reason}`)
}

const conflict = (reason: string, detail: Record<string, unknown> = {}): Error => {
  console.error(JSON.stringify({ event: 'import.conflict', reason, ...detail }))
  return new Error(`import conflict: ${reason}`)
}

const failure = (reason: string, detail: Record<string, unknown> = {}): Error => {
  console.error(JSON.stringify({ event: 'import.failed', reason, ...detail }))
  return new Error(`import failed: ${reason}`)
}

const errorName = (error: unknown): string => (error instanceof Error ? error.name : String(error))

const httpStatus = (error: unknown): number | undefined =>
  (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata?.httpStatusCode

const isNotFound = (error: unknown): boolean =>
  ['NoSuchKey', 'NotFound', 'NoSuchVersion'].includes(errorName(error)) || httpStatus(error) === 404

const isConditionFailed = (error: unknown): boolean =>
  errorName(error) === 'ConditionalCheckFailedException'

const isTransactionCancelled = (error: unknown): boolean =>
  errorName(error) === 'TransactionCanceledException'

/** Drops the keys whose value is `undefined`, so an absent field is absent from the row. */
const compact = <T extends Record<string, unknown>>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T

// ---------------------------------------------------------------------------
// The hold, and what the deployment has to look like
// ---------------------------------------------------------------------------

const readWorkspace = async (): Promise<Record<string, unknown> | undefined> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: table('WORKSPACE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID },
      ConsistentRead: true,
    }),
  )
  return Item as Record<string, unknown> | undefined
}

const holdOf = (workspace: Record<string, unknown> | undefined) =>
  workspace?.transferId
    ? {
        transferId: String(workspace.transferId),
        transferKind: String(workspace.transferKind ?? ''),
        transferPhase: String(workspace.transferPhase ?? ''),
        transferSince: String(workspace.transferSince ?? ''),
        transferLeaseUntil: workspace.transferLeaseUntil
          ? String(workspace.transferLeaseUntil)
          : undefined,
        transferLeaseOwner: workspace.transferLeaseOwner
          ? String(workspace.transferLeaseOwner)
          : undefined,
      }
    : undefined

/**
 * Takes this invocation's claim to be the one writing, in the phase it is
 * writing in.
 *
 * Both of an import's phases write — rows and bytes while `importing`, the
 * archive's own deletion while `cleanup` — so both are leased. A second
 * invocation of the same import that arrives while the first is still inside
 * its lease is refused **before it writes anything**, which is the point: two
 * invocations reserving the same blob key, or two emptying the same prefix, are
 * races the lease exists to stop rather than to clean up after.
 */
const takeLease = async (importId: string, owner: string, phase: TransferPhase): Promise<void> => {
  const at = new Date()
  try {
    await db.send(
      new UpdateCommand(
        transferLease({
          kind: 'import',
          transferId: importId,
          owner,
          until: transferLeaseUntil(at),
          now: at.toISOString(),
          phase,
        }),
      ),
    )
  } catch (error) {
    if (!isConditionFailed(error)) throw error
    const now = holdOf(await readWorkspace())
    if (
      now?.transferId === importId &&
      now.transferLeaseUntil &&
      now.transferLeaseUntil > at.toISOString()
    ) {
      throw refuse(
        `another invocation of import ${importId} may still be writing; nothing was written.` +
          ` Invoke again after ${now.transferLeaseUntil}`,
        { reason: 'leased-elsewhere', importId, leaseUntil: now.transferLeaseUntil },
      )
    }
    throw conflict(
      `import ${importId} is no longer in phase ${phase}` +
        (now ? ` (it is ${now.transferKind} ${now.transferId} in ${now.transferPhase})` : ' (no hold)'),
      { importId, hold: now },
    )
  }
}

/**
 * Hands this invocation's lease back, whatever it is on its way out of.
 *
 * Every return goes through here — finished, out of budget, refused, failed —
 * so that the next invocation need not wait the window out. Only an invocation
 * that was killed leaves anybody waiting, which is what the window is long for.
 *
 * It never raises: the lease not being ours any more is the ordinary end of an
 * import that released its whole hold.
 */
const standDownLease = async (importId: string, owner: string): Promise<void> => {
  try {
    await db.send(new UpdateCommand(standDownTransferLease({ transferId: importId, owner })))
  } catch (error) {
    if (isConditionFailed(error)) return
    console.error(JSON.stringify({ event: 'import.lease_stuck', importId, message: String(error) }))
  }
}

/** The work of one invocation, with its lease given back however that work ends. */
const withLease = async <T>(importId: string, owner: string, work: () => Promise<T>): Promise<T> => {
  try {
    return await work()
  } finally {
    await standDownLease(importId, owner)
  }
}

/**
 * That this import still holds the workspace in `importing`.
 *
 * Asked before every save of the place. Nothing else may take a hold while this
 * one is up, but a person can release one by hand, and an import that went on
 * writing rows into a deployment it no longer holds would be writing them
 * alongside whatever took the hold next.
 */
const assertStillImporting = async (importId: string, owner: string): Promise<void> => {
  const hold = holdOf(await readWorkspace())
  if (hold?.transferLeaseOwner !== undefined && hold.transferLeaseOwner !== owner) {
    throw conflict(
      `another invocation of import ${importId} has taken it on; this one stops before writing anything else`,
      { importId, hold },
    )
  }
  if (hold?.transferId !== importId || hold.transferKind !== 'import' || hold.transferPhase !== 'importing') {
    throw conflict(
      `import ${importId} no longer holds the workspace in phase importing` +
        ` (now: ${hold ? `${hold.transferKind} ${hold.transferId} ${hold.transferPhase}` : 'no hold'})`,
      { importId, hold },
    )
  }
}

/**
 * How long this deployment waits for writers already running to stop.
 *
 * `IMPORT_SETTLE_MS` in real life, and the reasoning for that number is there.
 * The environment may shorten it, and only a test ever does: every integration
 * test of an import would otherwise sit out a minute of wall clock proving
 * something it is not about, and the one suite that *is* about the settling
 * window leaves the variable alone.
 */
const settleMs = (): number => {
  const override = process.env.IMPORT_SETTLE_MS_OVERRIDE
  if (override === undefined) return IMPORT_SETTLE_MS
  const ms = Number(override)
  if (!Number.isFinite(ms) || ms < 0) throw refuse(`IMPORT_SETTLE_MS_OVERRIDE is not a number of milliseconds: ${override}`)
  return ms
}

/** How long one wait sleeps before looking at the clock again. */
const SETTLE_TICK_MS = 500

type Settled = { ok: true } | { ok: false; result: ImportResult }

/**
 * Waits out the writers that were already running when the hold went up.
 *
 * Measured from `transferSince` — the moment the hold was taken — rather than
 * from now, so a second invocation of an import that was refused for time does
 * not start the wait again, and an import that sat overnight waits not at all.
 *
 * If the budget will not cover the rest of the wait, this answers rather than
 * blocks: the hold stays, nothing has been read or written, and the reply says
 * the minute to come back at. Sleeping past a Lambda's own timeout would be the
 * one way to make the wait worthless — an invocation killed mid-wait proves
 * nothing, and the next one would begin it again from the same `transferSince`
 * and be killed in the same place.
 */
const settle = async (importId: string, since: string, deadline: number): Promise<Settled> => {
  const until = Date.parse(since) + settleMs()
  if (!Number.isFinite(until)) {
    throw conflict(`import ${importId} has an unreadable transferSince (${since})`, { importId })
  }
  if (Date.now() >= until) return { ok: true }

  const readyAt = new Date(until).toISOString()
  console.log(JSON.stringify({ event: 'import.settling', importId, until: readyAt }))
  while (Date.now() < until) {
    if (Date.now() + SETTLE_TICK_MS >= deadline) {
      console.log(JSON.stringify({ event: 'import.settle_suspended', importId, until: readyAt }))
      return {
        ok: false,
        result: {
          complete: false,
          importId,
          phase: 'settling',
          step: 'settling',
          settlingUntil: readyAt,
        },
      }
    }
    await new Promise((resolve) => setTimeout(resolve, SETTLE_TICK_MS))
  }
  return { ok: true }
}

/** The one active member this import writes everything as, or a reason there is not one. */
const soleOwner = async (): Promise<string> => {
  const active: Record<string, unknown>[] = []
  let startKey: Record<string, unknown> | undefined
  do {
    const page = await db.send(
      new QueryCommand({
        TableName: table('MEMBER_TABLE'),
        KeyConditionExpression: 'workspaceId = :ws',
        ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }),
    )
    for (const row of page.Items ?? []) if (row.status === 'active') active.push(row as Record<string, unknown>)
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (startKey)

  if (active.length !== 1) {
    throw refuse(
      `an import writes every actor in the archive as this deployment's owner, so there has to be exactly one` +
        ` active member to be: this deployment has ${active.length}` +
        (active.length > 1 ? ` (${active.map((row) => String(row.memberId)).sort().join(', ')})` : ''),
      { reason: 'not-one-member', members: active.length },
    )
  }
  return String(active[0]!.memberId)
}

/** That nothing but the root directory is in the deployment, which is what makes the ids free. */
const assertEmpty = async (): Promise<void> => {
  let startKey: Record<string, unknown> | undefined
  do {
    const page = await db.send(
      new ScanCommand({
        TableName: table('OBJECT_TABLE'),
        ProjectionExpression: 'workspaceId, objectId',
        // Strongly, because the question is about **absence** and an index or a
        // stale replica says nothing about that: a note written a moment ago is
        // exactly the row an eventually consistent scan is entitled to miss.
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
        Limit: 50,
      }),
    )
    for (const item of page.Items ?? []) {
      if (String(item.workspaceId) !== WORKSPACE_ID) continue
      if (String(item.objectId) === ROOT_OBJECT_ID) continue
      throw refuse(
        `this deployment is not empty: object ${String(item.objectId)} is already here. An import restores ids` +
          ' from the archive, so it can only be run into a deployment that has nothing but its root directory',
        { reason: 'not-empty', objectId: item.objectId },
      )
    }
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (startKey)
}

// ---------------------------------------------------------------------------
// The archive in the bucket
// ---------------------------------------------------------------------------

const readArchive = async (importId: string, path: string): Promise<Buffer | undefined> => {
  try {
    const got = await s3.send(new GetObjectCommand({ Bucket: bucket(), Key: `${prefixOf(importId)}${path}` }))
    return Buffer.from((await got.Body?.transformToByteArray()) ?? new Uint8Array())
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw error
  }
}

const readArchiveJson = async <T>(importId: string, path: string): Promise<T | undefined> => {
  const data = await readArchive(importId, path)
  if (!data) return undefined
  try {
    return JSON.parse(data.toString('utf8')) as T
  } catch (error) {
    throw failure(`${path} in the archive is not valid JSON: ${String(error)}`, { importId, path })
  }
}

type Progress = {
  importId: string
  startedAt: string
  /** Which invocation saved this, so two saves of the same place are never byte-identical. */
  invocation: string
  savedAt: string
  step: 'order' | 'objects' | 'finish'
  /**
   * Each object's parent, as the archive gives it, which is all the ordering
   * needs. Parents commit before their children so that a child's tick on the
   * child count lands on a facet that is already there.
   */
  parents: Record<string, string>
  /** How far through the ordered objects this has committed. */
  at: number
  /**
   * Where inside the object at `at` this had got to, when an invocation ran out
   * of budget in the middle of one.
   *
   * A single file whose history is long enough — thousands of revisions, an
   * artifact for each — is more work than one invocation of a Lambda has, and
   * an import that could only stop between objects would start that object
   * again every time and never finish it. So the clock is read between units as
   * well, and this is what the next invocation carries on from.
   *
   * The three counts are how far each kind of unit got. The bytes are still
   * **walked** from the start on every invocation, because what a byte unit
   * produces is the version its copy landed as and that is read back from S3
   * rather than remembered; the count says which of them this import has
   * already confirmed, and so which of them may be passed without stopping
   * again. Re-walking one costs a point read and a head, while the copy — the
   * expensive half — is skipped because the checksum already matches.
   */
  within?: { objectId: string; bytes: number; artifacts: number; revisions: number }
  /** The sort key of the last audit event written, for the same reason. */
  audit?: string
  counts: ImportCounts
}

type Saved = { progress: Progress; etag: string | undefined }

const readProgress = async (importId: string): Promise<Saved | undefined> => {
  try {
    const got = await s3.send(
      new GetObjectCommand({ Bucket: bucket(), Key: `${prefixOf(importId)}${PROGRESS}` }),
    )
    const text = (await got.Body?.transformToString('utf-8')) ?? ''
    return { progress: JSON.parse(text) as Progress, etag: String(got.ETag) }
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw error
  }
}

/**
 * Saves the place, and finds out whether another invocation has.
 *
 * Conditional on the ETag this invocation last read or wrote, as the export's
 * is. The place is a convenience here rather than the truth — the replay rules
 * are what make a second run safe — but two invocations running at once would
 * still do every step twice, so the loser stops.
 */
const saveProgress = async (progress: Progress, etag: string | undefined): Promise<string> => {
  progress.savedAt = new Date().toISOString()
  const body = JSON.stringify(progress)
  try {
    const put = await s3.send(
      new PutObjectCommand({
        Bucket: bucket(),
        Key: `${prefixOf(progress.importId)}${PROGRESS}`,
        Body: body,
        ContentType: 'application/json',
        ChecksumSHA256: createHash('sha256').update(body).digest('base64'),
        ...(etag ? { IfMatch: etag } : { IfNoneMatch: '*' }),
      }),
    )
    return String(put.ETag)
  } catch (error) {
    if (errorName(error) === 'PreconditionFailed' || httpStatus(error) === 412 || isNotFound(error)) {
      throw conflict(
        `another invocation saved import ${progress.importId}'s place first; this one stops. Invoke again once` +
          ' the other has returned',
        { importId: progress.importId, message: String(error) },
      )
    }
    throw error
  }
}

// ---------------------------------------------------------------------------
// Bytes
// ---------------------------------------------------------------------------

/** Which retention a destination key means, and a refusal for a key that means neither. */
const retentionOfKey = (s3Key: string, artifactId: string, where: Record<string, unknown>) => {
  if (s3Key === `committed/${artifactId}`) return 'permanent' as const
  if (s3Key === `ephemeral/${artifactId}`) return 'ephemeral' as const
  throw failure(
    `the archive names bytes at ${s3Key}, which is neither committed/${artifactId} nor ephemeral/${artifactId}.` +
      ' An import only ever writes a key it can derive from the id in the archive',
    { ...where, s3Key, artifactId },
  )
}

/**
 * The bytes at one destination key, and the version they ended up as.
 *
 * The version is read back from S3 rather than remembered anywhere: a copy that
 * landed and a run that died before recording it are the same thing to the next
 * invocation, which heads the key, finds the checksum it expected, and takes
 * that version's id. A key already holding something that hashes differently is
 * a conflict — nothing else should be able to write these keys, so something did.
 */
const putBytes = async (args: {
  importId: string
  s3Key: string
  /** Base64, as a revision and S3 both carry it. */
  checksumSha256: string
  /** The file under `bytes/` in the archive, by its hex name. */
  sourcePath: string
  where: Record<string, unknown>
}): Promise<{ versionId: string; copied: boolean }> => {
  try {
    const there = await s3.send(
      new HeadObjectCommand({ Bucket: bucket(), Key: args.s3Key, ChecksumMode: 'ENABLED' }),
    )
    if (there.ChecksumSHA256 === args.checksumSha256) {
      if (!there.VersionId) throw failure('the bucket is not versioned; refusing to import into it', args.where)
      return { versionId: there.VersionId, copied: false }
    }
    throw conflict(
      `${args.s3Key} already holds bytes that hash to ${String(there.ChecksumSHA256)}, not the` +
        ` ${args.checksumSha256} the archive names. Nothing else should be writing this key`,
      { ...args.where, s3Key: args.s3Key },
    )
  } catch (error) {
    if (!isNotFound(error)) throw error
  }

  const source = `${bucket()}/${encodeURIComponent(`${prefixOf(args.importId)}${args.sourcePath}`)}`
  let copied
  try {
    copied = await s3.send(
      new CopyObjectCommand({
        Bucket: bucket(),
        Key: args.s3Key,
        CopySource: source,
        ChecksumAlgorithm: 'SHA256',
      }),
    )
  } catch (error) {
    if (isNotFound(error)) {
      throw conflict(
        `the archive's ${args.sourcePath} is not in the bucket any more. Put the archive back under` +
          ` ${prefixOf(args.importId)} and invoke again`,
        { ...args.where, sourcePath: args.sourcePath },
      )
    }
    throw error
  }

  const computed = copied.CopyObjectResult?.ChecksumSHA256
  if (computed !== args.checksumSha256) {
    if (copied.VersionId) {
      await s3.send(
        new DeleteObjectCommand({ Bucket: bucket(), Key: args.s3Key, VersionId: copied.VersionId }),
      )
    }
    throw failure(
      `${args.sourcePath} hashes to ${String(computed)}, not the ${args.checksumSha256} the archive names`,
      { ...args.where, s3Key: args.s3Key },
    )
  }
  if (!copied.VersionId) throw failure('the bucket is not versioned; refusing to import into it', args.where)
  return { versionId: copied.VersionId, copied: true }
}

// ---------------------------------------------------------------------------
// One object
// ---------------------------------------------------------------------------

/** Bytes one revision names, at the key they will be written to here. */
type Bytes = {
  s3Key: string
  /** Exactly one of these, which is what a blob row says the bytes are for. */
  artifactId?: string
  revisionId?: string
  checksumSha256: string
  sourcePath: string
  /** The deadline ephemeral bytes keep. Not extended by being moved. */
  expiresAt?: string
}

const blobKey = (objectId: string, s3Key: string) => ({
  workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId),
  s3Key,
})

const blobExpectations = (objectId: string, bytes: Bytes): { reserved: Expected; live: Expected } => {
  const common = {
    ...blobKey(objectId, bytes.s3Key),
    workspaceId: WORKSPACE_ID,
    objectId,
    artifactId: bytes.artifactId,
    revisionId: bytes.revisionId,
    createdAt: PRESENT,
    __typename: 'ObjectBlob',
  }
  return {
    reserved: {
      ...common,
      state: 'reserved',
      reservedUntil: PRESENT,
      blobStatePk: blobStatePk(WORKSPACE_ID, 'reserved'),
      expiresAt: undefined,
      blobExpiryPk: undefined,
    },
    live: {
      ...common,
      state: 'live',
      reservedUntil: undefined,
      blobStatePk: undefined,
      expiresAt: bytes.expiresAt,
      blobExpiryPk: bytes.expiresAt ? blobExpiryPk(WORKSPACE_ID) : undefined,
    },
  }
}

const readBlob = async (objectId: string, s3Key: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: table('OBJECT_BLOB_TABLE'),
      Key: blobKey(objectId, s3Key),
      ConsistentRead: true,
    }),
  )
  return Item as Record<string, unknown> | undefined
}

/**
 * One stretch of bytes, from the archive into the deployment, with the row that
 * names it in place before and after.
 *
 * Reserve, put, go live — the order every writer here follows, because the
 * sweep collects a version under `committed/` that no row names and nothing
 * collects one that is never swept. Each of the three is judged against what is
 * already there, so an invocation that died anywhere in the middle picks up at
 * the point it stopped.
 */
const restoreBytes = async (
  progress: Progress,
  objectId: string,
  bytes: Bytes,
  where: Record<string, unknown>,
): Promise<string> => {
  const expectations = blobExpectations(objectId, bytes)
  const at = { ...where, s3Key: bytes.s3Key }

  let row = await readBlob(objectId, bytes.s3Key)
  let step = blobStep({ ...expectations, actual: row, now: new Date().toISOString() })

  if (step.do === 'reserve') {
    const now = new Date()
    try {
      await db.send(
        new PutCommand({
          TableName: table('OBJECT_BLOB_TABLE'),
          Item: compact({
            ...blobKey(objectId, bytes.s3Key),
            workspaceId: WORKSPACE_ID,
            objectId,
            artifactId: bytes.artifactId,
            revisionId: bytes.revisionId,
            state: 'reserved',
            reservedUntil: new Date(now.getTime() + RESERVATION_MS).toISOString(),
            blobStatePk: blobStatePk(WORKSPACE_ID, 'reserved'),
            createdAt: now.toISOString(),
            __typename: 'ObjectBlob',
          }),
          ConditionExpression: 'attribute_not_exists(s3Key)',
        }),
      )
    } catch (error) {
      if (!isConditionFailed(error)) throw error
      // Somebody — almost certainly another invocation of this import — put the
      // row between the read and the write. Judge it rather than assume.
    }
    row = await readBlob(objectId, bytes.s3Key)
    step = blobStep({ ...expectations, actual: row, now: new Date().toISOString() })
  }

  if (step.do === 'extend') {
    /*
     * A reservation this import made, past its hour.
     *
     * Restarting a day later is ordinary here — an import is run by hand — so
     * the window closing is not a fault. Extending is conditional on the exact
     * value read, which is the same row the collector claims by moving to
     * `reaping`: one of the two wins, and the collector moves the row *before*
     * it touches the bytes, so winning here means the bytes are untouched.
     */
    try {
      await db.send(
        new UpdateCommand({
          TableName: table('OBJECT_BLOB_TABLE'),
          Key: blobKey(objectId, bytes.s3Key),
          UpdateExpression: 'SET reservedUntil = :next',
          ConditionExpression: '#state = :reserved AND reservedUntil = :read',
          ExpressionAttributeNames: { '#state': 'state' },
          ExpressionAttributeValues: {
            ':next': new Date(Date.now() + RESERVATION_MS).toISOString(),
            ':reserved': 'reserved',
            ':read': step.reservedUntil,
          },
        }),
      )
    } catch (error) {
      if (!isConditionFailed(error)) throw error
    }
    row = await readBlob(objectId, bytes.s3Key)
    step = blobStep({ ...expectations, actual: row, now: new Date().toISOString() })
  }

  if (step.do === 'conflict') throw conflict(step.reason, at)

  const put = await putBytes({
    importId: progress.importId,
    s3Key: bytes.s3Key,
    checksumSha256: bytes.checksumSha256,
    sourcePath: bytes.sourcePath,
    where: at,
  })
  if (put.copied) progress.counts.bytes += 1

  if (step.do === 'commit') {
    try {
      await db.send(
        new UpdateCommand({
          TableName: table('OBJECT_BLOB_TABLE'),
          Key: blobKey(objectId, bytes.s3Key),
          UpdateExpression:
            'SET #state = :live' +
            (bytes.expiresAt ? ', expiresAt = :expiresAt, blobExpiryPk = :expiryPk' : '') +
            ' REMOVE blobStatePk, reservedUntil',
          ConditionExpression: '#state = :reserved AND reservedUntil > :now',
          ExpressionAttributeNames: { '#state': 'state' },
          ExpressionAttributeValues: {
            ':live': 'live',
            ':reserved': 'reserved',
            ':now': new Date().toISOString(),
            ...(bytes.expiresAt
              ? { ':expiresAt': bytes.expiresAt, ':expiryPk': blobExpiryPk(WORKSPACE_ID) }
              : {}),
          },
        }),
      )
    } catch (error) {
      if (!isConditionFailed(error)) throw error
      const after = blobStep({ ...expectations, actual: await readBlob(objectId, bytes.s3Key), now: new Date().toISOString() })
      if (after.do !== 'done') {
        throw conflict(
          after.do === 'conflict'
            ? after.reason
            : `the reservation for ${bytes.s3Key} could not be made live and is now ${after.do}`,
          at,
        )
      }
    }
  }

  return put.versionId
}

/** The revisions of one object, oldest first, walked from the current one. */
const chainOf = (object: ArchiveObject): ArchiveRevision[] => {
  const byId = new Map(object.revisions.map((revision) => [revision.revisionId, revision]))
  const chain: ArchiveRevision[] = []
  const seen = new Set<string>()
  let cursor: string | undefined = object.currentRevisionId
  while (cursor) {
    if (seen.has(cursor)) {
      throw failure(`the archive's chain for object ${object.objectId} loops at ${cursor}`, {
        objectId: object.objectId,
      })
    }
    const revision = byId.get(cursor)
    if (!revision) {
      throw failure(
        `the archive's chain for object ${object.objectId} names revision ${cursor}, which it does not carry`,
        { objectId: object.objectId },
      )
    }
    seen.add(cursor)
    chain.push(revision)
    cursor = revision.parentRevisionId
  }
  return chain.reverse()
}

/** The bytes one revision names here, if it names any that this import carries. */
const bytesOf = (
  object: ArchiveObject,
  revision: ArchiveRevision,
  where: Record<string, unknown>,
): Bytes[] => {
  const found: Bytes[] = []
  if (revision.contentSha256) {
    found.push({
      s3Key: `content/${object.objectId}/${revision.revisionId}`,
      revisionId: revision.revisionId,
      checksumSha256: Buffer.from(revision.contentSha256, 'hex').toString('base64'),
      sourcePath: bytesPath(revision.contentSha256),
    })
  }
  const artifact = revision.artifact
  if (artifact && revision.bytes !== 'expired') {
    const retention = retentionOfKey(artifact.s3Key, artifact.artifactId, where)
    if (retention === 'ephemeral' && !artifact.expiresAt) {
      throw failure(
        `the archive's artifact ${artifact.artifactId} is under ephemeral/ and records no deadline`,
        where,
      )
    }
    if (retention === 'permanent' && artifact.expiresAt) {
      throw failure(
        `the archive's artifact ${artifact.artifactId} is under committed/ and records a deadline of` +
          ` ${artifact.expiresAt}`,
        where,
      )
    }
    const checksum =
      artifact.checksumSha256 ??
      (artifact.sha256 ? Buffer.from(artifact.sha256, 'hex').toString('base64') : undefined)
    if (!checksum || !artifact.sha256) {
      throw failure(`the archive's artifact ${artifact.artifactId} names bytes with no SHA-256`, where)
    }
    found.push({
      s3Key: artifact.s3Key,
      artifactId: artifact.artifactId,
      checksumSha256: checksum,
      sourcePath: bytesPath(artifact.sha256),
      expiresAt: artifact.expiresAt,
    })
  }
  return found
}

/** The revision row this import would write, with every actor rewritten to the owner. */
const revisionExpectation = (args: {
  object: ArchiveObject
  revision: ArchiveRevision
  owner: string
  /** The destination version of the bytes this revision names, where it names some. */
  artifactVersionId?: string
}): Expected => {
  const { object, revision, owner } = args
  const artifact = revision.artifact
  return compact({
    workspaceObjectId: workspaceObjectId(WORKSPACE_ID, object.objectId),
    revisionId: revision.revisionId,
    workspaceId: WORKSPACE_ID,
    objectId: object.objectId,
    parentRevisionId: revision.parentRevisionId,
    content: revision.content,
    contentS3Key: revision.contentSha256
      ? `content/${object.objectId}/${revision.revisionId}`
      : undefined,
    contentBytes: revision.contentBytes,
    metadata: revision.metadata,
    createdByActorId: owner,
    createdByAgent: revision.createdByAgent,
    createdAt: revision.createdAt,
    // `byActor` is sparse, and the archive records which revisions were kept out
    // of it — a file's first revision, written before its bytes arrived.
    ...(revision.unattributed
      ? {}
      : {
          actorPk: actorPk(WORKSPACE_ID, owner),
          actorSk: actorSk(revision.createdAt, revision.revisionId),
        }),
    ...(artifact
      ? compact({
          artifactId: artifact.artifactId,
          artifactVersionId: args.artifactVersionId,
          artifactChecksumSha256: artifact.checksumSha256,
          artifactSize: artifact.size,
          artifactDeclaredMimeType: artifact.declaredMimeType,
          artifactS3Key: artifact.s3Key,
          artifactExpiresAt: artifact.expiresAt,
        })
      : {}),
    redactedAt: revision.redactedAt,
    redactedByActorId: revision.redactedByActorId ? owner : undefined,
    purgeJobId: revision.purgeJobId,
    __typename: 'ObjectRevision',
  })
}

/**
 * Whether an object is one its parent counts.
 *
 * The same rule the writers keep: a directory's `childCount` counts what is
 * shown in it, because that count is what decides whether the directory may be
 * deleted. A tombstone and a purged file are out of the listing and out of the
 * count; a file still waiting for its first upload is neither here nor in the
 * archive at all.
 */
const listed = (object: ArchiveObject): boolean => !object.deletedAt && !object.purgeState

/**
 * The `Object` row, index keys and all, from the archive's logical form.
 *
 * `tags` is passed in rather than taken off the archive, because the tags this
 * deployment stores are not quite the ones the archive carries: the three
 * namespaces built out of a member id are named as this deployment's owner. The
 * `ObjectTag` rows in the same transaction are built from the same list, so the
 * row and the cache on the object cannot say different things.
 */
const objectExpectation = (
  object: ArchiveObject,
  owner: string,
  snippet: string | undefined,
  tags: readonly string[],
): Expected => {
  const purged = Boolean(object.purgeState)
  const kind = object.kind as ObjectKind
  return compact({
    workspaceId: WORKSPACE_ID,
    objectId: object.objectId,
    kind: object.kind,
    title: object.title,
    // A purge takes the title index and the body's copy off the row; everything
    // else, tombstones included, keeps them.
    normalizedTitle: purged ? undefined : normalizeName(object.title),
    snippet: purged ? undefined : snippet,
    currentRevisionId: object.currentRevisionId,
    createdByActorId: object.createdByActorId ? owner : undefined,
    lastEditedByActorId: object.lastEditedByActorId ? owner : undefined,
    tags,
    createdAt: object.createdAt,
    updatedAt: object.updatedAt,
    deletedAt: object.deletedAt,
    purgeState: object.purgeState,
    // The change feed keeps tombstones deliberately; the kind listing and the
    // title index do not.
    wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID),
    wsUpdatedSk: wsUpdatedSk(object.updatedAt, object.objectId),
    ...(listed(object)
      ? {
          kindUpdatedPk: kindUpdatedPk(WORKSPACE_ID, kind),
          kindUpdatedSk: kindUpdatedSk(object.updatedAt, object.objectId),
          kindTitlePk: kindTitlePk(WORKSPACE_ID, kind),
        }
      : {}),
    __typename: 'Object',
  })
}

/**
 * One object, and everything that belongs to it, into the deployment.
 *
 * **Stoppable in the middle of one object**, which is the point of the deadline
 * being read between units rather than only between objects. A file whose
 * history is thousands of revisions long is more work than one invocation of a
 * Lambda has, and an import that could only save its place between objects
 * would begin that file again on every invocation and never reach the end of
 * it. Answers whether the object is finished, and whether anything was written.
 *
 * The bytes are walked from the start every time and the artifacts and
 * revisions from where the place says. That difference is not an oversight: a
 * byte unit's product is the version its copy landed as, which is read back from
 * S3, so the ones already done have to be looked at again — at one point read
 * and one head apiece, with the copy itself skipped because the checksum
 * already matches. Skipping the other two is the same trust `progress.at`
 * already asks for: the place was saved by this import, under its own lease,
 * against the ETag of the file it saved.
 */
const importObject = async (
  progress: Progress,
  object: ArchiveObject,
  owner: string,
  deadline: number,
  save: () => Promise<void>,
): Promise<{ done: boolean; wrote: boolean }> => {
  const where = { importId: progress.importId, objectId: object.objectId }
  const chain = chainOf(object)
  // Every actor the archive names, named as this deployment's owner — in the
  // tags as much as in the actor fields. See `actors.ts`.
  const tags = rewriteActorTags(object.tags, owner)

  const within =
    progress.within?.objectId === object.objectId
      ? progress.within
      : { objectId: object.objectId, bytes: 0, artifacts: 0, revisions: 0 }
  progress.within = within

  let wrote = false
  /** Out of budget, with the place saved and the object unfinished. */
  const suspend = async (): Promise<{ done: false; wrote: boolean }> => {
    await save()
    return { done: false, wrote }
  }

  /*
   * Bytes first, keyed by where they land.
   *
   * Two revisions of one file name the same artifact whenever a rename or a
   * move carried the snapshot forward, and that is one key, one row and one
   * copy — `ObjectBlob` is keyed by the destination key, so a second pass over
   * it would be a second reservation of a key already live.
   */
  const wanted = new Map<string, Bytes>()
  for (const revision of chain) {
    for (const bytes of bytesOf(object, revision, { ...where, revisionId: revision.revisionId })) {
      const already = wanted.get(bytes.s3Key)
      if (already && already.checksumSha256 !== bytes.checksumSha256) {
        throw failure(
          `the archive names ${bytes.s3Key} with two different checksums`,
          { ...where, s3Key: bytes.s3Key },
        )
      }
      wanted.set(bytes.s3Key, bytes)
    }
  }

  /*
   * The units this invocation still has to do, and **only** those.
   *
   * Nothing is read or written for a unit an earlier invocation confirmed. That
   * is not an optimisation: re-walking them cost a point read and a head
   * apiece, and an object with enough of them spends a whole invocation on work
   * that is already done and reaches the first undone unit never — the same
   * shape of failure as stopping between objects, one level down.
   *
   * What re-walking bought was the version each copy landed as, which the rows
   * below name. That is fetched one key at a time instead, at the moment a row
   * needs it, by `versionOf`: a resumed invocation pays for the versions its
   * own rows want and for no others. The place still records only a position —
   * the version is never carried in it, and is always read back from S3.
   */
  const units = [...wanted.values()]
  const heads = new Map<string, string>()
  for (let i = within.bytes; i < units.length; i += 1) {
    const bytes = units[i]!
    heads.set(bytes.s3Key, await restoreBytes(progress, object.objectId, bytes, where))
    within.bytes = i + 1
    // The last one falls through: stopping there would save a place identical
    // to the one the next step reaches anyway.
    if (i + 1 < units.length && Date.now() >= deadline) return suspend()
  }

  const byKey = new Map(units.map((bytes) => [bytes.s3Key, bytes]))
  /** The destination version of one key, read from S3 once and remembered for this run. */
  const versionOf = async (s3Key: string): Promise<string> => {
    const known = heads.get(s3Key)
    if (known !== undefined) return known
    const bytes = byKey.get(s3Key)
    if (!bytes) throw failure(`nothing in this object names ${s3Key}`, { ...where, s3Key })
    const put = await putBytes({
      importId: progress.importId,
      s3Key,
      checksumSha256: bytes.checksumSha256,
      sourcePath: bytes.sourcePath,
      where: { ...where, s3Key },
    })
    if (put.copied) progress.counts.bytes += 1
    heads.set(s3Key, put.versionId)
    return put.versionId
  }

  // The rows that say what those bytes are, beside them and before the
  // revisions that name them, for the reason `artifactRows` gives.
  const artifacts = artifactRows(object, chain)
  for (let i = within.artifacts; i < artifacts.length; i += 1) {
    const row = await artifacts[i]!(owner, versionOf)
    if (await restoreArtifact(progress, row, where)) wrote = true
    within.artifacts = i + 1
    if (Date.now() >= deadline) return suspend()
  }

  // The body of the current revision, for the snippet the object row carries.
  let snippet: string | undefined
  if (!object.purgeState) {
    const current = chain.at(-1)!
    if (current.contentSha256) {
      const data = await readArchive(progress.importId, bytesPath(current.contentSha256))
      if (!data) {
        throw conflict(
          `the archive's ${bytesPath(current.contentSha256)} is not in the bucket any more. Put the archive` +
            ` back under ${prefixOf(progress.importId)} and invoke again`,
          where,
        )
      }
      snippet = snippetOf(data.toString('utf8'))
    } else {
      snippet = snippetOf(current.content ?? '')
    }
  }

  for (let i = within.revisions; i < chain.length; i += 1) {
    const revision = chain[i]!
    const expected = revisionExpectation({
      object,
      revision,
      owner,
      // Asked of S3 only for a revision this invocation is about to look at,
      // and only once per key however many revisions name it. A revision whose
      // bytes the archive records as expired names no key here, and gets no
      // version — which is what it had before any of this was lazy.
      artifactVersionId:
        revision.artifact && byKey.has(revision.artifact.s3Key)
          ? await versionOf(revision.artifact.s3Key)
          : undefined,
    })
    const { Item } = await db.send(
      new GetCommand({
        TableName: table('REVISION_TABLE'),
        Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, object.objectId), revisionId: revision.revisionId },
        ConsistentRead: true,
      }),
    )
    const step = rowStep(`revision ${revision.revisionId}`, expected, Item as Record<string, unknown> | undefined)
    if (step.do === 'conflict') throw conflict(step.reason, { ...where, revisionId: revision.revisionId })
    if (step.do === 'write') {
      try {
        await db.send(
          new PutCommand({
            TableName: table('REVISION_TABLE'),
            Item: expected as Record<string, unknown>,
            ConditionExpression: 'attribute_not_exists(revisionId)',
          }),
        )
      } catch (error) {
        if (!isConditionFailed(error)) throw error
        throw conflict(
          `revision ${revision.revisionId} of object ${object.objectId} appeared while this import was writing it`,
          { ...where, revisionId: revision.revisionId },
        )
      }
      progress.counts.revisions += 1
      wrote = true
    }
    within.revisions = i + 1
    if (Date.now() >= deadline) return suspend()
  }

  const { Item: existing } = await db.send(
    new GetCommand({
      TableName: table('OBJECT_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, objectId: object.objectId },
      ConsistentRead: true,
    }),
  )
  const commit = commitStep(
    { objectId: object.objectId, createdAt: object.createdAt },
    existing as Record<string, unknown> | undefined,
  )
  if (commit.do === 'conflict') throw conflict(commit.reason, where)
  if (commit.do === 'done') {
    progress.within = undefined
    return { done: true, wrote }
  }

  const items = commitActions(object, owner, snippet, tags)
  if (items.length > MAX_TRANSACT_ACTIONS) {
    throw failure(
      `object ${object.objectId} needs ${items.length} actions to commit, and one transaction takes` +
        ` ${MAX_TRANSACT_ACTIONS}. It carries ${tags.length} tags`,
      { ...where, actions: items.length },
    )
  }

  try {
    await db.send(new TransactWriteCommand({ TransactItems: items }))
  } catch (error) {
    if (!isTransactionCancelled(error) && !isConditionFailed(error)) throw error
    throw conflict(
      `object ${object.objectId} could not be committed: ${String((error as Error).message)}`,
      where,
    )
  }
  progress.counts.objects += 1
  // Counted at the commit, which happens once per object however many
  // invocations the object took, so a resumed run does not count them twice.
  progress.counts.expiredBytes += chain.filter((revision) => revision.bytes === 'expired').length
  progress.within = undefined
  return { done: true, wrote: true }
}

/**
 * The `Artifact` rows the archive does not carry, rebuilt from the snapshots
 * that do — and written in a step of their own.
 *
 * They used to ride in the object's commit transaction, which was wrong for a
 * reason that only shows up at size: a file replaced eighty times names eighty
 * artifacts, and eighty actions plus the row, the facet, the tags and the
 * finding rows is past the hundred a transaction takes. An `Artifact` row is
 * keyed by an id the archive carries, is written once and never changed, and is
 * of no use to a reader until the revision naming it exists — exactly like the
 * bytes it describes. So it belongs beside them, judged the same way: written
 * when absent, skipped when identical, and a conflict when it is neither.
 *
 * A row for bytes past their deadline is not written at all. DynamoDB's own TTL
 * took that row in the deployment the archive came from, which is the same
 * reason the archive has no bytes of it to carry.
 */
type VersionOf = (s3Key: string) => Promise<string>

const artifactRows = (
  object: ArchiveObject,
  chain: readonly ArchiveRevision[],
): ((owner: string, versionOf: VersionOf) => Promise<Expected>)[] => {
  const seen = new Set<string>()
  const rows: ((owner: string, versionOf: VersionOf) => Promise<Expected>)[] = []
  for (const revision of chain) {
    const artifact = revision.artifact
    if (!artifact || revision.bytes === 'expired' || seen.has(artifact.artifactId)) continue
    seen.add(artifact.artifactId)
    // Built when it is wanted rather than up front, because the version is the
    // one field that has to be asked of S3 and only a row about to be written
    // should pay for it.
    rows.push(async (owner, versionOf) =>
      compact({
        artifactId: artifact.artifactId,
        workspaceId: WORKSPACE_ID,
        objectId: object.objectId,
        memberId: owner,
        s3Key: artifact.s3Key,
        versionId: await versionOf(artifact.s3Key),
        size: artifact.size,
        checksumSha256: artifact.checksumSha256,
        declaredMimeType: artifact.declaredMimeType,
        state: 'committed',
        retention: artifact.s3Key.startsWith('ephemeral/') ? 'ephemeral' : 'permanent',
        expiresAt: artifact.expiresAt,
        expiresAtEpoch: artifact.expiresAt ? epochSeconds(artifact.expiresAt) : undefined,
        createdAt: revision.createdAt,
        __typename: 'Artifact',
      }),
    )
  }
  return rows
}

/** One of those rows, written or recognised. Answers whether it was written. */
const restoreArtifact = async (
  progress: Progress,
  expected: Expected,
  where: Record<string, unknown>,
): Promise<boolean> => {
  const artifactId = String(expected.artifactId)
  const at = { ...where, artifactId }
  const { Item } = await db.send(
    new GetCommand({
      TableName: table('ARTIFACT_TABLE'),
      Key: { artifactId },
      ConsistentRead: true,
    }),
  )
  const step = rowStep(`artifact ${artifactId}`, expected, Item as Record<string, unknown> | undefined)
  if (step.do === 'conflict') throw conflict(step.reason, at)
  if (step.do === 'done') return false
  try {
    await db.send(
      new PutCommand({
        TableName: table('ARTIFACT_TABLE'),
        Item: expected as Record<string, unknown>,
        ConditionExpression: 'attribute_not_exists(artifactId)',
      }),
    )
  } catch (error) {
    if (!isConditionFailed(error)) throw error
    throw conflict(`artifact ${artifactId} appeared while this import was writing it`, at)
  }
  progress.counts.artifacts += 1
  return true
}

/**
 * Everything one object's commit writes, in one transaction.
 *
 * What is in it, and therefore how big it can get: the `Object` row, at most one
 * facet, one `ObjectTag` row per tag, one `FindingCurrent` row per anchor-and-
 * type pair the object claims, and the tick on its parent's child count. The
 * tag budget caps the third at forty and `MAX_FINDING_INDEX_ROWS` the fourth at
 * five, so the ceiling is forty-eight against a hundred — which is why the bytes
 * and the `Artifact` rows, neither of which is bounded by anything, are written
 * before this rather than inside it. The check on the assembled list stays all
 * the same: counting what is actually being sent is the only count that cannot
 * be out of step with it.
 */
const commitActions = (
  object: ArchiveObject,
  owner: string,
  snippet: string | undefined,
  tags: readonly string[],
): NonNullable<TransactWriteCommandInput['TransactItems']> => {
  const objectId = object.objectId
  const keys = findingKeysOf(object.kind, tags)
  const findingRows = findingIndexFits(tags.length, keys.length) ? keys : []

  return [
    {
      Put: {
        TableName: table('OBJECT_TABLE'),
        Item: objectExpectation(object, owner, snippet, tags) as Record<string, unknown>,
        // The whole transaction turns on this one: a second invocation that got
        // past the read above cannot add a second tick to the parent's count.
        ConditionExpression: 'attribute_not_exists(objectId)',
      },
    },
    ...(object.task
      ? [
          {
            Put: {
              TableName: table('TASK_FACET_TABLE'),
              Item: compact({
                workspaceId: WORKSPACE_ID,
                objectId,
                status: object.task.status,
                dueAt: object.task.dueAt,
                priority: object.task.priority,
                completedAt: object.task.completedAt,
                /*
                 * A tombstoned task keeps its facet and loses its place in
                 * `byStatusDue`, exactly as `deleteObject` leaves it: the index
                 * is sparse, and a tombstone is not owed by anybody.
                 *
                 * `seq` is the item's position within the write that created a
                 * task, and only `capture` ever writes more than one. The
                 * archive does not record it — a sort key is an index key, and
                 * index keys are rebuilt rather than carried — so tasks
                 * captured together come back ordered by id among themselves
                 * instead of by the order they were captured in. Everything
                 * else about them is exact.
                 */
                ...(listed(object)
                  ? {
                      statusDuePk: statusDuePk(WORKSPACE_ID, object.task.status as TaskStatus),
                      statusDueSk: statusDueSk(object.task.dueAt, object.createdAt, 0, objectId),
                    }
                  : {}),
                __typename: 'TaskFacet',
              }),
            },
          },
        ]
      : []),
    ...(object.file
      ? [
          {
            Put: {
              TableName: table('FILE_FACET_TABLE'),
              Item: compact({
                workspaceId: WORKSPACE_ID,
                objectId,
                parentObjectId: object.file.parentObjectId,
                normalizedName: object.file.normalizedName,
                // Counted up by the children as they commit, never copied: the
                // archive's number is what the source believed, and this one is
                // what the children actually are.
                ...(object.kind === 'directory' ? { childCount: 0 } : {}),
                currentArtifactId: object.file.currentArtifactId,
                declaredMimeType: object.file.declaredMimeType,
                size: object.file.size,
                ...(object.file.normalizedName && listed(object) && object.file.parentObjectId
                  ? {
                      parentNamePk: parentNamePk(WORKSPACE_ID, object.file.parentObjectId),
                      parentNameSk: parentNameSk(object.file.normalizedName, objectId),
                    }
                  : {}),
                __typename: 'FileFacet',
              }),
            },
          },
        ]
      : []),
    ...tags.map((tag) => ({
      Put: {
        TableName: table('OBJECT_TAG_TABLE'),
        Item: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId),
          tag,
          workspaceId: WORKSPACE_ID,
          objectId,
          tagPk: tagPk(WORKSPACE_ID, tag),
          tagSk: tagSk(object.updatedAt, objectId),
          updatedAt: object.updatedAt,
          __typename: 'ObjectTag',
        },
      },
    })),
    ...findingRows.map((key) => ({
      Put: {
        TableName: table('FINDING_CURRENT_TABLE'),
        Item: {
          findingPk: findingCurrentPk(WORKSPACE_ID, key.anchor, key.type, key.subject),
          objectId,
          workspaceId: WORKSPACE_ID,
          anchor: key.anchor,
          type: key.type,
          subject: key.subject,
          updatedAt: object.updatedAt,
          __typename: 'FindingCurrent',
        },
      },
    })),
    ...(object.file?.parentObjectId && listed(object)
      ? [
          {
            Update: {
              TableName: table('FILE_FACET_TABLE'),
              Key: { workspaceId: WORKSPACE_ID, objectId: object.file.parentObjectId },
              UpdateExpression: 'ADD childCount :one',
              ConditionExpression: 'attribute_exists(objectId)',
              ExpressionAttributeValues: { ':one': 1 },
            },
          },
        ]
      : []),
  ]
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

const objectIdsOf = (manifest: Manifest): string[] =>
  manifest.files
    .map((file) => file.path)
    .filter((path) => /^objects\/[^/]+\.json$/.test(path))
    .map((path) => path.slice('objects/'.length, -'.json'.length))
    .sort()

const freshProgress = (importId: string, manifest: Manifest): Progress => ({
  importId,
  startedAt: new Date().toISOString(),
  invocation: newId(),
  savedAt: new Date().toISOString(),
  step: 'order',
  parents: Object.fromEntries(objectIdsOf(manifest).map((objectId) => [objectId, ''])),
  at: 0,
  counts: zeroCounts(),
})

/**
 * Starts an import, in the order that leaves a refusal costing nothing.
 *
 * Everything that can be read without holding the workspace is read first, so
 * that a refusal for it leaves no hold behind and no trace in the deployment.
 * Then the hold. Then the two questions asked again — one active member, nothing
 * but the root — because between the first asking and the hold somebody could
 * have signed up or written a note, and after the hold nobody can.
 */
const beginImport = async (
  importId: string,
  owner: string,
  deadline: number,
): Promise<ImportResult> => {
  const workspace = await readWorkspace()
  if (!workspace) throw refuse('this deployment has no Workspace row; bootstrap it before importing into it')

  const manifest = await readArchiveJson<Manifest>(importId, MANIFEST_PATH)
  if (!manifest) {
    throw refuse(
      `there is no archive at ${prefixOf(importId)}${MANIFEST_PATH}. Copy the archive there with` +
        ' `aws s3 sync` and invoke again',
      { reason: 'no-archive', importId },
    )
  }
  if (manifest.formatVersion !== FORMAT_VERSION) {
    throw refuse(
      `the archive's formatVersion is ${String(manifest.formatVersion)}, which this deployment does not know` +
        ` (it reads ${FORMAT_VERSION})`,
      { reason: 'unknown-format', importId, formatVersion: manifest.formatVersion },
    )
  }

  const verified = await verifyArchive(async (path) => readArchive(importId, path))
  if (!verified.ok) {
    throw refuse(
      `the archive at ${prefixOf(importId)} does not verify, so nothing was written. ` +
        verified.problems
          .slice(0, 10)
          .map((problem) => `${problem.path}: ${problem.problem}`)
          .join('; ') +
        (verified.problems.length > 10 ? ` (and ${verified.problems.length - 10} more)` : ''),
      { reason: 'archive-broken', importId, problems: verified.problems.length },
    )
  }

  await soleOwner()
  await assertEmpty()

  const startedAt = new Date().toISOString()
  const existing = holdOf(workspace)
  if (existing) {
    throw refuse(
      `the workspace is already held by ${existing.transferKind} ${existing.transferId} (phase` +
        ` ${existing.transferPhase})`,
      { reason: 'held', ...existing },
    )
  }
  /*
   * The hold, with a lease on it, and why the lease is never renewed here.
   *
   * An export's lease exists because a `delete` invocation can arrive while an
   * export is mid-copy, empty the prefix and release the hold, leaving the copy
   * to land in a prefix nothing guards. **An import has no such second caller.**
   * There is no delete mode, no abort, and the only thing that empties
   * `imports/` is this function's own `cleanup` — reached by the invocation that
   * has just confirmed every step, under the one hold. So there is nobody to
   * take the transfer away mid-write, and nothing for a per-invocation lease to
   * refuse.
   *
   * It is still set once, at the hold, so that the attribute means the same
   * thing on every held workspace and `heldTransfer` reads it the same way for
   * either kind. `importing->cleanup` is a move the writer makes for itself
   * (`takesOver: false`), so it is not conditioned on the lease having run out,
   * and neither is the release from `cleanup`.
   */
  try {
    await db.send(
      new UpdateCommand(
        acquireTransferHold({
          kind: 'import',
          transferId: importId,
          since: startedAt,
          leaseUntil: transferLeaseUntil(new Date()),
          leaseOwner: owner,
        }),
      ),
    )
  } catch (error) {
    if (isConditionFailed(error)) {
      throw refuse('another transfer took the workspace hold while this import was starting', {
        reason: 'held',
        importId,
      })
    }
    throw error
  }

  /*
   * The hold is up; now wait for everything that was already writing to stop.
   *
   * The fence a write carries is a condition inside its own transaction, so a
   * write that reaches its transaction from here on is refused. What that
   * cannot reach is a request that passed the door check a moment *before* the
   * hold existed and has not sent its transaction yet — nothing in that
   * transaction mentions the hold, and no check made afterwards can see a write
   * that has not landed.
   *
   * What bounds it is the writer's own life: `IMPORT_SETTLE_MS`. After that
   * long, every request that was in flight when the hold went up has committed
   * or been killed, and only then is "the deployment is empty" a fact rather
   * than a reading taken too early. So the wait comes first and the question
   * comes after it, in that order, and never the other way round.
   */
  return finishSettling(importId, owner, startedAt, manifest, deadline)
}

/**
 * The archive a held import needs, or a conflict that keeps the hold.
 *
 * Asked by every invocation that is carrying an import on, in either of the
 * phases that reads the archive. Its absence is never a finish: a hold in
 * `settling` or `importing` is guarding a deployment that is either about to be
 * restored or part-restored, and releasing it would announce a workspace
 * missing whatever had not been written yet.
 */
const requireArchive = async (importId: string): Promise<Manifest> => {
  const manifest = await readArchiveJson<Manifest>(importId, MANIFEST_PATH)
  if (!manifest) {
    throw conflict(
      `import ${importId} holds this workspace but there is no archive at ${prefixOf(importId)}. The hold stays,` +
        ' because this deployment is part-restored. Put the same archive back under that prefix and invoke' +
        ' again: every step already done is recognised and skipped rather than written twice',
      { reason: 'archive-missing', importId },
    )
  }
  if (manifest.formatVersion !== FORMAT_VERSION) {
    throw conflict(
      `the archive at ${prefixOf(importId)} now reads formatVersion ${String(manifest.formatVersion)}, not the` +
        ` ${FORMAT_VERSION} this import began with`,
      { reason: 'unknown-format', importId },
    )
  }
  return manifest
}

/**
 * The whole of the `settling` phase: wait, ask, and only then move on.
 *
 * Reached both by the invocation that took the hold and by every later one that
 * finds the phase still `settling` — which is the point of the phase existing.
 * An invocation can run out of budget inside the wait, or be killed in it, and
 * the next one has to know that the question has not been asked yet. Nothing in
 * the bucket says so: an import that has not started and one whose place was
 * lost look identical there. The phase says so, and it is written by the same
 * conditional update as the hold.
 *
 * Leaving `settling` is therefore the proof, and it is made in one conditional
 * move *after* the deployment came back empty. Everything the import writes
 * happens on the far side of it.
 */
const finishSettling = async (
  importId: string,
  owner: string,
  since: string,
  manifest: Manifest,
  deadline: number,
): Promise<ImportResult> => {
  const settled = await settle(importId, since, deadline)
  if (!settled.ok) return settled.result

  try {
    await soleOwner()
    /*
     * Asked again, now that nobody else can write and nobody else still is.
     *
     * A refusal here has a hold to give back and an archive it must not touch —
     * the owner's copy of their workspace is not this function's to delete — so
     * it goes through the one release that exists from this phase and leaves
     * `imports/` alone.
     */
    await assertEmpty()
  } catch (error) {
    await abandonFreshHold(importId)
    throw error
  }

  try {
    await db.send(
      new UpdateCommand(advanceTransferHold({ transferId: importId, step: 'settling->importing' })),
    )
  } catch (error) {
    if (!isConditionFailed(error)) throw error
    throw conflict(
      `import ${importId} left phase settling while this invocation was asking whether the deployment is empty`,
      { importId },
    )
  }

  const progress = freshProgress(importId, manifest)
  progress.invocation = owner
  const etag = await saveProgress(progress, undefined)
  console.log(JSON.stringify({ event: 'import.started', importId, objects: Object.keys(progress.parents).length }))
  return proceed({ progress, etag }, owner, deadline)
}

/**
 * Gives back a hold this invocation took and may not use.
 *
 * Only ever from `settling`, which is the phase in which nothing has been
 * written — so there is no case to check for and no archive to touch. An import
 * past that phase keeps its hold whatever goes wrong, because what it is
 * guarding by then is a part-restored deployment.
 */
const abandonFreshHold = async (importId: string): Promise<void> => {
  try {
    await db.send(new UpdateCommand(releaseUnstartedImport({ transferId: importId })))
  } catch (error) {
    console.error(JSON.stringify({ event: 'import.release_failed', importId, message: String(error) }))
  }
}

/**
 * An import that is past `settling`, carried on.
 *
 * Neither the wait nor the emptiness check happens here, and that is not an
 * omission: being in `importing` at all is the proof that both were done, and
 * asking again would be asking of a deployment that now holds the archive's own
 * objects. A lost place is answered by replaying against what is actually
 * there — see `proceed` — which is what keeps a part-restored deployment
 * resumable.
 */
const continueImport = async (
  importId: string,
  owner: string,
  deadline: number,
): Promise<ImportResult> => {
  // Before anything is read that this invocation would go on to write against,
  // and before the first write: an invocation that arrives while another is
  // still inside its lease stops here, having done nothing.
  await takeLease(importId, owner, 'importing')

  /*
   * The archive has to be there, and its absence is a conflict rather than a
   * finish.
   *
   * `importing` means the deployment is part-restored. An archive that has gone
   * cannot be used to restore the rest, and releasing the hold would announce a
   * workspace that is missing whatever had not been written yet.
   */
  const manifest = await requireArchive(importId)

  const saved = await readProgress(importId)
  if (saved) {
    saved.progress.invocation = owner
    return proceed(saved, owner, deadline)
  }
  // The place is a convenience, not the truth: every step is judged against the
  // deployment itself, so a lost `progress.json` costs a walk from the start
  // rather than the import.
  console.log(JSON.stringify({ event: 'import.progress_rebuilt', importId }))
  const fresh = freshProgress(importId, manifest)
  fresh.invocation = owner
  return proceed({ progress: fresh, etag: undefined }, owner, deadline)
}

const suspended = (progress: Progress, written: number): ImportResult => {
  console.log(JSON.stringify({ event: 'import.suspended', importId: progress.importId, step: progress.step, written }))
  return {
    complete: false,
    importId: progress.importId,
    phase: 'importing',
    step: progress.step,
    objectsWritten: written,
    counts: progress.counts,
  }
}

const proceed = async (saved: Saved, owner: string, deadline: number): Promise<ImportResult> => {
  const { progress } = saved
  let etag = saved.etag
  let written = 0

  const save = async () => {
    await assertStillImporting(progress.importId, owner)
    etag = await saveProgress(progress, etag)
  }

  if (progress.step === 'order') {
    // Which object is whose child, read once, so that the walk below can put
    // parents first without asking again.
    let read = 0
    for (const objectId of Object.keys(progress.parents).sort()) {
      if (progress.parents[objectId] !== '') continue
      const object = await readArchiveJson<ArchiveObject>(progress.importId, objectPath(objectId))
      if (!object) {
        throw conflict(
          `the archive's ${objectPath(objectId)} is not in the bucket any more. Put the archive back under` +
            ` ${prefixOf(progress.importId)} and invoke again`,
          { importId: progress.importId, objectId },
        )
      }
      progress.parents[objectId] = object.file?.parentObjectId ?? ROOT_OBJECT_ID
      read += 1
      if (read % ORDER_PAGE === 0) {
        await save()
        if (Date.now() >= deadline) return suspended(progress, written)
      }
    }
    progress.step = 'objects'
    progress.at = 0
    await save()
    if (Date.now() >= deadline) return suspended(progress, written)
  }

  if (progress.step === 'objects') {
    const ownerId = await soleOwner()
    const order = orderObjects(progress.parents)
    while (progress.at < order.length) {
      const objectId = order[progress.at]!
      const object = await readArchiveJson<ArchiveObject>(progress.importId, objectPath(objectId))
      if (!object) {
        throw conflict(
          `the archive's ${objectPath(objectId)} is not in the bucket any more. Put the archive back under` +
            ` ${prefixOf(progress.importId)} and invoke again`,
          { importId: progress.importId, objectId },
        )
      }
      const done = await importObject(progress, object, ownerId, deadline, save)
      if (done.wrote) written += 1
      // Not finished, and its place inside the object is saved: the next
      // invocation carries that object on rather than beginning it again.
      if (!done.done) return suspended(progress, written)
      progress.at += 1
      progress.within = undefined
      await save()
      if (Date.now() >= deadline) return suspended(progress, written)
    }
    progress.step = 'finish'
    await save()
    if (Date.now() >= deadline) return suspended(progress, written)
  }

  const ownerId = await soleOwner()
  if (!(await restoreAudit(progress, ownerId, deadline, save))) return suspended(progress, written)
  await restoreWorkspace(progress, ownerId)
  // The last question, and the one that does not depend on having fenced every
  // writer: is this deployment the archive and nothing else?
  await assertNothingOutsideArchive(progress)
  await save()

  try {
    await db.send(new UpdateCommand(advanceTransferHold({ transferId: progress.importId, step: 'importing->cleanup' })))
  } catch (error) {
    if (!isConditionFailed(error)) throw error
    throw conflict(`import ${progress.importId} left phase importing before its last step was recorded`, {
      importId: progress.importId,
    })
  }
  console.log(JSON.stringify({ event: 'import.restored', importId: progress.importId, counts: progress.counts }))
  // Straight on into the cleanup, still under this invocation's lease: the
  // phase moved but the claim did not, so there is nothing to take again.
  const cleaned = await runCleanup(progress.importId, owner, deadline)
  return { ...cleaned, objectsWritten: written, counts: progress.counts }
}

/**
 * The record of what was purged, which is the one thing a purge cannot take
 * away.
 *
 * Walked in sort-key order and resumed from the last one written, for the same
 * reason an object is: a workspace with tens of thousands of purges behind it
 * is more of this than one invocation has, and starting from the top every time
 * would mean never reaching the bottom. Answers whether it got to the end.
 */
const restoreAudit = async (
  progress: Progress,
  owner: string,
  deadline: number,
  save: () => Promise<void>,
): Promise<boolean> => {
  const events = (await readArchiveJson<ArchiveAuditEvent[]>(progress.importId, AUDIT_PATH)) ?? []
  const ordered = [...events].sort((a, b) => {
    const left = `${a.occurredAt}#${a.eventId}`
    const right = `${b.occurredAt}#${b.eventId}`
    return left < right ? -1 : left > right ? 1 : 0
  })
  for (const event of ordered) {
    if (progress.audit !== undefined && `${event.occurredAt}#${event.eventId}` <= progress.audit) {
      continue
    }
    const expected = compact({
      workspaceId: WORKSPACE_ID,
      eventSk: `${event.occurredAt}#${event.eventId}`,
      eventId: event.eventId,
      occurredAt: event.occurredAt,
      actorId: owner,
      action: event.action,
      objectId: event.objectId,
      jobId: event.jobId,
      note: event.note,
      __typename: 'AuditEvent',
    })
    const { Item } = await db.send(
      new GetCommand({
        TableName: table('AUDIT_EVENT_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, eventSk: expected.eventSk },
        ConsistentRead: true,
      }),
    )
    const step = rowStep(`audit event ${event.eventId}`, expected, Item as Record<string, unknown> | undefined)
    if (step.do === 'conflict') throw conflict(step.reason, { importId: progress.importId, eventId: event.eventId })
    if (step.do === 'write') {
      await db.send(
        new PutCommand({
          TableName: table('AUDIT_EVENT_TABLE'),
          Item: expected,
          ConditionExpression: 'attribute_not_exists(eventSk)',
        }),
      )
      progress.counts.auditEvents += 1
    }
    progress.audit = String(expected.eventSk)
    if (Date.now() >= deadline) {
      await save()
      return false
    }
  }
  return true
}

/**
 * That nothing has appeared in the deployment that the archive does not carry.
 *
 * The last thing asked before the archive is taken out of the bucket, and the
 * one check that does not depend on having guessed every way in. Ordinary
 * writes are fenced on this import's own hold, so a note written while it ran
 * is refused — but the fence was added to the writers this code knows about,
 * and "the deployment holds only what was restored" is the completion condition
 * itself. So it is asked of the deployment rather than inferred from the
 * writers, and the import stops short of `cleanup` if the answer is no: the
 * hold stays, the archive stays, and what is extra is named.
 */
const assertNothingOutsideArchive = async (progress: Progress): Promise<void> => {
  const carried = new Set(Object.keys(progress.parents))
  const extra: string[] = []
  let startKey: Record<string, unknown> | undefined
  do {
    const page = await db.send(
      new ScanCommand({
        TableName: table('OBJECT_TABLE'),
        ProjectionExpression: 'workspaceId, objectId',
        // Strongly, for the reason `assertEmpty` is: this is a question about
        // absence, asked at the last moment it can still be acted on.
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
        Limit: 100,
      }),
    )
    for (const item of page.Items ?? []) {
      if (String(item.workspaceId) !== WORKSPACE_ID) continue
      const objectId = String(item.objectId)
      if (objectId === ROOT_OBJECT_ID || carried.has(objectId)) continue
      if (extra.length < 20) extra.push(objectId)
    }
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (startKey)

  if (extra.length === 0) return
  throw conflict(
    `this deployment holds ${extra.length === 20 ? 'at least 20' : String(extra.length)} object(s) the` +
      ` archive does not carry (${extra.slice(0, 5).join(', ')}${extra.length > 5 ? ', …' : ''}), so it is` +
      ' not the workspace the archive describes. The hold and the archive both stay. Remove what does not' +
      ' belong and invoke again, or start again from an empty deployment',
    { reason: 'not-only-the-archive', importId: progress.importId, extra: extra.slice(0, 5) },
  )
}

/**
 * What the workspace calls itself, restored onto the row this import holds.
 *
 * Absolute values rather than a difference, so re-running it costs nothing and
 * changes nothing. `workspaceRef`, `treeVersion` and `adminCount` are the
 * destination's own and are not touched: this deployment is not the one the
 * archive came from and must not claim to be.
 */
const restoreWorkspace = async (progress: Progress, owner: string): Promise<void> => {
  const archived = (await readArchiveJson<ArchiveWorkspace>(progress.importId, WORKSPACE_PATH)) ?? {}
  const sets: string[] = []
  const removes: string[] = []
  const values: Record<string, unknown> = {
    ':id': progress.importId,
    ':importing': 'importing',
  }
  const field = (name: string, value: unknown) => {
    if (value === undefined) {
      removes.push(name)
      return
    }
    sets.push(`${name} = :${name}`)
    values[`:${name}`] = value
  }
  field('label', archived.label)
  field('purpose', archived.purpose)
  field('projectScope', archived.projectScope)
  field('describedBy', archived.describedBy ? owner : undefined)
  field('describedAt', archived.describedAt)

  await db.send(
    new UpdateCommand({
      TableName: table('WORKSPACE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID },
      UpdateExpression:
        (sets.length > 0 ? `SET ${sets.join(', ')}` : '') +
        (removes.length > 0 ? `${sets.length > 0 ? ' ' : ''}REMOVE ${removes.join(', ')}` : ''),
      ConditionExpression: 'transferId = :id AND transferPhase = :importing',
      ExpressionAttributeValues: values,
    }),
  )
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

/**
 * Takes the archive out of the bucket, and only then lets the workspace go.
 *
 * Every version and every delete marker, because the bucket is versioned and a
 * plain delete would leave the bytes as a noncurrent version — a copy a later
 * purge would walk straight past. The listing is asked again from the start of
 * the prefix each round rather than paged from a marker naming something this
 * has just deleted.
 *
 * `cleanup` is the phase where the archive is no longer needed, so a restart
 * carries on even with nothing left to delete, and releases once a listing has
 * come back empty.
 */
const runCleanup = async (
  importId: string,
  owner: string,
  deadline: number,
): Promise<ImportResult> => {
  const hold = holdOf(await readWorkspace())
  if (hold?.transferLeaseOwner !== undefined && hold.transferLeaseOwner !== owner) {
    throw conflict(
      `another invocation of import ${importId} is emptying its archive; this one stops before deleting` +
        ' anything',
      { importId, hold },
    )
  }
  if (hold && (hold.transferId !== importId || hold.transferKind !== 'import')) {
    throw refuse(
      `the workspace is held by ${hold.transferKind} ${hold.transferId}, not import ${importId}; nothing was deleted`,
      { reason: 'held-by-other', importId, hold },
    )
  }
  if (hold && hold.transferPhase !== 'cleanup') {
    throw conflict(`import ${importId} is in phase ${hold.transferPhase}, not cleanup`, { importId, hold })
  }

  const prefix = prefixOf(importId)
  let versionsDeleted = 0
  for (;;) {
    const page = await s3.send(
      new ListObjectVersionsCommand({ Bucket: bucket(), Prefix: prefix, MaxKeys: DELETE_PAGE }),
    )
    const entries = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])].filter(
      (entry) => entry.Key?.startsWith(prefix) && entry.VersionId,
    )
    if (entries.length === 0) break
    for (const entry of entries) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket(), Key: entry.Key!, VersionId: entry.VersionId! }))
      versionsDeleted += 1
      if (Date.now() >= deadline) {
        console.log(JSON.stringify({ event: 'import.cleanup_suspended', importId, versionsDeleted }))
        return { complete: false, importId, phase: 'cleanup', step: 'cleanup', versionsDeleted, released: false }
      }
    }
  }

  if (!hold) {
    console.log(JSON.stringify({ event: 'import.cleaned_unheld', importId, versionsDeleted }))
    return { complete: true, importId, phase: 'released', versionsDeleted, released: false }
  }

  try {
    await db.send(new UpdateCommand(releaseTransferHold({ kind: 'import', transferId: importId })))
  } catch (error) {
    if (!isConditionFailed(error)) throw error
    const now = holdOf(await readWorkspace())
    if (now?.transferId === importId) {
      throw conflict(`import ${importId}'s hold could not be released from phase ${now.transferPhase}`, { importId })
    }
  }
  console.log(JSON.stringify({ event: 'import.complete', importId, versionsDeleted }))
  return { complete: true, importId, phase: 'released', versionsDeleted, released: true }
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

const requireImportId = (importId: unknown): string => {
  if (typeof importId !== 'string' || !IMPORT_ID.test(importId)) {
    throw refuse(
      `importId must be the name of the prefix the archive was copied to, made of letters, digits and hyphens,` +
        ` not ${JSON.stringify(importId)}`,
      { reason: 'bad-import-id' },
    )
  }
  return importId
}

/**
 * Runs one invocation's worth, against a deadline the caller chooses.
 *
 * Exported with the deadline as a parameter, as the export and the backfill are,
 * so a test can hand it one that has already passed and watch every invocation
 * still move by at least one object.
 */
export const runImport = async (event: ImportEvent, deadline: number): Promise<ImportResult> => {
  const mode = event.mode ?? 'import'
  if (mode !== 'import') throw refuse(`mode must be import, not ${JSON.stringify(mode)}`)
  const importId = requireImportId(event.importId)

  // This invocation's own name, minted before anything is read, and given back
  // on every way out. See `takeLease`.
  const owner = newId()
  const hold = holdOf(await readWorkspace())
  if (!hold) return withLease(importId, owner, () => beginImport(importId, owner, deadline))
  if (hold.transferKind !== 'import' || hold.transferId !== importId) {
    throw refuse(
      `the workspace is held by ${hold.transferKind} ${hold.transferId} (phase ${hold.transferPhase}), not by` +
        ` import ${importId}`,
      { reason: 'held-by-other', importId, hold },
    )
  }
  if (hold.transferPhase === 'cleanup') {
    return withLease(importId, owner, async () => {
      // Leased in `cleanup` as well as in `importing`: emptying the prefix is a
      // write, and two invocations doing it at once is the race the lease is for.
      await takeLease(importId, owner, 'cleanup')
      return runCleanup(importId, owner, deadline)
    })
  }
  /*
   * Still in `settling`: the wait was interrupted, or the emptiness check was,
   * and neither has been passed. Both are done again from the top — the wait
   * from `transferSince`, so it is not restarted, only finished — and nothing
   * of the archive is written until they are.
   */
  if (hold.transferPhase === 'settling') {
    return withLease(importId, owner, async () => {
      // Leased here too, so that two invocations do not both wait the window
      // out and then both decide the deployment is empty.
      await takeLease(importId, owner, 'settling')
      const manifest = await requireArchive(importId)
      return finishSettling(importId, owner, hold.transferSince, manifest, deadline)
    })
  }
  if (hold.transferPhase !== 'importing') {
    throw conflict(`import ${importId} is in an unknown phase ${hold.transferPhase}`, { importId, hold })
  }
  return withLease(importId, owner, () => continueImport(importId, owner, deadline))
}

/**
 * `{ importId }` starts an import of the archive under `imports/{importId}/`,
 * and carries it on; invoke it again until it answers `complete: true`, at which
 * point the archive has been taken out of the bucket and the workspace is no
 * longer held. Then run `backfill-blobs` until it says complete, which is what
 * rebuilds the tag counts.
 */
export const handler = async (event: ImportEvent = {}): Promise<ImportResult> =>
  runImport(event ?? {}, Date.now() + BUDGET_MS)
