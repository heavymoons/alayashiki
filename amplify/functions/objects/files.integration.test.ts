import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  FILE_DOWNLOAD_URL_SECONDS,
  FILE_UPLOAD_URL_SECONDS,
  MAX_PAGE_FILE_BYTES,
  PAGE_FILES_LISTED,
  WORKSPACE_ID,
} from '../../shared/constants'
import { sealCursor } from '../../shared/decisions'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Page files (#163), through the objects handler, against DynamoDB Local and
 * the fake bucket.
 *
 * The bytes go up the way an agent sends them — an HTTP `PUT` to the URL the
 * field answered with, carrying the headers it named — so what is shown is
 * the whole round: requested, uploaded, seen, served. The fake does not check
 * signatures; what the signature covers is held offline in
 * `shared/files.test.ts`, by reading the URL.
 */
const suffix = `pfile${Date.now()}`
const bucket = 'alayashiki-pagefiles-test'
const available = await localAvailable()
const db = DynamoDBDocumentClient.from(localClient())
const env = { ...tableEnvironment(suffix), FILES_BUCKET: bucket }

type Answer = Record<string, unknown>
let handler: (event: unknown) => Promise<Answer>
let fake: FakeS3
let bytes: S3Client

const member = 'member-files'
const AGENT = { userArn: 'arn:aws:sts::111122223333:assumed-role/alayashiki-mcp/session' }

const call = (typeName: 'Query' | 'Mutation', fieldName: string, args: Record<string, unknown>) =>
  handler({
    typeName,
    fieldName,
    arguments: { ...args, actorId: member, agent: 'test-agent' },
    identity: AGENT,
    source: null,
    request: { headers: {} },
    prev: null,
  })

const refusedWith = async (pending: Promise<unknown>): Promise<string> => {
  try {
    await pending
  } catch (error) {
    return String((error as Error).message).split(':')[0]!
  }
  throw new Error('it was not refused')
}

const unique = (label: string) => `${label} ${Math.random().toString(36).slice(2, 8)}`

type Upload = {
  fileId: string
  pageId: string
  uploadUrl: string
  uploadHeaders: { name: string; value: string }[]
  expiresAt: string
}
type Download = { fileId: string; name: string; contentType: string; sizeBytes: number; url: string; expiresAt: string }

const newPage = async () => (await call('Mutation', 'writePage', { title: unique('files'), content: 'body' })) as {
  pageId: string
  revisionId: string
}

const request = async (args: Record<string, unknown>) =>
  (await call('Mutation', 'requestFileUpload', args)) as unknown as Upload

/** The PUT an agent makes: the URL, the headers it was told to send, the bytes. */
const put = (upload: Upload, body: Uint8Array<ArrayBuffer>) =>
  fetch(upload.uploadUrl, {
    method: 'PUT',
    headers: Object.fromEntries(
      upload.uploadHeaders.filter((header) => header.name !== 'Content-Length').map((h) => [h.name, h.value]),
    ),
    body,
  })

const fileRow = async (fileId: string) =>
  (
    await db.send(
      new GetCommand({ TableName: tableName('PageFile', suffix), Key: { workspaceId: WORKSPACE_ID, fileId }, ConsistentRead: true }),
    )
  ).Item

beforeAll(async () => {
  if (!available) return
  await createTables(localClient(), suffix)
  fake = await startFakeS3(bucket)
  useLocalEnvironment(env)
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
  ;({ handler } = (await import('./handler')) as never)
  bytes = new S3Client({
    endpoint: fake.endpoint,
    region: 'ap-northeast-1',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    forcePathStyle: true,
  })
  await db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: { workspaceId: WORKSPACE_ID, memberId: member, role: 'member', status: 'active', createdAt: 'now', updatedAt: 'now' },
    }),
  )
  await db.send(
    new PutCommand({
      TableName: tableName('Workspace', suffix),
      Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now' },
    }),
  )
}, 120_000)

afterAll(async () => {
  if (!available) return
  await fake.close()
  await dropTables(localClient(), suffix)
})

describe.skipIf(!available)('a file, from request to download', () => {
  it('is pending until its bytes are seen, then ready, and served as an attachment', async () => {
    const page = await newPage()
    const body = new TextEncoder().encode('hello, file')
    const before = Date.now()
    const upload = await request({ pageId: page.pageId, name: '報告 "v1".txt', contentType: 'Text/Plain', sizeBytes: body.length })

    expect(upload.pageId).toBe(page.pageId)
    expect(new URL(upload.uploadUrl).pathname).toBe(`/${bucket}/files/${upload.fileId}`)
    expect(new URL(upload.uploadUrl).searchParams.get('X-Amz-Expires')).toBe(String(FILE_UPLOAD_URL_SECONDS))
    expect(Date.parse(upload.expiresAt) - before).toBeGreaterThan(FILE_UPLOAD_URL_SECONDS * 1000 - 5000)
    expect(upload.uploadHeaders).toEqual([
      { name: 'Content-Type', value: 'text/plain' },
      { name: 'Content-Length', value: String(body.length) },
      { name: 'If-None-Match', value: '*' },
    ])

    const pending = await fileRow(upload.fileId)
    expect(pending).toMatchObject({
      pageId: page.pageId,
      name: '報告 "v1".txt',
      contentType: 'text/plain',
      sizeBytes: body.length,
      status: 'pending',
      createdByActorId: member,
      createdByAgent: 'test-agent',
    })
    expect(pending?.readyAt).toBeUndefined()

    // Asked before the bytes are there: not uploaded yet, and still pending.
    expect(await refusedWith(call('Query', 'fileUrl', { fileId: upload.fileId }))).toBe('notFound')
    expect((await fileRow(upload.fileId))?.status).toBe('pending')

    const sent = await put(upload, body)
    expect(sent.status).toBe(200)
    expect(fake.versions(`files/${upload.fileId}`)[0]?.contentType).toBe('text/plain')
    // `If-None-Match: *` is part of what was signed: the same URL cannot replace the bytes.
    expect((await put(upload, new TextEncoder().encode('other bytes')).catch(() => undefined))?.status).toBe(412)

    const download = (await call('Query', 'fileUrl', { fileId: upload.fileId })) as unknown as Download
    expect(download).toMatchObject({
      fileId: upload.fileId,
      name: '報告 "v1".txt',
      contentType: 'text/plain',
      sizeBytes: body.length,
    })
    const url = new URL(download.url)
    expect(url.pathname).toBe(`/${bucket}/files/${upload.fileId}`)
    expect(url.searchParams.get('X-Amz-Expires')).toBe(String(FILE_DOWNLOAD_URL_SECONDS))
    expect(url.searchParams.get('response-content-disposition')).toBe(
      `attachment; filename="__ _v1_.txt"; filename*=UTF-8''%E5%A0%B1%E5%91%8A%20%22v1%22.txt`,
    )
    expect(url.searchParams.get('response-content-type')).toBe('text/plain')

    const ready = await fileRow(upload.fileId)
    expect(ready?.status).toBe('ready')
    expect(typeof ready?.readyAt).toBe('string')

    // The URL fetches the bytes.
    const fetched = await fetch(download.url)
    expect(await fetched.text()).toBe('hello, file')

    // Asking again is not an error, and does not move readyAt.
    await call('Query', 'fileUrl', { fileId: upload.fileId })
    expect((await fileRow(upload.fileId))?.readyAt).toBe(ready?.readyAt)
  })

  it('is listed by readPage, newest first, pending and ready alike, with no URL', async () => {
    const page = await newPage()
    const first = await request({ pageId: page.pageId, name: 'first.bin', sizeBytes: 3 })
    await put(first, new Uint8Array([1, 2, 3]))
    await call('Query', 'fileUrl', { fileId: first.fileId })
    await new Promise((resolve) => setTimeout(resolve, 5))
    const second = await request({ pageId: page.pageId, name: 'second.png', contentType: 'image/png', sizeBytes: 4 })

    const view = (await call('Query', 'readPage', { pageId: page.pageId })) as {
      files: Record<string, unknown>[]
      filesCursor?: string
    }
    expect(view.files.map((file) => [file.fileId, file.status])).toEqual([
      [second.fileId, 'pending'],
      [first.fileId, 'ready'],
    ])
    expect(view.files[1]).toMatchObject({ name: 'first.bin', contentType: 'application/octet-stream', sizeBytes: 3 })
    expect(view.filesCursor).toBeUndefined()
    expect(JSON.stringify(view.files)).not.toMatch(/https?:|X-Amz/i)
  })

  it('is a page that has none: an empty list, not null', async () => {
    const page = await newPage()
    const view = (await call('Query', 'readPage', { pageId: page.pageId })) as { files: unknown[] }
    expect(view.files).toEqual([])
  })
})

type FilesRead = {
  content: string
  files: { fileId: string; status: string; createdAt: string }[] | null
  filesCursor?: string
}

describe.skipIf(!available)('more files than one read lists', () => {
  const TOTAL = PAGE_FILES_LISTED + 3
  /** Every fourth one is requested and never uploaded, and stays pending. */
  const neverUploaded = (index: number) => index % 4 === 1
  let pageId: string
  const expected = new Map<string, string>()

  beforeAll(async () => {
    if (!available) return
    pageId = (await newPage()).pageId
    for (let index = 0; index < TOTAL; index += 1) {
      const upload = await request({ pageId, name: `file-${index}.bin`, sizeBytes: 1 })
      if (neverUploaded(index)) {
        expected.set(upload.fileId, 'pending')
        continue
      }
      expect((await put(upload, new Uint8Array([index]))).status).toBe(200)
      await call('Query', 'fileUrl', { fileId: upload.fileId })
      expect((await fileRow(upload.fileId))?.status).toBe('ready')
      expected.set(upload.fileId, 'ready')
    }
  }, 120_000)

  it('reaches every file exactly once, newest first, walking filesCursor until it is absent', async () => {
    const seen: NonNullable<FilesRead['files']> = []
    const sizes: number[] = []
    let cursor: string | undefined
    for (let read = 0; read < 5; read += 1) {
      const view = (await call('Query', 'readPage', { pageId, ...(cursor ? { filesCursor: cursor } : {}) })) as unknown as FilesRead
      // The body comes with every read, as it does with commentsCursor.
      expect(view.content).toBe('body')
      expect(view.files).not.toBeNull()
      sizes.push(view.files!.length)
      seen.push(...view.files!)
      cursor = view.filesCursor
      if (!cursor) break
    }
    expect(cursor).toBeUndefined()
    expect(sizes).toEqual([PAGE_FILES_LISTED, TOTAL - PAGE_FILES_LISTED])
    expect(new Set(seen.map((file) => file.fileId)).size).toBe(seen.length)
    expect(seen).toHaveLength(TOTAL)
    expect(new Map(seen.map((file) => [file.fileId, file.status]))).toEqual(expected)
    expect([...expected.values()].filter((status) => status === 'pending').length).toBeGreaterThan(5)
    for (let index = 1; index < seen.length; index += 1) {
      expect(seen[index - 1]!.createdAt >= seen[index]!.createdAt).toBe(true)
    }
    expect(JSON.stringify(seen)).not.toMatch(/https?:|X-Amz/i)
  })

  it("refuses another page's filesCursor, another listing's cursor, and garbage, as invalid:", async () => {
    const first = (await call('Query', 'readPage', { pageId })) as unknown as FilesRead
    expect(first.filesCursor).toBeTruthy()
    const other = await newPage()
    expect(await refusedWith(call('Query', 'readPage', { pageId: other.pageId, filesCursor: first.filesCursor }))).toBe(
      'invalid',
    )

    const { Item: workspace } = await db.send(
      new GetCommand({ TableName: tableName('Workspace', suffix), Key: { workspaceId: WORKSPACE_ID }, ConsistentRead: true }),
    )
    const ref = String(workspace?.workspaceRef)
    // A comments cursor of this very page, sealed the same way: another listing's position.
    const commentsShaped = sealCursor(ref, { pageId, commentSk: '2026-01-01T00:00:00.000Z#c' })
    const historyShaped = sealCursor(ref, { pageId, positions: {} })
    const notAnId = sealCursor(ref, { pageId, filesAfter: { createdAt: '2026-01-01T00:00:00.000Z', fileId: 'x' } })
    for (const filesCursor of ['garbage', 'eyJmb28iOjF9', '!not base64 json', commentsShaped, historyShaped, notAnId]) {
      expect(await refusedWith(call('Query', 'readPage', { pageId, filesCursor }))).toBe('invalid')
    }

    // A files cursor handed to the comments is refused there in turn.
    expect(await refusedWith(call('Query', 'readPage', { pageId, commentsCursor: first.filesCursor }))).toBe('invalid')

    // One sealed by another deployment is refused as a comments cursor from one is.
    await expect(
      call('Query', 'readPage', {
        pageId,
        filesCursor: sealCursor('another-ref', { pageId, filesAfter: { createdAt: 'x', fileId: [...expected.keys()][0] } }),
      }),
    ).rejects.toThrow(/different alayashiki/)
  })
})

describe.skipIf(!available)('what is refused', () => {
  it.each([
    ['oversize', { name: 'big.bin', sizeBytes: MAX_PAGE_FILE_BYTES + 1 }],
    ['zero bytes', { name: 'empty.bin', sizeBytes: 0 }],
    ['a name with a line break', { name: 'a\nb.txt', sizeBytes: 1 }],
    ['a blank name', { name: '   ', sizeBytes: 1 }],
    ['a content type with parameters', { name: 'a.txt', contentType: 'text/plain; charset=utf-8', sizeBytes: 1 }],
  ])('%s, as invalid: and with nothing written', async (_why, args) => {
    const page = await newPage()
    expect(await refusedWith(request({ pageId: page.pageId, ...args }))).toBe('invalid')
    const view = (await call('Query', 'readPage', { pageId: page.pageId })) as { files: unknown[] }
    expect(view.files).toEqual([])
  })

  it('an upload to a deleted page, as gone:, and a file on a page deleted since, as gone:', async () => {
    const page = await newPage()
    const upload = await request({ pageId: page.pageId, name: 'kept.txt', sizeBytes: 2 })
    await put(upload, new Uint8Array([1, 2]))
    await call('Mutation', 'deletePage', { pageId: page.pageId, expectedRevisionId: page.revisionId })
    expect(await refusedWith(request({ pageId: page.pageId, name: 'late.txt', sizeBytes: 1 }))).toBe('gone')
    expect(await refusedWith(call('Query', 'fileUrl', { fileId: upload.fileId }))).toBe('gone')
  })

  it('a page that does not exist, as notFound:', async () => {
    expect(
      await refusedWith(request({ pageId: '11111111-2222-4333-8444-555555555555', name: 'x.txt', sizeBytes: 1 })),
    ).toBe('notFound')
    expect(await refusedWith(request({ title: unique('nobody wrote'), name: 'x.txt', sizeBytes: 1 }))).toBe('notFound')
  })

  it('an unknown fileId, as notFound:', async () => {
    expect(await refusedWith(call('Query', 'fileUrl', { fileId: '11111111-2222-4333-8444-555555555555' }))).toBe(
      'notFound',
    )
    expect(await refusedWith(call('Query', 'fileUrl', { fileId: 'not-an-id' }))).toBe('notFound')
  })

  it('bytes of another size than declared, as invalid:, and the file stays pending', async () => {
    const page = await newPage()
    const upload = await request({ pageId: page.pageId, name: 'short.bin', sizeBytes: 10 })
    // Past the signature, which the real bucket checks and the fake does not:
    // what this asks is what `fileUrl` does if such bytes are ever there.
    await bytes.send(
      new PutObjectCommand({ Bucket: bucket, Key: `files/${upload.fileId}`, Body: new Uint8Array([1, 2, 3, 4, 5]) }),
    )
    expect(await refusedWith(call('Query', 'fileUrl', { fileId: upload.fileId }))).toBe('invalid')
    expect((await fileRow(upload.fileId))?.status).toBe('pending')
  })

  it('a request while an import holds the workspace, as importing:', async () => {
    const page = await newPage()
    await db.send(
      new UpdateCommand({
        TableName: tableName('Workspace', suffix),
        Key: { workspaceId: WORKSPACE_ID },
        UpdateExpression: 'SET transferKind = :k, transferId = :id, transferSince = :at, transferPhase = :phase',
        ExpressionAttributeValues: { ':k': 'import', ':id': 'imp-files', ':at': new Date().toISOString(), ':phase': 'settling' },
      }),
    )
    try {
      expect(await refusedWith(request({ pageId: page.pageId, name: 'during.txt', sizeBytes: 1 }))).toBe('importing')
    } finally {
      await db.send(
        new UpdateCommand({
          TableName: tableName('Workspace', suffix),
          Key: { workspaceId: WORKSPACE_ID },
          UpdateExpression: 'REMOVE transferKind, transferId, transferSince, transferPhase',
        }),
      )
    }
    const view = (await call('Query', 'readPage', { pageId: page.pageId })) as { files: unknown[] }
    expect(view.files).toEqual([])
  })
})

describe.skipIf(!available)('what is stored', () => {
  it('is never a URL: no attribute of any PageFile row holds one', async () => {
    const { Items } = await db.send(new ScanCommand({ TableName: tableName('PageFile', suffix), ConsistentRead: true }))
    expect((Items ?? []).length).toBeGreaterThan(0)
    for (const item of Items ?? []) {
      expect(Object.keys(item).sort()).toEqual(
        expect.arrayContaining(['workspaceId', 'fileId', 'pageId', 'name', 'contentType', 'sizeBytes', 'status', 'createdAt']),
      )
      expect(Object.keys(item).some((key) => /url/i.test(key))).toBe(false)
      expect(JSON.stringify(item)).not.toMatch(/https?:|X-Amz|127\.0\.0\.1/i)
    }
  })
})
