/**
 * The keywords a page declares, read out of its body.
 *
 * Two forms, and they point at different things. `[[target]]` and
 * `[[target|label]]` name knowledge — a document's title, whether or not one
 * has been written — and `#12` names work, an issue by its number. Writing one
 * is what puts the page in that keyword's posting list: linking and indexing
 * are the same act, and nothing else is indexed (there is no full text).
 *
 * **Code is not read.** A fenced block or an inline span is where a page shows
 * the syntax rather than uses it, and a convention page explaining how to write
 * `[[...]]` would otherwise fill the index with its own examples.
 */
import { MAX_KEYWORDS_PER_PAGE, MAX_NAME_BYTES } from './constants'
import { utf8ByteLength } from './content'
import { issueKeyword, normalizeName } from './keys'

/**
 * A fence opens a block when it starts a line, after at most three spaces, and
 * the block ends at a fence of the same character at least as long — the
 * CommonMark rule. An unclosed fence runs to the end of the body, as it renders.
 */
const FENCE = /^ {0,3}(`{3,}|~{3,})/

/** Replaces every character but a newline, so what follows stays where it was. */
const blank = (text: string): string => text.replace(/[^\n]/g, ' ')

const withoutFencedBlocks = (content: string): string => {
  const lines = content.split('\n')
  let open: { char: string; length: number } | undefined
  return lines
    .map((line) => {
      const fence = FENCE.exec(line)
      if (open) {
        if (fence && fence[1]![0] === open.char && fence[1]!.length >= open.length) {
          // A closing fence carries nothing after it but spaces.
          if (line.slice(fence[0].length).trim() === '') open = undefined
        }
        return blank(line)
      }
      if (fence) {
        open = { char: fence[1]![0]!, length: fence[1]!.length }
        return blank(line)
      }
      return line
    })
    .join('\n')
}

/**
 * Inline code: a run of backticks, closed by the next run of exactly the same
 * length. A run that is never closed is literal backticks, as it renders.
 */
const withoutCodeSpans = (content: string): string => {
  let out = ''
  let at = 0
  const runs = /`+/g
  let match: RegExpExecArray | null
  while ((match = runs.exec(content)) !== null) {
    const opener = match[0]
    const from = match.index
    let closer: RegExpExecArray | null
    let closedAt = -1
    const rest = /`+/g
    rest.lastIndex = from + opener.length
    while ((closer = rest.exec(content)) !== null) {
      if (closer[0].length === opener.length) {
        closedAt = closer.index + closer[0].length
        break
      }
    }
    if (closedAt < 0) continue
    out += content.slice(at, from) + blank(content.slice(from, closedAt))
    at = closedAt
    runs.lastIndex = closedAt
  }
  return out + content.slice(at)
}

/** `[[target]]` or `[[target|label]]`, on one line, with no brackets inside. */
const WIKI_LINK = /\[\[([^[\]\n]+?)\]\]/g
const ONE_LINK = new RegExp(`^${WIKI_LINK.source}$`)

/**
 * Whether `text` is one link and nothing else — what `extractKeywords` reads
 * as a link, so that a caller handed `[[x]]` can read it the same way.
 */
export const isOneLink = (text: string): boolean => ONE_LINK.test(text)

/**
 * `#12`, where it is a reference and not something else that contains `#`.
 *
 * Not after a letter, a digit or `/` — which leaves out `page#12`, `x.html#12`
 * and `/#12` in a URL — and not a heading's `# 1`, since the digit has to
 * follow the `#` directly. At most nine digits: a longer run of digits is a
 * colour, a hash or an id rather than an issue anybody filed, and indexing it
 * would only crowd the hundred keywords a page may have.
 */
const ISSUE_REFERENCE = /(?<![A-Za-z0-9/])#([0-9]{1,9})(?![0-9])/g

/**
 * Every keyword the body declares, normalised, once each, in the order first
 * written.
 *
 * The keyword of a link is what comes before `|`, normalised the way a title
 * is — so `[[Foo]]`, `[[ foo ]]` and `[[FOO|the foo]]` are one keyword, and the
 * same one a document titled `Foo` is reached by. One that normalises to
 * nothing is dropped. An issue reference is `#` and the number without leading
 * zeros, and `#0` is nothing, because no issue has it.
 */
export const extractKeywords = (content: string): string[] => {
  const readable = withoutCodeSpans(withoutFencedBlocks(content))
  const found: string[] = []
  const seen = new Set<string>()
  const add = (keyword: string) => {
    if (keyword === '' || seen.has(keyword)) return
    seen.add(keyword)
    found.push(keyword)
  }

  for (const link of readable.matchAll(WIKI_LINK)) {
    add(normalizeName(link[1]!.split('|')[0]!))
  }
  // A link's own text is a keyword, not a place to look for references.
  const outsideLinks = readable.replace(WIKI_LINK, (link) => blank(link))
  for (const reference of outsideLinks.matchAll(ISSUE_REFERENCE)) {
    const issueNumber = Number(reference[1])
    if (issueNumber > 0) add(issueKeyword(issueNumber))
  }
  return found
}

/**
 * Why a body's keywords cannot be written, or `null` if they can.
 *
 * Refused rather than trimmed: dropping the hundred-and-first keyword would
 * leave a link that looks indexed and is not, and a page nobody can find by
 * the words it declares is a worse outcome than a write that says why it was
 * turned down.
 */
export const keywordRefusal = (keywords: readonly string[]): string | null => {
  if (keywords.length > MAX_KEYWORDS_PER_PAGE) {
    return (
      `this page declares ${keywords.length} keywords, and a page may declare at most` +
      ` ${MAX_KEYWORDS_PER_PAGE} ([[...]] and #n together, each counted once).` +
      ' Link fewer things from it, or split it into pages that each link their own.'
    )
  }
  const long = keywords.find((keyword) => utf8ByteLength(keyword) > MAX_NAME_BYTES)
  if (long !== undefined) {
    return (
      `the keyword "${long.slice(0, 40)}…" is ${utf8ByteLength(long)} bytes once normalised,` +
      ` and a keyword may be at most ${MAX_NAME_BYTES}`
    )
  }
  return null
}
