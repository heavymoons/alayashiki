import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'

/**
 * The bytes half of a file's purge (#231), against the fake versioned bucket
 * and nothing else: no database, so the order of the S3 requests is the whole
 * of what is under test.
 *
 * What has to hold whatever the bucket holds when the purge starts, and
 * whatever lands while it runs: the placeholder is written conditionally and
 * only once, every other version and delete marker of the key goes by its
 * version id, the placeholder's never does, nothing is deleted without a
 * version id, and a purge that stops is finished by running it again.
 */
const bucket = 'alayashiki-purge-unit'
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const KEY = `files/${ID}`
const NONCE = 'a-nonce-only-this-purge-knows'

let fake: FakeS3
let s3: S3Client
let purgeFileBytes: typeof import('./files').purgeFileBytes
let PURGE_SENTINEL_METADATA: string

beforeAll(async () => {
  fake = await startFakeS3(bucket)
  s3 = new S3Client({
    endpoint: fake.endpoint,
    region: 'ap-northeast-1',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  })
  ;({ purgeFileBytes, PURGE_SENTINEL_METADATA } = await import('./files'))
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => fake.reset())

afterAll(async () => {
  vi.restoreAllMocks()
  await fake.close()
})

const recorded: string[] = []
const purge = (recordSentinel: (versionId: string) => Promise<void> = async (v) => void recorded.push(v)) =>
  purgeFileBytes(s3, { bucket, fileId: ID, nonce: NONCE, recordSentinel })

const put = (body: string) => s3.send(new PutObjectCommand({ Bucket: bucket, Key: KEY, Body: body }))

/** An upload as an agent sends one: the bytes, with the `If-None-Match: *` its URL was signed with. */
const upload = (body: string) =>
  fetch(`${fake.endpoint}/${bucket}/${KEY}`, { method: 'PUT', headers: { 'If-None-Match': '*' }, body })

const sentinelPuts = () => fake.events.filter((event) => event.operation === 'put' && event.key === KEY)

/** Held after every purge here: no delete went out without a version, and none named the placeholder. */
const deletesWereByVersion = (sentinelVersionId: string) => {
  const deletes = fake.events.filter((event) => event.operation === 'delete')
  for (const event of deletes) {
    expect(event.versionId).toBeTruthy()
    expect(event.versionId).not.toBe(sentinelVersionId)
  }
  return deletes.length
}

/** What is left at the key: exactly one version, empty, carrying the nonce. */
const onlyThePlaceholder = (sentinelVersionId: string) => {
  const versions = fake.versions(KEY)
  expect(versions).toHaveLength(1)
  expect(versions[0]).toMatchObject({ versionId: sentinelVersionId, deleteMarker: false })
  expect(versions[0]!.body.length).toBe(0)
  expect(versions[0]!.metadata).toEqual({ [PURGE_SENTINEL_METADATA]: NONCE })
}

describe('the placeholder', () => {
  it('goes in with If-None-Match: * where there are no bytes', async () => {
    const done = await purge()
    expect(sentinelPuts()).toHaveLength(1)
    expect(sentinelPuts()[0]).toMatchObject({ ifNoneMatch: '*' })
    expect(sentinelPuts()[0]!.ifMatch).toBeUndefined()
    expect(done.versionsDeleted).toBe(0)
    onlyThePlaceholder(done.sentinelVersionId)
    expect(deletesWereByVersion(done.sentinelVersionId)).toBe(0)
  })

  it('goes in with If-Match on the ETag it saw where there are bytes, and the bytes go', async () => {
    await put('the secret bytes')
    const etag = fake.versions(KEY)[0]!.etag
    fake.events.length = 0
    const done = await purge()
    expect(sentinelPuts()).toHaveLength(1)
    expect(sentinelPuts()[0]).toMatchObject({ ifMatch: etag })
    expect(sentinelPuts()[0]!.ifNoneMatch).toBeUndefined()
    expect(done.versionsDeleted).toBe(1)
    onlyThePlaceholder(done.sentinelVersionId)
    expect(deletesWereByVersion(done.sentinelVersionId)).toBe(1)
  })

  it('loses to an upload that lands first, looks again, and writes over it with If-Match', async () => {
    let raced = false
    fake.onRequest = async (event) => {
      if (raced || event.operation !== 'put' || event.ifNoneMatch !== '*') return
      raced = true
      // An upload signed before the purge, arriving between its look and its write.
      expect((await upload('bytes signed before the purge')).status).toBe(200)
    }
    const done = await purge()
    expect(raced).toBe(true)
    const tries = sentinelPuts().filter((event) => event.ifMatch !== undefined || event.ifNoneMatch === '*')
    // The racing upload is one of the If-None-Match puts; the purge's own two are the rest.
    expect(tries.map((event) => (event.ifMatch ? 'if-match' : 'if-none-match'))).toEqual([
      'if-none-match',
      'if-none-match',
      'if-match',
    ])
    expect(done.versionsDeleted).toBe(1)
    onlyThePlaceholder(done.sentinelVersionId)
    deletesWereByVersion(done.sentinelVersionId)
  })

  it('refuses for good an upload URL handed out before the purge', async () => {
    const done = await purge()
    expect((await upload('too late')).status).toBe(412)
    onlyThePlaceholder(done.sentinelVersionId)
  })
})

describe('the versions that go', () => {
  it('are every version and delete marker of the key, read across pages, whatever put them there', async () => {
    // As an operator's console might have left it: bytes, more bytes, a delete,
    // bytes again, and a delete that is current now.
    await put('one')
    await put('two')
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: KEY }))
    await put('three')
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: KEY }))
    // A key that only begins with this one is not this file's.
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: `${KEY}-other`, Body: 'not ours' }))
    expect(fake.versions(KEY).filter((version) => version.deleteMarker)).toHaveLength(2)
    fake.pageSize = 2
    fake.events.length = 0

    const done = await purge()
    // A current delete marker is no current version: If-None-Match goes through.
    expect(sentinelPuts()[0]).toMatchObject({ ifNoneMatch: '*' })
    expect(done.versionsDeleted).toBe(5)
    onlyThePlaceholder(done.sentinelVersionId)
    expect(deletesWereByVersion(done.sentinelVersionId)).toBe(5)
    expect(fake.versions(`${KEY}-other`)).toHaveLength(1)
    expect(fake.invalidMarkers).toEqual([])
  })
})

describe('a purge that stops, and the call that finishes it', () => {
  it('recognises its own placeholder after a crash before its version was recorded, and writes no second one', async () => {
    await put('the secret bytes')
    await expect(
      purge(async () => {
        throw new Error('the function was stopped here')
      }),
    ).rejects.toThrow(/stopped here/)
    const first = fake.versions(KEY).at(-1)!
    expect(first.body.length).toBe(0)
    expect(fake.versions(KEY)).toHaveLength(2)

    fake.events.length = 0
    const done = await purge()
    expect(sentinelPuts()).toEqual([])
    expect(done.sentinelVersionId).toBe(first.versionId)
    expect(done.versionsDeleted).toBe(1)
    onlyThePlaceholder(done.sentinelVersionId)
  })

  it('stops as conflict: when the check finds something besides the placeholder, and the next call finishes', async () => {
    await put('the secret bytes')
    let struck = false
    fake.onRequest = async (event) => {
      if (struck || event.operation !== 'delete') return
      struck = true
      // A delete made by hand while the purge ran: a marker over the placeholder.
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: KEY }))
    }
    await expect(purge()).rejects.toThrow(/send the same call again/i)
    expect(struck).toBe(true)
    fake.onRequest = undefined

    fake.events.length = 0
    const done = await purge()
    expect(sentinelPuts()).toHaveLength(1)
    expect(sentinelPuts()[0]).toMatchObject({ ifNoneMatch: '*' })
    onlyThePlaceholder(done.sentinelVersionId)
    deletesWereByVersion(done.sentinelVersionId)
  })

  it('throws what S3 failed with, and the next call goes on from where the bucket is', async () => {
    await put('one')
    await put('two')
    // Every delete fails, the SDK's own retries included.
    fake.onRequest = (event) => {
      if (event.operation === 'delete') throw new Error('injected')
    }
    await expect(purge()).rejects.toThrow()
    expect(fake.versions(KEY)).toHaveLength(3)
    fake.onRequest = undefined
    fake.events.length = 0
    const done = await purge()
    expect(sentinelPuts()).toEqual([])
    expect(done.versionsDeleted).toBe(2)
    onlyThePlaceholder(done.sentinelVersionId)
  })
})
