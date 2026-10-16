import { describe, expect, it } from 'vitest'

import { MAX_ARTIFACT_BYTES } from '../../amplify/shared/constants'
import {
  applies,
  currentVersion,
  foldedIn,
  formatBytes,
  isStaleWrite,
  previewKind,
  sendableHeaders,
  versionState,
  withinUploadLimit,
  withLatest,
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

describe('whether a response is still the one being waited for', () => {
  it('applies what was asked for where it was asked from', () => {
    expect(applies('dir-a', 'dir-a')).toBe(true)
    expect(applies(3, 3)).toBe(true)
  })

  it('drops an answer to a question nobody is asking any more', () => {
    // Open A, open B, and A answers last. Without this the heading says B and
    // the list underneath is A's, and a download from that pairs B's file with
    // A's version.
    expect(applies('dir-a', 'dir-b')).toBe(false)
    expect(applies(2, 3)).toBe(false)
  })
})

describe('which version is the file as it stands', () => {
  const now = new Date('2026-09-03T00:00:00.000Z')
  const revisions = [
    { revisionId: 'r3', artifactId: 'a3', artifactExpiresAt: '2026-09-01T00:00:00Z' },
    { revisionId: 'r2', artifactId: 'a2' },
    { revisionId: 'r1' },
  ]

  it('is the current revision, when its bytes are still there', () => {
    expect(currentVersion(revisions, 'r2', now)?.revisionId).toBe('r2')
  })

  it('is nothing when the current version has expired, rather than an older one', () => {
    // `r2` is permanent and still downloadable, but it is not what this file is
    // now. Showing it unlabelled would say the file is something it stopped
    // being when it was replaced.
    expect(currentVersion(revisions, 'r3', now)).toBeNull()
  })

  it('is nothing for a revision that never carried bytes', () => {
    expect(currentVersion(revisions, 'r1', now)).toBeNull()
  })

  it('is nothing when the current revision is not in the page that was read', () => {
    expect(currentVersion(revisions, 'r9', now)).toBeNull()
  })
})

describe('whether a failure means the screen is out of date', () => {
  it('recognises a compare-and-swap that lost', () => {
    expect(isStaleWrite('conflict: this object changed since you loaded it')).toBe(true)
    // Every sentence `create_node` can refuse with, since it now names the
    // condition that refused it rather than blaming the parent for all three.
    expect(isStaleWrite('the parent is gone or is no longer a directory; re-read and retry')).toBe(
      true,
    )
    expect(
      isStaleWrite('another change to the tree landed first; nothing was written — re-read and retry'),
    ).toBe(true)
    expect(
      isStaleWrite('this write lost a race with another; nothing was written — re-read and retry'),
    ).toBe(true)
  })

  it('leaves everything else alone', () => {
    expect(isStaleWrite('the bytes could not be sent')).toBe(false)
    expect(isStaleWrite('this file is larger than 100MB')).toBe(false)
  })
})

describe('showing what a write said, without waiting for an index to agree', () => {
  const id = (item: { id: string }) => item.id

  it('puts it first when the listing has not caught up', () => {
    expect(withLatest([{ id: 'b' }, { id: 'c' }], { id: 'a' }, id)).toEqual([
      { id: 'a' },
      { id: 'b' },
      { id: 'c' },
    ])
  })

  it('replaces the older copy rather than showing it twice', () => {
    // The index may well have caught up. Both outcomes have to render the same,
    // or the screen would flicker between them.
    expect(withLatest([{ id: 'b' }, { id: 'a' }], { id: 'a' }, id)).toEqual([
      { id: 'a' },
      { id: 'b' },
    ])
  })

  it('leaves the order of everything else alone', () => {
    expect(withLatest([{ id: 'c' }, { id: 'b' }], { id: 'a' }, id).map(id)).toEqual(['a', 'c', 'b'])
  })
})

describe('which entry a first page is only borrowing', () => {
  const id = (item: { id: string }) => item.id

  it('names the written entry when the page did not hold it', () => {
    // Its real place is further on, and the page that holds it would add it again.
    expect(foldedIn([{ id: 'b' }, { id: 'c' }], { id: 'a' }, id)).toBe('a')
  })

  it('names nothing when the page already held it', () => {
    // Then it was moved, not added, and no later page can hold it.
    expect(foldedIn([{ id: 'b' }, { id: 'a' }], { id: 'a' }, id)).toBeNull()
  })

  it('names it on an empty page too', () => {
    expect(foldedIn([], { id: 'a' }, id)).toBe('a')
  })
})
