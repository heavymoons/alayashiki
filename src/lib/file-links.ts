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
