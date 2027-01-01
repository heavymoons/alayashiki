import { describe, expect, it, vi } from 'vitest'

import { sanitizeSvg, serializeSvg } from '../../amplify/shared/svg'
import { ImageCache, drawableType, readImages, toDataUri, type ImageRead } from './svg-images'

const ID_A = '0f8fad5b-d9cb-469f-a165-70867728950e'
const ID_B = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

describe('a picture read for a drawing (#339)', () => {
  it('becomes a base64 data: URI of its bytes, a large one included', () => {
    expect(toDataUri(new Uint8Array([104, 105]), 'image/png')).toBe('data:image/png;base64,aGk=')
    const large = new Uint8Array(200_000).fill(65)
    const uri = toDataUri(large.buffer, 'image/jpeg')
    expect(uri.startsWith('data:image/jpeg;base64,QUFB')).toBe(true)
    expect(atob(uri.slice('data:image/jpeg;base64,'.length))).toHaveLength(200_000)
  })

  it('is drawn only for the raster types a body shows, never as an SVG inside the drawing', () => {
    expect(drawableType('image/PNG ')).toBe('image/png')
    expect(drawableType('image/webp')).toBe('image/webp')
    expect(drawableType('image/svg+xml')).toBeUndefined()
    expect(drawableType('text/html')).toBeUndefined()
  })
})

describe('the pictures a drawing names, read at once', () => {
  it('give the URIs to draw with, and say which could not be read and why, a read that throws included', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const read = async (fileId: string): Promise<ImageRead> => {
      if (fileId === ID_A) return { kind: 'data', uri: 'data:image/png;base64,AA==' }
      if (fileId === ID_B) return { kind: 'missing', reason: 'gone' }
      throw new Error('network down')
    }
    const { images, missing } = await readImages([ID_A, ID_B, 'local-1'], read)
    expect([...images]).toEqual([[ID_A, 'data:image/png;base64,AA==']])
    expect(missing).toEqual([
      { fileId: ID_B, reason: 'gone' },
      { fileId: 'local-1', reason: 'network down' },
    ])
    expect(errors).toHaveBeenCalledOnce()
    errors.mockRestore()
  })

  it('are written into the drawn copy as data: URIs, and one not read leaves no href at all', async () => {
    const source = `<svg viewBox="0 0 10 10"><image href="alayashiki-file:${ID_A}" width="5" height="5"/><image href="alayashiki-file:${ID_B}" width="5" height="5"/></svg>`
    const sanitized = sanitizeSvg(source)
    if (!sanitized.ok) throw new Error(sanitized.error)
    expect(sanitized.fileIds).toEqual([ID_A, ID_B])
    const { images } = await readImages(sanitized.fileIds, async (fileId) =>
      fileId === ID_A ? { kind: 'data', uri: 'data:image/png;base64,AA==' } : { kind: 'missing', reason: 'gone' },
    )
    const drawn = serializeSvg(sanitized.root, images)
    expect(drawn).toContain('href="data:image/png;base64,AA=="')
    expect(drawn).not.toContain('alayashiki-file:')
    expect(drawn.match(/href=/g)).toHaveLength(1)
  })
})

describe('pictures already read', () => {
  it('are read once while they are kept, and a failure is asked again', async () => {
    const cache = new ImageCache()
    const load = vi.fn(async (): Promise<ImageRead> => ({ kind: 'data', uri: 'data:x' }))
    await cache.read(ID_A, load)
    await cache.read(ID_A, load)
    expect(load).toHaveBeenCalledOnce()

    const failing = vi.fn(async (): Promise<ImageRead> => ({ kind: 'missing', reason: 'HTTP 403' }))
    await cache.read(ID_B, failing)
    await cache.read(ID_B, failing)
    expect(failing).toHaveBeenCalledTimes(2)
  })

  it('keep only the last few', async () => {
    const cache = new ImageCache(2)
    const load = vi.fn(async (): Promise<ImageRead> => ({ kind: 'data', uri: 'data:x' }))
    for (const id of ['a', 'b', 'c', 'a']) await cache.read(id, load)
    expect(load).toHaveBeenCalledTimes(4)
  })
})
