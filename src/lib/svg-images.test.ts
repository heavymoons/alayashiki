import { describe, expect, it, vi } from 'vitest'

import { sanitizeSvg, serializeSvg } from '../../amplify/shared/svg'
import {
  ImageCache,
  MAX_DRAWN_IMAGES,
  MAX_DRAWN_IMAGE_CHARS,
  dataUriLength,
  drawableType,
  readImages,
  toDataUri,
  type ImageOpen,
  type ImageRead,
} from './svg-images'

const ID_A = '0f8fad5b-d9cb-469f-a165-70867728950e'
const ID_B = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

/** A picture that is there, with the `data:` URI it reads as. */
const found = (uri: string): ImageOpen => ({ kind: 'found', length: uri.length, load: async () => ({ kind: 'data', uri }) })
const once = (...fileIds: string[]) => new Map(fileIds.map((fileId) => [fileId, 1]))

describe('a picture read for a drawing (#339)', () => {
  it('becomes a base64 data: URI of its bytes, a large one included', () => {
    expect(toDataUri(new Uint8Array([104, 105]), 'image/png')).toBe('data:image/png;base64,aGk=')
    const large = new Uint8Array(200_000).fill(65)
    const uri = toDataUri(large.buffer, 'image/jpeg')
    expect(uri.startsWith('data:image/jpeg;base64,QUFB')).toBe(true)
    expect(atob(uri.slice('data:image/jpeg;base64,'.length))).toHaveLength(200_000)
  })

  it('has its length known from its size, before it is read', () => {
    for (const size of [0, 1, 2, 3, 100]) {
      expect(dataUriLength(size, 'image/png')).toBe(toDataUri(new Uint8Array(size), 'image/png').length)
    }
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
    const open = async (fileId: string): Promise<ImageOpen> => {
      if (fileId === ID_A) return found('data:image/png;base64,AA==')
      if (fileId === ID_B) return { kind: 'missing', reason: 'gone' }
      throw new Error('network down')
    }
    const read = await readImages(once(ID_A, ID_B, 'local-1'), open)
    if (read.kind !== 'read') throw new Error(read.kind)
    const { images, missing } = read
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
    expect([...sanitized.imageCounts.keys()]).toEqual([ID_A, ID_B])
    const read = await readImages(sanitized.imageCounts, async (fileId) =>
      fileId === ID_A ? found('data:image/png;base64,AA==') : { kind: 'missing', reason: 'gone' },
    )
    if (read.kind !== 'read') throw new Error(read.kind)
    const drawn = serializeSvg(sanitized.root, read.images)
    expect(drawn).toContain('href="data:image/png;base64,AA=="')
    expect(drawn).not.toContain('alayashiki-file:')
    expect(drawn.match(/href=/g)).toHaveLength(1)
  })
})

describe('how much of pictures one drawing is drawn with (#340 review)', () => {
  it('counts a picture for every <image> that names it, and fetches nothing when that is too much', async () => {
    const image = `<image href="alayashiki-file:${ID_A}"/>`
    const sanitized = sanitizeSvg(`<svg>${image.repeat(400)}</svg>`)
    if (!sanitized.ok) throw new Error(sanitized.error)
    expect([...sanitized.imageCounts]).toEqual([[ID_A, 400]])
    const load = vi.fn(async (): Promise<ImageRead> => ({ kind: 'data', uri: 'data:x' }))
    const size = (length: number) => readImages(sanitized.imageCounts, async () => ({ kind: 'found', length, load }))

    expect(await size(1024 * 1024)).toEqual({ kind: 'tooLarge' })
    expect(load).not.toHaveBeenCalled()
    // Used as often, a small one is drawn.
    expect((await size(1024)).kind).toBe('read')
    expect(load).toHaveBeenCalledOnce()
  })

  it('draws up to the limit and no further, over all its pictures', async () => {
    const of = (a: number, b: number) =>
      readImages(new Map([[ID_A, 2], [ID_B, 1]]), async (fileId) => ({
        kind: 'found',
        length: fileId === ID_A ? a : b,
        load: async () => ({ kind: 'data', uri: 'data:x' }),
      }))
    const quarter = MAX_DRAWN_IMAGE_CHARS / 4
    expect((await of(quarter, quarter * 2)).kind).toBe('read')
    expect((await of(quarter, quarter * 2 + 1)).kind).toBe('tooLarge')
  })

  it('goes by what arrived when that is more than was said', async () => {
    const uri = 'x'.repeat(1024 * 1024)
    const read = await readImages(new Map([[ID_A, 65]]), async () => ({
      kind: 'found',
      length: 1,
      load: async () => ({ kind: 'data', uri }),
    }))
    expect(read.kind).toBe('tooLarge')
  })

  it('stops at so many different pictures, before asking for any', async () => {
    const open = vi.fn(async () => found('data:x'))
    const many = (count: number) => once(...Array.from({ length: count }, (_, i) => `local-${i}`))
    expect(await readImages(many(MAX_DRAWN_IMAGES + 1), open)).toEqual({ kind: 'tooMany' })
    expect(open).not.toHaveBeenCalled()
    expect((await readImages(many(MAX_DRAWN_IMAGES), open)).kind).toBe('read')
  })
})

describe('pictures already read', () => {
  const draw = async (cache: ImageCache, fileId: string, find: () => Promise<ImageOpen>) => {
    const opened = await cache.open(fileId, find)
    return opened.kind === 'found' ? opened.load() : opened
  }

  it('are found and read once while they are kept, and a failure of either is asked again', async () => {
    const cache = new ImageCache()
    const load = vi.fn(async (): Promise<ImageRead> => ({ kind: 'data', uri: 'data:x' }))
    const find = vi.fn(async (): Promise<ImageOpen> => ({ kind: 'found', length: 6, load }))
    await draw(cache, ID_A, find)
    await draw(cache, ID_A, find)
    expect(find).toHaveBeenCalledOnce()
    expect(load).toHaveBeenCalledOnce()

    const gone = vi.fn(async (): Promise<ImageOpen> => ({ kind: 'missing', reason: 'gone' }))
    await draw(cache, ID_B, gone)
    await draw(cache, ID_B, gone)
    expect(gone).toHaveBeenCalledTimes(2)

    const unread = vi.fn(
      async (): Promise<ImageOpen> => ({
        kind: 'found',
        length: 6,
        load: async () => ({ kind: 'missing', reason: 'HTTP 403' }),
      }),
    )
    await draw(cache, ID_B, unread)
    await draw(cache, ID_B, unread)
    expect(unread).toHaveBeenCalledTimes(2)
  })

  it('keep only the last few', async () => {
    const cache = new ImageCache(2)
    const find = vi.fn(async () => found('data:x'))
    for (const id of ['a', 'b', 'c', 'a']) await cache.open(id, find)
    expect(find).toHaveBeenCalledTimes(4)
  })
})
