/**
 * A body's format (#339), and what each format means for the index and the
 * listings.
 *
 * Here rather than in `wikitext.ts` or `svg.ts`: the writers, the import, the
 * export's checks and the purge all ask "what keywords does this revision
 * declare", and a second place that answered it without the format would be a
 * drawing indexed by the `[[…]]` in its captions.
 */
import { PAGE_FORMATS } from './constants'
import type { PageFormat, PageType } from './constants'
import { svgKeywordText, svgSummaryText } from './svg'
import { extractKeywords } from './wikitext'

export { PAGE_FORMATS }
export type { PageFormat }

/**
 * A stored or sent format, read. Anything but `svg` is Markdown: a revision
 * written before there was a choice records none, and one that records a
 * value this code does not know is drawn as text rather than refused.
 */
export const formatOf = (value: unknown): PageFormat => (value === 'svg' ? 'svg' : 'markdown')

/** A format a caller named, or why it is not one. Left out is undefined: the caller's default. */
export const formatArgument = (
  value: string | null | undefined,
): { format?: PageFormat } | { problem: string } => {
  if (value === null || value === undefined) return {}
  if (!(PAGE_FORMATS as readonly string[]).includes(value)) {
    return { problem: `format is one of ${PAGE_FORMATS.join(', ')}; "${value}" is not` }
  }
  return { format: value as PageFormat }
}

/**
 * Why a page of this type may not have this format, or undefined when it may.
 * An issue is a piece of work, discussed in Markdown like its comments.
 */
export const formatProblem = (type: PageType, format: PageFormat): string | undefined =>
  type === 'issue' && format === 'svg'
    ? 'an issue is written in Markdown; only a document may be an SVG drawing'
    : undefined

/**
 * The keywords a body declares, read as its format says.
 *
 * Markdown is read whole (`extractKeywords`). An SVG drawing declares its
 * keywords only in its `<title>` and `<desc>` (`svgKeywordText`), which are
 * then read the same way — so `[[x]]` and `#12` mean there what they mean in
 * Markdown, and a page that links a drawing by its title finds it as it finds
 * any document.
 */
export const keywordsOf = (content: string, format: PageFormat): string[] =>
  extractKeywords(format === 'svg' ? svgKeywordText(content) : content)

/**
 * The text a listing's snippet is cut from: the body itself, or for a drawing
 * what it says about itself (`svgSummaryText`) — never its markup.
 */
export const snippetSourceOf = (content: string, format: PageFormat): string =>
  format === 'svg' ? svgSummaryText(content) : content
