/**
 * How big a body is.
 *
 * Measured in UTF-8 bytes because that is what DynamoDB charges against the
 * item limit — not characters. Japanese runs three bytes per character, which
 * makes the difference a real trap rather than a pedantic one in a product that
 * treats Japanese as first class.
 */
const encoder = new TextEncoder()

export const utf8ByteLength = (value: string): number => encoder.encode(value).length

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

/**
 * What breaks a line, or hides what follows it: the control characters
 * (Unicode `Cc`, CR, LF and tab among them) and the two separators that end a
 * line without being one of them.
 */
const LINE_BREAKING = /[\p{Cc}\u2028\u2029]+/gu

/**
 * A string a member wrote, made safe to print as one line of text the server
 * wrote around it (#113).
 *
 * Every control character and line separator becomes a space, runs of space
 * become one, and the result is cut to `budget` bytes. Folded onto one line, a
 * title can no longer start a line of its own — so it cannot be a heading, a
 * list item or a rule in somebody else's instructions; whatever it says, it
 * says inside the row the server put it in.
 *
 * The one function for every such string: the instructions' issue rows, and —
 * as a copy in `scripts/alayashiki-hook.mjs`, which is installed on its own and
 * can import nothing — the hook's rows and snippets. The hook's tests hold that
 * copy to the same inputs as this one's.
 */
export const oneLine = (text: string, budget?: number): string => {
  const flat = text.replace(LINE_BREAKING, ' ').replace(/\s+/g, ' ').trim()
  return budget === undefined ? flat : clampBytes(flat, budget)
}

/**
 * Cuts text to a budget of UTF-16 code units — what JavaScript's `length`
 * counts — without splitting a surrogate pair (#216).
 *
 * The unit a client counts in when it cuts what a server says: Claude Code
 * keeps the first 4,096 of these of a server's instructions. Bytes are what a
 * store and a wire are charged in; this is what a reader keeps, and the two
 * part company at the first kanji (one unit, three bytes) and the first emoji
 * (two units, four bytes).
 */
export const clampUnits = (text: string, budget: number): string => {
  if (text.length <= budget) return text
  const room = budget - '\u2026'.length
  let kept = ''
  for (const character of text) {
    if (kept.length + character.length > room) break
    kept += character
  }
  return `${kept}\u2026`
}
