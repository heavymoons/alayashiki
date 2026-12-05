import { beforeAll, describe, expect, it } from 'vitest'

import { FILE_DOWNLOAD_URL_SECONDS, FILE_UPLOAD_URL_SECONDS } from '../../shared/constants'
import { sealCursor } from '../../shared/decisions'

/**
 * The URLs as S3 will read them, signed offline.
 *
 * Signing needs credentials and a region and no network, so what is worth
 * holding still — which headers are in the signature, how long it lasts, what
 * a download is served as, and that no checksum of an empty body rides along
 * — is read straight off the URL.
 */
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
let signUpload: typeof import('./files').signUpload
let signDownload: typeof import('./files').signDownload
let sealFilesCursor: typeof import('./files').sealFilesCursor
let openFilesCursor: typeof import('./files').openFilesCursor
let fileDownloadUrl: typeof import('./files').fileDownloadUrl

beforeAll(async () => {
  process.env.AWS_REGION = 'ap-northeast-1'
  process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLE'
  process.env.AWS_SECRET_ACCESS_KEY = 'secret'
  process.env.FILES_BUCKET = 'alayashiki-files-test'
  process.env.PAGE_FILE_TABLE = 'PAGE_FILE_TABLE-unit'
  process.env.PAGE_TABLE = 'PAGE_TABLE-unit'
  delete process.env.AWS_ENDPOINT_URL_S3
  ;({ signUpload, signDownload, sealFilesCursor, openFilesCursor, fileDownloadUrl } = await import('./files'))
})

/**
 * A purge's mark landing while a download URL is being made (#231).
 *
 * The row is read strongly, the URL is signed, and the row is read strongly
 * again. A mark visible by the second read withholds the URL; one that commits
 * after it does not, and the URL is returned — the limit the docs state: a
 * request already under way when a purge starts may still answer with a URL.
 * These pin both sides of that, rather than claiming the second read closes
 * the race. Driven by a client that answers each read in turn, because the
 * interleaving is the claim and DynamoDB Local cannot be paused between two
 * reads of one request.
 */
describe('a download URL and a purge marking the file at the same moment', () => {
  const row = {
    workspaceId: 'ws-default',
    fileId: ID,
    pageId: 'page-1',
    name: 'report.pdf',
    contentType: 'application/pdf',
    sizeBytes: 10,
    status: 'ready',
    createdAt: '2026-11-20T00:00:00.000Z',
    createdByActorId: 'member-1',
  }

  /** A client whose `PageFile` reads answer `rows` in turn, the last one from then on. */
  const reading = (rows: Record<string, unknown>[]) => {
    const asked: { table: string; consistent: boolean }[] = []
    let read = 0
    const send = async (command: unknown) => {
      const input = (command as { input: { TableName: string; ConsistentRead?: boolean } }).input
      asked.push({ table: input.TableName, consistent: input.ConsistentRead === true })
      if (input.TableName === 'PAGE_TABLE-unit') return { Item: { workspaceId: 'ws-default', pageId: 'page-1' } }
      const item = rows[Math.min(read, rows.length - 1)]
      read += 1
      return { Item: item }
    }
    return { client: { send } as unknown as Parameters<typeof fileDownloadUrl>[0], asked }
  }

  it('is withheld when the mark commits after the first read and is visible by the second', async () => {
    const { client, asked } = reading([row, { purgeState: 'purging' }])
    await expect(fileDownloadUrl(client, { fileId: ID })).rejects.toThrow(/purged by an administrator/)
    const fileReads = asked.filter((call) => call.table === 'PAGE_FILE_TABLE-unit')
    expect(fileReads).toHaveLength(2)
    expect(fileReads.every((call) => call.consistent)).toBe(true)
  })

  // Which is also what happens when the mark commits just after the second
  // read: nothing this request does afterwards looks again.
  it('is returned when no mark is visible by the second read, whether or not one commits after it', async () => {
    const { client } = reading([row, {}])
    const answer = await fileDownloadUrl(client, { fileId: ID })
    expect(answer.url).toContain(`/files/${ID}`)
  })

  it('is refused at once for a row already marked, before anything is signed', async () => {
    const { client, asked } = reading([{ ...row, purgeState: 'purged', name: '' }])
    await expect(fileDownloadUrl(client, { fileId: ID })).rejects.toThrow(/purged by an administrator/)
    expect(asked.filter((call) => call.table === 'PAGE_TABLE-unit')).toHaveLength(0)
  })
})

/**
 * A read-only key's download (#322): it reads a file that is ready and never
 * confirms one that is pending, so nothing is written and S3 is not asked.
 */
describe('a download URL that may not confirm an upload', () => {
  const row = {
    workspaceId: 'ws-default',
    fileId: ID,
    pageId: 'page-1',
    name: 'report.pdf',
    contentType: 'application/pdf',
    sizeBytes: 10,
    createdAt: '2026-11-20T00:00:00.000Z',
    createdByActorId: 'member-1',
  }

  const client = (status: string) => {
    const commands: string[] = []
    const send = async (command: unknown) => {
      commands.push((command as { constructor: { name: string } }).constructor.name)
      const input = (command as { input: { TableName: string } }).input
      if (input.TableName === 'PAGE_TABLE-unit') return { Item: { workspaceId: 'ws-default', pageId: 'page-1' } }
      return { Item: { ...row, status } }
    }
    return { client: { send } as unknown as Parameters<typeof fileDownloadUrl>[0], commands }
  }

  it('refuses a pending file as forbidden: and writes nothing', async () => {
    const { client: pending, commands } = client('pending')
    await expect(fileDownloadUrl(pending, { fileId: ID, confirmUpload: false })).rejects.toThrow(/^this file has not been confirmed/)
    await expect(fileDownloadUrl(pending, { fileId: ID, confirmUpload: false })).rejects.toMatchObject({ code: 'forbidden' })
    expect(commands.every((name) => name === 'GetCommand')).toBe(true)
  })

  it('still serves a file that is already ready', async () => {
    const { client: ready, commands } = client('ready')
    const answer = await fileDownloadUrl(ready, { fileId: ID, confirmUpload: false })
    expect(answer.url).toContain(`/files/${ID}`)
    expect(commands.every((name) => name === 'GetCommand')).toBe(true)
  })
})

describe('the upload URL', () => {
  it('is a PUT to files/{fileId}, signing the type, the length and that nothing is there yet', async () => {
    const before = Date.now()
    const signed = await signUpload({ fileId: ID, contentType: 'image/png', sizeBytes: 1234 })
    const url = new URL(signed.uploadUrl)
    expect(url.hostname).toBe('alayashiki-files-test.s3.ap-northeast-1.amazonaws.com')
    expect(url.pathname).toBe(`/files/${ID}`)
    expect(url.searchParams.get('X-Amz-Expires')).toBe(String(FILE_UPLOAD_URL_SECONDS))
    expect(url.searchParams.get('X-Amz-SignedHeaders')!.split(';').sort()).toEqual(
      ['content-length', 'content-type', 'host', 'if-none-match'],
    )
    expect(signed.uploadHeaders).toEqual([
      { name: 'Content-Type', value: 'image/png' },
      { name: 'Content-Length', value: '1234' },
      { name: 'If-None-Match', value: '*' },
    ])
    const expires = Date.parse(signed.expiresAt)
    expect(expires).toBeGreaterThanOrEqual(before + FILE_UPLOAD_URL_SECONDS * 1000 - 1000)
    expect(expires).toBeLessThanOrEqual(Date.now() + FILE_UPLOAD_URL_SECONDS * 1000)
  })

  it('carries no checksum of the empty body it was signed without', async () => {
    const signed = await signUpload({ fileId: ID, contentType: 'image/png', sizeBytes: 1234 })
    expect(signed.uploadUrl.toLowerCase()).not.toContain('checksum')
  })
})

describe('the download URL', () => {
  it('is a GET, five minutes long, served as an attachment under the stored name and type', async () => {
    const signed = await signDownload({ fileId: ID, name: '報告 "v2".pdf', contentType: 'application/pdf' })
    const url = new URL(signed.url)
    expect(url.pathname).toBe(`/files/${ID}`)
    expect(url.searchParams.get('X-Amz-Expires')).toBe(String(FILE_DOWNLOAD_URL_SECONDS))
    expect(url.searchParams.get('response-content-type')).toBe('application/pdf')
    expect(url.searchParams.get('response-content-disposition')).toBe(
      `attachment; filename="__ _v2_.pdf"; filename*=UTF-8''%E5%A0%B1%E5%91%8A%20%22v2%22.pdf`,
    )
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('host')
  })
})

describe('the files cursor', () => {
  const REF = 'ref-files'
  const PAGE = 'page-1'
  const AT = { createdAt: '2026-11-11T00:00:00.000Z', fileId: ID }
  const refusal = (cursor: string, pageId = PAGE): string => {
    try {
      openFilesCursor(REF, pageId, cursor)
    } catch (error) {
      return (error as { code?: string }).code ?? String((error as Error).message)
    }
    return 'accepted'
  }

  it('opens to the file it was sealed after, for the page it was sealed for', () => {
    expect(openFilesCursor(REF, PAGE, sealFilesCursor(REF, PAGE, AT))).toEqual(AT)
  })

  it('is nothing when there is none', () => {
    expect(openFilesCursor(REF, PAGE, undefined)).toBeUndefined()
    expect(openFilesCursor(REF, PAGE, null)).toBeUndefined()
    expect(openFilesCursor(REF, PAGE, '')).toBeUndefined()
  })

  it("is refused as invalid for another page's files", () => {
    expect(refusal(sealFilesCursor(REF, PAGE, AT), 'page-2')).toBe('invalid')
  })

  it.each([
    ['unsealed, which no files cursor ever was', 'garbage'],
    ['a base64 key from before sealing', Buffer.from(JSON.stringify({ pageId: PAGE })).toString('base64')],
    ['sealed, but not JSON inside', '!@@@'],
    ["the comments' shape", sealCursor(REF, { pageId: PAGE, commentSk: 'x' })],
    ["the history's shape", sealCursor(REF, { pageId: PAGE, positions: {} })],
    ['a position whose file is not an id', sealCursor(REF, { pageId: PAGE, filesAfter: { createdAt: 'x', fileId: 'f' } })],
    ['a position without a time', sealCursor(REF, { pageId: PAGE, filesAfter: { fileId: ID } })],
    ['a bare string', sealCursor(REF, 'x')],
  ])('is refused as invalid when %s', (_why, cursor) => {
    expect(refusal(cursor)).toBe('invalid')
  })

  it('is refused when another deployment sealed it, as every cursor is', () => {
    expect(() => openFilesCursor(REF, PAGE, sealFilesCursor('ref-other', PAGE, AT))).toThrow(/different alayashiki/)
  })
})
