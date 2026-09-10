/**
 * Where a body lives.
 *
 * The threshold is measured in UTF-8 bytes because that is what DynamoDB
 * charges against the item limit — not characters. Japanese runs three bytes
 * per character, which makes the difference a real trap rather than a pedantic
 * one in a product that treats Japanese as first class.
 */
import { INLINE_CONTENT_LIMIT_BYTES } from './constants'

const encoder = new TextEncoder()

export const utf8ByteLength = (value: string): number => encoder.encode(value).length

/** At the limit exactly, the body still stores inline; past it, it goes to S3. */
export const storesInline = (value: string): boolean =>
  utf8ByteLength(value) <= INLINE_CONTENT_LIMIT_BYTES

/**
 * Cuts text to a byte budget without splitting a character.
 *
 * Code points rather than UTF-16 units: an emoji is a surrogate pair, and half
 * of one is not a character — it is a replacement glyph and, spliced into JSON,
 * a byte sequence a client may reject outright.
 *
 * Here rather than beside either of its callers. The session instructions and
 * the block that rides on a write's answer both cut text to fit, and a second
 * copy of this is a second set of corners to get wrong.
 */
export const clampBytes = (text: string, budget: number): string => {
  if (utf8ByteLength(text) <= budget) return text
  const room = budget - utf8ByteLength('\u2026')
  let kept = ''
  let used = 0
  for (const character of text) {
    const size = utf8ByteLength(character)
    if (used + size > room) break
    kept += character
    used += size
  }
  return `${kept}\u2026`
}
