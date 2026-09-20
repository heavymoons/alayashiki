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
  QueryCommand,
  ScanCommand,
  TransactGetCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { createHash } from 'node:crypto'

import {
  BACKFILL_COMPLETE_PHASE,
  DUE_DATE_COMPLETE_PHASE,
  FINDING_INDEX_COMPLETE_PHASE,
  ROOT_OBJECT_ID,
  WORKSPACE_ID,
} from '../../shared/constants'
import {
  AUDIT_PATH,
  FORMAT_VERSION,
  MANIFEST_PATH,
  MARKDOWN_INDEX_PATH,
  WORKSPACE_PATH,
  bytesPath,
  hasMarkdown,
  markdownIndex,
  markdownPath,
  objectMarkdown,
  objectPath,
  serialise,
  sha256HexOfBase64,
  treeProblems,
} from '../../shared/export-format'
import type {
  ArchiveActor,
  ArchiveArtifact,
  ArchiveAuditEvent,
  ArchiveCounts,
  ArchiveObject,
  ArchiveRevision,
  ArchiveWorkspace,
  Manifest,
  MarkdownNode,
} from '../../shared/export-format'
import { newId } from '../../shared/ids'
import { cleanupOpenPk, workspaceObjectId } from '../../shared/keys'
import { artifactSnapshotOf } from '../shared/snapshots'
import type { ArtifactSnapshot } from '../shared/snapshots'
import {
  acquireTransferHold,
  advanceTransferHold,
  releaseTransferHold,
  standDownTransferLease,
  transferLease,
  transferLeaseUntil,
} from '../shared/transfer'

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const s3 = new S3Client({})

/**
 * Writing a workspace out, and taking the copy away.
 *
 * **Where the snapshot boundary is.** Writes are not stopped. Each object is
 * read whole — `Object`, `TaskFacet` and `FileFacet` in one `TransactGetItems`,
 * because the writers change them in one transaction — and its revisions are
 * the chain that ends at the `currentRevisionId` that read returned. Revisions
 * never change, so one written after the read is simply not on that chain.
 * Bytes are copied by the version a revision recorded, so a Replace landing
 * mid-copy cannot mix into it. What is not consistent is one object against
 * another; the verifier catches a tree that moved underneath (a parent that is
 * not in the archive), and the answer to that is to export again.
 *
 * **Why purge cannot slip in.** The transfer hold on the `Workspace` row is
 * taken *before* the open cleanup jobs are read, and a purge's own transaction
 * is conditioned on that hold being absent. Whichever commits first, the other
 * sees it: a purge that got in first is an open job this reads, and one that
 * comes after is refused. The hold stays for as long as the archive is in the
 * bucket — through `exported` and until `delete` has emptied the prefix —
 * because a purge is a promise about every copy the deployment keeps.
 *
 * **Where a restart learns what it was doing.** The phase on the hold, never
 * the archive. `exporting` continues from `progress.json`, and refuses if it is
 * gone rather than presenting a partial archive as whole; `exported` does
 * nothing; `deleting` carries on emptying even when nothing is left to empty.
 *
 * **Failing out loud.** Bytes a revision names that are not in the bucket, or
 * that do not hash to what the revision says, stop the export where it is: the
 * phase stays `exporting` and the hold stays. An archive that is quietly
 * missing a file is worse than no archive, because it is the one somebody would
 * trust.
 */

/**
 * How long one invocation works before it stops at the next object.
 *
 * Under Lambda's fifteen minutes by enough for the object in flight to finish:
 * the largest single piece of work here is one copy of a hundred-megabyte file,
 * which S3 does without the bytes passing through this function.
 */
const BUDGET_MS = 13 * 60 * 1000

/** Objects read per `Scan` page. The place is saved per object, so this is only how often to ask. */
const SCAN_PAGE = 100

/** One listing's worth of versions to delete, before asking again from the start. */
const DELETE_PAGE = 1000

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

const bucket = (): string => table('ARTIFACT_BUCKET')

/**
 * The ids this accepts, which are the ids it mints.
 *
 * An id is spliced into the prefix the `delete` mode empties, so one containing
 * a slash, or an empty one, would empty somebody else's archive — or every
 * archive at once.
 */
const EXPORT_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/

const prefixOf = (exportId: string): string => `exports/${exportId}/`
const PROGRESS = 'progress.json'

export type ExportEvent = { mode?: string; exportId?: string }

export type ExportResult = {
  complete: boolean
  mode: 'export' | 'delete'
  exportId: string
  phase: string
  /** Where an unfinished export stopped: `objects`, `workspace` or `manifest`. */
  step?: string
  objectsWritten?: number
  counts?: ArchiveCounts
  versionsDeleted?: number
  released?: boolean
}

/**
 * The three ways an invocation ends without doing what was asked, each worded
 * so that the reader knows which it was and what to do.
 *
 * - **refused**: nothing was taken, nothing was written. Fix the condition and
 *   start again.
 * - **conflict**: another invocation, or a person, got there first. The hold is
 *   left exactly as it was.
 * - **failed**: the export found data it will not paper over. The hold stays,
 *   so no purge can run, and `delete` is how to give up on this archive.
 */
const refuse = (reason: string, detail: Record<string, unknown> = {}): Error => {
  console.error(JSON.stringify({ event: 'export.refused', reason, ...detail }))
  return new Error(`export refused: ${reason}`)
}

const conflict = (reason: string, detail: Record<string, unknown> = {}): Error => {
  console.error(JSON.stringify({ event: 'export.conflict', reason, ...detail }))
  return new Error(`export conflict: ${reason}`)
}

const failure = (reason: string, detail: Record<string, unknown> = {}): Error => {
  console.error(JSON.stringify({ event: 'export.failed', reason, ...detail }))
  return new Error(`export failed: ${reason}`)
}

const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : String(error)

const httpStatus = (error: unknown): number | undefined =>
  (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata?.httpStatusCode

const isNotFound = (error: unknown): boolean =>
  ['NoSuchKey', 'NotFound', 'NoSuchVersion'].includes(errorName(error)) || httpStatus(error) === 404

const isConditionFailed = (error: unknown): boolean =>
  errorName(error) === 'ConditionalCheckFailedException'

// ---------------------------------------------------------------------------
// The hold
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
        transferLeaseUntil: workspace.transferLeaseUntil ? String(workspace.transferLeaseUntil) : undefined,
        transferLeaseOwner: workspace.transferLeaseOwner ? String(workspace.transferLeaseOwner) : undefined,
      }
    : undefined

/**
 * That this invocation is still the one writing this export.
 *
 * Asked before every save of the place, because two things can happen beside a
 * running export. A `delete` moves the phase to `deleting`, empties the prefix
 * and releases the hold — and an export that did not look would go on writing
 * into a prefix nothing guards any more. And an invocation whose own lease had
 * run out can find another one carrying the same export on, in which case the
 * one to stop is this one. Looking costs a point read per object, and narrows
 * both to the object in flight.
 */
const assertStillExporting = async (exportId: string, owner: string): Promise<void> => {
  const hold = holdOf(await readWorkspace())
  if (hold?.transferId !== exportId || hold.transferKind !== 'export' || hold.transferPhase !== 'exporting') {
    throw conflict(
      `export ${exportId} no longer holds the workspace in phase exporting` +
        ` (now: ${hold ? `${hold.transferKind} ${hold.transferId} ${hold.transferPhase}` : 'no hold'})`,
      { exportId, hold },
    )
  }
  if (hold.transferLeaseOwner !== owner) {
    throw conflict(
      `another invocation of export ${exportId} has taken it on; this one stops before writing anything else`,
      { exportId, hold },
    )
  }
}

/**
 * Hands this invocation's lease back, whatever it is on its way out of.
 *
 * Every return from an invocation goes through here — finished, out of budget,
 * refused, failed — so that the next invocation and `delete` need not wait the
 * window out. Only an invocation that was killed leaves anybody waiting, which
 * is what the window is long for.
 *
 * It never raises. The lease not being ours any more is the ordinary end of an
 * export that released its whole hold; anything else is worth a line in the log
 * and is not worth losing the answer the caller came for.
 */
const standDownLease = async (exportId: string, owner: string): Promise<void> => {
  try {
    await db.send(new UpdateCommand(standDownTransferLease({ transferId: exportId, owner })))
  } catch (error) {
    if (isConditionFailed(error)) return
    console.error(
      JSON.stringify({ event: 'export.lease_stuck', exportId, message: String(error) }),
    )
  }
}

/** The work of one invocation, with its lease given back however that work ends. */
const withLease = async <T>(exportId: string, owner: string, work: () => Promise<T>): Promise<T> => {
  try {
    return await work()
  } finally {
    await standDownLease(exportId, owner)
  }
}

/**
 * Whether a purge has been asked for and not finished.
 *
 * The base table's own partition, strongly, because "there are none" is the
 * answer that lets an export begin and only this read can give it. A
 * `vocabulary` job does not count: it corrects tallies this does not export.
 */
const openPurgeJob = async (): Promise<Record<string, unknown> | undefined> => {
  let startKey: Record<string, unknown> | undefined
  do {
    const page = await db.send(
      new QueryCommand({
        TableName: table('CLEANUP_JOB_TABLE'),
        KeyConditionExpression: 'jobPk = :pk',
        ExpressionAttributeValues: { ':pk': cleanupOpenPk(WORKSPACE_ID) },
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }),
    )
    const found = (page.Items ?? []).find((job) => job.kind === 'purge')
    if (found) return found as Record<string, unknown>
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (startKey)
  return undefined
}

/**
 * Gives back a hold this invocation took a moment ago and cannot use.
 *
 * Through `deleting`, because the transfer's own rules allow a release from
 * nowhere else, and there is nothing in the bucket yet for that phase to
 * empty.
 */
const abandonFreshHold = async (exportId: string): Promise<void> => {
  // Its own lease is in the way of its own abandonment, and only its own can
  // be: nothing has been written, and no other invocation of an export that has
  // just been minted exists. So the lease is stood down first, by moving with a
  // moment past it.
  await db.send(
    new UpdateCommand({
      TableName: table('WORKSPACE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID },
      UpdateExpression: 'REMOVE transferLeaseUntil',
      ConditionExpression: 'transferId = :id AND transferPhase = :phase',
      ExpressionAttributeValues: { ':id': exportId, ':phase': 'exporting' },
    }),
  )
  await db.send(
    new UpdateCommand(
      advanceTransferHold({
        transferId: exportId,
        step: 'exporting->deleting',
        now: new Date().toISOString(),
      }),
    ),
  )
  await db.send(new UpdateCommand(releaseTransferHold({ kind: 'export', transferId: exportId })))
}

// ---------------------------------------------------------------------------
// The archive in the bucket
// ---------------------------------------------------------------------------

type Progress = {
  exportId: string
  startedAt: string
  /** Which invocation saved this, so two saves of the same place are never byte-identical. */
  invocation: string
  savedAt: string
  step: 'objects' | 'workspace' | 'manifest'
  /** The key of the last object finished. */
  cursor?: Record<string, unknown>
  source: Manifest['source']
  backfillFlags: Record<string, string>
  files: Record<string, { size: number; sha256: string }>
  nodes: Record<string, MarkdownNode>
  actors: string[]
  counts: ArchiveCounts
}

type Saved = { progress: Progress; etag: string }

const zeroCounts = (): ArchiveCounts => ({
  objects: 0,
  revisions: 0,
  tombstones: 0,
  purged: 0,
  redactedRevisions: 0,
  bytes: 0,
  expiredBytes: 0,
  pendingUploads: 0,
  auditEvents: 0,
})

const readProgress = async (exportId: string): Promise<Saved | undefined> => {
  try {
    const got = await s3.send(
      new GetObjectCommand({ Bucket: bucket(), Key: `${prefixOf(exportId)}${PROGRESS}` }),
    )
    const text = (await got.Body?.transformToString('utf-8')) ?? ''
    return { progress: JSON.parse(text) as Progress, etag: String(got.ETag) }
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw error
  }
}

/**
 * Saves the place, and finds out whether anybody else has.
 *
 * Conditional on the ETag this invocation last read or wrote: two invocations
 * of the same export — a retry overlapping the original, a person who invoked
 * twice — would otherwise both go on, each saving a place the other
 * overwrites. The loser of this write stops. Everything either of them wrote
 * before that is an idempotent write of the same content, so nothing needs
 * undoing.
 *
 * The first save asks that no place exist at all, which is what makes a second
 * export with the same id impossible to start by accident.
 */
const saveProgress = async (progress: Progress, etag: string | undefined): Promise<string> => {
  progress.savedAt = new Date().toISOString()
  const body = JSON.stringify(progress)
  try {
    const put = await s3.send(
      new PutObjectCommand({
        Bucket: bucket(),
        Key: `${prefixOf(progress.exportId)}${PROGRESS}`,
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
        `another invocation saved export ${progress.exportId}'s place first; this one stops. Invoke again` +
          ' once the other has returned',
        { exportId: progress.exportId, message: String(error) },
      )
    }
    throw error
  }
}

/** Writes one file of the archive and remembers its size and hash for the manifest. */
const putArchiveFile = async (progress: Progress, path: string, content: string): Promise<void> => {
  const data = Buffer.from(content, 'utf8')
  const digest = createHash('sha256').update(data)
  const base64 = digest.copy().digest('base64')
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: `${prefixOf(progress.exportId)}${path}`,
      Body: data,
      ContentType: path.endsWith('.md') ? 'text/markdown; charset=utf-8' : 'application/json',
      ChecksumSHA256: base64,
    }),
  )
  progress.files[path] = { size: data.length, sha256: digest.digest('hex') }
}

/**
 * Puts one stretch of bytes under `bytes/{sha256}`, by copying, and proves it.
 *
 * `CopyObject` inside the bucket, naming the source version, so the bytes
 * never pass through this function and a later version of the same key cannot
 * be what arrives. S3 is asked to compute a SHA-256 over what it copied, and
 * that answer — not the revision's claim, and not the checksum the source was
 * uploaded with — is what decides. When it does not match, the copy is deleted
 * again before failing: a file under `bytes/` whose name is not its hash would
 * be a lie in the archive even though the export never finishes.
 *
 * A destination that already hashes right is left alone. The same bytes named
 * by two revisions are one file, and a resumed export does not copy twice.
 */
const copyInto = async (
  progress: Progress,
  args: {
    sourceKey: string
    sourceVersionId?: string
    checksumSha256: string
    where: Record<string, unknown>
  },
): Promise<string> => {
  const hex = sha256HexOfBase64(args.checksumSha256)
  const path = bytesPath(hex)
  const key = `${prefixOf(progress.exportId)}${path}`

  try {
    const there = await s3.send(
      new HeadObjectCommand({ Bucket: bucket(), Key: key, ChecksumMode: 'ENABLED' }),
    )
    if (there.ChecksumSHA256 === args.checksumSha256) {
      progress.files[path] = { size: Number(there.ContentLength ?? 0), sha256: hex }
      return hex
    }
  } catch (error) {
    if (!isNotFound(error)) throw error
  }

  const source =
    `${bucket()}/${encodeURIComponent(args.sourceKey)}` +
    (args.sourceVersionId ? `?versionId=${encodeURIComponent(args.sourceVersionId)}` : '')
  let copied
  try {
    copied = await s3.send(
      new CopyObjectCommand({
        Bucket: bucket(),
        Key: key,
        CopySource: source,
        ChecksumAlgorithm: 'SHA256',
      }),
    )
  } catch (error) {
    if (isNotFound(error)) {
      throw failure(
        `bytes missing: ${args.sourceKey}${args.sourceVersionId ? ` version ${args.sourceVersionId}` : ''}` +
          ' is not in the bucket',
        { ...args.where, sourceKey: args.sourceKey, sourceVersionId: args.sourceVersionId },
      )
    }
    throw error
  }

  const computed = copied.CopyObjectResult?.ChecksumSHA256
  if (computed !== args.checksumSha256) {
    if (copied.VersionId) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket(), Key: key, VersionId: copied.VersionId }))
    }
    throw failure(
      `checksum mismatch: ${args.sourceKey}${args.sourceVersionId ? ` version ${args.sourceVersionId}` : ''}` +
        ` hashes to ${String(computed)}, not ${args.checksumSha256}`,
      { ...args.where, sourceKey: args.sourceKey, computed, expected: args.checksumSha256 },
    )
  }

  const head = await s3.send(new HeadObjectCommand({ Bucket: bucket(), Key: key, VersionId: copied.VersionId }))
  progress.files[path] = { size: Number(head.ContentLength ?? 0), sha256: hex }
  return hex
}

/**
 * The bytes a revision's artifact snapshot names, into the archive.
 *
 * `artifactS3Key` is absent on every revision written before there were two
 * prefixes, and every one of those is under `committed/` — the same rule
 * `getDownloadUrl` reads by.
 *
 * Bytes whose deadline has passed are not looked for: they are recorded as
 * `expired` and counted. Bytes whose deadline has not passed, and every
 * permanent byte, must be there.
 */
const exportArtifact = async (
  progress: Progress,
  snapshot: ArtifactSnapshot,
  now: string,
  where: Record<string, unknown>,
): Promise<{ artifact: ArchiveArtifact; expired: boolean }> => {
  const s3Key = snapshot.artifactS3Key ?? `committed/${snapshot.artifactId}`
  const artifact: ArchiveArtifact = {
    artifactId: snapshot.artifactId,
    sha256: snapshot.artifactChecksumSha256 ? sha256HexOfBase64(snapshot.artifactChecksumSha256) : undefined,
    checksumSha256: snapshot.artifactChecksumSha256,
    size: snapshot.artifactSize,
    declaredMimeType: snapshot.artifactDeclaredMimeType,
    s3Key,
    versionId: snapshot.artifactVersionId,
    expiresAt: snapshot.artifactExpiresAt,
  }

  if (snapshot.artifactExpiresAt && snapshot.artifactExpiresAt <= now) {
    return { artifact, expired: true }
  }

  let head
  try {
    head = await s3.send(
      new HeadObjectCommand({
        Bucket: bucket(),
        Key: s3Key,
        VersionId: snapshot.artifactVersionId,
        ChecksumMode: 'ENABLED',
      }),
    )
  } catch (error) {
    if (isNotFound(error)) {
      throw failure(
        `bytes missing: ${s3Key}${snapshot.artifactVersionId ? ` version ${snapshot.artifactVersionId}` : ''}` +
          ' is not in the bucket',
        { ...where, s3Key, versionId: snapshot.artifactVersionId },
      )
    }
    throw error
  }

  // A revision that recorded no version is read at whatever is current, and
  // the checksum below is what stops that from being the wrong bytes.
  const versionId = snapshot.artifactVersionId ?? head.VersionId
  if (!snapshot.artifactVersionId) {
    console.log(JSON.stringify({ event: 'export.version_unrecorded', ...where, s3Key, versionId }))
  }

  const checksum = snapshot.artifactChecksumSha256 ?? head.ChecksumSHA256
  if (!checksum) {
    throw failure(`no checksum: ${s3Key} is named with no SHA-256 and S3 holds none for it`, {
      ...where,
      s3Key,
    })
  }
  if (!snapshot.artifactChecksumSha256) {
    console.log(JSON.stringify({ event: 'export.checksum_unrecorded', ...where, s3Key }))
  }
  if (head.ChecksumSHA256 && head.ChecksumSHA256 !== checksum) {
    throw failure(
      `checksum mismatch: ${s3Key}${versionId ? ` version ${versionId}` : ''} was stored with` +
        ` ${head.ChecksumSHA256}, but the revision says ${checksum}`,
      { ...where, s3Key, stored: head.ChecksumSHA256, expected: checksum },
    )
  }

  const hex = await copyInto(progress, { sourceKey: s3Key, sourceVersionId: versionId, checksumSha256: checksum, where })
  return { artifact: { ...artifact, sha256: hex, checksumSha256: checksum, versionId }, expired: false }
}

/**
 * A body past the inline limit, into the archive, and its text for the Markdown.
 *
 * Read rather than headed: `storeBody` writes these with no SHA-256 of their
 * own, so the name under `bytes/` has to be computed here, and the copy is then
 * checked against it like any other.
 */
const exportBody = async (
  progress: Progress,
  contentS3Key: string,
  where: Record<string, unknown>,
): Promise<{ sha256: string; text: string }> => {
  let got
  try {
    got = await s3.send(new GetObjectCommand({ Bucket: bucket(), Key: contentS3Key }))
  } catch (error) {
    if (isNotFound(error)) {
      throw failure(`body missing: ${contentS3Key} is not in the bucket`, { ...where, contentS3Key })
    }
    throw error
  }
  const data = Buffer.from((await got.Body?.transformToByteArray()) ?? new Uint8Array())
  const checksum = createHash('sha256').update(data).digest('base64')
  const hex = await copyInto(progress, {
    sourceKey: contentS3Key,
    sourceVersionId: got.VersionId,
    checksumSha256: checksum,
    where,
  })
  return { sha256: hex, text: data.toString('utf8') }
}

// ---------------------------------------------------------------------------
// One object
// ---------------------------------------------------------------------------

/** Every revision of one object, from the base table, strongly. */
const revisionsOf = async (objectId: string): Promise<Map<string, Record<string, unknown>>> => {
  const found = new Map<string, Record<string, unknown>>()
  let startKey: Record<string, unknown> | undefined
  do {
    const page = await db.send(
      new QueryCommand({
        TableName: table('REVISION_TABLE'),
        KeyConditionExpression: 'workspaceObjectId = :k',
        ExpressionAttributeValues: { ':k': workspaceObjectId(WORKSPACE_ID, objectId) },
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }),
    )
    for (const item of page.Items ?? []) found.set(String(item.revisionId), item as Record<string, unknown>)
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (startKey)
  return found
}

const optional = (value: unknown): string | undefined =>
  value === undefined || value === null ? undefined : String(value)

const optionalNumber = (value: unknown): number | undefined =>
  value === undefined || value === null ? undefined : Number(value)

/** Drops the keys whose value is `undefined`, so an absent field is absent from the file. */
const compact = <T extends Record<string, unknown>>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T

/**
 * One object, read as one state, and everything it names, into the archive.
 *
 * Returns whether anything was written: the root is the deployment's own and
 * never exported, and a file still waiting for its first upload is counted and
 * left out — it names no bytes, appears in no listing, and the hourly sweep
 * buries it if its upload never comes.
 */
const exportObject = async (progress: Progress, objectId: string, now: string): Promise<boolean> => {
  if (objectId === ROOT_OBJECT_ID) return false

  const key = { workspaceId: WORKSPACE_ID, objectId }
  const { Responses } = await db.send(
    new TransactGetCommand({
      TransactItems: [
        { Get: { TableName: table('OBJECT_TABLE'), Key: key } },
        { Get: { TableName: table('TASK_FACET_TABLE'), Key: key } },
        { Get: { TableName: table('FILE_FACET_TABLE'), Key: key } },
      ],
    }),
  )
  const object = Responses?.[0]?.Item as Record<string, unknown> | undefined
  const task = Responses?.[1]?.Item as Record<string, unknown> | undefined
  const facet = Responses?.[2]?.Item as Record<string, unknown> | undefined
  if (!object) return false

  if (object.pendingUntil) {
    progress.counts.pendingUploads += 1
    console.log(JSON.stringify({ event: 'export.pending_skipped', objectId }))
    return false
  }

  const where = { exportId: progress.exportId, objectId }
  const currentRevisionId = String(object.currentRevisionId ?? '')
  const all = await revisionsOf(objectId)

  // The chain from the current revision back to the first, and only that.
  const chain: Record<string, unknown>[] = []
  const seen = new Set<string>()
  let cursor: string | undefined = currentRevisionId
  while (cursor) {
    if (seen.has(cursor)) throw failure(`revision chain loops: object ${objectId} at ${cursor}`, where)
    const revision = all.get(cursor)
    if (!revision) {
      throw failure(
        `revision chain broken: object ${objectId} names revision ${cursor}, which does not exist`,
        { ...where, revisionId: cursor },
      )
    }
    seen.add(cursor)
    chain.push(revision)
    cursor = optional(revision.parentRevisionId)
  }
  chain.reverse()

  const purged = Boolean(object.purgeState)
  const actors = new Set(progress.actors)
  const addActor = (id: unknown) => {
    if (typeof id === 'string' && id) actors.add(id)
  }
  addActor(object.createdByActorId)
  addActor(object.lastEditedByActorId)

  let currentText: string | undefined
  let currentBytes: { sha256?: string; expired: boolean } | undefined
  const revisions: ArchiveRevision[] = []
  let redacted = 0

  for (const revision of chain) {
    const revisionId = String(revision.revisionId)
    const at = { ...where, revisionId }
    addActor(revision.createdByActorId)
    addActor(revision.redactedByActorId)

    const skeleton = {
      revisionId,
      parentRevisionId: optional(revision.parentRevisionId),
      createdAt: String(revision.createdAt),
      createdByActorId: String(revision.createdByActorId),
      createdByAgent: optional(revision.createdByAgent),
      unattributed: revision.actorPk ? undefined : true,
    }

    if (revision.redactedAt) {
      redacted += 1
      revisions.push(
        compact({
          ...skeleton,
          redactedAt: String(revision.redactedAt),
          redactedByActorId: optional(revision.redactedByActorId),
          purgeJobId: optional(revision.purgeJobId),
        }),
      )
      continue
    }

    if (purged) {
      // A purged object with a revision still holding content is a purge that
      // has not finished, and the open job that would say so is gone. Writing
      // it out would put the content the purge promised to destroy into an
      // archive nothing will ever purge.
      throw failure(
        `purge unfinished: object ${objectId} is purged but revision ${revisionId} is not redacted`,
        at,
      )
    }

    const entry: ArchiveRevision = { ...skeleton }
    if (revision.contentS3Key) {
      const body = await exportBody(progress, String(revision.contentS3Key), at)
      entry.contentSha256 = body.sha256
      if (revisionId === currentRevisionId) currentText = body.text
    } else if (revision.content !== undefined && revision.content !== null) {
      entry.content = String(revision.content)
      if (revisionId === currentRevisionId) currentText = entry.content
    }
    entry.contentBytes = optionalNumber(revision.contentBytes)
    if (revision.metadata !== undefined && revision.metadata !== null) entry.metadata = revision.metadata

    const snapshot = artifactSnapshotOf(revision)
    if (snapshot) {
      const exported = await exportArtifact(progress, snapshot, now, at)
      entry.artifact = compact(exported.artifact)
      if (exported.expired) {
        entry.bytes = 'expired'
        progress.counts.expiredBytes += 1
      }
      if (revisionId === currentRevisionId) {
        currentBytes = { sha256: exported.expired ? undefined : exported.artifact.sha256, expired: exported.expired }
      }
    }
    revisions.push(compact(entry))
  }

  const archived: ArchiveObject = compact({
    objectId,
    kind: String(object.kind),
    title: String(object.title),
    tags: ((object.tags ?? []) as unknown[]).map(String),
    currentRevisionId,
    createdAt: String(object.createdAt),
    updatedAt: String(object.updatedAt),
    createdByActorId: optional(object.createdByActorId),
    lastEditedByActorId: optional(object.lastEditedByActorId),
    deletedAt: optional(object.deletedAt),
    purgeState: optional(object.purgeState),
    task: task
      ? compact({
          status: String(task.status),
          dueAt: optional(task.dueAt),
          priority: optionalNumber(task.priority),
          completedAt: optional(task.completedAt),
        })
      : undefined,
    file: facet
      ? compact({
          parentObjectId: optional(facet.parentObjectId),
          normalizedName: optional(facet.normalizedName),
          childCount: optionalNumber(facet.childCount),
          currentArtifactId: optional(facet.currentArtifactId),
          declaredMimeType: optional(facet.declaredMimeType),
          size: optionalNumber(facet.size),
        })
      : undefined,
    revisions,
  })

  await putArchiveFile(progress, objectPath(objectId), serialise(archived))
  if (hasMarkdown(archived)) {
    await putArchiveFile(progress, markdownPath(archived), objectMarkdown(archived, currentText ?? ''))
  }

  progress.nodes[objectId] = compact({
    objectId,
    kind: archived.kind,
    title: archived.title,
    parentObjectId: archived.file?.parentObjectId,
    deleted: Boolean(archived.deletedAt || archived.purgeState),
    sha256: currentBytes?.sha256,
    expired: currentBytes?.expired ? true : undefined,
  })
  progress.actors = [...actors].sort()
  progress.counts.objects += 1
  progress.counts.revisions += revisions.length
  progress.counts.redactedRevisions += redacted
  if (archived.deletedAt) progress.counts.tombstones += 1
  if (purged) progress.counts.purged += 1
  return true
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** The completion rows an importer will want to know were up. */
const BACKFILL_FLAGS = [BACKFILL_COMPLETE_PHASE, FINDING_INDEX_COMPLETE_PHASE, DUE_DATE_COMPLETE_PHASE]

const readFlag = async (phase: string): Promise<string | undefined> => {
  const { Item } = await db.send(
    new GetCommand({ TableName: table('BACKFILL_STATE_TABLE'), Key: { phase }, ConsistentRead: true }),
  )
  return Item?.finishedAt ? String(Item.finishedAt) : undefined
}

/**
 * Starts a new export, in the only order that keeps purge out.
 *
 * The checks that need no hold come first, so that a refusal for them leaves
 * nothing behind. Then the hold. Then — and only then — the open purge jobs,
 * because a purge that commits after this read is refused by the hold, and one
 * that committed before it is in this read.
 */
const beginExport = async (deadline: number, owner: string): Promise<ExportResult> => {
  const workspace = await readWorkspace()
  if (!workspace) throw refuse('this deployment has no Workspace row')
  if (workspace.purpose !== 'personal') {
    throw refuse(
      `only a personal workspace can be exported, and this one's purpose is ${String(workspace.purpose ?? 'unset')}`,
      { reason: 'not-personal', purpose: workspace.purpose },
    )
  }
  const dueDates = await readFlag(DUE_DATE_COMPLETE_PHASE)
  if (!dueDates) {
    throw refuse(
      `the due-date backfill has not finished (${DUE_DATE_COMPLETE_PHASE} is not up); run backfill-blobs until` +
        ' it answers complete: true, then export',
      { reason: 'due-dates-unmigrated' },
    )
  }
  const existing = holdOf(workspace)
  if (existing) {
    throw refuse(
      `the workspace is already held by ${existing.transferKind} ${existing.transferId} (phase` +
        ` ${existing.transferPhase}); finish or delete that one first`,
      { reason: 'held', ...existing },
    )
  }

  const exportId = newId()
  const startedAt = new Date().toISOString()
  try {
    await db.send(
      new UpdateCommand(
        acquireTransferHold({
          kind: 'export',
          transferId: exportId,
          since: startedAt,
          // Taken with the hold, because the first write follows immediately.
          leaseUntil: transferLeaseUntil(new Date()),
          leaseOwner: owner,
        }),
      ),
    )
  } catch (error) {
    if (isConditionFailed(error)) {
      throw refuse('another transfer took the workspace hold while this export was starting', {
        reason: 'held',
        exportId,
      })
    }
    throw error
  }

  return withLease(exportId, owner, () => beginHeld(exportId, startedAt, workspace, deadline, owner))
}

/**
 * The rest of a new export, once it holds the workspace and is leased.
 *
 * Split out so that every way out of it — the purge refusal, a failure, the
 * ordinary end — gives the lease back, without each of them remembering to.
 */
const beginHeld = async (
  exportId: string,
  startedAt: string,
  workspace: Record<string, unknown>,
  deadline: number,
  owner: string,
): Promise<ExportResult> => {
  let job: Record<string, unknown> | undefined
  try {
    job = await openPurgeJob()
  } catch (error) {
    // Unable to prove there is no purge, so the export cannot go on — and a
    // hold with nothing in the bucket guards nothing.
    await abandonFreshHold(exportId).catch((release: unknown) =>
      console.error(JSON.stringify({ event: 'export.release_failed', exportId, message: String(release) })),
    )
    throw error
  }
  if (job) {
    await abandonFreshHold(exportId)
    throw refuse(
      `a purge is in progress (job ${String(job.jobId)} for object ${String(job.objectId)}); export once it has` +
        ' finished, so that nothing it is destroying is written out',
      { reason: 'purge-open', jobId: job.jobId, objectId: job.objectId },
    )
  }

  const backfillFlags: Record<string, string> = {}
  for (const phase of BACKFILL_FLAGS) {
    const finishedAt = await readFlag(phase)
    if (finishedAt) backfillFlags[phase] = finishedAt
  }

  const progress: Progress = {
    exportId,
    startedAt,
    invocation: newId(),
    savedAt: startedAt,
    step: 'objects',
    source: compact({
      workspaceRef: optional(workspace.workspaceRef),
      purpose: optional(workspace.purpose),
      label: optional(workspace.label),
    }),
    backfillFlags,
    files: {},
    nodes: {},
    actors: [],
    counts: zeroCounts(),
  }
  const etag = await saveProgress(progress, undefined)
  console.log(JSON.stringify({ event: 'export.started', exportId }))
  return proceed({ progress, etag }, deadline, owner)
}

const continueExport = async (exportId: string, deadline: number, owner: string): Promise<ExportResult> => {
  const hold = holdOf(await readWorkspace())
  if (!hold || hold.transferId !== exportId || hold.transferKind !== 'export') {
    throw refuse(
      `no export ${exportId} holds this workspace` +
        (hold ? ` (it is held by ${hold.transferKind} ${hold.transferId})` : ''),
      { reason: 'not-held', exportId, hold },
    )
  }
  if (hold.transferPhase === 'exported') {
    return { complete: true, mode: 'export', exportId, phase: 'exported' }
  }
  if (hold.transferPhase === 'deleting') {
    throw refuse(
      `export ${exportId} is being deleted; invoke { mode: "delete", exportId: "${exportId}" } to finish that`,
      { reason: 'deleting', exportId },
    )
  }
  if (hold.transferPhase !== 'exporting') {
    throw conflict(`export ${exportId} is in an unknown phase ${hold.transferPhase}`, { exportId, hold })
  }

  /*
   * The claim to be the one writing, before anything is read or written.
   *
   * Two things can take it away. A `delete` invoked at the same moment moves
   * the phase to `deleting`, from where it empties the prefix and lets the hold
   * go. And another invocation of this same export — a retry beside the
   * original, a person invoking twice — may be inside its own lease, in which
   * case this one must not write at all: the compare-and-swap on
   * `progress.json` would catch it only after it had written object files and
   * bytes over the ones the other invocation had already hashed.
   *
   * Either way the loser has written nothing.
   */
  const at = new Date()
  try {
    await db.send(
      new UpdateCommand(
        transferLease({
          kind: 'export',
          transferId: exportId,
          owner,
          until: transferLeaseUntil(at),
          now: at.toISOString(),
        }),
      ),
    )
  } catch (error) {
    if (isConditionFailed(error)) {
      const now = holdOf(await readWorkspace())
      if (
        now?.transferId === exportId &&
        now.transferLeaseUntil &&
        now.transferLeaseUntil > at.toISOString()
      ) {
        throw refuse(
          `another invocation of export ${exportId} may still be writing its archive; nothing was written.` +
            ` Invoke again after ${now.transferLeaseUntil}`,
          { reason: 'leased-elsewhere', exportId, leaseUntil: now.transferLeaseUntil },
        )
      }
      throw refuse(
        `export ${exportId} is no longer in phase exporting` +
          `${now ? ` (it is ${now.transferPhase})` : ' (the hold is gone)'}; nothing was written`,
        { reason: 'lease-lost', exportId, hold: now },
      )
    }
    throw error
  }

  return withLease(exportId, owner, () => continueHeld(exportId, deadline, owner))
}

/** The rest of a resumed export, once this invocation holds the lease. */
const continueHeld = async (exportId: string, deadline: number, owner: string): Promise<ExportResult> => {
  const saved = await readProgress(exportId)
  if (!saved) {
    // The hold says the export is part-way, and the only record of how far is
    // gone. Carrying on would produce an archive whose manifest lists only what
    // this invocation happened to write.
    throw conflict(
      `export ${exportId} is exporting but its progress.json is gone, so where it had got to cannot be` +
        ` known. The hold stays. Invoke { mode: "delete", exportId: "${exportId}" } and start a new export`,
      { reason: 'progress-missing', exportId },
    )
  }
  saved.progress.invocation = owner
  return proceed(saved, deadline, owner)
}

const suspended = (progress: Progress, written: number): ExportResult => {
  console.log(JSON.stringify({ event: 'export.suspended', exportId: progress.exportId, step: progress.step, written }))
  return {
    complete: false,
    mode: 'export',
    exportId: progress.exportId,
    phase: 'exporting',
    step: progress.step,
    objectsWritten: written,
    counts: progress.counts,
  }
}

/**
 * The export from wherever its place says, as far as the budget allows.
 *
 * The clock is read after each object, never before, so every invocation moves
 * by at least one — a budget too small for one object would otherwise spin.
 */
const proceed = async (saved: Saved, deadline: number, owner: string): Promise<ExportResult> => {
  const { progress } = saved
  let etag = saved.etag
  let written = 0

  const save = async () => {
    await assertStillExporting(progress.exportId, owner)
    etag = await saveProgress(progress, etag)
  }

  if (progress.step === 'objects') {
    let startKey = progress.cursor
    for (;;) {
      const page = await db.send(
        new ScanCommand({
          TableName: table('OBJECT_TABLE'),
          ProjectionExpression: 'workspaceId, objectId',
          ExclusiveStartKey: startKey,
          Limit: SCAN_PAGE,
        }),
      )
      for (const item of page.Items ?? []) {
        if (String(item.workspaceId) !== WORKSPACE_ID) continue
        const now = new Date().toISOString()
        if (await exportObject(progress, String(item.objectId), now)) written += 1
        progress.cursor = { workspaceId: String(item.workspaceId), objectId: String(item.objectId) }
        await save()
        if (Date.now() >= deadline) return suspended(progress, written)
      }
      startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined
      if (!startKey) break
    }
    progress.step = 'workspace'
    progress.cursor = undefined
    await save()
    if (Date.now() >= deadline) return suspended(progress, written)
  }

  if (progress.step === 'workspace') {
    const workspace = (await readWorkspace()) ?? {}
    const archivedWorkspace: ArchiveWorkspace = compact({
      label: optional(workspace.label),
      purpose: optional(workspace.purpose),
      projectScope: Array.isArray(workspace.projectScope)
        ? (workspace.projectScope as unknown[]).map(String)
        : undefined,
      describedBy: optional(workspace.describedBy),
      describedAt: optional(workspace.describedAt),
    })
    await putArchiveFile(progress, WORKSPACE_PATH, serialise(archivedWorkspace))

    const events: ArchiveAuditEvent[] = []
    let startKey: Record<string, unknown> | undefined
    do {
      const page = await db.send(
        new QueryCommand({
          TableName: table('AUDIT_EVENT_TABLE'),
          KeyConditionExpression: 'workspaceId = :ws',
          ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
          ConsistentRead: true,
          ExclusiveStartKey: startKey,
        }),
      )
      for (const row of page.Items ?? []) {
        events.push(
          compact({
            eventId: String(row.eventId),
            occurredAt: String(row.occurredAt),
            actorId: String(row.actorId),
            action: String(row.action),
            objectId: optional(row.objectId),
            jobId: optional(row.jobId),
            note: optional(row.note),
          }),
        )
      }
      startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined
    } while (startKey)
    await putArchiveFile(progress, AUDIT_PATH, serialise(events))

    const actors = new Set(progress.actors)
    for (const event of events) actors.add(event.actorId)
    if (archivedWorkspace.describedBy) actors.add(archivedWorkspace.describedBy)
    progress.actors = [...actors].sort()
    progress.counts.auditEvents = events.length

    await putArchiveFile(progress, MARKDOWN_INDEX_PATH, markdownIndex(Object.values(progress.nodes)))
    progress.step = 'manifest'
    await save()
    if (Date.now() >= deadline) return suspended(progress, written)
  }

  /*
   * The tree, before anything says this archive is whole.
   *
   * Objects are read one at a time and the writers are not stopped, so the
   * archive is a set of snapshots taken at different moments: a move that
   * happens between two of them can leave a cycle or a live file under a
   * deleted directory, out of reads that were each correct. Neither is
   * restorable, so the export stops rather than finishing an archive whose
   * manifest would say it is sound.
   *
   * From `progress.nodes`, which every object added as it was written, so this
   * costs no re-reading and nothing that a suspension would have to redo.
   */
  const brokenTree = treeProblems(
    new Map(Object.values(progress.nodes).map((node) => [node.objectId, node])),
  )
  if (brokenTree.length > 0) {
    for (const problem of brokenTree) {
      console.error(JSON.stringify({ event: 'export.tree_broken', exportId: progress.exportId, ...problem }))
    }
    const first = brokenTree[0]!
    throw failure(
      `the tree in this archive is not one: object ${first.objectId} — ${first.problem}` +
        `${brokenTree.length > 1 ? ` (and ${brokenTree.length - 1} more)` : ''}. Something moved while the` +
        ` export was reading. Invoke { mode: "delete", exportId: "${progress.exportId}" } and export again`,
      { exportId: progress.exportId, problems: brokenTree.length },
    )
  }

  // The manifest is last, and its presence is what says the archive is whole.
  const members = new Map<string, Record<string, unknown>>()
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
    for (const row of page.Items ?? []) members.set(String(row.memberId), row as Record<string, unknown>)
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (startKey)

  const actors: ArchiveActor[] = progress.actors.map((actorId) => {
    const member = members.get(actorId)
    return compact({
      actorId,
      member: Boolean(member),
      role: optional(member?.role),
      status: optional(member?.status),
      displayName: optional(member?.displayName),
      email: optional(member?.email),
    })
  })

  const paths = Object.keys(progress.files).sort()
  const manifest: Manifest = {
    formatVersion: FORMAT_VERSION,
    exportId: progress.exportId,
    exportedAt: progress.startedAt,
    completedAt: new Date().toISOString(),
    source: progress.source,
    backfillFlags: progress.backfillFlags,
    actors,
    counts: { ...progress.counts, bytes: paths.filter((path) => path.startsWith('bytes/')).length },
    files: paths.map((path) => ({ path, size: progress.files[path]!.size, sha256: progress.files[path]!.sha256 })),
  }

  await assertStillExporting(progress.exportId, owner)
  const body = serialise(manifest)
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: `${prefixOf(progress.exportId)}${MANIFEST_PATH}`,
      Body: body,
      ContentType: 'application/json',
      ChecksumSHA256: createHash('sha256').update(body).digest('base64'),
    }),
  )
  // Saved once more against the ETag, so an invocation that lost the race on
  // the last object cannot also be the one that declares the archive done.
  etag = await saveProgress(progress, etag)
  try {
    await db.send(
      new UpdateCommand(advanceTransferHold({ transferId: progress.exportId, step: 'exporting->exported' })),
    )
  } catch (error) {
    if (isConditionFailed(error)) {
      throw conflict(`export ${progress.exportId} left phase exporting before its manifest was recorded`, {
        exportId: progress.exportId,
      })
    }
    throw error
  }

  console.log(JSON.stringify({ event: 'export.complete', exportId: progress.exportId, counts: manifest.counts }))
  return {
    complete: true,
    mode: 'export',
    exportId: progress.exportId,
    phase: 'exported',
    objectsWritten: written,
    counts: manifest.counts,
  }
}

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

/**
 * Takes an archive out of the bucket, and only then lets the workspace go.
 *
 * **Every version and every delete marker.** The bucket is versioned, so a
 * plain delete leaves the bytes as a noncurrent version under a marker, and a
 * purge afterwards would be destroying every copy but that one. The listing is
 * asked again from the start of the prefix each round, as `deleteEveryVersion`
 * in the sweep does, rather than paged by a marker naming an entry this has
 * just deleted.
 *
 * **Restartable at every point.** Entering `deleting` is a conditional move
 * from `exporting` (abandoning a partial export) or `exported`. Once there, a
 * restart carries on even with nothing left to delete — the archive is not
 * what says where this had got to, the phase is — and releases the hold only
 * after a listing has come back empty.
 */
const runDelete = async (exportId: string, deadline: number): Promise<ExportResult> => {
  let hold = holdOf(await readWorkspace())
  if (hold && (hold.transferId !== exportId || hold.transferKind !== 'export')) {
    throw refuse(
      `the workspace is held by ${hold.transferKind} ${hold.transferId}, not export ${exportId}; nothing was deleted`,
      { reason: 'held-by-other', exportId, hold },
    )
  }

  for (let attempt = 0; hold && hold.transferPhase !== 'deleting'; attempt += 1) {
    if (attempt >= 3) throw conflict(`export ${exportId}'s phase kept moving while delete tried to begin`, { exportId })
    const step =
      hold.transferPhase === 'exporting'
        ? ('exporting->deleting' as const)
        : hold.transferPhase === 'exported'
          ? ('exported->deleting' as const)
          : undefined
    if (!step) throw conflict(`export ${exportId} is in an unknown phase ${hold.transferPhase}`, { exportId, hold })

    const now = new Date().toISOString()
    /*
     * The move waits out whatever invocation may still be writing.
     *
     * Both this and the writer's lease are conditional updates of the same
     * `Workspace` row, so they are serialised by DynamoDB: if the lease landed
     * first this move fails, and if this move landed first the lease fails
     * before its invocation has written anything. Without it, an invocation
     * inside a `CopyObject` would land its bytes after the prefix had been
     * emptied and the hold let go — a copy of the workspace in the bucket that
     * nothing guards and no purge would ever find.
     */
    try {
      await db.send(new UpdateCommand(advanceTransferHold({ transferId: exportId, step, now })))
      console.log(JSON.stringify({ event: 'export.deleting', exportId, from: hold.transferPhase }))
    } catch (error) {
      if (!isConditionFailed(error)) throw error
      const since = holdOf(await readWorkspace())
      if (since?.transferId === exportId && since.transferLeaseUntil && since.transferLeaseUntil > now) {
        throw refuse(
          `an invocation of export ${exportId} may still be writing its archive; nothing was deleted. Invoke` +
            ` delete again after ${since.transferLeaseUntil}`,
          { reason: 'writer-leased', exportId, leaseUntil: since.transferLeaseUntil },
        )
      }
    }
    hold = holdOf(await readWorkspace())
    if (hold && hold.transferId !== exportId) {
      throw refuse(`the workspace is now held by ${hold.transferKind} ${hold.transferId}`, { exportId, hold })
    }
  }

  const prefix = prefixOf(exportId)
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
        console.log(JSON.stringify({ event: 'export.delete_suspended', exportId, versionsDeleted }))
        return {
          complete: false,
          mode: 'delete',
          exportId,
          phase: hold ? 'deleting' : 'released',
          versionsDeleted,
          released: false,
        }
      }
    }
  }

  if (!hold) {
    console.log(JSON.stringify({ event: 'export.deleted_unheld', exportId, versionsDeleted }))
    return { complete: true, mode: 'delete', exportId, phase: 'released', versionsDeleted, released: false }
  }

  try {
    await db.send(new UpdateCommand(releaseTransferHold({ kind: 'export', transferId: exportId })))
  } catch (error) {
    if (!isConditionFailed(error)) throw error
    const now = holdOf(await readWorkspace())
    if (now?.transferId === exportId) {
      throw conflict(`export ${exportId}'s hold could not be released from phase ${now.transferPhase}`, { exportId })
    }
  }
  console.log(JSON.stringify({ event: 'export.deleted', exportId, versionsDeleted }))
  return { complete: true, mode: 'delete', exportId, phase: 'released', versionsDeleted, released: true }
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

const requireExportId = (exportId: unknown): string => {
  if (typeof exportId !== 'string' || !EXPORT_ID.test(exportId)) {
    throw refuse(`exportId must be the id an export returned, not ${JSON.stringify(exportId)}`, {
      reason: 'bad-export-id',
    })
  }
  return exportId
}

/**
 * Runs one invocation's worth, against a deadline the caller chooses.
 *
 * Exported with the deadline as a parameter, as the backfill is, so a test can
 * hand it one that has already passed and watch every invocation still move.
 */
export const runExport = async (event: ExportEvent, deadline: number): Promise<ExportResult> => {
  const mode = event.mode ?? 'export'
  if (mode === 'delete') return runDelete(requireExportId(event.exportId), deadline)
  if (mode !== 'export') throw refuse(`mode must be export or delete, not ${JSON.stringify(mode)}`)
  // This invocation's name, and nothing else's: it is what the lease is held
  // under and what every check that this is still the writer compares against.
  const owner = newId()
  if (event.exportId === undefined) return beginExport(deadline, owner)
  return continueExport(requireExportId(event.exportId), deadline, owner)
}

/**
 * `{ mode: "export" }` starts one and answers with its `exportId`;
 * `{ mode: "export", exportId }` carries it on until `complete: true`;
 * `{ mode: "delete", exportId }` takes it out of the bucket and releases the
 * hold, and is invoked the same way until it says `complete: true`.
 */
export const handler = async (event: ExportEvent = {}): Promise<ExportResult> =>
  runExport(event ?? {}, Date.now() + BUDGET_MS)
