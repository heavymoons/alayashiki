/**
 * Page files (#163): the row that says a file exists, and the presigned URLs
 * that move its bytes.
 *
 * **A URL is made, handed back, and forgotten.** It is never written to a row
 * and never to a log line — only the file id and its sizes are logged. A
 * download URL is a bearer credential for the bytes for as long as it lives,
 * so the only copy is the one in the answer to a member who was just checked.
 *
 * **The row comes before the bytes.** `requestFileUpload` writes a `pending`
 * row and then signs a `PUT` for `files/{fileId}`; the first `fileUrl` after
 * the bytes land looks at the object, and only when it is there at the size
 * the row declared is the row moved to `ready`. Nothing has to be told that an
 * upload finished, so an uploader that never says so leaves nothing undone.
 *
 * **Bytes are removed by one thing only: an administrator's purge of one file**
 * (#231, `purgePageFile` below), which deletes every stored version of that
 * key by its version id and leaves an empty placeholder in their place — run
 * for one file, or for each file of a deleted page being purged whole
 * (`purgeFileOfPurgingPage`, from `page-purge.ts`). The
 * bucket has no lifecycle rule under `files/`. An upload that was requested and
 * never sent leaves a `pending` row and no bytes.
 */
import { randomBytes } from 'node:crypto'

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { BatchGetCommand, GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

import {
  FILE_DOWNLOAD_URL_SECONDS,
  FILE_UPLOAD_URL_SECONDS,
  PAGE_FILES_LISTED,
  WORKSPACE_ID,
} from '../../shared/constants'
import type { PageFileStatus } from '../../shared/constants'
import {
  contentDisposition,
  contentTypeOf,
  fileKey,
  fileNameProblem,
  fileSizeProblem,
  isFileId,
} from '../../shared/files'
import { openCursor, sealCursor } from '../../shared/decisions'
import { newId } from '../../shared/ids'
import { PageRefusal, callerSteps, importGate, sendSteps, unheldWorkspaceStep } from './pages'
import type { Redactor, Role, Step } from './pages'
import { heldTransfer, importInProgressMessage } from './transfer'

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

/**
 * The client the URLs are signed with, built on first use.
 *
 * `WHEN_REQUIRED`, because the SDK's default since early 2025 is to put a
 * CRC32 of the request body into every `PutObject` — and a presigned request
 * has no body when it is signed, so the URL would carry the checksum of
 * nothing and S3 would refuse the real bytes against it.
 *
 * Built lazily rather than at import, so a test can point the SDK at its own
 * bucket before the first call.
 */
let s3: S3Client | undefined
const bucketClient = (): S3Client =>
  (s3 ??= new S3Client({ requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' }))

/** One header the uploader has to send exactly, or the signature does not match. */
export type UploadHeader = { name: string; value: string }

export type PageFileRow = {
  fileId: string
  pageId: string
  name: string
  contentType: string
  sizeBytes: number
  status: PageFileStatus
  createdAt: string
  readyAt?: string
  createdByActorId: string
  createdByAgent?: string
  /**
   * Set by an administrator's purge (#231): `purging` from the transaction
   * that marks it, `purged` once every stored version of its bytes is gone.
   * Either way its `name` is empty and nothing serves its bytes again.
   */
  purgeState?: PurgeState
  purgeStartedAt?: string
  purgedAt?: string
  purgedByActorId?: string
}

export type PurgeState = 'purging' | 'purged'

const purgeStateOf = (value: unknown): PurgeState | undefined =>
  value === 'purging' || value === 'purged' ? value : undefined

const rowOf = (item: Record<string, unknown>): PageFileRow => ({
  fileId: String(item.fileId),
  pageId: String(item.pageId),
  name: String(item.name),
  contentType: String(item.contentType),
  sizeBytes: Number(item.sizeBytes),
  status: item.status === 'ready' ? 'ready' : 'pending',
  createdAt: String(item.createdAt),
  ...(typeof item.readyAt === 'string' ? { readyAt: item.readyAt } : {}),
  createdByActorId: String(item.createdByActorId),
  ...(typeof item.createdByAgent === 'string' ? { createdByAgent: item.createdByAgent } : {}),
  ...(purgeStateOf(item.purgeState) ? { purgeState: purgeStateOf(item.purgeState)! } : {}),
  ...(typeof item.purgeStartedAt === 'string' ? { purgeStartedAt: item.purgeStartedAt } : {}),
  ...(typeof item.purgedAt === 'string' ? { purgedAt: item.purgedAt } : {}),
  ...(typeof item.purgedByActorId === 'string' ? { purgedByActorId: item.purgedByActorId } : {}),
})

const invalid = (message: string) => new PageRefusal('invalid', message)

/** What a file an administrator purged (#231) answers, from the moment the purge marked it. */
const purgedRefusal = () => new PageRefusal('gone', 'this file was purged by an administrator; its bytes are not served')

const expiresAt = (from: number, seconds: number): string => new Date(from + seconds * 1000).toISOString()

/**
 * The `PUT` for a file's bytes, and the headers it has to be sent with.
 *
 * The type, the length and `If-None-Match: *` are in the signature, so the
 * bytes that arrive are the size and type the row declares, and arrive once:
 * a second `PUT` with the same URL is refused by S3 rather than replacing the
 * first. Exported so a test can read the URL without a database.
 */
export const signUpload = async (
  row: Pick<PageFileRow, 'fileId' | 'contentType' | 'sizeBytes'>,
): Promise<{ uploadUrl: string; uploadHeaders: UploadHeader[]; expiresAt: string }> => {
  const signedAt = Date.now()
  const uploadUrl = await getSignedUrl(
    bucketClient(),
    new PutObjectCommand({
      Bucket: table('FILES_BUCKET'),
      Key: fileKey(row.fileId),
      ContentType: row.contentType,
      ContentLength: row.sizeBytes,
      IfNoneMatch: '*',
    }),
    {
      expiresIn: FILE_UPLOAD_URL_SECONDS,
      signableHeaders: new Set(['content-type', 'content-length', 'if-none-match']),
    },
  )
  return {
    uploadUrl,
    uploadHeaders: [
      { name: 'Content-Type', value: row.contentType },
      { name: 'Content-Length', value: String(row.sizeBytes) },
      { name: 'If-None-Match', value: '*' },
    ],
    expiresAt: expiresAt(signedAt, FILE_UPLOAD_URL_SECONDS),
  }
}

/**
 * The `GET` for a file's bytes: an attachment under its stored name, with its
 * stored type, whatever the object itself says.
 */
export const signDownload = async (
  row: Pick<PageFileRow, 'fileId' | 'name' | 'contentType'>,
): Promise<{ url: string; expiresAt: string }> => {
  const signedAt = Date.now()
  const url = await getSignedUrl(
    bucketClient(),
    new GetObjectCommand({
      Bucket: table('FILES_BUCKET'),
      Key: fileKey(row.fileId),
      ResponseContentDisposition: contentDisposition(row.name),
      ResponseContentType: row.contentType,
    }),
    { expiresIn: FILE_DOWNLOAD_URL_SECONDS },
  )
  return { url, expiresAt: expiresAt(signedAt, FILE_DOWNLOAD_URL_SECONDS) }
}

/**
 * Reserves a file on a page and hands back where to `PUT` its bytes.
 *
 * Refused before anything is written when the name, the type or the size is
 * not one a file may have, while an import holds the workspace, or when the
 * page is not there or has been deleted. The row and the check that the page
 * is still live are one transaction, so a page deleted a moment before cannot
 * gain a file.
 *
 * The URL is `signUpload`'s.
 */
export const requestFileUpload = async (
  client: DynamoDBDocumentClient,
  args: {
    pageId: string
    name: string
    contentType?: string | null
    sizeBytes: number
    actorId: string
    agent?: string | null
    now?: Date
  },
): Promise<{ fileId: string; pageId: string; uploadUrl: string; uploadHeaders: UploadHeader[]; expiresAt: string }> => {
  const nameProblem = fileNameProblem(args.name)
  if (nameProblem) throw invalid(nameProblem)
  const sizeProblem = fileSizeProblem(args.sizeBytes)
  if (sizeProblem) throw invalid(sizeProblem)
  const type = contentTypeOf(args.contentType)
  if ('problem' in type) throw invalid(type.problem)

  await importGate(client)()

  const { Item: page } = await client.send(
    new GetCommand({
      TableName: table('PAGE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, pageId: args.pageId },
      ConsistentRead: true,
    }),
  )
  if (!page) throw new PageRefusal('notFound', `no page has the id ${args.pageId}`)
  if (page.deletedAt) throw new PageRefusal('gone', 'this page has been deleted; a deleted page takes no new files')

  const now = args.now ?? new Date()
  const fileId = newId()
  const row: PageFileRow = {
    fileId,
    pageId: args.pageId,
    name: args.name.trim(),
    contentType: type.contentType,
    sizeBytes: args.sizeBytes,
    status: 'pending',
    createdAt: now.toISOString(),
    createdByActorId: args.actorId,
    ...(args.agent ? { createdByAgent: args.agent } : {}),
  }

  try {
    await client.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: table('PAGE_TABLE'),
              Key: { workspaceId: WORKSPACE_ID, pageId: args.pageId },
              ConditionExpression: 'attribute_exists(pageId) AND attribute_not_exists(deletedAt)',
            },
          },
          {
            Put: {
              TableName: table('PAGE_FILE_TABLE'),
              Item: { workspaceId: WORKSPACE_ID, ...row },
              ConditionExpression: 'attribute_not_exists(fileId)',
            },
          },
        ],
      }),
    )
  } catch (error) {
    const reasons =
      error instanceof Error && error.name === 'TransactionCanceledException'
        ? ((error as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? [])
        : undefined
    if (reasons?.[0]?.Code === 'ConditionalCheckFailed') {
      throw new PageRefusal('gone', 'this page was deleted while the file was being added; it takes no new files')
    }
    throw error
  }

  const { uploadUrl, uploadHeaders, expiresAt: until } = await signUpload(row)
  console.log(
    JSON.stringify({
      event: 'file.upload_requested',
      fileId,
      pageId: args.pageId,
      sizeBytes: row.sizeBytes,
      contentType: row.contentType,
    }),
  )
  return {
    fileId,
    pageId: args.pageId,
    uploadUrl,
    uploadHeaders,
    expiresAt: until,
  }
}

/**
 * The size of what is at `files/{fileId}`, or undefined when nothing is.
 *
 * The objects function holds `s3:GetObject` on `files/*` and nothing on the
 * bucket, so S3 answers a key that is not there with 403 rather than 404 —
 * granting `s3:ListBucket` would turn that into 404 and would also let this
 * function list every key under every prefix. So both mean "not there", and
 * the status is logged: a 403 that persists after an upload is a grant that
 * is missing, and the log is where that shows.
 */
const uploadedSize = async (fileId: string): Promise<number | undefined> => {
  try {
    const head = await bucketClient().send(
      new HeadObjectCommand({ Bucket: table('FILES_BUCKET'), Key: fileKey(fileId) }),
    )
    return Number(head.ContentLength ?? 0)
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
    if (status === 404 || status === 403) {
      console.log(JSON.stringify({ event: 'file.not_uploaded', fileId, status }))
      return undefined
    }
    throw error
  }
}

/**
 * A download URL for a file, after the bytes have been seen.
 *
 * A `pending` row is moved to `ready` here, the first time its bytes are
 * found at the size it declared — conditioned on still being `pending`, so
 * two readers at once both succeed and the first one's `readyAt` stands. Bytes
 * of another size are never served and never make the row ready; with the
 * length in the upload's signature they cannot arrive, so finding them means
 * something wrote under `files/` that this function did not sign for.
 *
 * The URL serves the bytes as an attachment, with the stored name and type,
 * whatever the object itself says.
 *
 * **Against a purge (#231)**, what holds is only this: a request that reads
 * the row after the purge's mark has committed is refused. A request already
 * under way when the mark commits may still return a URL — the row is read
 * strongly before signing and again after, which withholds the URL when the
 * mark is visible by then, but a mark can commit after the last read and
 * before the answer reaches the caller, and no read can rule that out. Such a
 * URL, like any handed out earlier, is valid for `FILE_DOWNLOAD_URL_SECONDS`
 * and names no version, so a GET that S3 starts before the placeholder
 * replaces the bytes is served the bytes, and one started after is served the
 * empty placeholder. A download already under way is not stopped (S3 checks a
 * URL when the request starts). Between the mark and the placeholder there is
 * one `HeadObject` and one `PutObject`; a purge that stops in that gap leaves
 * the bytes current until it is run again.
 */
export const fileDownloadUrl = async (
  client: DynamoDBDocumentClient,
  /**
   * `confirmUpload: false` (#322) refuses a `pending` file as `forbidden:`
   * before its bytes are looked at, so nothing is written: the caller (a
   * read-only API key) may read files and may not finalize an upload.
   */
  args: {
    fileId: string
    now?: Date
    confirmUpload?: boolean
    /**
     * Told once, when this call is the one whose conditional update moved the
     * row from `pending` to `ready` (#323) — after the bytes were found at
     * their declared size and the update committed, and never for a call that
     * found the row ready already or lost the race to another. Awaited, and
     * expected not to throw: the webhook publisher it is given logs its own
     * failures.
     */
    onConfirmed?: (file: { fileId: string; pageId: string }) => Promise<void>
  },
): Promise<{
  fileId: string
  pageId: string
  name: string
  contentType: string
  sizeBytes: number
  url: string
  expiresAt: string
}> => {
  if (!isFileId(args.fileId)) throw new PageRefusal('notFound', `no file has the id ${args.fileId}`)
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('PAGE_FILE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, fileId: args.fileId },
      ConsistentRead: true,
    }),
  )
  if (!Item) throw new PageRefusal('notFound', `no file has the id ${args.fileId}`)
  const row = rowOf(Item)
  // A row already marked for a purge is refused here. A mark can still commit
  // after this read — see the doc comment above for what that leaves open.
  if (row.purgeState) throw purgedRefusal()

  const { Item: page } = await client.send(
    new GetCommand({
      TableName: table('PAGE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, pageId: row.pageId },
      ConsistentRead: true,
    }),
  )
  if (!page) {
    console.error(JSON.stringify({ event: 'file.page_missing', fileId: row.fileId, pageId: row.pageId }))
    throw new PageRefusal('notFound', `the page this file was added to (${row.pageId}) is not there`)
  }
  if (page.deletedAt) throw new PageRefusal('gone', 'the page this file belongs to has been deleted')

  if (row.status === 'pending') {
    if (args.confirmUpload === false) {
      throw new PageRefusal(
        'forbidden',
        'this file has not been confirmed as uploaded yet, and a read-only API key does not confirm an upload: ' +
          'a read-and-write key, or the person who uploaded it, has to ask for it first',
      )
    }
    const size = await uploadedSize(row.fileId)
    if (size === undefined) {
      throw new PageRefusal(
        'notFound',
        'this file has not been uploaded yet: PUT its bytes to the uploadUrl requestFileUpload gave, then ask again',
      )
    }
    if (size !== row.sizeBytes) {
      console.error(
        JSON.stringify({ event: 'file.size_mismatch', fileId: row.fileId, declared: row.sizeBytes, found: size }),
      )
      throw invalid(`the uploaded bytes are ${size} long and this file was declared as ${row.sizeBytes}; it is not served`)
    }
    const readyAt = (args.now ?? new Date()).toISOString()
    let confirmedHere = false
    try {
      await client.send(
        new UpdateCommand({
          TableName: table('PAGE_FILE_TABLE'),
          Key: { workspaceId: WORKSPACE_ID, fileId: row.fileId },
          UpdateExpression: 'SET #status = :ready, readyAt = :at',
          // And not marked for a purge since it was read (#231): a row being
          // purged is never made ready, and is not served.
          ConditionExpression: 'attribute_exists(fileId) AND #status = :pending AND attribute_not_exists(purgeState)',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':ready': 'ready', ':pending': 'pending', ':at': readyAt },
        }),
      )
      console.log(JSON.stringify({ event: 'file.ready', fileId: row.fileId, sizeBytes: size }))
      confirmedHere = true
    } catch (error) {
      if (!(error instanceof Error && error.name === 'ConditionalCheckFailedException')) throw error
      // Somebody else saw the bytes first, and the row is ready either way —
      // unless what moved it was a purge, which nothing is served past. Read
      // again to tell which.
      const { Item: since } = await client.send(
        new GetCommand({
          TableName: table('PAGE_FILE_TABLE'),
          Key: { workspaceId: WORKSPACE_ID, fileId: row.fileId },
          ProjectionExpression: 'purgeState',
          ConsistentRead: true,
        }),
      )
      if (!since || since.purgeState !== undefined) throw purgedRefusal()
    }
    // Outside the try, so nothing the hook does is read as the update's failure.
    if (confirmedHere) await args.onConfirmed?.({ fileId: row.fileId, pageId: row.pageId })
  }

  const { url, expiresAt: until } = await signDownload(row)
  // Read again, strongly, after signing (#231): a mark that committed while
  // this request was under way withholds the URL. It narrows the window and
  // does not close it — a mark can commit after this read too, and the URL is
  // then returned anyway. What that leaves is in the doc comment above.
  const { Item: signedOver } = await client.send(
    new GetCommand({
      TableName: table('PAGE_FILE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, fileId: row.fileId },
      ProjectionExpression: 'purgeState',
      ConsistentRead: true,
    }),
  )
  if (!signedOver || signedOver.purgeState !== undefined) {
    console.log(JSON.stringify({ event: 'file.url_withheld', fileId: row.fileId }))
    throw purgedRefusal()
  }
  console.log(JSON.stringify({ event: 'file.url_issued', fileId: row.fileId, sizeBytes: row.sizeBytes }))
  return {
    fileId: row.fileId,
    pageId: row.pageId,
    name: row.name,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    url,
    expiresAt: until,
  }
}

/**
 * The rows an index answered with, corrected by a strong read of each from
 * the table for what a purge changes (#231): the name it empties and the
 * state, time and actor it sets. One `BatchGetItem` for the whole list, which
 * is at most `PAGE_FILES_LISTED`. A row the table did not answer for after a
 * few tries fails the list — which `readPage` shows as files it could not
 * read — rather than showing a name that may have been purged.
 */
const withPurgesSeen = async (client: DynamoDBDocumentClient, rows: PageFileRow[]): Promise<PageFileRow[]> => {
  if (rows.length === 0) return rows
  const tableName = table('PAGE_FILE_TABLE')
  const seen = new Map<string, Record<string, unknown>>()
  let keys: Record<string, unknown>[] = rows.map((row) => ({ workspaceId: WORKSPACE_ID, fileId: row.fileId }))
  for (let attempt = 1; keys.length > 0; attempt += 1) {
    if (attempt > 3) {
      console.error(JSON.stringify({ event: 'file.list_unconfirmed', unprocessed: keys.length }))
      throw new Error(`${keys.length} of a page's files could not be read back from the table`)
    }
    const { Responses, UnprocessedKeys } = await client.send(
      new BatchGetCommand({
        RequestItems: {
          [tableName]: {
            Keys: keys,
            ConsistentRead: true,
            ProjectionExpression: 'fileId, #name, purgeState, purgeStartedAt, purgedAt, purgedByActorId',
            ExpressionAttributeNames: { '#name': 'name' },
          },
        },
      }),
    )
    for (const item of Responses?.[tableName] ?? []) seen.set(String(item.fileId), item)
    keys = (UnprocessedKeys?.[tableName]?.Keys ?? []) as Record<string, unknown>[]
  }
  // A row is never deleted, so the table answers for every one the index did;
  // and a purge is never undone, so what the index has of it the table has too.
  return rows.map((row) => {
    const item = seen.get(row.fileId)
    return item ? rowOf({ ...row, ...item }) : row
  })
}

/** Where a page's file list goes on from: the last file returned. */
export type FilesPosition = { createdAt: string; fileId: string }

/**
 * The `filesCursor` that resumes a page's files after `last`, bound to the
 * page as `commentsCursor` is: `{pageId, filesAfter}` under the workspace's
 * seal. The shape is what tells it from the comments' `{pageId, commentSk}`
 * and the history's `{pageId, positions}`, which are sealed the same way.
 */
export const sealFilesCursor = (workspaceRef: string, pageId: string, last: FilesPosition): string =>
  sealCursor(workspaceRef, { pageId, filesAfter: { createdAt: last.createdAt, fileId: last.fileId } })

/**
 * Reads a `filesCursor` back for `pageId`, or nothing when there is none.
 *
 * Refused as `invalid:` when it is for another page's files, when it is some
 * other listing's cursor, and when it is not sealed at all. **An unsealed one
 * is refused rather than restarted**, unlike `commentsCursor`: comment cursors
 * were handed out unsealed once and a caller may still hold one, but no files
 * cursor ever was, so no honest caller holds one — and the screen appends what
 * comes back, so a restart would list the newest files a second time beneath
 * the oldest. One sealed by a different deployment is refused by `openCursor`,
 * exactly as a comments cursor is.
 */
export const openFilesCursor = (
  workspaceRef: string,
  pageId: string,
  cursor: string | null | undefined,
): FilesPosition | undefined => {
  const opened = openCursor(workspaceRef, cursor)
  if (opened.kind === 'none') return undefined
  const notOurs = invalid(
    "this is not a filesCursor read_page gave; read the page without one to start from its newest file",
  )
  if (opened.kind === 'legacy' || typeof opened.k !== 'object' || opened.k === null) throw notOurs
  const k = opened.k as { pageId?: unknown; filesAfter?: unknown }
  const after = k.filesAfter as { createdAt?: unknown; fileId?: unknown } | undefined
  if (
    typeof after !== 'object' ||
    after === null ||
    typeof after.createdAt !== 'string' ||
    typeof after.fileId !== 'string' ||
    !isFileId(after.fileId)
  ) {
    throw notOurs
  }
  if (k.pageId !== pageId) {
    throw invalid("this cursor is for a different page's files; pass back the one this page gave you")
  }
  return { createdAt: after.createdAt, fileId: after.fileId }
}

/**
 * A page's files, newest first, at most `PAGE_FILES_LISTED` of them, from
 * just after `after` when it is given, and where the next ones start when
 * there are more. Pending ones included and counted: a file whose bytes have
 * not been seen is still a row somebody asked to add.
 *
 * `next` is the last file returned, not the extra one read to learn there are
 * more, so resuming from it loses nothing. `byPage` sorts by `createdAt`
 * alone; the start key carries the table's key too, which is what places a
 * resume among files created in the same millisecond.
 *
 * From `byPage`, which is eventually consistent — a file requested a moment
 * ago may not be listed yet.
 *
 * A purged file (#231) stays listed, with an empty name and its purge state,
 * so who added it and who purged it, and when, stay visible as a redacted
 * revision's do. The index copies the row, and a copy read a moment after the
 * mark may still carry the name the purge emptied — so on a page that has had
 * a purge (`filesPurged`, from `filesPurgedAt` on the page row read strongly
 * before this; the mark sets it in its own transaction) the purge's fields and
 * the name of every row listed are read again from the table, strongly
 * (`withPurgesSeen`), and what the table says wins. A page that never had one
 * is listed from the index alone, as before. `fileUrl` reads the row itself,
 * and serves nothing past the mark either way.
 */
export const listPageFiles = async (
  client: DynamoDBDocumentClient,
  pageId: string,
  after?: FilesPosition,
  filesPurged = false,
): Promise<{ files: PageFileRow[]; next?: FilesPosition }> => {
  const { Items } = await client.send(
    new QueryCommand({
      TableName: table('PAGE_FILE_TABLE'),
      IndexName: 'byPage',
      KeyConditionExpression: 'pageId = :pageId',
      ExpressionAttributeValues: { ':pageId': pageId },
      ScanIndexForward: false,
      Limit: PAGE_FILES_LISTED + 1,
      ...(after
        ? {
            ExclusiveStartKey: {
              workspaceId: WORKSPACE_ID,
              fileId: after.fileId,
              pageId,
              createdAt: after.createdAt,
            },
          }
        : {}),
    }),
  )
  const rows = (Items ?? []).map(rowOf)
  const listed = rows.slice(0, PAGE_FILES_LISTED)
  const files = filesPurged ? await withPurgesSeen(client, listed) : listed
  const last = files[files.length - 1]
  return rows.length > PAGE_FILES_LISTED && last
    ? { files, next: { createdAt: last.createdAt, fileId: last.fileId } }
    : { files }
}

// ---------------------------------------------------------------------------
// Purging one file (#231)
// ---------------------------------------------------------------------------

/**
 * The metadata a placeholder carries: `x-amz-meta-alayashiki-purge`, whose
 * value is the purge's own nonce, written on the `PageFile` row in the
 * transaction that marked it. An uploader never learns it, so bytes found at
 * the key that carry it were put there by this purge and by nothing else.
 */
export const PURGE_SENTINEL_METADATA = 'alayashiki-purge'

/**
 * How many times the placeholder is tried before the purge stops and says to
 * send it again. A conditional `PUT` refused means something else wrote the
 * key between the look and the write; with the bucket policy refusing every
 * unconditional `PUT` under `files/`, the only such writer is an upload that
 * was already signed, or another purge of the same file, and either settles
 * within a few looks.
 */
const SENTINEL_ATTEMPTS = 4

/** A purge's place, said when it stops: the row stays `purging`, and the same call resumes it. */
const resumeWith = (doing: string) =>
  new PageRefusal(
    'conflict',
    `${doing}. Nothing was reported purged and the file stays marked as being purged — a download URL asked` +
      ' for from now on is refused. Send the same call again to finish it',
  )

const httpStatusOf = (error: unknown): number | undefined =>
  (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode

/** What the current version of a file's key is, as far as a purge needs to know. */
type Current = { kind: 'absent' } | { kind: 'sentinel'; versionId: string } | { kind: 'other'; etag: string }

/**
 * `HeadObject` on the key's current version.
 *
 * The placeholder is recognised by **its nonce, not its size alone**: a file is
 * at least one byte (`fileSizeProblem`) and an upload's length is in its
 * signature, so zero bytes from an upload cannot arrive — but the nonce is
 * what only this purge could have written. A key that answers 404 or 403 has
 * no current version as far as this function can see: 403 is what S3 answers
 * a function without `ListBucket` for a missing key (see `uploadedSize`), and
 * a current delete marker answers the same way.
 */
const currentAt = async (s3: S3Client, bucket: string, key: string, nonce: string): Promise<Current> => {
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
    if (Number(head.ContentLength ?? -1) === 0 && head.Metadata?.[PURGE_SENTINEL_METADATA] === nonce) {
      if (!head.VersionId) throw new Error(`${key}'s placeholder has no version id: is versioning off on the bucket?`)
      return { kind: 'sentinel', versionId: head.VersionId }
    }
    if (!head.ETag) throw new Error(`${key} answered HeadObject with no ETag to write over it against`)
    return { kind: 'other', etag: head.ETag }
  } catch (error) {
    const status = httpStatusOf(error)
    if (status === 404 || status === 403) return { kind: 'absent' }
    throw error
  }
}

/**
 * Puts the empty placeholder in as the key's current version, or finds it
 * already there, and answers its version id.
 *
 * **Conditional, always.** With no current version, `If-None-Match: *`: S3
 * documents that it fails when the key has a current version, and succeeds
 * over a delete marker. With one, `If-Match` on the ETag the look saw, so what
 * is replaced is exactly what was seen. Either way a write that landed since —
 * an upload signed before the purge began, finishing now — makes this one
 * fail with 412 (or 409 or 404 for a write in flight or a key gone), and the
 * key is looked at again. That the condition is evaluated against a committed
 * version, and not against a write still under way, is inference from S3's
 * single-key atomicity; it is not a sentence AWS publishes.
 *
 * Once the placeholder is current, an upload URL handed out before the purge
 * — whose `If-None-Match: *` is in its signature — is refused for good: the
 * key has a current version, and that version is never removed.
 *
 * A placeholder that is already current — a call whose answer was lost, a
 * crash after the `PUT` and before its version was recorded, two purges of
 * one file at once — is recognised by its nonce and not written again.
 */
const placeSentinel = async (
  s3: S3Client,
  args: { bucket: string; key: string; fileId: string; nonce: string },
): Promise<string> => {
  const { bucket, key, fileId, nonce } = args
  for (let attempt = 1; attempt <= SENTINEL_ATTEMPTS; attempt += 1) {
    const current = await currentAt(s3, bucket, key, nonce)
    if (current.kind === 'sentinel') {
      console.log(JSON.stringify({ event: 'file.purge_sentinel_found', fileId, attempt }))
      return current.versionId
    }
    try {
      const put = await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: new Uint8Array(0),
          ContentLength: 0,
          ContentType: 'application/octet-stream',
          Metadata: { [PURGE_SENTINEL_METADATA]: nonce },
          ...(current.kind === 'absent' ? { IfNoneMatch: '*' } : { IfMatch: current.etag }),
        }),
      )
      if (!put.VersionId) throw new Error(`${key}'s placeholder was given no version id: is versioning off on the bucket?`)
      console.log(
        JSON.stringify({ event: 'file.purge_sentinel_put', fileId, over: current.kind === 'absent' ? 'nothing' : 'bytes', attempt }),
      )
      return put.VersionId
    } catch (error) {
      const status = httpStatusOf(error)
      if (status !== 412 && status !== 409 && status !== 404) throw error
      console.log(JSON.stringify({ event: 'file.purge_sentinel_raced', fileId, status, attempt }))
    }
  }
  console.error(JSON.stringify({ event: 'file.purge_sentinel_unsettled', fileId, attempts: SENTINEL_ATTEMPTS }))
  throw resumeWith(`files/${fileId} kept changing while its placeholder was being put in place, ${SENTINEL_ATTEMPTS} times`)
}

/** One stored version of a key: bytes, or a delete marker. */
type StoredVersion = { versionId: string; deleteMarker: boolean }

/**
 * Every version and delete marker of exactly `key`, read to the end before
 * anything is deleted — so no page is resumed from a version that this purge
 * has since removed.
 *
 * `Prefix` is the key, and only entries whose key is the key are kept: a
 * prefix also matches longer keys. That an old version is listed, and listed
 * completely, is inference from S3's strong consistency for listings; what
 * this function relies on being seen at once is only the placeholder, and that
 * one it also knows by version id from its own `PUT`.
 */
const versionsOf = async (s3: S3Client, bucket: string, key: string): Promise<StoredVersion[]> => {
  const found: StoredVersion[] = []
  let keyMarker: string | undefined
  let versionIdMarker: string | undefined
  for (;;) {
    const page = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: key,
        ...(keyMarker !== undefined ? { KeyMarker: keyMarker } : {}),
        ...(versionIdMarker !== undefined ? { VersionIdMarker: versionIdMarker } : {}),
      }),
    )
    for (const version of page.Versions ?? []) {
      if (version.Key === key && version.VersionId) found.push({ versionId: version.VersionId, deleteMarker: false })
    }
    for (const marker of page.DeleteMarkers ?? []) {
      if (marker.Key === key && marker.VersionId) found.push({ versionId: marker.VersionId, deleteMarker: true })
    }
    if (!page.IsTruncated) return found
    if (!page.NextKeyMarker) throw new Error(`the listing of ${key}'s versions was cut short with nowhere to go on from`)
    keyMarker = page.NextKeyMarker
    versionIdMarker = page.NextVersionIdMarker
  }
}

/** What a purge did to a file's bytes. */
export type PurgedBytes = { sentinelVersionId: string; versionsDeleted: number }

/**
 * Takes every stored version of one file's bytes out of the bucket, and
 * leaves the empty placeholder as its only version.
 *
 * Three steps, each safe to run again from the start, so a call that stops
 * anywhere — a timeout, a throttle, a write that raced it — is finished by
 * the next call rather than undone:
 *
 * 1. **The placeholder** (`placeSentinel`), whose version id is handed to
 *    `recordSentinel` as soon as it is known, so a reader of the row can see
 *    which version is the one that stays.
 * 2. **Every other version and delete marker of the key, by version id**
 *    (`versionsOf`): bytes the uploader sent, bytes an upload signed before
 *    the purge sent after it, and anything somebody put there by hand — a
 *    version and a delete marker left by an operator's console delete look
 *    exactly like those. Never a `DeleteObject` without a version id, which
 *    on a versioned bucket only adds a delete marker and removes nothing; and
 *    never the placeholder's own version. A version already gone — another
 *    purge of the same file got there first — counts as done. S3 documents a
 *    delete by version id as permanent.
 * 3. **The check**: the current version is still the placeholder, and a fresh
 *    listing has nothing but it. Anything else is a write that landed while
 *    this ran, and the call stops for the next one to resume.
 *
 * Exported with the client as a parameter so a test can run it against a
 * bucket of its own.
 */
export const purgeFileBytes = async (
  s3: S3Client,
  args: {
    bucket: string
    fileId: string
    nonce: string
    recordSentinel: (versionId: string) => Promise<void>
  },
): Promise<PurgedBytes> => {
  const { bucket, fileId, nonce } = args
  const key = fileKey(fileId)

  const sentinelVersionId = await placeSentinel(s3, { bucket, key, fileId, nonce })
  await args.recordSentinel(sentinelVersionId)

  let versionsDeleted = 0
  for (const version of await versionsOf(s3, bucket, key)) {
    if (version.versionId === sentinelVersionId) continue
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key, VersionId: version.versionId }))
      versionsDeleted += 1
    } catch (error) {
      if (httpStatusOf(error) !== 404) {
        console.error(
          JSON.stringify({
            event: 'file.purge_delete_failed',
            fileId,
            deleteMarker: version.deleteMarker,
            error: error instanceof Error ? error.name : 'Error',
            status: httpStatusOf(error),
          }),
        )
        throw error
      }
      console.log(JSON.stringify({ event: 'file.purge_version_already_gone', fileId }))
    }
  }

  const after = await currentAt(s3, bucket, key, nonce)
  const left = await versionsOf(s3, bucket, key)
  const settled =
    after.kind === 'sentinel' &&
    after.versionId === sentinelVersionId &&
    left.length === 1 &&
    left[0]!.versionId === sentinelVersionId &&
    !left[0]!.deleteMarker
  if (!settled) {
    console.error(
      JSON.stringify({
        event: 'file.purge_unverified',
        fileId,
        current: after.kind,
        currentIsSentinel: after.kind === 'sentinel' && after.versionId === sentinelVersionId,
        versionsLeft: left.length,
      }),
    )
    throw resumeWith(`files/${fileId} still had something other than its placeholder after the versions were deleted`)
  }
  console.log(JSON.stringify({ event: 'file.purge_bytes_gone', fileId, versionsDeleted }))
  return { sentinelVersionId, versionsDeleted }
}

/** What `purgePageFile` answers: the file, its page, and how many stored versions this call deleted. */
export type PurgeResult = { fileId: string; pageId: string; versionsDeleted: number }

/** How a mark that lost a race on the row is told apart from a refusal, and read again. */
const MARK_RACED = 'the file changed while the purge was being marked; send it again'

/** What the audit row says: which page, how large — never the file's name. */
export const purgeNote = (pageId: string, sizeBytes: number): string =>
  `purge of one file (${sizeBytes} bytes) on page ${pageId}`

const purgeRefusal = (fileId: string) => (role: Role, item: Record<string, unknown> | undefined): PageRefusal => {
  if (role === 'member' || role === 'apiKey') {
    console.log(JSON.stringify({ event: 'file.purge_forbidden', fileId, check: role }))
    return role === 'member'
      ? new PageRefusal('forbidden', 'only an active administrator of this workspace can purge a file')
      : new PageRefusal('forbidden', 'the API key is no longer valid')
  }
  if (role === 'workspace') {
    const held = heldTransfer(item)
    if (held?.transferKind === 'import') return new PageRefusal('importing', importInProgressMessage(held))
    return new PageRefusal(
      'conflict',
      `${held ? `${held.transferKind ?? 'transfer'} ${held.transferId}` : 'a transfer'} holds this workspace:` +
        ' its archive may hold a copy of this file, which a purge does not reach. Purge once it has been released',
    )
  }
  if (role === 'file') {
    if (!item) return new PageRefusal('notFound', `no file has the id ${fileId}`)
    return new PageRefusal('conflict', MARK_RACED)
  }
  if (role === 'page') {
    console.error(JSON.stringify({ event: 'file.purge_page_missing', fileId }))
    return new PageRefusal('notFound', `the page file ${fileId} was added to is not there`)
  }
  return new PageRefusal('conflict', MARK_RACED)
}

/** No look at the import hold before sending: the marking holds the `Workspace` row itself, and a resume must not. */
const noGate = async () => {}

/**
 * Purges one file (#231): every stored version of its bytes is deleted from
 * this deployment's bucket, an empty placeholder is left as the key's only
 * version, and the row stays, marked, with an empty name.
 *
 * **Marking first, in one transaction**: the caller an active administrator
 * and, for an agent, the key still valid (`callerSteps`, as a redaction holds
 * them); no export or import holding the workspace; the row there and not
 * already marked, which it then is — `purging`, a fresh nonce, who and when,
 * and its name emptied; and the audit row, which names the file and its page
 * by id and never its name. From that commit a `fileUrl` request that reads
 * the row afterwards is refused — one already under way may still answer
 * with a URL (see `fileDownloadUrl`) — and an export started later skips it.
 *
 * **Why the hold is checked at the mark, and only there.** An export takes its
 * hold with a conditional `UpdateItem` on the `Workspace` row before it reads
 * anything, and keeps it until its archive prefix is empty, versions and all;
 * an import keeps its own until `imports/` is. DynamoDB serialises this
 * transaction against that update on the same item, so either the mark
 * commits first — and the export, reading rows strongly afterwards, finds the
 * row marked and skips it — or the hold does, and the mark is refused. Either
 * way no archive in the bucket holds a copy this purge does not reach. A
 * resume does not check it again: by then the row is marked, an export
 * started since does not read it, and an export holding the workspace for a
 * long time would otherwise keep the purge from ever finishing.
 *
 * **Then the bytes** (`purgeFileBytes`), and only when they are verified gone
 * is the row moved to `purged`. A call that fails anywhere after the mark
 * leaves the row `purging` — refused to `fileUrl` requests made since, not
 * exported — and the same call
 * resumes it. A resume is a new request, so its caller is checked again, in
 * a transaction of the checks alone; one whose rights are gone stops there,
 * and what the mark and the placeholder already did stays done.
 *
 * Already `purged`: the caller is checked and the answer is that nothing more
 * was deleted.
 */
export const purgePageFile = async (
  client: DynamoDBDocumentClient,
  args: { fileId: string; now?: Date } & Redactor,
  s3: S3Client = bucketClient(),
): Promise<PurgeResult> => {
  if (!isFileId(args.fileId)) throw new PageRefusal('notFound', `no file has the id ${args.fileId}`)
  const redactor: Redactor = { actorId: args.actorId, caller: args.caller }
  const marked = await markPurge(client, args, redactor)
  if ('done' in marked) return marked.done
  const { versionsDeleted } = await finishPurge(client, s3, {
    fileId: args.fileId,
    pageId: marked.pageId,
    nonce: marked.nonce,
    actorId: args.actorId,
    via: args.caller.via,
    ...(args.now ? { now: args.now } : {}),
  })
  return { fileId: args.fileId, pageId: marked.pageId, versionsDeleted }
}

/**
 * The second half of a file's purge, once its row is marked: the bytes
 * (`purgeFileBytes`), and the row moved to `purged` only when they are
 * verified gone. Shared by one file's purge and a whole page's
 * (`purgeFileOfPurgingPage`), so the two cannot come to differ in what they
 * leave in the bucket.
 */
const finishPurge = async (
  client: DynamoDBDocumentClient,
  s3: S3Client,
  args: { fileId: string; pageId: string; nonce: string; actorId: string; via: string; now?: Date },
): Promise<{ versionsDeleted: number }> => {
  const { nonce, pageId } = args
  const key = { workspaceId: WORKSPACE_ID, fileId: args.fileId }
  /** Conditioned on the mark this call is finishing, so a row some other purge has moved on is left alone. */
  const stillOurs = {
    ConditionExpression: 'purgeState = :purging AND purgeNonce = :nonce',
    ExpressionAttributeValues: { ':purging': 'purging', ':nonce': nonce },
  }
  const bytes = await purgeFileBytes(s3, {
    bucket: table('FILES_BUCKET'),
    fileId: args.fileId,
    nonce,
    recordSentinel: async (versionId) => {
      try {
        await client.send(
          new UpdateCommand({
            TableName: table('PAGE_FILE_TABLE'),
            Key: key,
            UpdateExpression: 'SET purgeSentinelVersionId = :sentinel',
            ConditionExpression: stillOurs.ConditionExpression,
            ExpressionAttributeValues: { ...stillOurs.ExpressionAttributeValues, ':sentinel': versionId },
          }),
        )
      } catch (error) {
        // Another call of the same purge finished first; its record stands.
        if (!(error instanceof Error && error.name === 'ConditionalCheckFailedException')) throw error
      }
    },
  })

  try {
    await client.send(
      new UpdateCommand({
        TableName: table('PAGE_FILE_TABLE'),
        Key: key,
        UpdateExpression: 'SET purgeState = :purged, purgedAt = :at',
        ConditionExpression: stillOurs.ConditionExpression,
        ExpressionAttributeValues: {
          ...stillOurs.ExpressionAttributeValues,
          ':purged': 'purged',
          ':at': (args.now ?? new Date()).toISOString(),
        },
      }),
    )
  } catch (error) {
    if (!(error instanceof Error && error.name === 'ConditionalCheckFailedException')) throw error
    // Another call of the same purge got here first: the row says purged either way.
    console.log(JSON.stringify({ event: 'file.purge_finished_elsewhere', fileId: args.fileId }))
  }
  // Who, which file and how many versions; never its name, and never the key.
  console.log(
    JSON.stringify({
      event: 'file.purged',
      fileId: args.fileId,
      pageId,
      actorId: args.actorId,
      via: args.via,
      versionsDeleted: bytes.versionsDeleted,
    }),
  )
  return { versionsDeleted: bytes.versionsDeleted }
}

/**
 * One file of a page being purged whole (#231, `page-purge.ts`): marked, its
 * bytes deleted and the row moved to `purged`, exactly as one file's purge
 * does — but without the checks that purge makes for itself.
 *
 * **No caller check and no hold check here, and no audit row.** The page's
 * purge checked its caller at the start of the call it is part of, and held
 * the workspace unheld in the transaction that marked the page; the page's
 * audit row is the record of every file on it. What the mark here holds
 * instead is that the page is still `purging`, so a file is never marked for a
 * page whose purge is not under way. A file's own purge (`purgePageFile`) may
 * have marked it already: then its nonce is the one finished here, so two
 * purges of one file never leave two placeholders.
 *
 * Answers how many stored versions this call deleted — zero for a file
 * already purged.
 */
export const purgeFileOfPurgingPage = async (
  client: DynamoDBDocumentClient,
  args: { fileId: string; pageId: string; actorId: string; via: string; now?: Date },
  s3: S3Client = bucketClient(),
): Promise<{ versionsDeleted: number; alreadyPurged: boolean }> => {
  const key = { workspaceId: WORKSPACE_ID, fileId: args.fileId }
  for (let attempt = 1; ; attempt += 1) {
    const { Item } = await client.send(new GetCommand({ TableName: table('PAGE_FILE_TABLE'), Key: key, ConsistentRead: true }))
    if (!Item || String(Item.pageId) !== args.pageId) {
      // Listed for this page by `byPage` and not there, or not this page's:
      // nothing any writer leaves, so it is said rather than passed over.
      console.error(JSON.stringify({ event: 'file.page_purge_row_missing', fileId: args.fileId, pageId: args.pageId }))
      throw new Error(`file ${args.fileId} was listed on page ${args.pageId} and is not there`)
    }
    const state = purgeStateOf(Item.purgeState)
    if (state === 'purged') return { versionsDeleted: 0, alreadyPurged: true }
    let nonce: string
    if (state === 'purging') {
      if (typeof Item.purgeNonce !== 'string' || Item.purgeNonce === '') {
        console.error(JSON.stringify({ event: 'file.purge_nonce_missing', fileId: args.fileId }))
        throw new Error(`file ${args.fileId} is marked purging and carries no nonce`)
      }
      nonce = Item.purgeNonce
    } else {
      nonce = randomBytes(16).toString('hex')
      const clock = (args.now ?? new Date()).toISOString()
      try {
        await sendSteps(
          client,
          noGate,
          [
            {
              role: 'page',
              action: {
                ConditionCheck: {
                  TableName: table('PAGE_TABLE'),
                  Key: { workspaceId: WORKSPACE_ID, pageId: args.pageId },
                  ConditionExpression: 'purgeState = :purging',
                  ExpressionAttributeValues: { ':purging': 'purging' },
                },
              },
            },
            {
              role: 'file',
              action: {
                Update: {
                  TableName: table('PAGE_FILE_TABLE'),
                  Key: key,
                  UpdateExpression:
                    'SET purgeState = :purging, purgeNonce = :nonce, purgeStartedAt = :now, purgedByActorId = :actor,' +
                    ' #name = :empty',
                  ConditionExpression: 'attribute_exists(fileId) AND attribute_not_exists(purgeState)',
                  ExpressionAttributeNames: { '#name': 'name' },
                  ExpressionAttributeValues: {
                    ':purging': 'purging',
                    ':nonce': nonce,
                    ':now': clock,
                    ':actor': args.actorId,
                    ':empty': '',
                  },
                },
              },
            },
          ],
          "purge the page's file",
          (role) =>
            role === 'page'
              ? new PageRefusal('conflict', 'the page is no longer being purged; read it again')
              : new PageRefusal('conflict', MARK_RACED),
        )
      } catch (error) {
        // Marked by another call a moment ago: read it again and finish that mark.
        if (error instanceof PageRefusal && error.message === MARK_RACED && attempt < 3) continue
        throw error
      }
      console.log(JSON.stringify({ event: 'file.page_purge_marked', fileId: args.fileId, pageId: args.pageId }))
    }
    const { versionsDeleted } = await finishPurge(client, s3, {
      fileId: args.fileId,
      pageId: args.pageId,
      nonce,
      actorId: args.actorId,
      via: args.via,
      ...(args.now ? { now: args.now } : {}),
    })
    return { versionsDeleted, alreadyPurged: false }
  }
}

/**
 * The first half of `purgePageFile`: the mark, or — for a row already marked
 * — the caller's checks alone. Answers the purge to carry on with, or that
 * there is nothing left to do.
 */
const markPurge = async (
  client: DynamoDBDocumentClient,
  args: { fileId: string; now?: Date } & Redactor,
  redactor: Redactor,
): Promise<{ pageId: string; nonce: string } | { done: PurgeResult }> => {
  const key = { workspaceId: WORKSPACE_ID, fileId: args.fileId }
  const refusal = purgeRefusal(args.fileId)
  for (let attempt = 1; ; attempt += 1) {
    const { Item } = await client.send(
      new GetCommand({ TableName: table('PAGE_FILE_TABLE'), Key: key, ConsistentRead: true }),
    )
    if (!Item) throw new PageRefusal('notFound', `no file has the id ${args.fileId}`)
    const pageId = String(Item.pageId)
    const state = purgeStateOf(Item.purgeState)
    const clock = (args.now ?? new Date()).toISOString()

    if (state !== undefined) {
      await sendSteps(client, noGate, callerSteps(redactor, clock), 'purge the file', refusal)
      if (state === 'purged') {
        console.log(JSON.stringify({ event: 'file.purge_already_done', fileId: args.fileId, actorId: args.actorId }))
        return { done: { fileId: args.fileId, pageId, versionsDeleted: 0 } }
      }
      if (typeof Item.purgeNonce !== 'string' || Item.purgeNonce === '') {
        console.error(JSON.stringify({ event: 'file.purge_nonce_missing', fileId: args.fileId }))
        throw new Error(`file ${args.fileId} is marked purging and carries no nonce`)
      }
      console.log(JSON.stringify({ event: 'file.purge_resumed', fileId: args.fileId, actorId: args.actorId, via: args.caller.via }))
      return { pageId, nonce: Item.purgeNonce }
    }

    const nonce = randomBytes(16).toString('hex')
    const eventId = newId()
    const steps: Step[] = [
      ...callerSteps(redactor, clock),
      unheldWorkspaceStep(),
      {
        role: 'file',
        action: {
          Update: {
            TableName: table('PAGE_FILE_TABLE'),
            Key: key,
            UpdateExpression:
              'SET purgeState = :purging, purgeNonce = :nonce, purgeStartedAt = :now, purgedByActorId = :actor,' +
              ' #name = :empty',
            ConditionExpression: 'attribute_exists(fileId) AND attribute_not_exists(purgeState)',
            ExpressionAttributeNames: { '#name': 'name' },
            ExpressionAttributeValues: {
              ':purging': 'purging',
              ':nonce': nonce,
              ':now': clock,
              ':actor': args.actorId,
              ':empty': '',
            },
            ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
          },
        },
      },
      {
        // What tells a later listing of the page's files that the index may
        // still carry a name this mark empties (`listPageFiles`). Not a write
        // the page's own history counts: no `writeCount`, no feed time.
        role: 'page',
        action: {
          Update: {
            TableName: table('PAGE_TABLE'),
            Key: { workspaceId: WORKSPACE_ID, pageId },
            UpdateExpression: 'SET filesPurgedAt = :now',
            ConditionExpression: 'attribute_exists(pageId)',
            ExpressionAttributeValues: { ':now': clock },
          },
        },
      },
      {
        role: 'audit',
        action: {
          Put: {
            TableName: table('AUDIT_EVENT_TABLE'),
            Item: {
              workspaceId: WORKSPACE_ID,
              eventSk: `${clock}#${eventId}`,
              eventId,
              occurredAt: clock,
              actorId: args.actorId,
              action: 'purge',
              objectId: args.fileId,
              note: purgeNote(pageId, Number(Item.sizeBytes ?? 0)),
              __typename: 'AuditEvent',
            },
            ConditionExpression: 'attribute_not_exists(eventSk)',
          },
        },
      },
    ]
    try {
      await sendSteps(client, noGate, steps, 'purge the file', refusal)
    } catch (error) {
      if (error instanceof PageRefusal && error.message === MARK_RACED && attempt < 3) {
        console.log(JSON.stringify({ event: 'file.purge_mark_raced', fileId: args.fileId, attempt }))
        continue
      }
      throw error
    }
    console.log(
      JSON.stringify({ event: 'file.purge_marked', fileId: args.fileId, pageId, actorId: args.actorId, via: args.caller.via }),
    )
    return { pageId, nonce }
  }
}
