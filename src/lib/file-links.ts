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
 * The target of `[label](target)` starting at `from`, up to the first `)`, or
 * nothing when a space or the end comes first — the rule `[label](https://…)`
 * has always been read by — and only when it is a link this screen draws:
 * http(s), or a file of this workspace.
 */
export const linkTargetAt = (
  text: string,
  from: number,
): { href: string } | { fileId: string; href: string } | undefined => {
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
  return fileId ? { fileId, href } : undefined
}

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

/** The body text that links a file, for a reader to paste into a page. */
export const fileLinkText = (name: string, fileId: string): string =>
  `[${name.replace(/[[\]\n]/g, ' ')}](${FILE_LINK_SCHEME}${fileId})`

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
