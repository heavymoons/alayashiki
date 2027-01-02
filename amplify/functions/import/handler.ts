import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  ListObjectsV2Command,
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
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { createHash } from 'node:crypto'

import { IMPORT_SETTLE_MS, WORKSPACE_ID } from '../../shared/constants'
import type { PageStatus, PageType, TransferPhase } from '../../shared/constants'
import { utf8ByteLength } from '../../shared/content'
import {
  AUDIT_PATH,
  FILES_NOT_CARRIED_PATH,
  FILES_PATH,
  MANIFEST_PATH,
  NAMES_PATH,
  PRE_WIKI_FORMAT_VERSION,
  PRE_WIKI_REFUSAL,
  READABLE_FORMAT_VERSIONS,
  SEQUENCE_PATH,
  WORKSPACE_PATH,
  carriesFiles,
  fileBytesPath,
  isFileBytesPath,
  isMissingFile,
  pageIdsOf,
  pagePath,
  sha256Hex,
  verifyArchive,
} from '../../shared/export-format'
import type {
  ArchiveAuditEvent,
  ArchiveComment,
  ArchiveFile,
  ArchiveFileNotCarried,
  ArchiveName,
  ArchivePage,
  ArchivePageFile,
  ArchiveRevision,
  ArchiveSequence,
  ArchiveWorkspace,
  Manifest,
  VerifyProblem,
} from '../../shared/export-format'
import { fileKey } from '../../shared/files'
import { newId, snippetOf } from '../../shared/ids'
import { formatOf, snippetSourceOf } from '../../shared/page-format'
import { keywordStatIndexKeys, rebuildKeywordStats } from '../../shared/keyword-stats'
import type { KeywordStatFacts } from '../../shared/keyword-stats'
import {
  actorPk,
  actorSk,
  activeCommentPk,
  commentSk,
  keywordPk,
  linkedSk,
  normalizeName,
  pageSizePk,
  pageSizeSk,
  pageTitlePk,
  pageTypeActiveSk,
  pageTypeStatusPk,
  pageTypeStatusSk,
  workspacePageId,
  wsUpdatedPk,
  wsUpdatedSk,
} from '../../shared/keys'
import {
  acquireTransferHold,
  advanceTransferHold,
  releaseTransferHold,
  releaseUnstartedImport,
  standDownTransferLease,
  transferLease,
  transferLeaseUntil,
} from '../shared/transfer'
import { rowStep } from './replay'
import type { Expected } from './replay'

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const s3 = new S3Client({})

/**
 * Taking an archive back into a deployment that has nothing in it.
 *
 * **What it writes: pages** (#124). Each page's revisions, comments and
 * keyword rows, then the page row; then the name rows, the keyword tallies and
 * the `Sequence` rows; then the files on the pages (#165), each one's bytes
 * under `files/{fileId}` and then its `PageFile` row; then the audit record and
 * what the workspace calls itself. Every index key is built here from the same builders the writers
 * use, and everything derived — a page's snippet, size and cached keywords, its
 * comment counts, the posting list and the whole of `KeywordStat` — is derived
 * here from what was written rather than copied.
 *
 * **What makes it safe to run twice.** No journal. Every key this writes is
 * derived from an id the archive carries, and the deployment it writes into was
 * empty and is held, so nothing else can name those keys. Every row is a `Put`
 * on condition that nothing is there; when something is, it is read strongly
 * and compared with what this import would have written, and only an identical
 * row is passed over — anything else stops the run. The comparison is in
 * `replay.ts`, once.
 *
 * **Why the order within a page is what it is.** The page row is the last thing
 * written for a page, and so it is the page's completion mark: nothing lists a
 * page, resolves a name to it or opens it before that row is there, and an
 * import resumed after a crash finds a page either finished or not yet visible.
 * Revisions go first, oldest first, so a chain is never briefly broken; the
 * keyword rows go after the comments and are built from the current revision,
 * so the page row can say it is indexed at that revision (#124 §6-2: a page
 * whose index lagged where the archive came from is caught up here).
 *
 * **Why a file's bytes go before its row, and are hashed only then.** The row
 * is what lists a file and what `fileUrl` serves, so it is written once its
 * bytes are in place, and a `ready` row always has them. The bytes are checked
 * against the manifest's SHA-256 as they are read to be written, rather than in
 * the verification before the hold: hashing every file there could take one
 * invocation past fifteen minutes. Before the hold they are only held to being
 * present at their size, by listing `imports/{id}/files/` rather than asking
 * about each file — and that check is resumable (`checkFileBytes`), so an
 * archive of many files is checked over as many invocations as it takes,
 * without the hold, before anything is taken. A file whose bytes are already
 * in the bucket — written by an earlier invocation that stopped before the
 * row — is recognised by its size and hash and not written again.
 *
 * **Files the archive says it does not carry** (`files-not-carried.json`) are
 * not written — there is nothing to write — and are listed in every answer of
 * the import and in its log, a `ready` one among them being a gap the person
 * accepted when they exported.
 *
 * **What a restart reads to learn where it was.** The phase on the transfer
 * hold, never the archive — the archive is what the last step deletes.
 * `importing` needs the archive back if it has gone, and says so rather than
 * calling a half-restored deployment finished; `cleanup` carries on emptying
 * whether or not anything is left to empty.
 *
 * **Who wrote all of it.** The owner of this deployment, for every actor the
 * archive records. The originals are in the manifest and stay there; there is
 * nowhere in a new user pool for them to resolve to. Pages carry no tag built
 * out of a member id, so the actor fields are all there is to rewrite.
 */

/** How long one invocation works before stopping at the next unit. */
const BUDGET_MS = 13 * 60 * 1000

/** One listing's worth of versions to delete, before asking again from the start. */
const DELETE_PAGE = 1000

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

const bucket = (): string => table('ARTIFACT_BUCKET')

/** Where a file's bytes go: the bucket the objects function serves them from, under `files/`. */
const filesBucket = (): string => table('FILES_BUCKET')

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

/**
 * The keyword tallies this import is writing, computed once from the archive
 * and kept beside it under a name the manifest does not list.
 *
 * Computing them reads every page file, and the step that writes them can be
 * spread over many invocations; keeping the result means only the first of
 * them pays for the reading. It is derived, so losing it costs that reading
 * again and nothing else, and the cleanup takes it out with the archive.
 */
const KEYWORD_STATS = 'import-keyword-stats.json'

/**
 * How far the check of the files' bytes before the hold has got, kept beside
 * the archive under a name the manifest does not list (`checkFileBytes`). The
 * cleanup takes it out with everything else under the prefix.
 */
const PREFLIGHT = 'import-preflight.json'

export type ImportEvent = { mode?: string; importId?: string }

export type ImportResult = {
  complete: boolean
  importId: string
  phase: string
  /**
   * Where an unfinished import stopped: `checking` (before the hold: the files'
   * bytes are being listed, and nothing is held), `settling`, `pages`, `names`,
   * `keywords`, `sequence`, `files`, `finish` or `cleanup`.
   */
  step?: string
  /** On a reply from `checking`: how many of the manifest's files' bytes have been found at their size so far, of `filesToCheck`. */
  filesChecked?: number
  filesToCheck?: number
  /**
   * When the settling window closes, on a reply that stopped inside it. Nothing
   * has been read or written, the hold is kept, and invoking again after this
   * moment carries on.
   */
  settlingUntil?: string
  pagesWritten?: number
  counts?: ImportCounts
  versionsDeleted?: number
  released?: boolean
  /**
   * What the archive says it does not carry (`files-not-carried.json`), on
   * every reply once the hold is taken. Nothing is written for any of them; a
   * `ready` one is a file the export was told to finish without.
   */
  filesNotCarried?: ArchiveFileNotCarried[]
}

/** Rows written, each counted once however many invocations it took. */
type ImportCounts = {
  pages: number
  revisions: number
  comments: number
  keywords: number
  names: number
  keywordStats: number
  sequences: number
  auditEvents: number
  /** `PageFile` rows, each written after its bytes. */
  files: number
}

const zeroCounts = (): ImportCounts => ({
  pages: 0,
  revisions: 0,
  comments: 0,
  keywords: 0,
  names: 0,
  keywordStats: 0,
  sequences: 0,
  auditEvents: 0,
  files: 0,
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
 * Both of an import's phases write — rows while `importing`, the archive's
 * own deletion while `cleanup` — so both are leased. A second invocation of
 * the same import that arrives while the first is still inside its lease is
 * refused **before it writes anything**, which is the point: two invocations
 * writing the same page, or two emptying the same prefix, are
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

/**
 * The tables whose rows are a workspace's, keyed by the workspace — read with
 * a strong `Query` of its one partition.
 */
const WORKSPACE_KEYED = [
  ['Page', 'PAGE_TABLE'],
  ['PageName', 'PAGE_NAME_TABLE'],
  ['KeywordStat', 'KEYWORD_STAT_TABLE'],
  ['Sequence', 'SEQUENCE_TABLE'],
  ['PageFile', 'PAGE_FILE_TABLE'],
] as const

/**
 * The tables keyed by a page, whose partition key no workspace-wide question
 * can name — read with a strong `Scan` that stops at the first row.
 */
const PAGE_KEYED = [
  ['PageRevision', 'PAGE_REVISION_TABLE'],
  ['PageKeyword', 'PAGE_KEYWORD_TABLE'],
  ['Comment', 'COMMENT_TABLE'],
] as const

/** Whether a table holds any row at all, by a strong `Scan` that stops at the first. */
const anyRow = async (variable: string): Promise<Record<string, unknown> | undefined> => {
  let startKey: Record<string, unknown> | undefined
  do {
    const page = await db.send(
      new ScanCommand({
        TableName: table(variable),
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
        Limit: 1,
      }),
    )
    const [first] = page.Items ?? []
    if (first) return first as Record<string, unknown>
    // An empty page with a key to carry on from is a scan that has not looked
    // everywhere yet, not an answer.
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (startKey)
  return undefined
}

/**
 * That the deployment holds nothing of its own, which is what makes the ids
 * free.
 *
 * Strongly, every read, because the question is about **absence** and an index
 * or a stale replica says nothing about that: a page written a moment ago is
 * exactly the row an eventually consistent read is entitled to miss.
 *
 * The seven page tables and `PageFile` are the whole of it (#118 §8-21,
 * #165). A file row needs a page, so a deployment with one already has a page
 * — but this import writes `PageFile` rows by key, and asking costs one read.
 * `Sequence` among
 * them is what refuses a deployment whose seed pages have been put in place, or
 * that has drawn an issue number — an import goes in before `seedPages`, never
 * after. Nothing of the model from before the wiki is asked about: no path
 * writes it any more, and an archive of pages never carried it (#159).
 */
const assertEmpty = async (): Promise<void> => {
  const notEmpty = (what: string, detail: Record<string, unknown>) =>
    refuse(
      `this deployment is not empty: ${what} is already here. An import restores ids from the archive, so it can` +
        ' only be run into a deployment that has nothing in it — before anybody has written a page, and before' +
        ' the seed pages are put in place',
      { reason: 'not-empty', ...detail },
    )

  for (const [model, variable] of WORKSPACE_KEYED) {
    const { Items } = await db.send(
      new QueryCommand({
        TableName: table(variable),
        KeyConditionExpression: 'workspaceId = :ws',
        ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
        ConsistentRead: true,
        Limit: 1,
      }),
    )
    const [first] = Items ?? []
    if (first) throw notEmpty(`a ${model} row`, { table: model, row: first.pageId ?? first.name ?? first.keyword })
  }
  for (const [model, variable] of PAGE_KEYED) {
    const first = await anyRow(variable)
    if (first) throw notEmpty(`a ${model} row`, { table: model, pageId: first.pageId })
  }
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

// ---------------------------------------------------------------------------
// The files' bytes, checked before the hold
// ---------------------------------------------------------------------------

/**
 * Where the check of the files' bytes had got to, saved after every listing
 * page.
 *
 * Tied to the archive by the manifest's SHA-256: an archive replaced between
 * two invocations is a different archive, and the check begins again rather
 * than trusting what it found in the old one. The `exportId` is there for a
 * person reading the file.
 */
type Preflight = {
  importId: string
  manifestSha256: string
  exportId: string
  startedAt: string
  /** Which invocation saved this, so two saves of the same place are never byte-identical. */
  invocation: string
  savedAt: string
  /** What the next `ListObjectsV2` carries on from; absent before the first and after the last. */
  continuationToken?: string
  /** The last key the listing has answered with: every manifest file up to it has been compared. */
  lastKey?: string
  /** `ListObjectsV2` requests made, across invocations. */
  listings: number
  /** Manifest files found at their size so far. */
  checked: number
  problems: VerifyProblem[]
  complete: boolean
}

type SavedPreflight = { preflight: Preflight; etag: string }

const readPreflight = async (importId: string): Promise<SavedPreflight | undefined> => {
  try {
    const got = await s3.send(new GetObjectCommand({ Bucket: bucket(), Key: `${prefixOf(importId)}${PREFLIGHT}` }))
    const text = (await got.Body?.transformToString('utf-8')) ?? ''
    return { preflight: JSON.parse(text) as Preflight, etag: String(got.ETag) }
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw error
  }
}

/** Saves the check's place against the ETag last seen, as `saveProgress` does: two checking at once, one stops. */
const savePreflight = async (preflight: Preflight, etag: string | undefined): Promise<string> => {
  preflight.savedAt = new Date().toISOString()
  const body = JSON.stringify(preflight)
  try {
    const put = await s3.send(
      new PutObjectCommand({
        Bucket: bucket(),
        Key: `${prefixOf(preflight.importId)}${PREFLIGHT}`,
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
        `another invocation saved import ${preflight.importId}'s check of the files first; this one stops, having` +
          ' taken nothing. Invoke again once the other has returned',
        { importId: preflight.importId, message: String(error) },
      )
    }
    throw error
  }
}

/** Keys in the order S3 lists them: by their UTF-8 bytes. */
const byKey = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b))

type Checked = { done: true; sizes: Map<string, number> } | { done: false; result: ImportResult }

/**
 * That every file's bytes the manifest lists are under the prefix at the size
 * it says — asked before the hold, and resumable.
 *
 * **A listing, not a question per file.** `ListObjectsV2` over
 * `imports/{id}/files/` answers a thousand sizes a request, where a
 * `HeadObject` per file is a round trip each; and every listing page is
 * compared with the manifest's files whose keys it covers, in the order S3
 * lists keys, so a file the listing passed over without naming is a file that
 * is not there. Hashing stays in the files step, as it was.
 *
 * **Resumable, and before anything is taken.** The place — the continuation
 * token, the last key compared, and what was found — is saved under
 * `imports/{id}/import-preflight.json` after every page, and the clock is read
 * after the save, so every invocation moves by at least one page and one that
 * runs out of time answers `{ complete: false, phase: "checking" }` with no
 * hold taken. The next carries on from the token rather than from the top.
 * Nothing about the deployment changes until the check is over; the place is
 * beside the archive, and the import's cleanup takes it out with the rest.
 *
 * **A replaced archive is checked again.** The place names the manifest's
 * SHA-256; a different one begins the check from the start. So does a check
 * that finished with problems, because what is done about them is to put the
 * archive right, and then it has to be looked at again.
 */
const checkFileBytes = async (
  importId: string,
  manifest: Manifest,
  manifestData: Buffer,
  owner: string,
  deadline: number,
): Promise<Checked> => {
  const listed = new Map<string, number | undefined>()
  for (const entry of Array.isArray(manifest.files) ? manifest.files : []) {
    if (entry && typeof entry.path === 'string' && isFileBytesPath(entry.path)) {
      listed.set(entry.path, typeof entry.size === 'number' ? entry.size : undefined)
    }
  }
  // Nothing to list: a version-2 archive, or one with no files. Nothing is written either.
  if (listed.size === 0) return { done: true, sizes: new Map() }

  const prefix = `${prefixOf(importId)}files/`
  const expected = [...listed.keys()].map((path) => ({ path, key: `${prefixOf(importId)}${path}` }))
  expected.sort((a, b) => byKey(a.key, b.key))
  const manifestSha256 = sha256Hex(manifestData)

  const fresh = (): Preflight => ({
    importId,
    manifestSha256,
    exportId: String(manifest.exportId),
    startedAt: new Date().toISOString(),
    invocation: owner,
    savedAt: new Date().toISOString(),
    listings: 0,
    checked: 0,
    problems: [],
    complete: false,
  })
  const saved = await readPreflight(importId)
  let etag = saved?.etag
  let preflight: Preflight
  if (!saved) {
    preflight = fresh()
  } else if (saved.preflight.manifestSha256 !== manifestSha256) {
    console.log(
      JSON.stringify({
        event: 'import.check_restarted',
        importId,
        reason: 'archive-replaced',
        was: saved.preflight.manifestSha256,
        now: manifestSha256,
      }),
    )
    preflight = fresh()
  } else if (saved.preflight.complete && saved.preflight.problems.length > 0) {
    console.log(JSON.stringify({ event: 'import.check_restarted', importId, reason: 'problems-last-time' }))
    preflight = fresh()
  } else {
    preflight = { ...saved.preflight, invocation: owner }
  }

  const missing = (path: string) => preflight.problems.push({ path, problem: 'listed in the manifest but not in the archive' })

  while (!preflight.complete) {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket(), Prefix: prefix, ContinuationToken: preflight.continuationToken }),
    )
    preflight.listings += 1
    const sizes = new Map<string, number>()
    for (const object of page.Contents ?? []) if (object.Key) sizes.set(object.Key, Number(object.Size ?? 0))
    const keys = [...sizes.keys()].sort(byKey)
    const last = page.IsTruncated ? keys.at(-1) : undefined
    if (page.IsTruncated && (!page.NextContinuationToken || last === undefined)) {
      throw conflict(`a listing of ${prefix} said there was more and gave nothing to carry on from`, { importId })
    }
    // The manifest's files this page covers: after the last key compared, and
    // up to this page's last key — or to the end, on the last page.
    for (const { path, key } of expected) {
      if (preflight.lastKey !== undefined && byKey(key, preflight.lastKey) <= 0) continue
      if (last !== undefined && byKey(key, last) > 0) break
      const found = sizes.get(key)
      const declared = listed.get(path)
      if (found === undefined) missing(path)
      else if (declared !== found) {
        preflight.problems.push({ path, problem: `size is ${found} bytes; the manifest says ${JSON.stringify(declared)}` })
      } else preflight.checked += 1
    }
    preflight.lastKey = last ?? preflight.lastKey
    preflight.continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined
    preflight.complete = !page.IsTruncated
    etag = await savePreflight(preflight, etag)
    if (!preflight.complete && Date.now() >= deadline) {
      console.log(
        JSON.stringify({
          event: 'import.check_suspended',
          importId,
          listings: preflight.listings,
          checked: preflight.checked,
          of: expected.length,
        }),
      )
      return {
        done: false,
        result: {
          complete: false,
          importId,
          phase: 'checking',
          step: 'checking',
          filesChecked: preflight.checked,
          filesToCheck: expected.length,
        },
      }
    }
  }

  if (preflight.problems.length > 0) {
    // Named by the file as well as the path where files.json can say which it is.
    const rows = new Map<string, ArchivePageFile>()
    try {
      const value = await readArchiveJson<ArchivePageFile[]>(importId, FILES_PATH)
      for (const row of Array.isArray(value) ? value : []) {
        if (row && typeof row.fileId === 'string') rows.set(fileBytesPath(row.fileId), row)
      }
    } catch (error) {
      console.error(JSON.stringify({ event: 'import.check_names_unread', importId, message: String(error) }))
    }
    const described = preflight.problems.map(({ path, problem }) => {
      const row = rows.get(path)
      return `${path}${row ? ` (${JSON.stringify(row.name)} on page ${row.pageId})` : ''}: ${problem}`
    })
    for (const line of described) console.error(JSON.stringify({ event: 'import.file_bytes_refused', importId, problem: line }))
    throw refuse(
      `the archive at ${prefixOf(importId)} does not have every file's bytes the manifest lists, so nothing was` +
        ` written and nothing is held: ${described.slice(0, 20).join('; ')}` +
        `${described.length > 20 ? ` (and ${described.length - 20} more)` : ''}. Put the archive back as it was` +
        ' exported — `pnpm export:verify` says whether a copy is — and invoke again; the check begins again',
      { reason: 'archive-broken', importId, problems: preflight.problems.length },
    )
  }
  console.log(
    JSON.stringify({ event: 'import.checked', importId, files: expected.length, listings: preflight.listings }),
  )
  return { done: true, sizes: new Map([...listed].map(([path, size]) => [path, size ?? -1])) }
}

type Step = 'pages' | 'names' | 'keywords' | 'sequence' | 'files' | 'finish'

type Progress = {
  importId: string
  startedAt: string
  /** Which invocation saved this, so two saves of the same place are never byte-identical. */
  invocation: string
  savedAt: string
  step: Step
  /** How far through the step's list — pages, names, tallies or sequences — this has written. */
  at: number
  /**
   * Where inside the page at `at` this had got to, when an invocation ran out
   * of budget in the middle of one.
   *
   * A page can have thousands of revisions and comments, and an import that
   * could only stop between pages would begin that page again on every
   * invocation and never reach the end of it. So the clock is read between
   * rows as well, and this is what the next invocation carries on from: the
   * rows of each kind already written. Skipping them is the trust `at` already
   * asks for — the place was saved by this import, under its own lease,
   * against the ETag of the file it saved — and losing the place costs a walk
   * that finds every one of those rows already there.
   */
  within?: { pageId: string; revisions: number; comments: number; keywords: number }
  /** The sort key of the last audit event written, for the same reason. */
  audit?: string
  /**
   * The archive's `formatVersion` when this import began, so an archive put
   * back as another version is noticed rather than read as this one. Absent on
   * a place saved by an earlier build.
   */
  formatVersion?: number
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
// Rows, written once
// ---------------------------------------------------------------------------

/**
 * One row, put where nothing is, or recognised as this import's own.
 *
 * The `Put` is conditioned on the key being free, so the ordinary case costs
 * one write and no read. When the key is taken it is read strongly and judged
 * by `rowStep`: exactly the row this import would write is a row an earlier
 * invocation of it wrote, and is passed over; anything else is somebody else's
 * row on a key only this import should be able to name, and stops the run.
 * Answers whether it wrote.
 */
const putOnce = async (args: {
  variable: string
  key: Record<string, unknown>
  item: Expected
  what: string
  where: Record<string, unknown>
}): Promise<boolean> => {
  const keyAttribute = Object.keys(args.key).at(-1)!
  try {
    await db.send(
      new PutCommand({
        TableName: table(args.variable),
        Item: args.item,
        ConditionExpression: 'attribute_not_exists(#key)',
        ExpressionAttributeNames: { '#key': keyAttribute },
      }),
    )
    return true
  } catch (error) {
    if (!isConditionFailed(error)) throw error
  }
  const { Item } = await db.send(
    new GetCommand({ TableName: table(args.variable), Key: args.key, ConsistentRead: true }),
  )
  const step = rowStep(args.what, args.item, Item as Record<string, unknown> | undefined)
  if (step.do === 'done') return false
  throw conflict(
    step.do === 'conflict' ? step.reason : `${args.what} was there a moment ago and is gone; nothing here deletes it`,
    args.where,
  )
}

// ---------------------------------------------------------------------------
// One page
// ---------------------------------------------------------------------------

/** The revisions of one page, oldest first, walked from the current one. The verifier has already said it closes. */
const chainOf = (page: ArchivePage): ArchiveRevision[] => {
  const byId = new Map(page.revisions.map((revision) => [revision.revisionId, revision]))
  const chain: ArchiveRevision[] = []
  let cursor: string | undefined = page.currentRevisionId
  while (cursor) {
    const revision = byId.get(cursor)
    if (!revision || chain.includes(revision)) {
      throw failure(`the archive's chain for page ${page.pageId} breaks at ${cursor}`, { pageId: page.pageId })
    }
    chain.push(revision)
    cursor = revision.parentRevisionId
  }
  return chain.reverse()
}

/** The thread in the order the table keeps it, which is its sort key's. */
const threadOf = (page: ArchivePage): ArchiveComment[] =>
  [...page.comments].sort((a, b) => {
    const left = commentSk(a.createdAt, a.commentId)
    const right = commentSk(b.createdAt, b.commentId)
    return left < right ? -1 : left > right ? 1 : 0
  })

/**
 * The posting rows the page's current revision calls for, with when each was
 * linked.
 *
 * The archive's `linkedAt` where it has one. Where it has none, the page's
 * keyword rows had not caught up when it was exported, and the time is the
 * current revision's `createdAt` — the time the catch-up itself would have
 * written (#118 §8-10). A deleted page declares nothing: its current revision
 * is the tombstone.
 */
const postingOf = (page: ArchivePage, current: ArchiveRevision): { keyword: string; linkedAt: string }[] =>
  page.keywords.map((entry) => ({ keyword: entry.keyword, linkedAt: entry.linkedAt ?? current.createdAt }))

const revisionRow = (page: ArchivePage, revision: ArchiveRevision, owner: string): Expected =>
  compact({
    workspacePageId: workspacePageId(WORKSPACE_ID, page.pageId),
    revisionId: revision.revisionId,
    workspaceId: WORKSPACE_ID,
    pageId: page.pageId,
    parentRevisionId: revision.parentRevisionId,
    content: revision.content,
    contentBytes: utf8ByteLength(revision.content),
    // Only a drawing's, as the writers record it (#339).
    format: formatOf(revision.format) === 'svg' ? 'svg' : undefined,
    title: revision.title,
    type: revision.type,
    createdByActorId: owner,
    createdByAgent: revision.createdByAgent,
    createdAt: revision.createdAt,
    // A redacted revision's title and body are already empty in the archive,
    // so its `contentBytes` above is 0, as the redaction left it (#231).
    redactedAt: revision.redactedAt,
    redactedByActorId: revision.redactedByActorId ? owner : undefined,
    actorPk: actorPk(WORKSPACE_ID, owner),
    actorSk: actorSk(revision.createdAt, revision.revisionId),
    __typename: 'PageRevision',
  })

const commentRow = (page: ArchivePage, comment: ArchiveComment, owner: string): Expected =>
  compact({
    workspacePageId: workspacePageId(WORKSPACE_ID, page.pageId),
    commentSk: commentSk(comment.createdAt, comment.commentId),
    commentId: comment.commentId,
    workspaceId: WORKSPACE_ID,
    pageId: page.pageId,
    kind: comment.kind,
    body: comment.body,
    status: comment.status,
    resolvedRevisionId: comment.resolvedRevisionId,
    postedWithRevisionId: comment.postedWithRevisionId,
    hiddenByActorId: comment.hiddenByActorId ? owner : undefined,
    hiddenAt: comment.hiddenAt,
    restoredByActorId: comment.restoredByActorId ? owner : undefined,
    restoredAt: comment.restoredAt,
    // Inactive, as the verifier holds every redacted comment to be (#231), so
    // it is in no active count and not in `byPageActive`.
    redactedByActorId: comment.redactedByActorId ? owner : undefined,
    redactedAt: comment.redactedAt,
    fromStatus: comment.fromStatus,
    toStatus: comment.toStatus,
    createdByActorId: owner,
    createdByAgent: comment.createdByAgent,
    createdAt: comment.createdAt,
    // `byPageActive` is sparse: an active comment is in it, a hidden one and an
    // event are not.
    activeCommentPk:
      comment.kind === 'comment' && comment.status === 'active'
        ? activeCommentPk(WORKSPACE_ID, page.pageId)
        : undefined,
    actorPk: actorPk(WORKSPACE_ID, owner),
    actorSk: actorSk(comment.createdAt, comment.commentId),
    __typename: 'Comment',
  })

const keywordRow = (page: ArchivePage, posting: { keyword: string; linkedAt: string }): Expected => ({
  workspacePageId: workspacePageId(WORKSPACE_ID, page.pageId),
  keyword: posting.keyword,
  workspaceId: WORKSPACE_ID,
  pageId: page.pageId,
  keywordPk: keywordPk(WORKSPACE_ID, posting.keyword),
  linkedSk: linkedSk(posting.linkedAt, page.pageId),
  linkedAt: posting.linkedAt,
  __typename: 'PageKeyword',
})

/**
 * The `Page` row, index keys and all, from the archive's logical form.
 *
 * Built as the writers leave it: the change feed's keys on every page,
 * tombstones included; the listing keys only on a page that is not deleted,
 * because `deleteSteps` takes them off. The snippet, the size and the cached
 * keywords are the current revision's, the comment counts are the comments
 * this import wrote, and `indexedRevisionId` is the current revision, because
 * the posting rows were written from it a step ago. A purged page (#231) is
 * written `purged`, with its `purgedAt` and no `normalizedTitle`; it declares
 * no keyword and holds no `t:` name, so `rebuildKeywordStats` counts nothing
 * of it. `lastActiveAt` is the archive's, or its `updatedAt` when it has none
 * (#266) — what the sweep would have given the page — and a live page gets
 * `typeActiveSk` with the other listing keys, so no imported page waits for
 * the sweep to be in the `active` list. `writeCount` is left out:
 * nothing has written this page here yet, and an absent count is zero.
 */
const pageRow = (page: ArchivePage, current: ArchiveRevision, owner: string): Expected => {
  const type = page.type as PageType
  const status = page.status as PageStatus
  const contentBytes = utf8ByteLength(current.content)
  const comments = page.comments.filter((comment) => comment.kind === 'comment')
  const lastActiveAt = page.lastActiveAt ?? page.updatedAt
  return compact({
    workspaceId: WORKSPACE_ID,
    pageId: page.pageId,
    type,
    status,
    title: page.title,
    // A purged page has no title to sort by, and `byTitle` takes no empty key (#231).
    normalizedTitle: page.purgedAt === undefined ? normalizeName(page.title) : undefined,
    issueNumber: page.issueNumber,
    currentRevisionId: page.currentRevisionId,
    indexedRevisionId: page.currentRevisionId,
    // The current revision's format, as `editSteps` leaves the row (#339).
    format: formatOf(current.format) === 'svg' ? 'svg' : undefined,
    snippet: snippetOf(snippetSourceOf(current.content, formatOf(current.format))),
    contentBytes,
    keywords: page.keywords.map((entry) => entry.keyword),
    commentCount: comments.length,
    activeCommentCount: comments.filter((comment) => comment.status === 'active').length,
    createdByActorId: page.createdByActorId ? owner : undefined,
    lastEditedByActorId: page.lastEditedByActorId ? owner : undefined,
    createdAt: page.createdAt,
    updatedAt: page.updatedAt,
    lastActiveAt,
    deletedAt: page.deletedAt,
    // Purged as the archive says (#231): every reader refuses it, and every
    // write — `LIVE` holds no `purgeState`. Its history arrived already empty.
    purgeState: page.purgedAt === undefined ? undefined : 'purged',
    purgedAt: page.purgedAt,
    wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID),
    wsUpdatedSk: wsUpdatedSk(page.updatedAt, page.pageId),
    ...(page.deletedAt
      ? {}
      : {
          typeStatusPk: pageTypeStatusPk(WORKSPACE_ID, type, status),
          typeStatusSk: pageTypeStatusSk(page.updatedAt, page.pageId),
          typeActiveSk: pageTypeActiveSk(lastActiveAt, page.pageId),
          titlePk: pageTitlePk(WORKSPACE_ID, type),
          sizePk: pageSizePk(WORKSPACE_ID),
          sizeSk: pageSizeSk(contentBytes, page.pageId),
        }),
    __typename: 'Page',
  })
}

/**
 * One page, and everything that belongs to it, into the deployment.
 *
 * **Stoppable in the middle of one page**, which is the point of the deadline
 * being read between rows rather than only between pages. Answers whether the
 * page is finished — its row written or found — and whether anything was
 * written.
 */
const importPage = async (
  progress: Progress,
  page: ArchivePage,
  owner: string,
  deadline: number,
  save: () => Promise<void>,
): Promise<{ done: boolean; wrote: boolean }> => {
  const where = { importId: progress.importId, pageId: page.pageId }
  const chain = chainOf(page)
  const current = chain.at(-1)!
  const thread = threadOf(page)
  const postings = postingOf(page, current)
  const pageKey = workspacePageId(WORKSPACE_ID, page.pageId)

  const within =
    progress.within?.pageId === page.pageId
      ? progress.within
      : { pageId: page.pageId, revisions: 0, comments: 0, keywords: 0 }
  progress.within = within

  let wrote = false
  /** Out of budget, with the place saved and the page unfinished. */
  const suspend = async (): Promise<{ done: false; wrote: boolean }> => {
    await save()
    return { done: false, wrote }
  }

  for (let i = within.revisions; i < chain.length; i += 1) {
    const revision = chain[i]!
    if (
      await putOnce({
        variable: 'PAGE_REVISION_TABLE',
        key: { workspacePageId: pageKey, revisionId: revision.revisionId },
        item: revisionRow(page, revision, owner),
        what: `revision ${revision.revisionId} of page ${page.pageId}`,
        where: { ...where, revisionId: revision.revisionId },
      })
    ) {
      progress.counts.revisions += 1
      wrote = true
    }
    within.revisions = i + 1
    if (Date.now() >= deadline) return suspend()
  }

  for (let i = within.comments; i < thread.length; i += 1) {
    const comment = thread[i]!
    const sk = commentSk(comment.createdAt, comment.commentId)
    if (
      await putOnce({
        variable: 'COMMENT_TABLE',
        key: { workspacePageId: pageKey, commentSk: sk },
        item: commentRow(page, comment, owner),
        what: `${comment.kind} ${comment.commentId} on page ${page.pageId}`,
        where: { ...where, commentSk: sk },
      })
    ) {
      progress.counts.comments += 1
      wrote = true
    }
    within.comments = i + 1
    if (Date.now() >= deadline) return suspend()
  }

  for (let i = within.keywords; i < postings.length; i += 1) {
    const posting = postings[i]!
    if (
      await putOnce({
        variable: 'PAGE_KEYWORD_TABLE',
        key: { workspacePageId: pageKey, keyword: posting.keyword },
        item: keywordRow(page, posting),
        what: `keyword ${posting.keyword} of page ${page.pageId}`,
        where: { ...where, keyword: posting.keyword },
      })
    ) {
      progress.counts.keywords += 1
      wrote = true
    }
    within.keywords = i + 1
    if (Date.now() >= deadline) return suspend()
  }

  // Last, because its presence is what makes the page exist to every reader.
  if (
    await putOnce({
      variable: 'PAGE_TABLE',
      key: { workspaceId: WORKSPACE_ID, pageId: page.pageId },
      item: pageRow(page, current, owner),
      what: `page ${page.pageId}`,
      where,
    })
  ) {
    progress.counts.pages += 1
    wrote = true
  }
  progress.within = undefined
  return { done: true, wrote }
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** What a version-3 archive says it does not carry, in `files-not-carried.json`; a version-2 archive says nothing. */
const notCarriedOf = async (importId: string, manifest: Manifest): Promise<ArchiveFileNotCarried[]> =>
  carriesFiles(manifest.formatVersion) ? requireList<ArchiveFileNotCarried>(importId, FILES_NOT_CARRIED_PATH) : []

/**
 * One log line per file the archive does not carry: an error for a `ready`
 * one, which is a file this workspace had and will not have, and information
 * for one never uploaded.
 */
const logNotCarried = (importId: string, notCarried: readonly ArchiveFileNotCarried[]): void => {
  for (const entry of notCarried) {
    const line = JSON.stringify({ event: 'import.file_not_carried', importId, ...entry })
    if (isMissingFile(entry)) console.error(line)
    else console.log(line)
  }
}

/** The rows a version-3 archive carries in `files.json`; a version-2 archive carries none. */
const fileRowsOf = async (importId: string, manifest: Manifest): Promise<ArchivePageFile[]> =>
  carriesFiles(manifest.formatVersion) ? requireList<ArchivePageFile>(importId, FILES_PATH) : []

/**
 * The `PageFile` row, as `requestFileUpload` and `fileUrl` leave one that is
 * ready: the archive's fields as they are, `ready`, and written by this
 * deployment's owner like every other row an import writes.
 */
const pageFileRow = (row: ArchivePageFile, owner: string): Expected =>
  compact({
    workspaceId: WORKSPACE_ID,
    fileId: row.fileId,
    pageId: row.pageId,
    name: row.name,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    status: 'ready',
    createdAt: row.createdAt,
    readyAt: row.readyAt,
    createdByActorId: owner,
    createdByAgent: row.createdByAgent,
  })

/**
 * What is at `files/{fileId}` in the bucket already: its size, and its SHA-256
 * as S3 keeps it when the bytes were written with one.
 *
 * This function holds `ListBucket`, so a missing key answers 404.
 */
const bytesInPlace = async (fileId: string): Promise<{ size: number; sha256?: string } | undefined> => {
  try {
    const head = await s3.send(
      new HeadObjectCommand({ Bucket: filesBucket(), Key: fileKey(fileId), ChecksumMode: 'ENABLED' }),
    )
    return { size: Number(head.ContentLength ?? 0), ...(head.ChecksumSHA256 ? { sha256: head.ChecksumSHA256 } : {}) }
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw error
  }
}

/**
 * Whether what is in place is these bytes: the same size, and the same SHA-256
 * — the one S3 kept when there is one, and otherwise the bytes read and hashed.
 */
const sameBytesInPlace = async (
  fileId: string,
  found: { size: number; sha256?: string },
  size: number,
  base64: string,
): Promise<boolean> => {
  if (found.size !== size) return false
  if (found.sha256 !== undefined) return found.sha256 === base64
  const got = await s3.send(new GetObjectCommand({ Bucket: filesBucket(), Key: fileKey(fileId) }))
  const data = (await got.Body?.transformToByteArray()) ?? new Uint8Array()
  return Buffer.from(sha256Hex(data), 'hex').toString('base64') === base64
}

/**
 * One file into the deployment: its bytes, checked against the manifest and
 * put under `files/{fileId}` unless they are there already, then its row.
 *
 * **Checked here, against the manifest, because nothing before it hashed
 * them.** The verification before the hold held these bytes to their size; a
 * file put back, or changed, since then is caught by its SHA-256 now, before
 * anything of it is written, and the import stops with its hold and its place
 * where they are.
 *
 * **Written once.** `If-None-Match: *`, so bytes that appeared at the key
 * between the look and the write — another invocation, or something nobody
 * signed for — are never overwritten: they are looked at again, and taken as
 * this import's only when they are the same bytes. Anything else at the key is
 * somebody else's file on an id only this archive should name, and stops the
 * run, as a row would.
 */
const importFile = async (
  importId: string,
  row: ArchivePageFile,
  entry: ArchiveFile | undefined,
  owner: string,
): Promise<boolean> => {
  const where = { importId, fileId: row.fileId, pageId: row.pageId }
  const path = fileBytesPath(row.fileId)
  if (!entry) {
    // The verifier refuses this before the hold; reaching it means the
    // manifest changed under a running import.
    throw failure(`file ${row.fileId} is in ${FILES_PATH} and the manifest does not list ${path}`, where)
  }
  const data = await readArchive(importId, path)
  if (!data) {
    throw conflict(
      `the archive's ${path} is not in the bucket any more. Put the archive back under ${prefixOf(importId)} and` +
        ' invoke again',
      where,
    )
  }
  const sha256 = sha256Hex(data)
  if (sha256 !== entry.sha256 || data.length !== entry.size || data.length !== row.sizeBytes) {
    throw failure(
      `file ${row.fileId}'s bytes at ${prefixOf(importId)}${path} are not the ones the archive was made with:` +
        ` they are ${data.length} bytes with sha256 ${sha256}, and the manifest says ${entry.size} bytes with` +
        ` sha256 ${entry.sha256}. Nothing of this file was written. Put back the archive as it was exported —` +
        ' `pnpm export:verify` says whether a copy is — and invoke again',
      { ...where, found: sha256, expected: entry.sha256, size: data.length },
    )
  }
  const base64 = Buffer.from(sha256, 'hex').toString('base64')

  const taken = (found: { size: number; sha256?: string }) =>
    conflict(
      `files/${row.fileId} is already in the bucket and is not this archive's bytes for it (${found.size} bytes` +
        `${found.sha256 ? `, sha256 ${Buffer.from(found.sha256, 'base64').toString('hex')}` : ''}). Nothing here` +
        ' overwrites a file; remove what does not belong and invoke again',
      { ...where, foundSize: found.size },
    )

  const found = await bytesInPlace(row.fileId)
  if (found) {
    if (!(await sameBytesInPlace(row.fileId, found, data.length, base64))) throw taken(found)
    console.log(JSON.stringify({ event: 'import.file_bytes_found', ...where, sizeBytes: data.length }))
  } else {
    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: filesBucket(),
          Key: fileKey(row.fileId),
          Body: data,
          ContentType: row.contentType,
          ChecksumSHA256: base64,
          IfNoneMatch: '*',
        }),
      )
      console.log(JSON.stringify({ event: 'import.file_bytes_written', ...where, sizeBytes: data.length, sha256 }))
    } catch (error) {
      if (!(errorName(error) === 'PreconditionFailed' || httpStatus(error) === 412)) throw error
      const since = await bytesInPlace(row.fileId)
      if (!since || !(await sameBytesInPlace(row.fileId, since, data.length, base64))) {
        throw taken(since ?? { size: 0 })
      }
      console.log(JSON.stringify({ event: 'import.file_bytes_found', ...where, sizeBytes: data.length, raced: true }))
    }
  }

  return putOnce({
    variable: 'PAGE_FILE_TABLE',
    key: { workspaceId: WORKSPACE_ID, fileId: row.fileId },
    item: pageFileRow(row, owner),
    what: `file ${row.fileId} on page ${row.pageId}`,
    where,
  })
}

// ---------------------------------------------------------------------------
// Names, tallies, counters
// ---------------------------------------------------------------------------

const nameRow = (name: ArchiveName): Expected => ({
  workspaceId: WORKSPACE_ID,
  name: name.name,
  pageId: name.pageId,
  createdAt: name.createdAt,
  __typename: 'PageName',
})

const sequenceRow = (row: ArchiveSequence): Expected =>
  compact({
    workspaceId: WORKSPACE_ID,
    name: row.name,
    value: row.value,
    completedAt: row.completedAt,
    __typename: 'Sequence',
  })

/**
 * A rebuilt tally, as a row: the counts, and the index keys the live writers'
 * own rule (`keywordStatIndexKeys`) calls for. `version` starts at one, as the
 * first `ADD` of a live tally leaves it.
 */
const keywordStatRow = (row: KeywordStatFacts): Expected =>
  compact({
    workspaceId: WORKSPACE_ID,
    keyword: row.keyword,
    count: row.count,
    lastLinkedAt: row.lastLinkedAt,
    hasDocument: row.hasDocument,
    version: 1,
    ...keywordStatIndexKeys(WORKSPACE_ID, row).set,
    __typename: 'KeywordStat',
  })

/** A list file the archive must have, or a conflict that keeps the hold. */
const requireList = async <T>(importId: string, path: string): Promise<T[]> => {
  const value = await readArchiveJson<T[]>(importId, path)
  if (!Array.isArray(value)) {
    throw conflict(
      `the archive's ${path} is not in the bucket any more. Put the archive back under ${prefixOf(importId)} and` +
        ' invoke again',
      { importId, path },
    )
  }
  return value
}

const requirePage = async (importId: string, pageId: string): Promise<ArchivePage> => {
  const page = await readArchiveJson<ArchivePage>(importId, pagePath(pageId))
  if (!page) {
    throw conflict(
      `the archive's ${pagePath(pageId)} is not in the bucket any more. Put the archive back under` +
        ` ${prefixOf(importId)} and invoke again`,
      { importId, pageId },
    )
  }
  return page
}

/**
 * The tallies this import writes: from the cache beside the archive, or
 * counted from every page file and the document titles in `names.json`, and
 * then cached.
 *
 * From the archive rather than from the rows already written, because the
 * archive is what those rows were written from, and reading it again needs
 * nothing but the bucket. The counting is `rebuildKeywordStats`, which a unit
 * test holds to the rules of #124 §3.
 */
const keywordStatsOf = async (importId: string, manifest: Manifest): Promise<KeywordStatFacts[]> => {
  const cached = await readArchiveJson<KeywordStatFacts[]>(importId, KEYWORD_STATS)
  if (cached) return cached

  const postings: { keyword: string; linkedAt: string }[][] = []
  for (const pageId of pageIdsOf(manifest.files)) {
    const page = await requirePage(importId, pageId)
    postings.push(postingOf(page, chainOf(page).at(-1)!))
  }
  const titles = (await requireList<ArchiveName>(importId, NAMES_PATH))
    .filter((row) => row.name.startsWith('t:'))
    .map((row) => row.name.slice('t:'.length))
  const rows = rebuildKeywordStats(postings, titles)
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: `${prefixOf(importId)}${KEYWORD_STATS}`,
      Body: JSON.stringify(rows),
      ContentType: 'application/json',
    }),
  )
  console.log(JSON.stringify({ event: 'import.keywords_counted', importId, keywords: rows.length }))
  return rows
}

const freshProgress = (importId: string, formatVersion: number): Progress => ({
  importId,
  startedAt: new Date().toISOString(),
  invocation: newId(),
  savedAt: new Date().toISOString(),
  step: 'pages',
  at: 0,
  formatVersion,
  counts: zeroCounts(),
})

/**
 * Starts an import, in the order that leaves a refusal costing nothing.
 *
 * Everything that can be read without holding the workspace is read first, so
 * that a refusal for it leaves no hold behind and no trace in the deployment.
 * Then the hold. Then the two questions asked again — one active member, nothing
 * but the root — because between the first asking and the hold somebody could
 * have signed up or written a page, and after the hold nobody can.
 */
const beginImport = async (
  importId: string,
  owner: string,
  deadline: number,
): Promise<ImportResult> => {
  const workspace = await readWorkspace()
  if (!workspace) throw refuse('this deployment has no Workspace row; bootstrap it before importing into it')

  const manifestData = await readArchive(importId, MANIFEST_PATH)
  if (!manifestData) {
    throw refuse(
      `there is no archive at ${prefixOf(importId)}${MANIFEST_PATH}. Copy the archive there with` +
        ' `aws s3 sync` and invoke again',
      { reason: 'no-archive', importId },
    )
  }
  let manifest: Manifest
  try {
    manifest = JSON.parse(manifestData.toString('utf8')) as Manifest
  } catch (error) {
    throw failure(`${MANIFEST_PATH} in the archive is not valid JSON: ${String(error)}`, {
      importId,
      path: MANIFEST_PATH,
    })
  }
  if (!manifest || typeof manifest !== 'object') {
    throw refuse(`${prefixOf(importId)}${MANIFEST_PATH} is not a manifest: ${JSON.stringify(manifest)}`, {
      reason: 'no-archive',
      importId,
    })
  }
  if (manifest.formatVersion === PRE_WIKI_FORMAT_VERSION) {
    throw refuse(PRE_WIKI_REFUSAL, { reason: 'pre-wiki-format', importId, formatVersion: manifest.formatVersion })
  }
  if (!READABLE_FORMAT_VERSIONS.includes(manifest.formatVersion)) {
    throw refuse(
      `the archive's formatVersion is ${String(manifest.formatVersion)}, which this deployment does not know` +
        ` (it reads ${READABLE_FORMAT_VERSIONS.join(' and ')})`,
      { reason: 'unknown-format', importId, formatVersion: manifest.formatVersion },
    )
  }

  // The files' own bytes first, present at their size, over as many
  // invocations as the listing takes; then every byte of every other file,
  // with the manifest as it was read here. The files' bytes are hashed as they
  // are written (see the header).
  const checked = await checkFileBytes(importId, manifest, manifestData, owner, deadline)
  if (!checked.done) return checked.result
  const verified = await verifyArchive(
    async (path) => (path === MANIFEST_PATH ? manifestData : readArchive(importId, path)),
    { sizeOf: async (path) => checked.sizes.get(path) },
  )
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
   * A page write asks the import gate before it sends (#118 §8-17), and an
   * issue number or the seed pages' row asks before it is written (#124 §3.1),
   * so a write that asks from here on is refused. What that cannot reach is a
   * request that asked a moment *before* the hold existed and has not sent its
   * write yet — nothing in that write mentions the hold, and no check made
   * afterwards can see a write that has not landed.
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
  if (!READABLE_FORMAT_VERSIONS.includes(manifest.formatVersion)) {
    throw conflict(
      `the archive at ${prefixOf(importId)} now reads formatVersion ${String(manifest.formatVersion)}, which` +
        ` this deployment does not read (it reads ${READABLE_FORMAT_VERSIONS.join(' and ')})`,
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

  const progress = freshProgress(importId, manifest.formatVersion)
  progress.invocation = owner
  const etag = await saveProgress(progress, undefined)
  console.log(JSON.stringify({ event: 'import.started', importId, pages: pageIdsOf(manifest.files).length }))
  logNotCarried(importId, await notCarriedOf(importId, manifest))
  return proceed({ progress, etag }, manifest, owner, deadline)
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
 * pages. A lost place is answered by replaying against what is actually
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
    return proceed(saved, manifest, owner, deadline)
  }
  // The place is a convenience, not the truth: every step is judged against the
  // deployment itself, so a lost `progress.json` costs a walk from the start
  // rather than the import.
  console.log(JSON.stringify({ event: 'import.progress_rebuilt', importId }))
  const fresh = freshProgress(importId, manifest.formatVersion)
  fresh.invocation = owner
  return proceed({ progress: fresh, etag: undefined }, manifest, owner, deadline)
}

const suspended = (progress: Progress, written: number): ImportResult => {
  console.log(JSON.stringify({ event: 'import.suspended', importId: progress.importId, step: progress.step, written }))
  return {
    complete: false,
    importId: progress.importId,
    phase: 'importing',
    step: progress.step,
    pagesWritten: written,
    counts: progress.counts,
  }
}

const proceed = async (
  saved: Saved,
  manifest: Manifest,
  owner: string,
  deadline: number,
): Promise<ImportResult> => {
  const { progress } = saved
  const { importId } = progress
  let etag = saved.etag
  let written = 0

  if (progress.formatVersion !== undefined && progress.formatVersion !== manifest.formatVersion) {
    throw conflict(
      `the archive at ${prefixOf(importId)} now reads formatVersion ${String(manifest.formatVersion)}, not the` +
        ` ${progress.formatVersion} this import began with. Put back the archive it began with and invoke again`,
      { reason: 'format-changed', importId, began: progress.formatVersion, now: manifest.formatVersion },
    )
  }
  progress.counts.files ??= 0

  /*
   * What the archive says it does not carry, on every answer from here on and
   * in the log once the rows are all in: nothing is written for any of them,
   * and the person reading the answer should not have to know to look.
   */
  const notCarried = await notCarriedOf(importId, manifest)
  const withGaps = (result: ImportResult): ImportResult =>
    notCarried.length > 0 ? { ...result, filesNotCarried: notCarried } : result

  const save = async () => {
    await assertStillImporting(importId, owner)
    etag = await saveProgress(progress, etag)
  }
  /** Moves on to the next step, at its start, and says whether there is budget left to begin it. */
  const advance = async (step: Step): Promise<boolean> => {
    progress.step = step
    progress.at = 0
    await save()
    return Date.now() < deadline
  }

  if (progress.step === 'pages') {
    const ownerId = await soleOwner()
    const pageIds = pageIdsOf(manifest.files)
    while (progress.at < pageIds.length) {
      const page = await requirePage(importId, pageIds[progress.at]!)
      const done = await importPage(progress, page, ownerId, deadline, save)
      if (done.wrote) written += 1
      // Not finished, and its place inside the page is saved: the next
      // invocation carries that page on rather than beginning it again.
      if (!done.done) return withGaps(suspended(progress, written))
      progress.at += 1
      await save()
      if (Date.now() >= deadline) return withGaps(suspended(progress, written))
    }
    if (!(await advance('names'))) return withGaps(suspended(progress, written))
  }

  /*
   * The three lists after the pages — names, tallies, counters — each written
   * row by row from where the place says, with the clock read after every row
   * so that every invocation moves by at least one.
   */
  const writeList = async <T>(
    rows: readonly T[],
    write: (row: T) => Promise<boolean>,
    counted: keyof ImportCounts,
  ): Promise<boolean> => {
    while (progress.at < rows.length) {
      if (await write(rows[progress.at]!)) progress.counts[counted] += 1
      progress.at += 1
      if (Date.now() >= deadline) {
        await save()
        return false
      }
    }
    return true
  }

  if (progress.step === 'names') {
    const names = await requireList<ArchiveName>(importId, NAMES_PATH)
    const done = await writeList(
      names,
      (name) =>
        putOnce({
          variable: 'PAGE_NAME_TABLE',
          key: { workspaceId: WORKSPACE_ID, name: name.name },
          item: nameRow(name),
          what: `name ${name.name}`,
          where: { importId, name: name.name },
        }),
      'names',
    )
    if (!done) return withGaps(suspended(progress, written))
    if (!(await advance('keywords'))) return withGaps(suspended(progress, written))
  }

  if (progress.step === 'keywords') {
    const stats = await keywordStatsOf(importId, manifest)
    const done = await writeList(
      stats,
      (row) =>
        putOnce({
          variable: 'KEYWORD_STAT_TABLE',
          key: { workspaceId: WORKSPACE_ID, keyword: row.keyword },
          item: keywordStatRow(row),
          what: `the tally for ${row.keyword}`,
          where: { importId, keyword: row.keyword },
        }),
      'keywordStats',
    )
    if (!done) return withGaps(suspended(progress, written))
    if (!(await advance('sequence'))) return withGaps(suspended(progress, written))
  }

  if (progress.step === 'sequence') {
    const sequences = await requireList<ArchiveSequence>(importId, SEQUENCE_PATH)
    const done = await writeList(
      sequences,
      (row) =>
        putOnce({
          variable: 'SEQUENCE_TABLE',
          key: { workspaceId: WORKSPACE_ID, name: row.name },
          item: sequenceRow(row),
          what: `the ${row.name} sequence`,
          where: { importId, name: row.name },
        }),
      'sequences',
    )
    if (!done) return withGaps(suspended(progress, written))
    if (!(await advance('files'))) return withGaps(suspended(progress, written))
  }

  if (progress.step === 'files') {
    // After the pages, so that every file's page is there to serve it from.
    const rows = await fileRowsOf(importId, manifest)
    const ownerId = await soleOwner()
    const listed = new Map(manifest.files.map((entry) => [entry.path, entry]))
    const done = await writeList(
      rows,
      (row) => importFile(importId, row, listed.get(fileBytesPath(row.fileId)), ownerId),
      'files',
    )
    if (!done) return withGaps(suspended(progress, written))
    if (!(await advance('finish'))) return withGaps(suspended(progress, written))
  }

  const ownerId = await soleOwner()
  if (!(await restoreAudit(progress, ownerId, deadline, save))) return withGaps(suspended(progress, written))
  await restoreWorkspace(progress, ownerId)
  // The last question, and the one that does not depend on having fenced every
  // writer: is this deployment the archive and nothing else?
  await assertNothingOutsideArchive(progress, manifest, ownerId)
  await save()

  try {
    await db.send(new UpdateCommand(advanceTransferHold({ transferId: importId, step: 'importing->cleanup' })))
  } catch (error) {
    if (!isConditionFailed(error)) throw error
    throw conflict(`import ${importId} left phase importing before its last step was recorded`, { importId })
  }
  console.log(JSON.stringify({ event: 'import.restored', importId, counts: progress.counts }))
  logNotCarried(importId, notCarried)
  // Straight on into the cleanup, still under this invocation's lease: the
  // phase moved but the claim did not, so there is nothing to take again.
  const cleaned = await runCleanup(importId, owner, deadline)
  return withGaps({ ...cleaned, pagesWritten: written, counts: progress.counts })
}

/**
 * The record of what was purged, which is the one thing a purge cannot take
 * away.
 *
 * Walked in sort-key order and resumed from the last one written, for the same
 * reason a page is: a workspace with tens of thousands of purges behind it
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

/** Every row of this workspace's partition of a base table, strongly. */
const workspaceRows = async (variable: string, projection?: string): Promise<Record<string, unknown>[]> => {
  const rows: Record<string, unknown>[] = []
  let startKey: Record<string, unknown> | undefined
  do {
    const page = await db.send(
      new QueryCommand({
        TableName: table(variable),
        KeyConditionExpression: 'workspaceId = :ws',
        ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
        ...(projection ? { ProjectionExpression: projection } : {}),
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
 * That nothing has appeared in the deployment that the archive does not carry.
 *
 * The last thing asked before the archive is taken out of the bucket, and the
 * one check that does not depend on having guessed every way in. Page writes
 * ask the import gate before they send, and the issue counter and the seed
 * pages' row ask it before they write (#124 §3.1) — but the gate is sound only
 * because of the settling window, and "the deployment holds only what was
 * restored" is the completion condition itself (#118 §8-21). So it is asked of
 * the deployment rather than inferred from the writers, and the import stops
 * short of `cleanup` if the answer is no: the hold stays, the archive stays,
 * and what is extra is named.
 *
 * What is asked, and why it is enough:
 *
 * - **`Page`**: every row is a page the archive carries, and none has a
 *   `writeCount`. This import writes none, and every transaction that writes
 *   a page's revisions, comments or status adds one — so a write that slipped
 *   past the gate onto a restored page shows here, and one that made a new page
 *   shows as a page the archive does not carry. That is why the three tables
 *   keyed by a page are not scanned: nothing writes them without writing a
 *   page row in the same transaction, apart from the keyword catch-up, which
 *   only works on a page whose row says it is behind.
 * - **`PageName`** and **`Sequence`**: exactly the archive's rows. A drawn
 *   issue number or a seeding that finished here is a row that differs.
 * - **`KeywordStat`**: exactly the keywords this import counted, each still at
 *   the `version` it was written with, which any live tally would have moved.
 * - **`PageFile`**: exactly the archive's rows, as this import writes them. A
 *   file requested while the import ran is a row the archive does not carry.
 */
const assertNothingOutsideArchive = async (progress: Progress, manifest: Manifest, owner: string): Promise<void> => {
  const { importId } = progress
  const extra: string[] = []

  const carried = new Set(pageIdsOf(manifest.files))
  for (const row of await workspaceRows('PAGE_TABLE', 'pageId, writeCount')) {
    const pageId = String(row.pageId)
    if (!carried.has(pageId)) extra.push(`page ${pageId}, which the archive does not carry`)
    else if (row.writeCount !== undefined) extra.push(`page ${pageId}, written to since this import restored it`)
  }

  const names = new Map(
    (await requireList<ArchiveName>(importId, NAMES_PATH)).map((name) => [name.name, name.pageId]),
  )
  for (const row of await workspaceRows('PAGE_NAME_TABLE')) {
    const name = String(row.name)
    if (names.get(name) !== String(row.pageId)) extra.push(`the name ${name}, for page ${String(row.pageId)}`)
  }

  const sequences = new Map(
    (await requireList<ArchiveSequence>(importId, SEQUENCE_PATH)).map((row) => [row.name, sequenceRow(row)]),
  )
  for (const row of await workspaceRows('SEQUENCE_TABLE')) {
    const name = String(row.name)
    const expected = sequences.get(name)
    if (!expected || rowStep(name, expected, row).do !== 'done') {
      extra.push(`the ${name} sequence, ${JSON.stringify({ value: row.value, completedAt: row.completedAt })}`)
    }
  }

  const keywords = new Set((await keywordStatsOf(importId, manifest)).map((row) => row.keyword))
  for (const row of await workspaceRows('KEYWORD_STAT_TABLE')) {
    const keyword = String(row.keyword)
    if (!keywords.has(keyword) || row.version !== 1) extra.push(`the tally for ${keyword}`)
  }

  const files = new Map((await fileRowsOf(importId, manifest)).map((row) => [row.fileId, pageFileRow(row, owner)]))
  for (const row of await workspaceRows('PAGE_FILE_TABLE')) {
    const fileId = String(row.fileId)
    const expected = files.get(fileId)
    if (!expected || rowStep(`file ${fileId}`, expected, row).do !== 'done') {
      extra.push(`the file ${fileId}, on page ${String(row.pageId)}`)
    }
  }

  if (extra.length === 0) return
  throw conflict(
    `this deployment holds ${extra.length} thing(s) the archive does not carry (${extra.slice(0, 5).join('; ')}` +
      `${extra.length > 5 ? '; …' : ''}), so it is not the workspace the archive describes. The hold and the` +
      ' archive both stay. Remove what does not belong and invoke again, or start again from an empty deployment',
    { reason: 'not-only-the-archive', importId, extra: extra.slice(0, 5) },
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
  // Set or removed, as the archive says: a value this deployment kept from
  // a seeding attempt of its own must not outlive the import (#174).
  field('seedLocale', archived.seedLocale)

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
 * still move by at least one row.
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
 * longer held. Nothing needs running afterwards: the keyword tallies are rebuilt
 * by the import itself.
 */
export const handler = async (event: ImportEvent = {}): Promise<ImportResult> =>
  runImport(event ?? {}, Date.now() + BUDGET_MS)
