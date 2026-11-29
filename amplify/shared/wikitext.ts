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
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import { wikiLinkAt, issueAt, unusedStandIn, maskLinkBars } from './markdown-links'

import { MAX_KEYWORDS_PER_PAGE, MAX_NAME_BYTES } from './constants'
import { utf8ByteLength } from './content'
import { issueKeyword } from './keys'

type MdNode = { type: string; value?: string; children?: MdNode[] }

/** `[[target]]` or `[[target|label]]`, on one line, with no brackets inside. */
const WIKI_LINK = /\[\[([^[\]\n]+?)\]\]/g
const ONE_LINK = new RegExp(`^${WIKI_LINK.source}$`)

/**
 * Whether `text` is one link and nothing else — what `extractKeywords` reads
 * as a link, so that a caller handed `[[x]]` can read it the same way.
 */
export const isOneLink = (text: string): boolean => ONE_LINK.test(text)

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
  if (!content.includes('[[') && !content.includes('#')) return []
  const standIn = unusedStandIn(content)
  const tree = unified().use(remarkParse).use(remarkGfm, { singleTilde: false })
    .parse(maskLinkBars(content, standIn)) as MdNode
  const links: string[] = []
  const issues: string[] = []
  const pending = [tree]
  while (pending.length) {
    const node = pending.pop()!
    if (node.type === 'link' || node.type === 'linkReference') continue
    if (node.type === 'text' || node.type === 'html') {
      const value = (node.value ?? '').replaceAll(standIn, '|')
      for (let at = 0; at < value.length;) {
        const link = value[at] === '[' ? wikiLinkAt(value, at) : undefined
        if (link) {
          links.push(link.keyword)
          at = link.end
          continue
        }
        const issue = value[at] === '#' ? issueAt(value, at) : undefined
        if (issue) {
          issues.push(issueKeyword(issue.issueNumber))
          at = issue.end
          continue
        }
        at += 1
      }
    }
    const children = node.children ?? []
    for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]!)
  }
  const found = [...new Set([...links, ...issues])]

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
