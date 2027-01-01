/**
 * The pictures in a drawing (#339), read for the moment it is drawn, without
 * React or the network: what to draw it with, and what to say of those that
 * could not be read.
 *
 * A drawing is drawn as an image (`svg-view.tsx`), and an image loads nothing
 * from outside itself — not even a URL it was handed a moment ago. So every
 * `<image href="alayashiki-file:<id>">` is read here first: its bytes fetched
 * with the ordinary `fileUrl`, turned into a `data:` URI, and written into the
 * copy that is drawn. The stored body keeps the id, never the bytes or a URL.
 *
 * The reading itself is handed in (`read`), so a test can hold what is done
 * with the answers without a network or a `File`.
 */
import { isInlineImageType } from './file-links'

/** One picture, read: the `data:` URI to draw it with, or why it could not be. */
export type ImageRead = { kind: 'data'; uri: string } | { kind: 'missing'; reason: string }

/** A picture that could not be read, and why — said under the drawing. */
export type MissingImage = { fileId: string; reason: string }

/**
 * Bytes as a `data:` URI, base64 in pieces so a large picture does not blow
 * the argument limit of `String.fromCharCode`.
 */
export const toDataUri = (bytes: ArrayBuffer | Uint8Array, contentType: string): string => {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let binary = ''
  const step = 0x8000
  for (let at = 0; at < view.length; at += step) {
    binary += String.fromCharCode(...view.subarray(at, at + step))
  }
  return `data:${contentType};base64,${btoa(binary)}`
}

/**
 * What a picture's bytes are drawn as, or why they are not: only the raster
 * types a body's `![…]` is drawn for (`INLINE_IMAGE_TYPES`). An SVG file in an
 * SVG drawing would be a document inside a document, with rules of its own.
 */
export const drawableType = (contentType: string): string | undefined => {
  const type = contentType.trim().toLowerCase()
  return isInlineImageType(type) ? type : undefined
}

/**
 * Every file a drawing names, read at once: the `data:` URIs to draw with, by
 * file, and the ones that could not be read, in the order the drawing names
 * them. A read that throws is a picture that could not be read, not a drawing
 * that cannot be drawn.
 */
export const readImages = async (
  fileIds: readonly string[],
  read: (fileId: string) => Promise<ImageRead>,
): Promise<{ images: Map<string, string>; missing: MissingImage[] }> => {
  const answers = await Promise.all(
    fileIds.map(async (fileId): Promise<[string, ImageRead]> => {
      try {
        return [fileId, await read(fileId)]
      } catch (cause) {
        console.error('reading a picture for a drawing threw', { fileId, cause })
        return [fileId, { kind: 'missing', reason: cause instanceof Error ? cause.message : 'read failed' }]
      }
    }),
  )
  const images = new Map<string, string>()
  const missing: MissingImage[] = []
  for (const [fileId, answer] of answers) {
    if (answer.kind === 'data') images.set(fileId, answer.uri)
    else missing.push({ fileId, reason: answer.reason })
  }
  return { images, missing }
}

/**
 * Pictures already read, by file id, so a preview redrawn at every keystroke
 * does not fetch them again. A file's bytes never change under its id — an
 * upload is refused over bytes already there — so a read stays good for as
 * long as the tab is open; only the last few are kept. A failure is not kept:
 * the next draw asks again.
 */
export class ImageCache {
  private readonly held = new Map<string, Promise<ImageRead>>()
  constructor(private readonly limit = 48) {}

  read(fileId: string, load: () => Promise<ImageRead>): Promise<ImageRead> {
    const found = this.held.get(fileId)
    if (found) return found
    const pending = load().then((answer) => {
      if (answer.kind !== 'data') this.held.delete(fileId)
      return answer
    })
    this.held.set(fileId, pending)
    while (this.held.size > this.limit) this.held.delete(this.held.keys().next().value!)
    pending.catch(() => this.held.delete(fileId))
    return pending
  }
}
