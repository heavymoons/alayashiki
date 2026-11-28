/**
 * A listing's snippet as a reader would say it (#254).
 *
 * The snippet is the first stretch of the body, folded onto one line and cut
 * at a fixed length when the page was written (`snippetOf`). It is Markdown,
 * so a row read `## Status - see [[Design|the design]] and **[notes](https://…)**`
 * where the page itself reads "Status — see the design and notes". This turns
 * the one into the other, for the eye only: what is stored, what MCP returns
 * and what the hook prints are the snippet as it was.
 *
 * Nothing here renders. Markup becomes the text it marks — a link its label,
 * emphasis its words, code its code — and a delimiter left open by the cut
 * is dropped rather than shown, so `[[Long ti…` reads `Long ti…`. The snippet
 * is at most a couple of hundred characters, and every pattern below is
 * anchored or bounded by a character class that excludes its own delimiter,
 * so none of them backtracks over the text.
 */

/** Everything outside code spans. Code reads as written, so it is never touched. */
const prose = (text: string, last: boolean): string => {
  let out = text
    // A backtick outside a code span is one the split below could not pair:
    // a fence, or a span the cut left open. Neither is read.
    .replace(/`+/g, '')
    // Tilde fences and rules: a run of three or more marks. A fence's
    // language word stays — it says what the block is.
    .replace(/(^|\s)~{3,}/g, '$1')
    .replace(/(^|\s)(?:-{3,}|\*{3,}|_{3,})(?=\s|$)/g, '$1')
    // ![alt](address) and [label](address): the words, not the address. An
    // address cut off by the snippet's end is dropped with what it opened,
    // and the cut's `…` is kept to say so.
    .replace(/!?\[([^\]\n]*)\]\([^)\s…]*\)?/g, '$1')
    // [[target|label]] and [[target]]: what the page shows, the label if any.
    .replace(/\[\[([^\]|\n]*)\|([^\]\n]*)\]\]/g, (_, target: string, label: string) =>
      label.trim() === '' ? target : label,
    )
    .replace(/\[\[([^\]\n]*)\]\]/g, '$1')
    // **strong** and __strong__, then any pair the cut left half of.
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*\*|__/g, '')
    // Heading marks wherever a line had one. `#12` keeps its hash: a heading
    // mark is followed by a space, an issue by its number.
    .replace(/(^|\s)#{1,6}\s+/g, '$1')
    // Backslash escapes, as the reader would see them.
    .replace(/\\([\\`*_[\]#>~|-])/g, '$1')
  if (last) {
    // Whatever the cut left open at the very end: a wiki link or a link's
    // label. The label is what was being read.
    out = out
      .replace(/\[\[([^\]\n]*)$/, (_, inner: string) => {
        const bar = inner.indexOf('|')
        return bar === -1 ? inner : inner.slice(bar + 1)
      })
      .replace(/!?\[([^\]\n]*)$/, '$1')
  }
  return out
}

/** The first line's own marks: a list item's bullet and a quotation's `>`. */
const LEADING = /^(?:>\s*)*(?:[-*+]\s+|\d{1,9}[.)]\s+)?(?:\[[ xX]\]\s+)?/

export const readableSnippet = (snippet: string): string => {
  // Code spans first, so that what is inside one is never read as markup.
  // Odd parts are the code; only the last even part can end in the cut.
  const parts = snippet.split(/`([^`]+)`/)
  const text = parts
    .map((part, i) => (i % 2 === 1 ? part : prose(part, i === parts.length - 1)))
    .join('')
  return text.replace(/\s+/g, ' ').trim().replace(LEADING, '').trim()
}
