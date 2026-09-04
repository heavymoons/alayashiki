/**
 * What may be put in front of a model as bytes, and what has to stay a link.
 *
 * An agent handed a presigned URL cannot look at what is behind it. The MCP
 * protocol has an image content block for exactly this, and filling one means
 * carrying the bytes through the response — so the question this file answers
 * is not "is this a picture" but "may these particular bytes be carried".
 *
 * Three things decide it, and none of them trusts the uploader. The declared
 * MIME type is written down as claimed and verified by nothing, so it is not
 * read here at all; the format comes from the bytes themselves. The byte count
 * has to fit the response. And the pixel count has to be one a reader can
 * actually allocate, which the byte count does not bound — compression ratio is
 * unbounded, and a three-megabyte PNG can declare gigapixels in a header.
 *
 * What this deliberately does not do is decide whether an image is broken.
 * Magic bytes tell one format from another and nothing more: a PNG whose
 * signature is right and whose pixel data was cut off halfway through passes
 * here, and should. Promising otherwise would mean running a decoder, which is
 * a different and much larger thing to put in this path.
 */
import {
  MAX_VIEWABLE_IMAGE_BYTES,
  MAX_VIEWABLE_PIXELS,
} from './constants'

/**
 * The formats of the first slice.
 *
 * Both carry width and height in a fixed header a few dozen bytes in, which is
 * what makes the pixel limit checkable without a decoder. GIF and WebP wait
 * until their logical screen and their VP8 / VP8L / VP8X headers can be read to
 * the same limit — and animation needs a frame count limit besides, because
 * width times height says nothing about how much total decoding a reader is
 * being asked for.
 *
 * SVG is not on this list and is not a candidate for it. It is markup rather
 * than a raster, it can be made to fetch and to run, and a size limit means
 * nothing against it.
 */
const MEDIA_TYPE = {
  png: 'image/png',
  jpeg: 'image/jpeg',
} as const

export type ImageFormat = keyof typeof MEDIA_TYPE

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

const startsWith = (bytes: Uint8Array, prefix: readonly number[]): boolean =>
  bytes.length >= prefix.length && prefix.every((byte, at) => bytes[at] === byte)

/**
 * Which format these bytes are, read from the bytes.
 *
 * Anything not recognised is unsupported rather than assumed. That is the whole
 * safety property here: a file is shown to a model because its first bytes say
 * what it is, never because its uploader said so.
 */
export const sniffImageFormat = (bytes: Uint8Array): ImageFormat | undefined => {
  if (startsWith(bytes, PNG_SIGNATURE)) return 'png'
  // SOI followed by the start of the next marker. Two bytes would also match a
  // file that merely happens to begin 0xFFD8.
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'jpeg'
  return undefined
}

type Dimensions = { width: number; height: number }

const u32 = (bytes: Uint8Array, at: number): number =>
  ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0

const u16 = (bytes: Uint8Array, at: number): number => (bytes[at]! << 8) | bytes[at + 1]!

/**
 * PNG says its size in the first chunk, which the format requires to be IHDR.
 *
 * Signature (8) + length (4) + type (4) + width (4) + height (4) = 24 bytes, so
 * anything shorter cannot be measured. So can anything whose first chunk is not
 * IHDR — not because that file is broken, but because this reader does not go
 * looking, and guessing at a limit is worse than declining to apply one.
 */
const pngDimensions = (bytes: Uint8Array): Dimensions | undefined => {
  if (bytes.length < 24) return undefined
  if (!(bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52)) {
    return undefined
  }
  const width = u32(bytes, 16)
  const height = u32(bytes, 20)
  // A zero side is not a small image, it is an absent measurement — nothing a
  // limit can be applied to.
  if (width === 0 || height === 0) return undefined
  return { width, height }
}

const chunkType = (bytes: Uint8Array, at: number): string =>
  String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)

/**
 * Whether this PNG is an animation, which it can be without ceasing to be a PNG.
 *
 * APNG is not a format of its own. It is an ordinary PNG — same signature, same
 * IHDR, a first frame any decoder renders — with `acTL`, `fcTL` and `fdAT`
 * chunks added. So reading the canvas size out of IHDR and stopping there lets
 * an animation in through the door GIF and WebP are waiting outside of, and it
 * lets it in with the same argument that kept them out: a thousand frames of one
 * by one pixel is a thousand decodes that the canvas size says nothing about.
 *
 * `acTL` is required to come before the first `IDAT`, so the walk stops there.
 * One found after it is not an animation control any decoder will act on, and
 * treating it as one would refuse a static image over four bytes of pixel data.
 *
 * Bytes that run out before `IDAT` are answered "not animated", and that is
 * exact rather than optimistic: whatever a decoder would do with these bytes, it
 * has no `acTL` in them either.
 */
const pngIsAnimated = (bytes: Uint8Array): boolean => {
  // Chunks follow the 8-byte signature: length (4), type (4), data, CRC (4).
  let at = 8
  while (at + 8 <= bytes.length) {
    const type = chunkType(bytes, at + 4)
    if (type === 'acTL') return true
    if (type === 'IDAT') return false
    at += 12 + u32(bytes, at)
  }
  return false
}

/**
 * The frame markers that carry a size. `C4`, `C8` and `CC` sit in the same run
 * of marker codes and are a Huffman table, an extension and an arithmetic
 * coding table — reading a size out of one of those would read the wrong bytes.
 */
const FRAME_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
])

/** Markers that stand alone: no length, no payload to skip over. */
const STANDALONE_MARKERS = new Set([0x01, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8])

/**
 * JPEG says its size in a frame header somewhere after the start of the file.
 *
 * How far after is not fixed — thumbnails, colour profiles and comment segments
 * come first in whatever order the encoder chose — so this walks the segment
 * chain rather than reading a fixed offset. It stops at the first frame header,
 * and gives up at the point where entropy-coded data begins, since past there
 * the bytes are no longer markers and stepping through them would find frame
 * codes that are not frames.
 */
const jpegDimensions = (bytes: Uint8Array): Dimensions | undefined => {
  let at = 2
  while (at + 1 < bytes.length) {
    if (bytes[at] !== 0xff) return undefined
    let marker = bytes[at + 1]!
    at += 2
    // Any number of 0xFF bytes may pad the space before a marker code.
    while (marker === 0xff && at < bytes.length) {
      marker = bytes[at]!
      at += 1
    }
    if (STANDALONE_MARKERS.has(marker)) continue
    // End of image, or the start of the scan data. Either way no frame header
    // is coming.
    if (marker === 0xd9 || marker === 0xda) return undefined
    if (at + 1 >= bytes.length) return undefined
    const length = u16(bytes, at)
    /*
     * The length counts its own two bytes, so anything below two leaves the
     * cursor where it is.
     *
     * As the loop stands the next turn would stop anyway — a length under two
     * means its high byte is zero, so the byte the cursor sits on is not 0xFF
     * and the marker check above ends the walk. No test can tell this line from
     * its absence, and it is here so that "this loop terminates" is a local fact
     * rather than that argument.
     */
    if (length < 2) return undefined
    if (FRAME_MARKERS.has(marker)) {
      // length (2) + precision (1) + height (2) + width (2): the last byte read
      // is at + 6.
      if (at + 6 >= bytes.length) return undefined
      const height = u16(bytes, at + 3)
      const width = u16(bytes, at + 5)
      // A height of zero is legal in JPEG and means "stated later, in a DNL
      // segment" — a size this reader does not have, rather than a small one.
      if (width === 0 || height === 0) return undefined
      return { width, height }
    }
    at += length
  }
  return undefined
}

export type ImageVerdict =
  | { ok: true; mediaType: string; width: number; height: number }
  | { ok: false; reason: string; message: string }

/**
 * Whether these bytes are something to show, and how large the picture is.
 *
 * Every refusal names itself, because the caller returns the download link
 * alongside the reason: an agent told "unsupported_format" knows to stop asking
 * and fetch it another way, where a silent empty answer teaches it nothing.
 */
export const inspectImage = (bytes: Uint8Array): ImageVerdict => {
  const format = sniffImageFormat(bytes)
  if (!format) {
    return {
      ok: false,
      reason: 'unsupported_format',
      message:
        'the first bytes are not PNG or JPEG, the only formats shown inline; ' +
        'what the upload declared as its type is not consulted',
    }
  }

  if (format === 'png' && pngIsAnimated(bytes)) {
    return {
      ok: false,
      reason: 'unsupported_format',
      message:
        'this is an APNG, and animation waits with GIF and WebP for a limit on frames; ' +
        'a canvas size does not bound how much decoding an animation asks for',
    }
  }

  const size = format === 'png' ? pngDimensions(bytes) : jpegDimensions(bytes)
  if (!size) {
    return {
      ok: false,
      reason: 'unreadable_dimensions',
      message:
        `these bytes are ${format} but end before stating a size; nothing here says they are ` +
        'damaged, only that no limit can be applied to them',
    }
  }

  if (size.width * size.height > MAX_VIEWABLE_PIXELS) {
    return {
      ok: false,
      reason: 'dimensions_over_limit',
      message:
        `${size.width}×${size.height} is beyond the ${MAX_VIEWABLE_PIXELS} pixels shown inline`,
    }
  }

  return { ok: true, mediaType: MEDIA_TYPE[format], width: size.width, height: size.height }
}

/** How long these bytes become once base64 has padded them out to a multiple of four. */
export const base64Length = (byteCount: number): number => 4 * Math.ceil(byteCount / 3)

export type CarryVerdict = { ok: true } | { ok: false; reason: string; message: string }

/**
 * Whether bytes of this size may travel inside the response at all.
 *
 * Two limits, and they fail for different reasons. The first is about one file:
 * a single response has to fit the Function URL's buffered ceiling, and base64
 * costs a third on top of the raw bytes before the JSON around it is counted.
 * The second is about the request: a JSON-RPC batch collects every response into
 * one body, so twenty pictures each under the first limit are twenty times over
 * the ceiling together.
 *
 * Being refused here is not a failure. The caller answers with the file's
 * metadata and a download link, which is what it would have answered with
 * anyway had the bytes been a spreadsheet.
 */
export const carryableBytes = (size: number, budgetRemaining: number): CarryVerdict => {
  if (size > MAX_VIEWABLE_IMAGE_BYTES) {
    return {
      ok: false,
      reason: 'oversized',
      message: `${size} bytes is beyond the ${MAX_VIEWABLE_IMAGE_BYTES} shown inline`,
    }
  }
  if (base64Length(size) > budgetRemaining) {
    return {
      ok: false,
      reason: 'response_budget',
      message:
        'earlier answers in this batch have used the room these bytes needed; ' +
        'ask for this one on its own and it will come back as an image',
    }
  }
  return { ok: true }
}
