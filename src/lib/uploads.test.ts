import { describe, expect, it } from 'vitest'

import { MAX_ARTIFACT_BYTES } from '../../amplify/shared/constants'
import {
  formatBytes,
  previewKind,
  sendableHeaders,
  versionState,
  withinUploadLimit,
} from './uploads'

describe('what may be uploaded at all', () => {
  it('takes anything up to the ceiling the reservation route allows', () => {
    expect(withinUploadLimit(1)).toEqual({ ok: true })
    expect(withinUploadLimit(MAX_ARTIFACT_BYTES)).toEqual({ ok: true })
  })

  it('refuses an empty file rather than reserving an upload for nothing', () => {
    expect(withinUploadLimit(0).ok).toBe(false)
  })

  it('says how large is too large, in the units the reader chose the file in', () => {
    const verdict = withinUploadLimit(MAX_ARTIFACT_BYTES + 1)
    expect(verdict.ok).toBe(false)
    expect(verdict.ok === false && verdict.reason).toContain('100MB')
  })
})

describe('the headers a browser will let a script send', () => {
  it('keeps what the signature needs and can be set', () => {
    expect(
      sendableHeaders(
        JSON.stringify({ 'x-amz-checksum-sha256': 'abc=', 'content-type': 'image/png' }),
      ),
    ).toEqual([
      ['x-amz-checksum-sha256', 'abc='],
      ['content-type', 'image/png'],
    ])
  })

  it('drops the one the browser sets itself', () => {
    // Forbidden to a script, and set from the body to the same number the
    // signature was made with — so dropping it changes nothing but the noise.
    const headers = sendableHeaders(
      JSON.stringify({ 'content-length': '5', 'Content-Length': '5', 'x-amz-checksum-sha256': 'a' }),
    )
    expect(headers).toEqual([['x-amz-checksum-sha256', 'a']])
  })

  it('yields nothing rather than throwing on a shape it did not expect', () => {
    expect(sendableHeaders('[]')).toEqual([])
    expect(sendableHeaders('null')).toEqual([])
    expect(sendableHeaders(JSON.stringify({ 'x-amz-meta': 3 }))).toEqual([])
  })
})

describe('what a version in the history can be offered as', () => {
  const now = new Date('2026-09-03T00:00:00.000Z')

  it('calls a revision with no uploaded body what it is', () => {
    // Every file has one of these the moment it is created, before any bytes
    // arrive. Offering a download for it would fail for a reason nobody could
    // act on.
    expect(versionState({}, now)).toBe('text')
    expect(versionState({ artifactId: null }, now)).toBe('text')
  })

  it('offers bytes that never expire, and bytes whose day has not come', () => {
    expect(versionState({ artifactId: 'a' }, now)).toBe('available')
    expect(versionState({ artifactId: 'a', artifactExpiresAt: '2026-09-10T00:00:00Z' }, now)).toBe(
      'available',
    )
  })

  it('says gone rather than offering a download that will be refused', () => {
    // The version is still history — who made it and when are still readable.
    // Only the bytes went.
    expect(versionState({ artifactId: 'a', artifactExpiresAt: '2026-09-02T23:59:59Z' }, now)).toBe(
      'expired',
    )
    // At the deadline exactly, which is where every read path refuses.
    expect(versionState({ artifactId: 'a', artifactExpiresAt: now.toISOString() }, now)).toBe(
      'expired',
    )
  })

  it('treats an expiry it cannot read as gone, not as good', () => {
    expect(versionState({ artifactId: 'a', artifactExpiresAt: 'some time' }, now)).toBe('expired')
  })
})

describe('how much a declared type is allowed to decide', () => {
  it('is worth trying for a raster image', () => {
    expect(previewKind('image/png')).toBe('image')
    expect(previewKind('IMAGE/JPEG')).toBe('image')
    expect(previewKind('image/webp; charset=binary')).toBe('image')
  })

  it('is not worth trying for anything that is not claiming to be one', () => {
    expect(previewKind('text/html')).toBe('none')
    expect(previewKind('application/octet-stream')).toBe('none')
    expect(previewKind(undefined)).toBe('none')
    expect(previewKind('')).toBe('none')
  })

  it('refuses SVG, which is markup wearing an image type', () => {
    // The agent-facing side refuses it for the same reason. Two halves of one
    // product disagreeing about what an image is would be worse than either
    // answer on its own.
    expect(previewKind('image/svg+xml')).toBe('none')
    expect(previewKind('IMAGE/SVG+XML; charset=utf-8')).toBe('none')
  })
})

describe('sizes as a person reads them', () => {
  it('changes unit where the number would stop being legible', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2 KB')
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB')
  })
})
