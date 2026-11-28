/**
 * Page files on screen (#163): reading a body's file links, saying a size,
 * and turning the headers an upload was signed with into what `fetch` sends.
 *
 * Pure, so a test can hold it; the parts that call the API are in
 * `file-view.tsx`.
 */
import { FILE_LINK_SCHEME, fileIdOfHref } from '../../amplify/shared/files'

export { fileIdOfHref }

/**
 * A file dropped or pasted into an editor and not yet uploaded (#268):
 * `alayashiki-file:local-<id>`, where the id names a `File` the editor holds
 * and nothing on the server.
 *
 * It is a body's text like any other until the save that uploads the file
 * swaps it for the real id, so it can be typed over, cut and pasted, and
 * deleted. Not a UUID by construction — the prefix sees to that — so
 * `fileIdOfHref` never mistakes one for a file of the workspace, and a body
 * saved with one still in it (a new page whose uploads failed, a tab reloaded
 * with the files gone) names no file: it is drawn as a name that was never
 * attached, not as a link that fails.
 */
export const LOCAL_FILE_PREFIX = 'local-'

const LOCAL_ID = /^local-[0-9a-z-]{1,64}$/i

/** The local id a link's target names, or undefined when it names none. */
export const localIdOfHref = (href: string): string | undefined => {
  if (!href.startsWith(FILE_LINK_SCHEME)) return undefined
  const id = href.slice(FILE_LINK_SCHEME.length)
  return LOCAL_ID.test(id) ? id : undefined
}

/**
 * The target of `[label](target)` starting at `from`, up to the first `)`, or
 * nothing when a space or the end comes first — the rule `[label](https://…)`
 * has always been read by — and only when it is a link this screen draws:
 * http(s), a file of this workspace, or a file an editor holds (#268).
 */
export const linkTargetAt = (
  text: string,
  from: number,
): { href: string } | { fileId: string; href: string } | { localId: string; href: string } | undefined => {
  let to = from
  while (to < text.length) {
    const char = text[to]!
    if (char === ')') break
    if (/\s/.test(char)) return undefined
    to += 1
  }
  if (to >= text.length || to === from) return undefined
  const href = text.slice(from, to)
  if (href.startsWith('https://') || href.startsWith('http://')) return { href }
  const fileId = fileIdOfHref(href)
  if (fileId) return { fileId, href }
  const localId = localIdOfHref(href)
  return localId ? { localId, href } : undefined
}

/**
 * The types a body's `![alt](alayashiki-file:<id>)` is drawn as a picture for
 * (#268); anything else is drawn as the file's link.
 *
 * The four raster formats every browser decodes, and not SVG: an SVG is a
 * document, scripts and links and all, and although an `<img>` runs none of
 * it, the type is the uploader's claim and never checked against the bytes —
 * so the list is of what is harmless to decode even when the claim is false.
 */
export const INLINE_IMAGE_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

export const isInlineImageType = (contentType: string): boolean =>
  INLINE_IMAGE_TYPES.has(contentType.trim().toLowerCase())

/** A size as a person reads it: bytes, then KiB and MiB with one decimal. */
export const formatSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

/**
 * The headers for the browser's `PUT`, from the ones the upload was signed
 * with.
 *
 * `Content-Length` is left out because a page may not set it — `fetch` drops
 * it as a forbidden header and sends the body's own length, which is the size
 * that was declared and signed, since the declaration was read off the same
 * file.
 */
export const browserUploadHeaders = (
  headers: readonly ({ name: string; value: string } | null | undefined)[],
): Record<string, string> =>
  Object.fromEntries(
    headers
      .filter((header): header is { name: string; value: string } => Boolean(header))
      .filter((header) => header.name.toLowerCase() !== 'content-length')
      .map((header) => [header.name, header.value]),
  )

/** A file's name as a link's label: brackets and line breaks would end it early. */
export const fileLabel = (name: string): string => name.replace(/[[\]\n]/g, ' ')

/** The body text that links a file, for a reader to paste into a page. */
export const fileLinkText = (name: string, fileId: string): string =>
  `[${fileLabel(name)}](${FILE_LINK_SCHEME}${fileId})`

/**
 * The files already listed, then those of the next page that are not among
 * them, by `fileId`.
 *
 * A file can come twice: the list is read from an eventually consistent index
 * while uploads go on, and a reader can press for more across a reload. Once
 * is what the screen shows; where it first appeared is where it stays.
 */
export const appendFiles = <T extends { fileId: string }>(
  before: readonly T[],
  next: readonly (T | null | undefined)[],
): T[] => {
  const seen = new Set(before.map((file) => file.fileId))
  const added: T[] = []
  for (const file of next) {
    if (!file || seen.has(file.fileId)) continue
    seen.add(file.fileId)
    added.push(file)
  }
  return added.length === 0 ? [...before] : [...before, ...added]
}

/**
 * What to tell somebody whose upload sent its bytes but could not be
 * confirmed (#208): the `fileUrl` asked after the `PUT` answered with errors.
 * Null when it did not. `template` holds `{reason}`, which becomes the first
 * error's message.
 *
 * The screen reads the page again after an upload, which takes the files
 * section down and back up, so this is carried by the page rather than held in
 * that section — or the reason would be gone before anybody saw it.
 */
export const unconfirmedNotice = (
  template: string,
  errors: readonly { message?: string | null }[] | null | undefined,
): string | null => {
  if (!errors?.length) return null
  const reason = errors[0]?.message || 'fileUrl failed'
  return template.replace('{reason}', () => reason)
}
