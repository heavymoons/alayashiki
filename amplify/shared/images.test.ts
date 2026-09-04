import { describe, expect, it } from 'vitest'

import { MAX_VIEWABLE_IMAGE_BYTES, MAX_VIEWABLE_PIXELS, VIEW_RESPONSE_BUDGET_BYTES } from './constants'
import { base64Length, carryableBytes, inspectImage, sniffImageFormat } from './images'

/**
 * Real bytes, built here rather than checked in.
 *
 * A header this reader is meant to parse is a few dozen bytes and can be laid
 * out by hand, so nothing about these files is a stand-in: the signature, the
 * chunk type and the big-endian sizes are the ones a real encoder writes. That
 * matters more than usual here, because a fixture produced by the same
 * assumptions as the parser would agree with it whether or not either is right.
 */

/** Signature, then an IHDR chunk carrying the size. Exactly 24 bytes. */
const png = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(24)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8) // chunk length: IHDR is always 13
  bytes.set([0x49, 0x48, 0x44, 0x52], 12) // "IHDR"
  bytes.set([width >>> 24, (width >>> 16) & 0xff, (width >>> 8) & 0xff, width & 0xff], 16)
  bytes.set([height >>> 24, (height >>> 16) & 0xff, (height >>> 8) & 0xff, height & 0xff], 20)
  return bytes
}

/**
 * A PNG chunk: length, type, data, CRC. The CRC is never read here, and is
 * written as zeroes rather than computed — this parser does not verify one, and
 * a fixture that computed it would be claiming a check that does not exist.
 */
const chunk = (type: string, data: readonly number[] = []): number[] => [
  (data.length >>> 24) & 0xff,
  (data.length >>> 16) & 0xff,
  (data.length >>> 8) & 0xff,
  data.length & 0xff,
  ...[...type].map((character) => character.charCodeAt(0)),
  ...data,
  0,
  0,
  0,
  0,
]

const be32 = (value: number): number[] => [
  (value >>> 24) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
]

/**
 * Signature and a *complete* IHDR chunk, then whatever chunks a case needs.
 *
 * `png` above stops after the height, which is all the dimension reader looks
 * at. Anything that walks the chunk chain needs the other five bytes of IHDR
 * data and its CRC as well, or the walk steps over the chunk that follows —
 * which is what a real file's IHDR length is telling it to do.
 */
const pngWithChunks = (width: number, height: number, chunks: readonly number[][]): Uint8Array =>
  new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    // width, height, bit depth, colour type, compression, filter, interlace
    ...chunk('IHDR', [...be32(width), ...be32(height), 8, 6, 0, 0, 0]),
    ...chunks.flat(),
  ])

/** `acTL` carries the frame count and the loop count. */
const actl = (frames: number) => chunk('acTL', [...be32(frames), 0, 0, 0, 0])

/** A PNG with pixel data after the header, so "shorter" and "truncated" differ. */
const pngWithBody = (width: number, height: number, bodyBytes: number): Uint8Array => {
  const header = png(width, height)
  const bytes = new Uint8Array(header.length + bodyBytes)
  bytes.set(header, 0)
  bytes.fill(0x61, header.length)
  return bytes
}

const segment = (marker: number, payload: readonly number[]): number[] => [
  0xff,
  marker,
  ((payload.length + 2) >>> 8) & 0xff,
  (payload.length + 2) & 0xff,
  ...payload,
]

/** A JFIF APP0, the segment nearly every camera and encoder puts first. */
const app0 = segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02, 0x00, 0, 1, 0, 1, 0, 0])

/** A frame header: precision, height, width, then one component's spec. */
const frame = (marker: number, width: number, height: number): number[] =>
  segment(marker, [
    0x08,
    (height >>> 8) & 0xff,
    height & 0xff,
    (width >>> 8) & 0xff,
    width & 0xff,
    0x01,
    0x01,
    0x11,
    0x00,
  ])

const jpeg = (parts: readonly number[][]): Uint8Array =>
  new Uint8Array([0xff, 0xd8, ...parts.flat()])

const baseline = (width: number, height: number) => jpeg([app0, frame(0xc0, width, height)])

describe('which format the bytes are', () => {
  it('reads the format out of the bytes, never out of what was declared', () => {
    expect(sniffImageFormat(png(1, 1))).toBe('png')
    expect(sniffImageFormat(baseline(4, 4))).toBe('jpeg')
  })

  it('refuses everything else by name, including the formats waiting their turn', () => {
    // GIF and WebP arrive once their logical screen and VP8 headers can be held
    // to the same pixel limit, and animation needs a frame-count limit besides.
    expect(inspectImage(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x10, 0x00]))).toEqual({
      ok: false,
      reason: 'unsupported_format',
      message: expect.stringContaining('PNG or JPEG'),
    })
    const webp = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x20, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    ])
    expect(inspectImage(webp).ok).toBe(false)
    expect((inspectImage(webp) as { reason: string }).reason).toBe('unsupported_format')
  })

  it('refuses SVG, which is markup that can be made to run', () => {
    for (const text of [
      '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
      '<?xml version="1.0"?><svg width="1" height="1"/>',
      '\n\n  <svg width="1" height="1"/>',
      '\ufeff<svg width="1" height="1"/>',
    ]) {
      const verdict = inspectImage(new Uint8Array(Buffer.from(text, 'utf8')))
      expect(verdict).toEqual({
        ok: false,
        reason: 'unsupported_format',
        message: expect.any(String),
      })
    }
  })

  it('refuses an empty body and a PDF rather than treating either as a picture', () => {
    expect((inspectImage(new Uint8Array(0)) as { reason: string }).reason).toBe('unsupported_format')
    const pdf = new Uint8Array(Buffer.from('%PDF-1.7\n', 'utf8'))
    expect((inspectImage(pdf) as { reason: string }).reason).toBe('unsupported_format')
  })

  it('does not take two bytes of coincidence for a JPEG', () => {
    // SOI alone matches too much; a real file has the next marker behind it.
    expect(sniffImageFormat(new Uint8Array([0xff, 0xd8, 0x00, 0x00]))).toBeUndefined()
  })
})

describe('reading a PNG size out of its header', () => {
  it('reads the big-endian width and height from IHDR', () => {
    expect(inspectImage(png(1920, 1080))).toEqual({
      ok: true,
      mediaType: 'image/png',
      width: 1920,
      height: 1080,
    })
  })

  it('reads sizes past the sign bit without turning them negative', () => {
    // 3,000,000,000 has its top bit set; a signed read would make it negative
    // and slip under the pixel limit instead of over it.
    expect(inspectImage(png(3_000_000_000, 1))).toEqual({
      ok: false,
      reason: 'dimensions_over_limit',
      message: expect.stringContaining('3000000000×1'),
    })
  })

  it('measures nothing when the first chunk is not the one that holds the size', () => {
    // IHDR is required to come first, so this file is malformed — but the
    // answer is still "no size to apply a limit to" rather than a size read out
    // of whatever chunk happens to be there.
    const bytes = png(1920, 1080)
    bytes.set([0x49, 0x44, 0x41, 0x54], 12) // "IDAT"
    expect((inspectImage(bytes) as { reason: string }).reason).toBe('unreadable_dimensions')
  })

  it('refuses an APNG, which is a valid PNG that is also an animation', () => {
    // The reported case: one pixel by one pixel, a thousand frames, well under
    // the byte limit. The canvas size the IHDR states bounds none of that.
    const animated = pngWithChunks(1, 1, [actl(1000), chunk('IDAT', [0x78, 0x01])])
    expect(sniffImageFormat(animated)).toBe('png')
    expect(inspectImage(animated)).toEqual({
      ok: false,
      reason: 'unsupported_format',
      message: expect.stringContaining('APNG'),
    })
  })

  it('shows an ordinary PNG that merely has chunks before its pixel data', () => {
    // The animation check walks chunks, so a static PNG with a colour profile
    // and a text chunk in front of IDAT has to come through unharmed.
    const static_ = pngWithChunks(64, 64, [
      chunk('gAMA', [0, 1, 0x86, 0xa0]),
      chunk('tEXt', [...'Comment'].map((c) => c.charCodeAt(0))),
      chunk('IDAT', [0x78, 0x01, 0x02]),
    ])
    expect(inspectImage(static_)).toMatchObject({ ok: true, width: 64, height: 64 })
  })

  it('is not fooled by an acTL after the pixel data, which no decoder animates', () => {
    // APNG requires acTL before the first IDAT. One after it is not an
    // animation, and refusing over it would reject a static image.
    const notAnimated = pngWithChunks(8, 8, [chunk('IDAT', [0x78, 0x01]), actl(1000)])
    expect(inspectImage(notAnimated)).toMatchObject({ ok: true, width: 8, height: 8 })
  })

  it('treats a zero side as an absent measurement, not as a small picture', () => {
    // Zero passes any pixel limit while meaning nothing at all.
    expect((inspectImage(png(0, 8)) as { reason: string }).reason).toBe('unreadable_dimensions')
    expect((inspectImage(png(8, 0)) as { reason: string }).reason).toBe('unreadable_dimensions')
  })
})

describe('reading a JPEG size out of the segment chain', () => {
  it('walks past the segments in front of the frame header', () => {
    expect(inspectImage(baseline(800, 600))).toEqual({
      ok: true,
      mediaType: 'image/jpeg',
      width: 800,
      height: 600,
    })
  })

  it('accepts a progressive frame, which is a different marker for the same header', () => {
    expect(inspectImage(jpeg([app0, frame(0xc2, 640, 480)]))).toMatchObject({
      ok: true,
      width: 640,
      height: 480,
    })
  })

  it('skips a Huffman table rather than reading a size out of it', () => {
    // 0xC4 sits inside the run of frame markers and is not one. Reading its
    // payload as a frame header would report a size out of table data.
    const huffman = segment(0xc4, [0x00, 0x01, 0x02, 0x03, 0x04, 0x05])
    expect(inspectImage(jpeg([app0, huffman, frame(0xc0, 320, 240)]))).toMatchObject({
      ok: true,
      width: 320,
      height: 240,
    })
  })

  it('steps over the fill bytes an encoder may pad a marker with', () => {
    expect(inspectImage(jpeg([app0, [0xff, 0xff], frame(0xc0, 32, 16)]))).toMatchObject({
      ok: true,
      width: 32,
      height: 16,
    })
  })

  it('gives up where the scan begins instead of hunting through pixel data', () => {
    // Past SOS the bytes are entropy-coded and a 0xFFC0 in them is not a frame.
    const scan = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]
    const bytes = jpeg([app0, scan, frame(0xc0, 64, 64), [0xff, 0xd9]])
    expect(inspectImage(bytes)).toEqual({
      ok: false,
      reason: 'unreadable_dimensions',
      message: expect.stringContaining('jpeg'),
    })
  })

  it('treats a deferred height as no measurement rather than as zero', () => {
    // A height of 0 is legal and means "stated later, in a DNL segment".
    expect((inspectImage(jpeg([app0, frame(0xc0, 100, 0)])) as { reason: string }).reason).toBe(
      'unreadable_dimensions',
    )
  })
})

describe('where the bytes were cut off', () => {
  it('falls back when they end before the size, and only then', () => {
    // One byte short of the height. The height is 256 so that its high byte is
    // the one that survives: a reader that took the missing byte for a zero
    // would report 8×256 here and be believed.
    expect((inspectImage(png(8, 256).slice(0, 23)) as { reason: string }).reason).toBe(
      'unreadable_dimensions',
    )
    // The header complete and nothing after it. This is a truncated file and it
    // is returned as an image anyway: magic bytes tell formats apart, and
    // deciding whether a file is damaged would take a decoder.
    expect(inspectImage(png(8, 8))).toMatchObject({ ok: true, width: 8, height: 8 })
    // And the same file with its pixel data cut in half.
    expect(inspectImage(pngWithBody(8, 8, 40).slice(0, 40))).toMatchObject({
      ok: true,
      width: 8,
      height: 8,
    })
  })

  it('draws the same line for a JPEG, on either side of its frame header', () => {
    // 256 wide for the same reason as the PNG above: the byte that goes missing
    // is the low one, so a reader that read past the end would come back with a
    // plausible 256 rather than with an obvious zero.
    const whole = baseline(256, 90)
    const beforeFrame = whole.slice(0, 2 + app0.length)
    expect((inspectImage(beforeFrame) as { reason: string }).reason).toBe('unreadable_dimensions')

    // Inside the frame header, one byte short of the width.
    expect((inspectImage(whole.slice(0, whole.length - 5)) as { reason: string }).reason).toBe(
      'unreadable_dimensions',
    )

    // The frame header complete, with the scan that should follow it missing.
    expect(inspectImage(whole)).toMatchObject({ ok: true, width: 256, height: 90 })
  })

  it('ends the walk at a segment whose length is nonsense', () => {
    const bytes = jpeg([[0xff, 0xe1, 0x00, 0x00], frame(0xc0, 10, 10)])
    expect((inspectImage(bytes) as { reason: string }).reason).toBe('unreadable_dimensions')
  })
})

describe('how large a picture may be', () => {
  it('allows the limit exactly and refuses one pixel past it', () => {
    const height = 4096
    const width = MAX_VIEWABLE_PIXELS / height
    // Stated rather than assumed: the two cases below are only the boundary if
    // these really multiply out to it.
    expect(width * height).toBe(MAX_VIEWABLE_PIXELS)
    expect(inspectImage(png(width, height))).toMatchObject({ ok: true })
    expect(inspectImage(png(width + 1, height))).toEqual({
      ok: false,
      reason: 'dimensions_over_limit',
      message: expect.stringContaining(String(MAX_VIEWABLE_PIXELS)),
    })
  })

  it('catches what the byte limit cannot, since compression ratio is unbounded', () => {
    // A few dozen bytes of header declaring 4.3 gigapixels. Nothing about the
    // size of the file says anything about what a reader has to allocate.
    expect(inspectImage(png(65_535, 65_535))).toMatchObject({ reason: 'dimensions_over_limit' })
  })
})

describe('whether bytes of this size may travel in the response', () => {
  const ample = VIEW_RESPONSE_BUDGET_BYTES

  it('counts base64 as what it becomes, not as what it was', () => {
    expect(base64Length(3)).toBe(4)
    expect(base64Length(4)).toBe(8) // padded up to the next group of four
    expect(base64Length(0)).toBe(0)
  })

  it('allows the byte limit exactly and refuses one byte past it', () => {
    expect(carryableBytes(MAX_VIEWABLE_IMAGE_BYTES, ample)).toEqual({ ok: true })
    expect(carryableBytes(MAX_VIEWABLE_IMAGE_BYTES + 1, ample)).toEqual({
      ok: false,
      reason: 'oversized',
      message: expect.stringContaining(String(MAX_VIEWABLE_IMAGE_BYTES)),
    })
  })

  it('refuses a file that would not fit in what the batch has left', () => {
    const size = 1024
    expect(carryableBytes(size, base64Length(size))).toEqual({ ok: true })
    expect(carryableBytes(size, base64Length(size) - 1)).toEqual({
      ok: false,
      reason: 'response_budget',
      message: expect.stringContaining('on its own'),
    })
  })

  it('says which limit was met, since the two are answered differently', () => {
    // Over the file limit and over the budget at once: the file limit is about
    // this file and will say so again next time, where the budget is about this
    // batch and asking again alone would work.
    expect(carryableBytes(MAX_VIEWABLE_IMAGE_BYTES + 1, 0)).toMatchObject({ reason: 'oversized' })
  })

  it('leaves the whole budget under the buffered ceiling once base64 is paid for', () => {
    // 6MB is the ceiling for a buffered Function URL response. The largest
    // single picture, plus the room the budget reserves for everything else,
    // has to stay under it.
    expect(base64Length(MAX_VIEWABLE_IMAGE_BYTES)).toBeLessThanOrEqual(VIEW_RESPONSE_BUDGET_BYTES)
    expect(VIEW_RESPONSE_BUDGET_BYTES).toBeLessThan(6 * 1024 * 1024)
  })
})
