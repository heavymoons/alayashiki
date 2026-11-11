/**
 * Page files (#163): what a file may be called, what it may say it is, how big
 * it may be, where its bytes live, and how its name travels in a download.
 *
 * Pure, so the server that refuses and the screen that says why read the same
 * rules, and so a test can hold each of them without a bucket.
 */
import {
  DEFAULT_CONTENT_TYPE,
  MAX_CONTENT_TYPE_BYTES,
  MAX_FILE_NAME_BYTES,
  MAX_PAGE_FILE_BYTES,
} from './constants'
import { utf8ByteLength } from './content'
import { breaksLine } from './keys'

/**
 * Where a file's bytes are kept: `files/{fileId}`, and nothing else.
 *
 * The id is the whole key — no page, no name — so renaming nothing and moving
 * nothing ever has to touch the bucket, and the objects function's grant can
 * be this one prefix.
 */
export const FILE_PREFIX = 'files/'

export const fileKey = (fileId: string): string => `${FILE_PREFIX}${fileId}`

/**
 * How a page body names one of its files: `[label](alayashiki-file:<fileId>)`.
 *
 * A scheme of its own rather than an https link, because what the body may
 * hold is the id and never a URL: a download URL is a credential that expires
 * in minutes, and a page outlives it by years. The screen turns this into a
 * button that asks for a fresh URL when pressed.
 */
export const FILE_LINK_SCHEME = 'alayashiki-file:'

/** A file id as `newId` makes them: a UUID. Anything else names no file. */
const FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const isFileId = (value: string): boolean => FILE_ID.test(value)

/** The file id a link's target names, or undefined when it is not a file link. */
export const fileIdOfHref = (href: string): string | undefined => {
  if (!href.startsWith(FILE_LINK_SCHEME)) return undefined
  const id = href.slice(FILE_LINK_SCHEME.length)
  return isFileId(id) ? id : undefined
}

/**
 * What is wrong with a file name, or undefined when nothing is.
 *
 * One line (the rule a title has, #113): a name is printed into listings and
 * into a `Content-Disposition` header, where a line break is a header
 * somebody else wrote. Measured after trimming, which is what is stored.
 */
export const fileNameProblem = (name: string): string | undefined => {
  if (breaksLine(name)) return 'a file name is one line, with no control characters in it'
  const trimmed = name.trim()
  if (trimmed === '') return 'a file needs a name'
  const bytes = utf8ByteLength(trimmed)
  if (bytes > MAX_FILE_NAME_BYTES) {
    return `a file name may be at most ${MAX_FILE_NAME_BYTES} bytes of UTF-8; this one is ${bytes}`
  }
  return undefined
}

/**
 * A media type's two names: RFC 6838's restricted-name characters, one `/`,
 * and nothing after — no parameters. A parameter is the one place a type
 * could smuggle a quote or a semicolon into the header it is served with.
 */
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/

/**
 * The content type to store and to sign, or why the one given cannot be.
 *
 * Absent or blank is `application/octet-stream`. Case is folded, as media
 * types are case-insensitive and S3 compares the signed header as sent.
 * It is the uploader's claim, never checked against the bytes, and nothing
 * decides anything on it: a download is always an attachment.
 */
export const contentTypeOf = (
  raw: string | null | undefined,
): { contentType: string } | { problem: string } => {
  if (raw === null || raw === undefined || raw.trim() === '') return { contentType: DEFAULT_CONTENT_TYPE }
  const contentType = raw.trim().toLowerCase()
  if (utf8ByteLength(contentType) > MAX_CONTENT_TYPE_BYTES || !MEDIA_TYPE.test(contentType)) {
    return {
      problem:
        'contentType is a media type, type/subtype with no parameters — image/png, application/pdf —' +
        ` or left out for ${DEFAULT_CONTENT_TYPE}`,
    }
  }
  return { contentType }
}

/** What is wrong with a declared size, or undefined when nothing is. */
export const fileSizeProblem = (sizeBytes: number): string | undefined => {
  if (!Number.isInteger(sizeBytes) || sizeBytes < 1) return 'sizeBytes is the file\'s exact size in bytes, at least 1'
  if (sizeBytes > MAX_PAGE_FILE_BYTES) {
    return `a file may be at most ${MAX_PAGE_FILE_BYTES} bytes (25 MiB); this one is ${sizeBytes}`
  }
  return undefined
}

/**
 * The name as plain ASCII, for the `filename=` a client that does not read
 * `filename*` falls back to. Anything outside printable ASCII, and the
 * characters that would end or escape the quoted string (`"` and `\`), become
 * `_`. A name with nothing ASCII in it at all is `download`.
 */
export const asciiFileName = (name: string): string => {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  return /[A-Za-z0-9]/.test(ascii) ? ascii : 'download'
}

/** RFC 8187 (was 5987) `value-chars`: `encodeURIComponent`, plus the four it leaves bare that `attr-char` does not allow. */
const rfc5987 = (value: string): string =>
  encodeURIComponent(value).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)

/**
 * The `Content-Disposition` a download is served with: always an attachment,
 * so nothing an uploader put in a file is ever rendered by a browser, with the
 * stored name both as an ASCII fallback and, exactly, as UTF-8.
 */
export const contentDisposition = (name: string): string =>
  `attachment; filename="${asciiFileName(name)}"; filename*=UTF-8''${rfc5987(name)}`
