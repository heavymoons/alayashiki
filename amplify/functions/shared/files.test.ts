import { beforeAll, describe, expect, it } from 'vitest'

import { FILE_DOWNLOAD_URL_SECONDS, FILE_UPLOAD_URL_SECONDS } from '../../shared/constants'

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

beforeAll(async () => {
  process.env.AWS_REGION = 'ap-northeast-1'
  process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLE'
  process.env.AWS_SECRET_ACCESS_KEY = 'secret'
  process.env.FILES_BUCKET = 'alayashiki-files-test'
  delete process.env.AWS_ENDPOINT_URL_S3
  ;({ signUpload, signDownload } = await import('./files'))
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
