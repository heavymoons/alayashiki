import { randomUUID } from 'node:crypto'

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
 */
export const snippetOf = (content: string, limit = 200): string => {
  const firstLine = content.replace(/\s+/g, ' ').trim()
  return firstLine.length <= limit ? firstLine : `${firstLine.slice(0, limit - 1)}…`
}
