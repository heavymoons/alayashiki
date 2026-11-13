import { randomUUID } from 'node:crypto'

import { oneLine } from './content'

/**
 * Identifiers are opaque and never carry meaning. Nothing in the system parses
 * one, so a UUID is enough — ordering lives in the sort keys, which pair a
 * timestamp with the id rather than relying on the id to sort.
 */
export const newId = (): string => randomUUID()

/**
 * The first line of a body, capped, stored on the Object.
 *
 * Listings and search show this and never read `content`, which is what keeps a
 * listing from touching S3 for objects whose bodies spilled over.
 *
 * A snippet is printed into listings and the hook's output, so it is folded onto
 * one line the way a title is (#113): control characters and line separators
 * (NUL, ESC, U+0085, U+2028 and the like) become spaces, not only whitespace, and
 * runs of space become one. It is derived when a page is written, so a snippet
 * already stored is unchanged until its page is next written or imported.
 */
export const snippetOf = (content: string, limit = 200): string => {
  const firstLine = oneLine(content)
  return firstLine.length <= limit ? firstLine : `${firstLine.slice(0, limit - 1)}…`
}
