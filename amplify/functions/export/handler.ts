import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { createHash } from 'node:crypto'

import { EXPORT_PAGE_READ_ATTEMPTS, SEED_SEQUENCE, WORKSPACE_ID } from '../../shared/constants'
import {
  AUDIT_PATH,
  FILES_NOT_CARRIED_PATH,
  FILES_PATH,
  formatVersionFor,
  MANIFEST_PATH,
  MARKDOWN_INDEX_PATH,
  NAMES_PATH,
  SEQUENCE_PATH,
  WORKSPACE_PATH,
  markdownIndex,
  auditShapeProblems,
  fileBytesPath,
  isMissingFile,
  nameProblems,
  nameShapeProblems,
  pageMarkdown,
  pageFileShapeProblems,
  pageHasRedaction,
  pageMarkdownPath,
  pagePath,
  pageProblems,
  sequenceProblems,
  serialise,
  workspaceShapeProblems,
} from '../../shared/export-format'
import type {
  ArchiveActor,
  ArchiveAuditEvent,
  ArchiveComment,
  ArchiveCounts,
  ArchiveFileNotCarried,
  ArchiveName,
  ArchivePage,
  ArchivePageFile,
  ArchiveRevision,
  ArchiveSequence,
  ArchiveWorkspace,
  Manifest,
  MarkdownEntry,
} from '../../shared/export-format'
import { fileKey } from '../../shared/files'
import { newId } from '../../shared/ids'
import { workspacePageId } from '../../shared/keys'
import { formatOf, keywordsOf } from '../../shared/page-format'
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
 * **What is written: pages** (#124). Every page, deleted ones included, as one
 * file holding the page, its whole revision chain with the bodies, its whole
 * thread — events and hidden comments too — and when it started linking each
 * keyword; then the files on the pages (#165), each `PageFile` row whose bytes
 * are in the bucket with those bytes beside it; then the name rows and the
 * `Sequence` rows; then what the workspace calls itself and the audit record.
 * The old model — `Object` and its facets, their revisions and the bytes under
 * them — is not exported (#124 §6-3).
 *
 * **A file is carried with its bytes, or not at all.** A `ready` row's bytes
 * are read from `files/{fileId}`, hashed, and written into the archive. A
 * `pending` row whose bytes are there at the declared size — an upload nobody
 * asked `fileUrl` about — is carried as `ready`, leaving the source row as it
 * was. Every other row is not carried, and is named in
 * `files-not-carried.json` with the reason:
 *
 * - A `pending` row with no bytes (`never-uploaded`), or bytes of another size,
 *   was never a usable file. It is listed as information and does not stop the
 *   export: a file that was never uploaded is not a reason to refuse a backup
 *   of everything else.
 * - A `ready` row whose bytes are gone (`missing`) or of another size
 *   (`size-mismatch`) was a usable file, and an archive without it is not the
 *   backup it would look like. **The export does not reach `exported` with one
 *   of those** unless it was told to (`acceptMissingFiles`): once every row
 *   has been looked at, it fails naming every such file, with the hold kept
 *   and its place saved, so that invoking it again with
 *   `{ exportId, acceptMissingFiles: true }` finishes it with the gap recorded,
 *   and `delete` gives it up. `export:verify` calls an archive that records
 *   one incomplete.
 *
 * **Where the snapshot boundary is.** Writes are not stopped. Each page is read
 * as one state: the page row, then its revisions, comments and keyword rows,
 * then the page row again, all strongly. Every transaction that changes any of
 * those children writes the page row in the same transaction and adds one to
 * its `writeCount`, so two readings with the same count bracket a moment in
 * which nothing about the page changed. A count that moved means a write landed
 * in between and the page is read again, up to `EXPORT_PAGE_READ_ATTEMPTS`
 * times. What is not consistent is one page against another, and against the
 * names read at the end: a rename, a delete or a create landing between them is
 * what `nameProblems` finds, and the answer to it is to export again.
 *
 * **Why the hold outlives the run.** The purge of the model from before the
 * wiki went with it (#159). A file's purge and a deleted page's (#231) each
 * have one: their marking transactions are conditioned on the transfer hold on
 * the `Workspace` row being absent, so whichever commits first, the other sees
 * it — and a file marked first is skipped here (`exportFile`), a page marked
 * first written blanked (`archivePageOf`) with its files skipped. The hold stays
 * for as long as the archive is in the bucket — through `exported` and until
 * `delete` has emptied the prefix — because a purge is a promise about every
 * copy the deployment keeps.
 *
 * **Where a restart learns what it was doing.** The phase on the hold, never
 * the archive. `exporting` continues from `progress.json`, and refuses if it is
 * gone rather than presenting a partial archive as whole; `exported` does
 * nothing; `deleting` carries on emptying even when nothing is left to empty.
 *
 * **Failing out loud.** A page that does not hold together although nothing
 * was written while it was read, a page that will not hold still, names that
 * disagree with the pages: each stops the export where it is, with the phase
 * left `exporting` and the hold kept. An archive that is quietly wrong is worse
 * than no archive, because it is the one somebody would trust.
 */

/**
 * How long one invocation works before it stops at the next unit: a page, or
 * one read of a page's rows when the page is a long one.
 */
const BUDGET_MS = 13 * 60 * 1000

/** Pages, and a page's rows, read per `Query`. The place is saved per unit, so this is only how often to ask. */
const READ_PAGE = 100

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

export type ExportEvent = {
  mode?: string
  exportId?: string
  /**
   * Finish even though some `ready` files' bytes are missing or of another
   * size, recording them in `files-not-carried.json`. Given at the start or on
   * any invocation that carries the export on, and kept from then on.
   */
  acceptMissingFiles?: boolean
}

export type ExportResult = {
  complete: boolean
  mode: 'export' | 'delete'
  exportId: string
  phase: string
  /** Where an unfinished export stopped: `pages`, `files`, `names`, `workspace` or `manifest`. */
  step?: string
  pagesWritten?: number
  counts?: ArchiveCounts
  versionsDeleted?: number
  released?: boolean
  /**
   * On a finished export, every file it did not carry and why, as
   * `files-not-carried.json` has them. A `ready` one among them is a gap the
   * export was told to accept.
   */
  filesNotCarried?: ArchiveFileNotCarried[]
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
 * one to stop is this one. Looking costs a point read per page, and narrows
 * both to the page in flight.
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

// ---------------------------------------------------------------------------
// The archive in the bucket
// ---------------------------------------------------------------------------

/** The three kinds of row a page is read with, in the order they are read. */
const STAGES = ['revisions', 'comments', 'keywords'] as const
type Stage = (typeof STAGES)[number]

/**
 * Where inside one page this export had got to, when an invocation ran out of
 * budget in the middle of it.
 *
 * A page can have thousands of revisions and comments, and the rows already
 * read are kept in the bucket rather than in the place — a spool part per
 * suspension, under `spool/`, which no manifest lists — so that the place
 * stays small and the next invocation picks up at `startKey`.
 *
 * **How this and the re-reading fit together.** The rows read so far are only
 * worth anything while the page has not been written since the reading began,
 * and `writeCount` is what says so: it only ever goes up, so a page that shows
 * the count recorded here has had no transaction commit since. Every invocation
 * that carries a page on reads the page row first; the same count means the
 * spooled rows still describe the page, and the reading carries on from where
 * it stopped. A different count means they may not, and the page is read again
 * from the beginning — the spool is dropped and `attempt` goes up, exactly as
 * when the second reading at the end of a page disagrees with the first. So an
 * interruption is never the reason a page is read twice, and a write is the
 * only one; `attempt` counts readings across invocations, which is what bounds
 * a page that never holds still.
 *
 * **When a spool may go.** Dropping it on a re-read before the place is saved
 * is safe, because the saved count is then one the page has already moved
 * past, and the next invocation re-reads whatever the place says. Dropping a
 * finished page's spool is not, because the saved place still names it with
 * the count the page has; that one waits for the save (`PageEnd`). A part
 * found missing all the same begins the page again (`readSpool`).
 */
type Within = {
  pageId: string
  /** Which reading of this page this is, from 1. */
  attempt: number
  /** The page's `writeCount` when this reading began. */
  writeCount: number
  stage: Stage
  /** Where the `Query` for `stage` carries on from. */
  startKey?: Record<string, unknown>
  /** Spool parts written for this reading. */
  parts: number
}

type Progress = {
  exportId: string
  startedAt: string
  /** Which invocation saved this, so two saves of the same place are never byte-identical. */
  invocation: string
  savedAt: string
  step: 'pages' | 'files' | 'names' | 'workspace' | 'manifest'
  /** The id of the last page finished. */
  cursor?: string
  within?: Within
  /** The id of the last `PageFile` row looked at, carried or not. */
  fileCursor?: string
  /**
   * The rows carried so far, in `fileId` order, for `files.json`. Absent on a
   * place saved by a build from before files were carried.
   */
  pageFiles?: ArchivePageFile[]
  /** The rows not carried so far, in `fileId` order, for `files-not-carried.json`. */
  notCarried?: ArchiveFileNotCarried[]
  /** Set once an invocation asked for it, and kept: finish with `ready` files not carried. */
  acceptMissingFiles?: boolean
  source: Manifest['source']
  /**
   * Whether `sequence.json` holds the `seeds` row, decided where it is written
   * so `workspace.json` agrees with it (#174). Absent on a place saved by a
   * build from before it, which wrote no seed language either.
   */
  seedsFinished?: boolean
  /**
   * Set once a page written holds a redacted revision or comment, which makes
   * the archive version 5 (#231). Absent on a place saved by a build from
   * before it, which wrote no redaction either.
   */
  redacted?: boolean
  /**
   * The pages written blanked because an administrator is purging or has
   * purged them (#231), so their files are skipped as the purged files are.
   * Absent on a place saved by a build from before it.
   */
  purgedPages?: string[]
  /** The version this archive is written in, decided with `workspace.json`. Absent until then. */
  formatVersion?: number
  files: Record<string, { size: number; sha256: string }>
  /** What the name check and the Markdown index need of every page written. */
  pages: Record<string, MarkdownEntry>
  actors: string[]
  counts: ArchiveCounts
}

type Saved = { progress: Progress; etag: string }

const zeroCounts = (): ArchiveCounts => ({
  pages: 0,
  deletedPages: 0,
  revisions: 0,
  comments: 0,
  hiddenComments: 0,
  events: 0,
  names: 0,
  sequences: 0,
  auditEvents: 0,
  files: 0,
  filesNotCarried: 0,
  filesMissing: 0,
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
 * Writes one file's bytes into the archive, as they were read, and remembers
 * their size and hash for the manifest. Rewriting the same file on a resume
 * writes the same bytes, so the place need not say it was done.
 */
const putArchiveBytes = async (progress: Progress, path: string, data: Uint8Array): Promise<string> => {
  const digest = createHash('sha256').update(data)
  const base64 = digest.copy().digest('base64')
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: `${prefixOf(progress.exportId)}${path}`,
      Body: data,
      ContentType: 'application/octet-stream',
      ChecksumSHA256: base64,
    }),
  )
  const sha256 = digest.digest('hex')
  progress.files[path] = { size: data.length, sha256 }
  return sha256
}

const spoolKey = (exportId: string, pageId: string, part: number): string =>
  `${prefixOf(exportId)}spool/${pageId}/${part}.json`

type SpoolPart = { stage: Stage; rows: Record<string, unknown>[] }

/**
 * The rows a reading kept before it was suspended, or `undefined` when one of
 * its parts is not there.
 *
 * Nothing in this handler deletes a part that `progress.json` still names — a
 * finished page's spool is dropped only once the place has moved past it —
 * so a missing part is something done to the bucket from outside, or left by
 * an invocation of an older build. Either way the rows are gone and the
 * reading cannot carry on from where it stopped; the caller begins the page
 * again rather than finishing it without them, or giving up on the export.
 */
const readSpool = async (exportId: string, within: Within): Promise<SpoolPart[] | undefined> => {
  const parts: SpoolPart[] = []
  for (let part = 0; part < within.parts; part += 1) {
    let got
    try {
      got = await s3.send(new GetObjectCommand({ Bucket: bucket(), Key: spoolKey(exportId, within.pageId, part) }))
    } catch (error) {
      if (!isNotFound(error)) throw error
      console.error(
        JSON.stringify({
          event: 'export.spool_missing',
          exportId,
          pageId: within.pageId,
          part,
          parts: within.parts,
          attempt: within.attempt,
        }),
      )
      return undefined
    }
    parts.push(JSON.parse((await got.Body?.transformToString('utf-8')) ?? '') as SpoolPart)
  }
  return parts
}

/**
 * Takes a reading's spool out of the current listing.
 *
 * A plain delete, which in a versioned bucket leaves the bytes under a delete
 * marker: `aws s3 sync` copies current versions only, so a spool does not end
 * up beside the archive on anybody's disk, and the `delete` mode takes out
 * every version under the prefix, these included.
 */
const dropSpool = async (exportId: string, within: Within): Promise<void> => {
  for (let part = 0; part < within.parts; part += 1) {
    await s3.send(new DeleteObjectCommand({ Bucket: bucket(), Key: spoolKey(exportId, within.pageId, part) }))
  }
}

/**
 * Every spool under the export's prefix, every version and delete marker, gone.
 *
 * Run once the pages are all written and before the manifest, because the
 * per-page drop comes *after* a checkpoint and so can be lost: an invocation
 * that saved its place past a page and was then killed, or whose delete
 * failed, leaves that page's spool behind with nothing naming it. This finds
 * it by prefix rather than by remembering it. Every version rather than a
 * delete marker, as `delete` does, because nothing will read a spool again
 * and leaving its bytes as a noncurrent version would only be one more thing
 * `delete` has to walk.
 *
 * Answers whether it got to the end. The clock is read after each delete,
 * so an invocation always takes out at least one, and the next carries on
 * from a fresh listing.
 */
const sweepSpool = async (exportId: string, deadline: number): Promise<boolean> => {
  const prefix = `${prefixOf(exportId)}spool/`
  let versionsDeleted = 0
  for (;;) {
    const page = await s3.send(new ListObjectVersionsCommand({ Bucket: bucket(), Prefix: prefix, MaxKeys: DELETE_PAGE }))
    const entries = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])].filter(
      (entry) => entry.Key?.startsWith(prefix) && entry.VersionId,
    )
    if (entries.length === 0) break
    for (const entry of entries) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket(), Key: entry.Key!, VersionId: entry.VersionId! }))
      versionsDeleted += 1
      if (Date.now() >= deadline) {
        console.log(JSON.stringify({ event: 'export.spool_sweep_suspended', exportId, versionsDeleted }))
        return false
      }
    }
  }
  if (versionsDeleted > 0) console.log(JSON.stringify({ event: 'export.spool_swept', exportId, versionsDeleted }))
  return true
}

// ---------------------------------------------------------------------------
// One page
// ---------------------------------------------------------------------------

const optional = (value: unknown): string | undefined =>
  value === undefined || value === null ? undefined : String(value)

/** Drops the keys whose value is `undefined`, so an absent field is absent from the file. */
const compact = <T extends Record<string, unknown>>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T

const readPageRow = async (pageId: string): Promise<Record<string, unknown> | undefined> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: table('PAGE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, pageId },
      ConsistentRead: true,
    }),
  )
  return Item as Record<string, unknown> | undefined
}

/** A row written before `writeCount` existed has none, and that is zero. */
const writeCountOf = (row: Record<string, unknown>): number =>
  typeof row.writeCount === 'number' ? row.writeCount : 0

const STAGE_TABLE: Record<Stage, string> = {
  revisions: 'PAGE_REVISION_TABLE',
  comments: 'COMMENT_TABLE',
  keywords: 'PAGE_KEYWORD_TABLE',
}

/**
 * The page as the archive carries it, from the rows of one reading.
 *
 * The revisions are put in chain order, oldest first, and any the chain does
 * not reach are kept after it rather than dropped, so that `pageProblems` sees
 * them and says so instead of the export quietly tidying a page it should be
 * refusing. Only the keywords the current body declares are carried; a row for
 * one it no longer declares is a catch-up that has not run yet, and an import
 * rebuilds the posting list from the body.
 *
 * **A page an administrator is purging, or has purged (#231), is written
 * blanked, whatever its rows still hold**: its title empty, every revision's
 * title and body empty and marked redacted — by the row's own redaction where
 * the purge has reached it, by the purge's start and its administrator where
 * it has not — every comment's body empty, inactive and marked the same way,
 * no keywords, and `purgedAt` (the purge's start, while it is still under
 * way). Events say nothing anybody wrote and are carried as they are. This is
 * how an export begun after the purge's mark stays out of its way: the rows
 * are read strongly, after the hold was taken, so a mark that committed before
 * it is seen here; the other order is the purge's to refuse, by its
 * `ConditionCheck` on the `Workspace` row.
 */
export const archivePageOf = (row: Record<string, unknown>, rows: Record<Stage, Record<string, unknown>[]>): ArchivePage => {
  const purge =
    row.purgeState === undefined
      ? undefined
      : {
          at: optional(row.purgedAt) ?? optional(row.purgeStartedAt) ?? String(row.updatedAt),
          startedAt: optional(row.purgeStartedAt) ?? String(row.updatedAt),
          by: optional(row.purgedByActorId) ?? String(row.lastEditedByActorId ?? row.createdByActorId ?? ''),
        }
  /** What a purge leaves of a revision or a comment that the purge has not reached yet. */
  const blanked = (record: Record<string, unknown>) => ({
    redactedAt: optional(record.redactedAt) ?? purge!.startedAt,
    redactedByActorId: optional(record.redactedByActorId) ?? purge!.by,
  })
  const byId = new Map(rows.revisions.map((revision) => [String(revision.revisionId), revision]))
  const chain: Record<string, unknown>[] = []
  const placed = new Set<string>()
  let cursor = optional(row.currentRevisionId)
  while (cursor && byId.has(cursor) && !placed.has(cursor)) {
    placed.add(cursor)
    chain.push(byId.get(cursor)!)
    cursor = optional(byId.get(cursor)!.parentRevisionId)
  }
  chain.reverse()
  for (const revision of rows.revisions) if (!placed.has(String(revision.revisionId))) chain.push(revision)

  const revisions: ArchiveRevision[] = chain.map((revision) =>
    compact({
      revisionId: String(revision.revisionId),
      parentRevisionId: optional(revision.parentRevisionId),
      title: purge ? '' : String(revision.title ?? ''),
      type: String(revision.type ?? ''),
      content: purge ? '' : String(revision.content ?? ''),
      // Only a drawing's is carried, as only a drawing's is stored (#339).
      format: formatOf(revision.format) === 'svg' ? 'svg' : undefined,
      createdAt: String(revision.createdAt),
      createdByActorId: String(revision.createdByActorId),
      createdByAgent: optional(revision.createdByAgent),
      ...(purge
        ? blanked(revision)
        : { redactedAt: optional(revision.redactedAt), redactedByActorId: optional(revision.redactedByActorId) }),
    }),
  )

  const comments: ArchiveComment[] = rows.comments.map((comment) => {
    const said = purge !== undefined && comment.kind === 'comment'
    return compact({
      commentId: String(comment.commentId),
      kind: String(comment.kind),
      createdAt: String(comment.createdAt),
      createdByActorId: String(comment.createdByActorId),
      createdByAgent: optional(comment.createdByAgent),
      body: said ? '' : optional(comment.body),
      status: said ? 'inactive' : optional(comment.status),
      resolvedRevisionId: optional(comment.resolvedRevisionId),
      postedWithRevisionId: optional(comment.postedWithRevisionId),
      hiddenAt: optional(comment.hiddenAt),
      hiddenByActorId: optional(comment.hiddenByActorId),
      restoredAt: optional(comment.restoredAt),
      restoredByActorId: optional(comment.restoredByActorId),
      ...(said
        ? blanked(comment)
        : { redactedAt: optional(comment.redactedAt), redactedByActorId: optional(comment.redactedByActorId) }),
      fromStatus: optional(comment.fromStatus),
      toStatus: optional(comment.toStatus),
    })
  })

  const linked = new Map(rows.keywords.map((keyword) => [String(keyword.keyword), optional(keyword.linkedAt)]))
  const current = byId.get(String(row.currentRevisionId))
  const keywords =
    current && !purge
      ? keywordsOf(String(current.content ?? ''), formatOf(current.format)).map((keyword) =>
          compact({ keyword, linkedAt: linked.get(keyword) }),
        )
      : []

  return compact({
    pageId: String(row.pageId),
    type: String(row.type),
    status: String(row.status),
    title: purge ? '' : String(row.title),
    issueNumber: typeof row.issueNumber === 'number' ? row.issueNumber : undefined,
    currentRevisionId: String(row.currentRevisionId),
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
    lastActiveAt: optional(row.lastActiveAt),
    createdByActorId: optional(row.createdByActorId),
    lastEditedByActorId: optional(row.lastEditedByActorId),
    deletedAt: optional(row.deletedAt),
    commentCount: Number(row.commentCount ?? 0),
    // Every comment of a purged page is written inactive, so none is active.
    activeCommentCount: purge ? 0 : Number(row.activeCommentCount ?? 0),
    keywords,
    revisions,
    comments,
    purgedAt: purge?.at,
  })
}

/**
 * How a page's export ended: unfinished, with its place inside the page saved
 * and the budget spent; or finished, with the spool its reading kept.
 *
 * **Why the spool is handed back rather than dropped here.** A finished page's
 * spool is still what the saved place names until the caller saves a place
 * past it — `within` gone and `cursor` on this page. Dropped before that save,
 * a save that failed or timed out would leave `progress.json` naming parts
 * that are no longer there, and the next invocation, finding the page's count
 * unchanged, would go to read them. So the caller drops it once the save has
 * landed, and the sweep before the manifest takes out any it never got to.
 */
type PageEnd = { finished: false } | { finished: true; spool: Within }

/**
 * One page, read as one state, into the archive.
 *
 * The clock is read after each `Query`, never before, so every invocation reads
 * at least one stretch of rows — a budget too small for one would otherwise
 * spin.
 */
const exportPage = async (
  progress: Progress,
  pageId: string,
  deadline: number,
  save: () => Promise<void>,
): Promise<PageEnd> => {
  const where = { exportId: progress.exportId, pageId }

  for (;;) {
    const first = await readPageRow(pageId)
    if (!first) {
      // Pages are never removed from the table — a deletion is a tombstone —
      // so a page the listing named and this read cannot find is not a state
      // any writer here leaves behind.
      throw failure(`page ${pageId} was listed and is not there to read`, where)
    }
    const count = writeCountOf(first)

    let within = progress.within?.pageId === pageId ? progress.within : undefined
    if (within && within.writeCount !== count) {
      const begun = within.parts > 0 || within.startKey !== undefined || within.stage !== 'revisions'
      if (begun) {
        // Rows were kept under the old count, and a write has landed since.
        console.log(
          JSON.stringify({ event: 'export.page_reread', ...where, attempt: within.attempt, from: within.writeCount, to: count }),
        )
        await dropSpool(progress.exportId, within)
        within = { pageId, attempt: within.attempt + 1, writeCount: count, stage: 'revisions', parts: 0 }
      } else {
        // A reading that has not read anything yet only learns the count it
        // starts from; that is not another attempt.
        within = { ...within, writeCount: count }
      }
    }
    within ??= { pageId, attempt: 1, writeCount: count, stage: 'revisions', parts: 0 }
    if (within.attempt > EXPORT_PAGE_READ_ATTEMPTS) {
      throw failure(
        `page ${pageId} was written to during each of ${EXPORT_PAGE_READ_ATTEMPTS} readings in a row, so no` +
          ' reading of it holds together: writes keep landing on it. Run export again once it is quieter —' +
          ` invoke { mode: "delete", exportId: "${progress.exportId}" } and export again`,
        { ...where, attempts: EXPORT_PAGE_READ_ATTEMPTS },
      )
    }
    const rows: Record<Stage, Record<string, unknown>[]> = { revisions: [], comments: [], keywords: [] }
    const kept = await readSpool(progress.exportId, within)
    if (kept) {
      for (const part of kept) rows[part.stage].push(...part.rows)
    } else {
      /*
       * Part of what this reading kept is gone, so it is begun again from the
       * page's first row, under the count just read.
       *
       * Not another attempt. `attempt` bounds a page that writes keep landing
       * on, and a lost spool says nothing about writes: counting it would let
       * a bucket tidied by hand fail an export of a page nobody touched. Nor
       * can it repeat by itself — the new reading starts with no parts to
       * lose, and this handler never deletes a part the saved place names.
       * What is left of the old parts is taken out now, and anything this
       * misses goes in the sweep before the manifest.
       */
      await dropSpool(progress.exportId, within)
      within = { pageId, attempt: within.attempt, writeCount: count, stage: 'revisions', parts: 0 }
    }
    progress.within = within

    // The rows this invocation reads, for the spool parts it writes if it stops.
    const fresh: Record<Stage, Record<string, unknown>[]> = { revisions: [], comments: [], keywords: [] }
    for (let stage = STAGES.indexOf(within.stage); stage < STAGES.length; stage += 1) {
      const name = STAGES[stage]!
      within.stage = name
      for (;;) {
        const page = await db.send(
          new QueryCommand({
            TableName: table(STAGE_TABLE[name]),
            KeyConditionExpression: 'workspacePageId = :k',
            ExpressionAttributeValues: { ':k': workspacePageId(WORKSPACE_ID, pageId) },
            ConsistentRead: true,
            ExclusiveStartKey: within.startKey,
            Limit: READ_PAGE,
          }),
        )
        const items = (page.Items ?? []) as Record<string, unknown>[]
        rows[name].push(...items)
        fresh[name].push(...items)
        within.startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined
        const stageDone = within.startKey === undefined
        const pageDone = stageDone && stage === STAGES.length - 1
        if (stageDone && !pageDone) {
          within.stage = STAGES[stage + 1]!
        }
        if (!pageDone && Date.now() >= deadline) {
          // One part per kind of row read in this invocation, written only
          // now: a page finished inside one invocation is never spooled.
          for (const stage of STAGES) await spool(progress.exportId, within, { stage, rows: fresh[stage] })
          await save()
          return { finished: false }
        }
        if (stageDone) break
      }
    }

    const second = await readPageRow(pageId)
    if (!second || writeCountOf(second) !== within.writeCount) {
      console.log(
        JSON.stringify({
          event: 'export.page_reread',
          ...where,
          attempt: within.attempt,
          from: within.writeCount,
          to: second ? writeCountOf(second) : null,
        }),
      )
      await dropSpool(progress.exportId, within)
      // The next reading begins from the top of the loop, which reads the page
      // again for the count it starts from.
      progress.within = { pageId, attempt: within.attempt + 1, writeCount: -1, stage: 'revisions', parts: 0 }
      continue
    }

    const archived = archivePageOf(second, rows)
    const problems = pageProblems(archived)
    if (problems.length > 0) {
      for (const problem of problems) console.error(JSON.stringify({ event: 'export.page_broken', ...where, problem }))
      throw failure(
        `page ${pageId} does not hold together although nothing was written to it while it was read:` +
          ` ${problems[0]}${problems.length > 1 ? ` (and ${problems.length - 1} more)` : ''}`,
        { ...where, problems: problems.length },
      )
    }

    await putArchiveFile(progress, pagePath(pageId), serialise(archived))
    if (!archived.deletedAt) {
      const current = archived.revisions.find((revision) => revision.revisionId === archived.currentRevisionId)
      await putArchiveFile(progress, pageMarkdownPath(pageId), pageMarkdown(archived, current?.content ?? '', current?.format))
    }
    // The spool stays until the caller has saved a place past this page; see
    // `PageEnd`.
    progress.within = undefined

    progress.pages[pageId] = compact({
      pageId,
      type: archived.type,
      status: archived.status,
      title: archived.title,
      issueNumber: archived.issueNumber,
      deleted: Boolean(archived.deletedAt),
    })
    const actors = new Set(progress.actors)
    for (const id of [archived.createdByActorId, archived.lastEditedByActorId]) if (id) actors.add(id)
    for (const revision of archived.revisions) {
      for (const id of [revision.createdByActorId, revision.redactedByActorId]) if (id) actors.add(id)
    }
    for (const comment of archived.comments) {
      for (const id of [comment.createdByActorId, comment.hiddenByActorId, comment.restoredByActorId, comment.redactedByActorId]) {
        if (id) actors.add(id)
      }
    }
    progress.actors = [...actors].sort()
    if (pageHasRedaction(archived)) progress.redacted = true
    if (archived.purgedAt !== undefined) {
      progress.purgedPages = [...new Set([...(progress.purgedPages ?? []), pageId])]
      console.log(JSON.stringify({ event: 'export.page_purged', ...where }))
    }
    progress.counts.pages += 1
    if (archived.deletedAt) progress.counts.deletedPages += 1
    progress.counts.revisions += archived.revisions.length
    for (const comment of archived.comments) {
      if (comment.kind === 'comment') {
        progress.counts.comments += 1
        if (comment.status === 'inactive') progress.counts.hiddenComments += 1
      }
      if (comment.kind === 'event') progress.counts.events += 1
    }
    return { finished: true, spool: within }
  }
}

/** One stretch of a page's rows, into the bucket, and counted in the place that names it. */
const spool = async (exportId: string, within: Within, part: SpoolPart): Promise<void> => {
  if (part.rows.length === 0) return
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: spoolKey(exportId, within.pageId, within.parts),
      Body: JSON.stringify(part),
      ContentType: 'application/json',
    }),
  )
  within.parts += 1
}

// ---------------------------------------------------------------------------
// One file
// ---------------------------------------------------------------------------

const filesBucket = (): string => table('FILES_BUCKET')

/**
 * The size of a file's bytes in the bucket, or `undefined` when there are none.
 *
 * This function holds `ListBucket`, so a missing key answers 404 here and not
 * the 403 the objects function sees; a 403 is a grant that is missing, and is
 * thrown rather than read as "not uploaded".
 */
const storedSize = async (fileId: string): Promise<number | undefined> => {
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: filesBucket(), Key: fileKey(fileId) }))
    return Number(head.ContentLength ?? 0)
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw error
  }
}

const storedBytes = async (fileId: string): Promise<Uint8Array | undefined> => {
  try {
    const got = await s3.send(new GetObjectCommand({ Bucket: filesBucket(), Key: fileKey(fileId) }))
    return (await got.Body?.transformToByteArray()) ?? new Uint8Array()
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw error
  }
}

/**
 * One `PageFile` row, and its bytes, into the archive — or counted as not
 * carried when there are no bytes to carry.
 *
 * **The row is checked before anything is read.** Its fields are held to the
 * rules `files.json` is verified by, and its page has to be one this archive
 * carries: pages are read before files, so a file on a page created after the
 * page step is a file whose page the archive would not have — the same kind of
 * reading across a write that names disagreeing with pages are, and answered
 * the same way, by exporting again.
 *
 * A file is at most `MAX_PAGE_FILE_BYTES`, so its bytes are read into memory
 * whole: the function has a GiB, and one file at a time.
 */
const exportFile = async (progress: Progress, row: Record<string, unknown>): Promise<void> => {
  const fileId = String(row.fileId)
  const where = { exportId: progress.exportId, fileId, pageId: optional(row.pageId) }
  /*
   * A file an administrator is purging, or has purged (#231): not carried, and
   * its bytes never read — not in `files.json`, not among the files not
   * carried, and no count of its own. This is how an export begun after the
   * purge's mark stays out of the purge's way: the rows are read strongly,
   * after the hold was taken, so a mark that committed before the hold is
   * seen here. The other order — a hold taken first — is the purge's to
   * refuse, by its `ConditionCheck` on the same `Workspace` row
   * (`purgePageFile`), so no archive in the bucket ever holds bytes a purge
   * is deleting.
   */
  if (row.purgeState !== undefined) {
    console.log(JSON.stringify({ event: 'export.file_purged', ...where }))
    return
  }
  // A file of a page being purged whole (#231), whether or not the page's
  // purge has reached this file yet: the page was written blanked, and its
  // files go with it, by the same reading of the page row.
  if (progress.purgedPages?.includes(String(row.pageId))) {
    console.log(JSON.stringify({ event: 'export.file_of_purged_page', ...where }))
    return
  }
  const archived: ArchivePageFile = compact({
    fileId,
    pageId: String(row.pageId),
    name: String(row.name),
    contentType: String(row.contentType),
    sizeBytes: typeof row.sizeBytes === 'number' ? row.sizeBytes : Number(row.sizeBytes),
    createdAt: String(row.createdAt),
    readyAt: optional(row.readyAt),
    createdByActorId: String(row.createdByActorId),
    createdByAgent: optional(row.createdByAgent),
  })
  const broken = pageFileShapeProblems([archived])
  if (broken.length > 0) {
    for (const problem of broken) console.error(JSON.stringify({ event: 'export.file_broken', ...where, problem }))
    throw failure(
      `file ${fileId}'s row would not verify: ${broken[0]}${broken.length > 1 ? ` (and ${broken.length - 1} more)` : ''}`,
      { ...where, problems: broken.length },
    )
  }
  if (!progress.pages[archived.pageId]) {
    throw failure(
      `file ${fileId} belongs to page ${archived.pageId}, which is not in this archive: the page was created after` +
        ` the export had read the pages. Invoke { mode: "delete", exportId: "${progress.exportId}" } and export again`,
      where,
    )
  }

  const ready = row.status === 'ready'
  const notCarried = (found: number | undefined) => {
    const entry: ArchiveFileNotCarried = compact({
      fileId,
      pageId: archived.pageId,
      name: archived.name,
      sizeBytes: archived.sizeBytes,
      status: ready ? ('ready' as const) : ('pending' as const),
      reason: found !== undefined ? ('size-mismatch' as const) : ready ? ('missing' as const) : ('never-uploaded' as const),
      foundBytes: found,
    })
    ;(progress.notCarried ??= []).push(entry)
    progress.counts.filesNotCarried = progress.notCarried.length
    progress.counts.filesMissing = progress.notCarried.filter(isMissingFile).length
    const event = { event: 'export.file_not_carried', ...where, ...entry }
    // A pending upload never sent is ordinary; anything else is bytes that went
    // missing or arrived wrong, and somebody should look.
    if (entry.reason !== 'never-uploaded') console.error(JSON.stringify(event))
    else console.log(JSON.stringify(event))
  }

  if (!ready) {
    const size = await storedSize(fileId)
    if (size !== archived.sizeBytes) return notCarried(size)
  }
  const data = await storedBytes(fileId)
  if (!data) return notCarried(undefined)
  if (data.length !== archived.sizeBytes) return notCarried(data.length)

  const sha256 = await putArchiveBytes(progress, fileBytesPath(fileId), data)
  ;(progress.pageFiles ??= []).push(archived)
  progress.counts.files = (progress.counts.files ?? 0) + 1
  if (!progress.actors.includes(archived.createdByActorId)) {
    progress.actors = [...progress.actors, archived.createdByActorId].sort()
  }
  console.log(
    JSON.stringify({ event: 'export.file_carried', ...where, sizeBytes: data.length, sha256, wasPending: !ready }),
  )
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/**
 * Starts a new export.
 *
 * The checks that need no hold come first, so that a refusal for them leaves
 * nothing behind. Then the hold, and only then anything in the bucket.
 */
const beginExport = async (deadline: number, owner: string, acceptMissingFiles: boolean): Promise<ExportResult> => {
  const workspace = await readWorkspace()
  if (!workspace) throw refuse('this deployment has no Workspace row')
  if (workspace.purpose !== 'personal') {
    throw refuse(
      `only a personal workspace can be exported, and this one's purpose is ${String(workspace.purpose ?? 'unset')}`,
      { reason: 'not-personal', purpose: workspace.purpose },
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

  return withLease(exportId, owner, () =>
    beginHeld(exportId, startedAt, workspace, deadline, owner, acceptMissingFiles),
  )
}

/**
 * The rest of a new export, once it holds the workspace and is leased.
 *
 * Split out so that every way out of it — a failure, the ordinary end — gives
 * the lease back, without either of them remembering to.
 */
const beginHeld = async (
  exportId: string,
  startedAt: string,
  workspace: Record<string, unknown>,
  deadline: number,
  owner: string,
  acceptMissingFiles: boolean,
): Promise<ExportResult> => {
  const progress: Progress = {
    exportId,
    startedAt,
    invocation: newId(),
    savedAt: startedAt,
    step: 'pages',
    source: compact({
      workspaceRef: optional(workspace.workspaceRef),
      purpose: optional(workspace.purpose),
      label: optional(workspace.label),
    }),
    files: {},
    pages: {},
    pageFiles: [],
    notCarried: [],
    actors: [],
    counts: zeroCounts(),
  }
  const etag = await saveProgress(progress, undefined)
  console.log(JSON.stringify({ event: 'export.started', exportId }))
  return proceed({ progress, etag }, deadline, owner, acceptMissingFiles)
}

/**
 * The answer to an export that has already finished, read back from the
 * archive it wrote.
 *
 * The answer that finished it can be lost — a dropped connection, a client
 * that timed out — and the way to recover is to invoke again with the same
 * exportId. That second answer has to say what the first one said, above all
 * which files the archive does not carry: an export completed with
 * `acceptMissingFiles` that answers a retry with a bare `complete: true` reads
 * as a whole backup, and the gap is found only when somebody restores from it.
 *
 * Read from the manifest and `files-not-carried.json`, not from the place file:
 * those are what was delivered, the ones an import will read, and the place is
 * only how this function got there.
 */
const finishedAnswer = async (exportId: string): Promise<ExportResult> => {
  const manifest = await readArchiveJson<Manifest>(exportId, MANIFEST_PATH)
  if (!manifest) {
    throw failure(
      `export ${exportId} is recorded as exported, but its manifest is not in the bucket; ` +
        `invoke { mode: "delete", exportId: "${exportId}" } and export again`,
      { exportId, reason: 'manifest-missing' },
    )
  }
  const listed = manifest.files.some((file) => file.path === FILES_NOT_CARRIED_PATH)
  const notCarried = listed
    ? ((await readArchiveJson<ArchiveFileNotCarried[]>(exportId, FILES_NOT_CARRIED_PATH)) ?? [])
    : []
  if (listed && notCarried.length !== (manifest.counts.filesNotCarried ?? 0)) {
    throw failure(
      `export ${exportId}'s ${FILES_NOT_CARRIED_PATH} does not match its manifest; ` +
        `invoke { mode: "delete", exportId: "${exportId}" } and export again`,
      { exportId, reason: 'not-carried-mismatch' },
    )
  }
  const missing = notCarried.filter(isMissingFile)
  if (missing.length > 0) {
    console.error(
      JSON.stringify({ event: 'export.finished_incomplete', exportId, filesMissing: missing.length }),
    )
  }
  return {
    complete: true,
    mode: 'export',
    exportId,
    phase: 'exported',
    counts: manifest.counts,
    ...(notCarried.length > 0 ? { filesNotCarried: notCarried } : {}),
  }
}

/** A JSON file of this export's archive, or undefined when it is not there. */
const readArchiveJson = async <T,>(exportId: string, path: string): Promise<T | undefined> => {
  try {
    const got = await s3.send(new GetObjectCommand({ Bucket: bucket(), Key: `${prefixOf(exportId)}${path}` }))
    return JSON.parse((await got.Body?.transformToString('utf-8')) ?? '') as T
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw error
  }
}

const continueExport = async (
  exportId: string,
  deadline: number,
  owner: string,
  acceptMissingFiles: boolean,
): Promise<ExportResult> => {
  const hold = holdOf(await readWorkspace())
  if (!hold || hold.transferId !== exportId || hold.transferKind !== 'export') {
    throw refuse(
      `no export ${exportId} holds this workspace` +
        (hold ? ` (it is held by ${hold.transferKind} ${hold.transferId})` : ''),
      { reason: 'not-held', exportId, hold },
    )
  }
  if (hold.transferPhase === 'exported') return finishedAnswer(exportId)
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
   * `progress.json` would catch it only after it had written page files over
   * the ones the other invocation had already hashed.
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

  return withLease(exportId, owner, () => continueHeld(exportId, deadline, owner, acceptMissingFiles))
}

/** The rest of a resumed export, once this invocation holds the lease. */
const continueHeld = async (
  exportId: string,
  deadline: number,
  owner: string,
  acceptMissingFiles: boolean,
): Promise<ExportResult> => {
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
  return proceed(saved, deadline, owner, acceptMissingFiles)
}

const suspended = (progress: Progress, written: number): ExportResult => {
  console.log(JSON.stringify({ event: 'export.suspended', exportId: progress.exportId, step: progress.step, written }))
  return {
    complete: false,
    mode: 'export',
    exportId: progress.exportId,
    phase: 'exporting',
    step: progress.step,
    pagesWritten: written,
    counts: progress.counts,
  }
}

/** Every row of one partition of a base table, strongly. */
const queryAll = async (variable: string, partition: Record<string, string>): Promise<Record<string, unknown>[]> => {
  const [name, value] = Object.entries(partition)[0]!
  const rows: Record<string, unknown>[] = []
  let startKey: Record<string, unknown> | undefined
  do {
    const page = await db.send(
      new QueryCommand({
        TableName: table(variable),
        KeyConditionExpression: '#k = :k',
        ExpressionAttributeNames: { '#k': name },
        ExpressionAttributeValues: { ':k': value },
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }),
    )
    rows.push(...((page.Items ?? []) as Record<string, unknown>[]))
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (startKey)
  return rows
}

/**
 * The export from wherever its place says, as far as the budget allows.
 *
 * The clock is read after each page, never before, so every invocation moves
 * by at least one unit.
 */
const proceed = async (
  saved: Saved,
  deadline: number,
  owner: string,
  acceptMissingFiles: boolean,
): Promise<ExportResult> => {
  const { progress } = saved
  let etag = saved.etag
  let written = 0
  // Kept once asked for, so a later invocation without the flag does not undo it.
  if (acceptMissingFiles && !progress.acceptMissingFiles) {
    progress.acceptMissingFiles = true
    console.log(JSON.stringify({ event: 'export.accept_missing_files', exportId: progress.exportId }))
  }

  const save = async () => {
    await assertStillExporting(progress.exportId, owner)
    etag = await saveProgress(progress, etag)
  }

  if (progress.step === 'pages') {
    for (;;) {
      const listing = await db.send(
        new QueryCommand({
          TableName: table('PAGE_TABLE'),
          KeyConditionExpression: 'workspaceId = :ws',
          ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
          ProjectionExpression: 'workspaceId, pageId',
          ConsistentRead: true,
          ExclusiveStartKey: progress.cursor ? { workspaceId: WORKSPACE_ID, pageId: progress.cursor } : undefined,
          Limit: READ_PAGE,
        }),
      )
      const pageIds = (listing.Items ?? []).map((item) => String(item.pageId))
      for (const pageId of pageIds) {
        const end = await exportPage(progress, pageId, deadline, save)
        if (!end.finished) return suspended(progress, written)
        written += 1
        progress.cursor = pageId
        await save()
        // Only now does nothing name the page's spool. A drop that fails is
        // not a reason to fail the export: the sweep before the manifest
        // finds what is left by its prefix.
        try {
          await dropSpool(progress.exportId, end.spool)
        } catch (error) {
          console.error(
            JSON.stringify({
              event: 'export.spool_drop_failed',
              exportId: progress.exportId,
              pageId,
              parts: end.spool.parts,
              message: String(error),
            }),
          )
        }
        if (Date.now() >= deadline) return suspended(progress, written)
      }
      if (!listing.LastEvaluatedKey) break
    }
    progress.step = 'files'
    progress.cursor = undefined
    // A place saved by an earlier build has neither, and they are counted from here.
    progress.pageFiles ??= []
    progress.notCarried ??= []
    progress.counts.files ??= 0
    progress.counts.filesNotCarried ??= 0
    progress.counts.filesMissing ??= 0
    await save()
    if (Date.now() >= deadline) return suspended(progress, written)
  }

  if (progress.step === 'files') {
    /*
     * Every `PageFile` row, one at a time, from the last one looked at.
     *
     * After the pages, so that a row can be held to naming a page the archive
     * carries. Each row is one unit: its bytes are read, hashed and written,
     * the place saved past it, and only then is the clock read. A resume after
     * a file was written and before its place was saved writes the same bytes
     * to the same key again, which is the same file.
     */
    for (;;) {
      const listing = await db.send(
        new QueryCommand({
          TableName: table('PAGE_FILE_TABLE'),
          KeyConditionExpression: 'workspaceId = :ws',
          ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
          ConsistentRead: true,
          ExclusiveStartKey: progress.fileCursor ? { workspaceId: WORKSPACE_ID, fileId: progress.fileCursor } : undefined,
          Limit: READ_PAGE,
        }),
      )
      for (const row of (listing.Items ?? []) as Record<string, unknown>[]) {
        await exportFile(progress, row)
        progress.fileCursor = String(row.fileId)
        await save()
        if (Date.now() >= deadline) return suspended(progress, written)
      }
      if (!listing.LastEvaluatedKey) break
    }
    /*
     * Every row has been looked at. A `ready` file whose bytes were not there
     * whole stops the export here unless it was told to go on, naming every
     * one: the place is saved past the last row, so invoking again finds the
     * same answer, and invoking with `acceptMissingFiles` goes on from here.
     */
    const notCarried = progress.notCarried ?? []
    const missing = notCarried.filter(isMissingFile)
    if (missing.length > 0 && !progress.acceptMissingFiles) throw missingFiles(progress, missing)
    for (const entry of missing) {
      console.error(JSON.stringify({ event: 'export.file_missing_accepted', exportId: progress.exportId, ...entry }))
    }
    await putArchiveFile(progress, FILES_PATH, serialise(progress.pageFiles ?? []))
    await putArchiveFile(progress, FILES_NOT_CARRIED_PATH, serialise(notCarried))
    progress.counts.filesNotCarried = notCarried.length
    progress.counts.filesMissing = missing.length
    progress.step = 'names'
    progress.fileCursor = undefined
    await save()
    if (Date.now() >= deadline) return suspended(progress, written)
  }

  if (progress.step === 'names') {
    /*
     * The names and the counters, read after every page, and checked against
     * them before anything says this archive is whole.
     *
     * Pages are read one at a time and the writers are not stopped, so a page
     * created, renamed or deleted after it was passed leaves names that
     * disagree with the pages — out of reads that were each correct. Neither
     * is restorable, so the export stops rather than finishing an archive
     * whose manifest would say it is sound. From `progress.pages`, which every
     * page added as it was written, so this costs no re-reading.
     */
    const names: ArchiveName[] = (await queryAll('PAGE_NAME_TABLE', { workspaceId: WORKSPACE_ID })).map((row) => ({
      name: String(row.name),
      pageId: String(row.pageId),
      createdAt: String(row.createdAt),
    }))
    const sequences: ArchiveSequence[] = (await queryAll('SEQUENCE_TABLE', { workspaceId: WORKSPACE_ID })).map((row) =>
      compact({
        name: String(row.name),
        value: typeof row.value === 'number' ? row.value : undefined,
        completedAt: optional(row.completedAt),
      }),
    )
    progress.seedsFinished = sequences.some((row) => row.name === SEED_SEQUENCE)
    const pages = Object.values(progress.pages)
    const highestIssue = pages.reduce((at, page) => Math.max(at, page.issueNumber ?? 0), 0)
    const problems = [
      ...nameShapeProblems(names).map((problem) => `names: ${problem}`),
      ...nameProblems(pages, names).map(({ name, problem }) => `${name}: ${problem}`),
      ...sequenceProblems(sequences, highestIssue).map((problem) => `sequence: ${problem}`),
    ]
    if (problems.length > 0) {
      for (const problem of problems) {
        console.error(JSON.stringify({ event: 'export.names_broken', exportId: progress.exportId, problem }))
      }
      throw failure(
        `the names in this archive do not agree with its pages: ${problems[0]}` +
          `${problems.length > 1 ? ` (and ${problems.length - 1} more)` : ''}. Something was created, renamed or` +
          ` deleted while the export was reading. Invoke { mode: "delete", exportId: "${progress.exportId}" } and` +
          ' export again',
        { exportId: progress.exportId, problems: problems.length },
      )
    }
    await putArchiveFile(progress, NAMES_PATH, serialise(names))
    await putArchiveFile(progress, SEQUENCE_PATH, serialise(sequences))
    progress.counts.names = names.length
    progress.counts.sequences = sequences.length
    progress.step = 'workspace'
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
      // Only for a seeding not yet finished, which is the one case an import
      // needs it — and the one case an archive is written as version 4 (#174).
      seedLocale: progress.seedsFinished === false ? optional(workspace.seedLocale) : undefined,
    })
    // Every page is written by now, so whether any held a redaction is known.
    progress.formatVersion = formatVersionFor(archivedWorkspace, progress.redacted === true)
    const events: ArchiveAuditEvent[] = (await queryAll('AUDIT_EVENT_TABLE', { workspaceId: WORKSPACE_ID })).map(
      (row) =>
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
    // The same checks the verifier makes of these two files, made before
    // either is written, for the reason `pageProblems` is run on every page.
    const broken = [
      ...workspaceShapeProblems(archivedWorkspace).map((problem) => `${WORKSPACE_PATH}: ${problem}`),
      ...auditShapeProblems(events).map((problem) => `${AUDIT_PATH}: ${problem}`),
    ]
    if (broken.length > 0) {
      for (const problem of broken) {
        console.error(JSON.stringify({ event: 'export.workspace_broken', exportId: progress.exportId, problem }))
      }
      throw failure(
        `the workspace's own rows would not verify: ${broken[0]}` +
          `${broken.length > 1 ? ` (and ${broken.length - 1} more)` : ''}`,
        { exportId: progress.exportId, problems: broken.length },
      )
    }
    await putArchiveFile(progress, WORKSPACE_PATH, serialise(archivedWorkspace))
    await putArchiveFile(progress, AUDIT_PATH, serialise(events))

    const actors = new Set(progress.actors)
    for (const event of events) actors.add(event.actorId)
    if (archivedWorkspace.describedBy) actors.add(archivedWorkspace.describedBy)
    progress.actors = [...actors].sort()
    progress.counts.auditEvents = events.length

    await putArchiveFile(progress, MARKDOWN_INDEX_PATH, markdownIndex(Object.values(progress.pages)))
    progress.step = 'manifest'
    await save()
    if (Date.now() >= deadline) return suspended(progress, written)
  }

  // Before the manifest, so that an archive that says it is whole has no spool
  // beside it for a sync to bring home.
  if (!(await sweepSpool(progress.exportId, deadline))) return suspended(progress, written)

  // A place saved by a build from before files were carried went past `files`
  // without the step, so the archive has no `files.json` to say it carries
  // none — and a version-3 manifest without one does not verify.
  if (progress.pageFiles === undefined || progress.notCarried === undefined) {
    throw failure(
      `export ${progress.exportId} was begun by an earlier build that did not carry files, and has no files.json.` +
        ` Invoke { mode: "delete", exportId: "${progress.exportId}" } and export again`,
      { exportId: progress.exportId },
    )
  }

  // The manifest is last, and its presence is what says the archive is whole.
  const members = new Map(
    (await queryAll('MEMBER_TABLE', { workspaceId: WORKSPACE_ID })).map((row) => [String(row.memberId), row]),
  )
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
    formatVersion: progress.formatVersion ?? formatVersionFor({}, progress.redacted === true),
    exportId: progress.exportId,
    exportedAt: progress.startedAt,
    completedAt: new Date().toISOString(),
    source: progress.source,
    actors,
    counts: progress.counts,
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
  // the last page cannot also be the one that declares the archive done.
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
    pagesWritten: written,
    counts: manifest.counts,
    ...(progress.notCarried.length > 0 ? { filesNotCarried: progress.notCarried } : {}),
  }
}

/**
 * The failure that stops an export with `ready` files it could not carry,
 * naming every one — with its page's title, which the place already has — and
 * saying the two ways on. Each is logged as well, one line per file, so that
 * a log search finds the file rather than a sentence that mentions it.
 */
const missingFiles = (progress: Progress, missing: ArchiveFileNotCarried[]): Error => {
  for (const entry of missing) {
    console.error(
      JSON.stringify({
        event: 'export.file_missing',
        exportId: progress.exportId,
        ...entry,
        pageTitle: progress.pages[entry.pageId]?.title,
      }),
    )
  }
  const described = missing.map((entry) => {
    const title = progress.pages[entry.pageId]?.title
    const why =
      entry.reason === 'size-mismatch'
        ? `size mismatch: the bucket holds ${String(entry.foundBytes)} bytes`
        : 'missing: no bytes at files/' + entry.fileId
    return (
      `file ${entry.fileId} ${JSON.stringify(entry.name)} (${entry.sizeBytes} bytes) on page ${entry.pageId}` +
      `${title !== undefined ? ` ${JSON.stringify(title)}` : ''}: ${why}`
    )
  })
  return failure(
    `${missing.length} file(s) marked ready have no usable bytes in the bucket, so this archive would not be a` +
      ` complete backup: ${described.join('; ')}. The hold stays and the archive has no manifest. Either put the` +
      ` bytes back, invoke { mode: "delete", exportId: "${progress.exportId}" } and export again; or finish this` +
      ` archive with them recorded in ${FILES_NOT_CARRIED_PATH} by invoking { mode: "export", exportId:` +
      ` "${progress.exportId}", acceptMissingFiles: true }`,
    { kind: 'files-missing', exportId: progress.exportId, files: missing.length },
  )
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
     * inside a write of its archive would land that file after the prefix had been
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
  if (event.acceptMissingFiles !== undefined && typeof event.acceptMissingFiles !== 'boolean') {
    throw refuse(`acceptMissingFiles must be true or false, not ${JSON.stringify(event.acceptMissingFiles)}`, {
      reason: 'bad-accept-missing-files',
    })
  }
  const acceptMissingFiles = event.acceptMissingFiles === true
  const owner = newId()
  if (event.exportId === undefined) return beginExport(deadline, owner, acceptMissingFiles)
  return continueExport(requireExportId(event.exportId), deadline, owner, acceptMissingFiles)
}

/**
 * `{ mode: "export" }` starts one and answers with its `exportId`;
 * `{ mode: "export", exportId }` carries it on until `complete: true`;
 * `acceptMissingFiles: true` on either lets it finish without `ready` files
 * whose bytes are missing, recording them (see the header);
 * `{ mode: "delete", exportId }` takes it out of the bucket and releases the
 * hold, and is invoked the same way until it says `complete: true`.
 */
export const handler = async (event: ExportEvent = {}): Promise<ExportResult> =>
  runExport(event ?? {}, Date.now() + BUDGET_MS)
