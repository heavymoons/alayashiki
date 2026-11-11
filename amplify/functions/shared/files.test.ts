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

beforeAll(async () => {
  process.env.AWS_REGION = 'ap-northeast-1'
  process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLE'
  process.env.AWS_SECRET_ACCESS_KEY = 'secret'
  process.env.FILES_BUCKET = 'alayashiki-files-test'
  delete process.env.AWS_ENDPOINT_URL_S3
  ;({ signUpload, signDownload, sealFilesCursor, openFilesCursor } = await import('./files'))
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
