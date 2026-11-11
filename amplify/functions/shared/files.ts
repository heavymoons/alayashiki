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
 * Bytes are never removed by anything here — there is no delete yet, and the
 * bucket has no lifecycle rule under `files/`. An upload that was requested
 * and never sent leaves a `pending` row and no bytes.
 */
import { HeadObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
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
import { PageRefusal, importGate } from './pages'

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
}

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
})

const invalid = (message: string) => new PageRefusal('invalid', message)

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
 */
export const fileDownloadUrl = async (
  client: DynamoDBDocumentClient,
  args: { fileId: string; now?: Date },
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
    try {
      await client.send(
        new UpdateCommand({
          TableName: table('PAGE_FILE_TABLE'),
          Key: { workspaceId: WORKSPACE_ID, fileId: row.fileId },
          UpdateExpression: 'SET #status = :ready, readyAt = :at',
          ConditionExpression: 'attribute_exists(fileId) AND #status = :pending',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':ready': 'ready', ':pending': 'pending', ':at': readyAt },
        }),
      )
      console.log(JSON.stringify({ event: 'file.ready', fileId: row.fileId, sizeBytes: size }))
    } catch (error) {
      // Somebody else saw the bytes first; the row is ready either way.
      if (!(error instanceof Error && error.name === 'ConditionalCheckFailedException')) throw error
    }
  }

  const { url, expiresAt: until } = await signDownload(row)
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
 */
export const listPageFiles = async (
  client: DynamoDBDocumentClient,
  pageId: string,
  after?: FilesPosition,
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
  const files = rows.slice(0, PAGE_FILES_LISTED)
  const last = files[files.length - 1]
  return rows.length > PAGE_FILES_LISTED && last
    ? { files, next: { createdAt: last.createdAt, fileId: last.fileId } }
    : { files }
}
