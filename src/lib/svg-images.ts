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

/** How long a `data:` URI of this many bytes is, known before they are fetched. */
export const dataUriLength = (bytes: number, contentType: string): number =>
  `data:${contentType};base64,`.length + 4 * Math.ceil(bytes / 3)

/** How many different pictures one drawing is drawn with. */
export const MAX_DRAWN_IMAGES = 48

/**
 * How long the `data:` URIs written into one drawing may be together. A
 * picture is written out once for every `<image>` that names it, so a short
 * source naming one file hundreds of times would otherwise fill the tab's
 * memory. Room for one file of the largest size a page takes.
 */
export const MAX_DRAWN_IMAGE_CHARS = 64 * 1024 * 1024

/** One picture, found and not yet fetched: how long its `data:` URI will be, and how to read it. */
export type ImageFound = { kind: 'found'; length: number; load: () => Promise<ImageRead> }
export type ImageOpen = ImageFound | { kind: 'missing'; reason: string }

export type DrawingImages =
  | { kind: 'read'; images: Map<string, string>; missing: MissingImage[] }
  /** More different pictures, or more of them written out, than a drawing is drawn with. */
  | { kind: 'tooMany' }
  | { kind: 'tooLarge' }

/**
 * Every file a drawing names, read at once: the `data:` URIs to draw with, by
 * file, and the ones that could not be read, in the order the drawing names
 * them. A read that throws is a picture that could not be read, not a drawing
 * that cannot be drawn.
 *
 * `counts` is how many `<image>` elements name each file. What they come to
 * written out is added up from the sizes before any bytes are fetched, and
 * again from what arrived, so a drawing over the limit is never put together.
 */
export const readImages = async (
  counts: ReadonlyMap<string, number>,
  open: (fileId: string) => Promise<ImageOpen>,
): Promise<DrawingImages> => {
  if (counts.size > MAX_DRAWN_IMAGES) return { kind: 'tooMany' }
  const fileIds = [...counts.keys()]
  const attempt = async <T>(fileId: string, work: () => Promise<T>): Promise<T | { kind: 'missing'; reason: string }> => {
    try {
      return await work()
    } catch (cause) {
      console.error('reading a picture for a drawing threw', { fileId, cause })
      return { kind: 'missing', reason: cause instanceof Error ? cause.message : 'read failed' }
    }
  }
  const fits = (lengths: readonly number[]): boolean =>
    fileIds.reduce((sum, fileId, i) => sum + lengths[i]! * counts.get(fileId)!, 0) <= MAX_DRAWN_IMAGE_CHARS

  const opened = await Promise.all(fileIds.map((fileId) => attempt(fileId, () => open(fileId))))
  if (!fits(opened.map((one) => (one.kind === 'found' ? one.length : 0)))) return { kind: 'tooLarge' }
  const answers = await Promise.all(
    opened.map((one, i) => (one.kind === 'found' ? attempt(fileIds[i]!, one.load) : one)),
  )
  if (!fits(answers.map((one) => (one.kind === 'data' ? one.uri.length : 0)))) return { kind: 'tooLarge' }

  const images = new Map<string, string>()
  const missing: MissingImage[] = []
  answers.forEach((answer, i) => {
    if (answer.kind === 'data') images.set(fileIds[i]!, answer.uri)
    else missing.push({ fileId: fileIds[i]!, reason: answer.reason })
  })
  return { kind: 'read', images, missing }
}

/**
 * Pictures already found or read, by file id, so a preview redrawn at every
 * keystroke does not fetch them again. A file's bytes never change under its
 * id — an upload is refused over bytes already there — so a read stays good
 * for as long as the tab is open; only the last few are kept. A failure is not
 * kept: the next draw asks again.
 */
export class ImageCache {
  private readonly held = new Map<string, Promise<ImageOpen>>()
  constructor(private readonly limit = MAX_DRAWN_IMAGES) {}

  open(fileId: string, find: () => Promise<ImageOpen>): Promise<ImageOpen> {
    const found = this.held.get(fileId)
    if (found) return found
    const forget = () => {
      if (this.held.get(fileId) === pending) this.held.delete(fileId)
    }
    const pending: Promise<ImageOpen> = find().then((answer) => {
      if (answer.kind !== 'found') {
        forget()
        return answer
      }
      let loading: Promise<ImageRead> | undefined
      const load = () =>
        (loading ??= answer.load().then(
          (read) => {
            if (read.kind !== 'data') forget()
            return read
          },
          (cause) => {
            forget()
            throw cause
          },
        ))
      return { ...answer, load }
    })
    this.held.set(fileId, pending)
    while (this.held.size > this.limit) this.held.delete(this.held.keys().next().value!)
    pending.catch(forget)
    return pending
  }
}
