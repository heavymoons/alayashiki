import { normalizeName } from './keys'

/**
 * `[[target]]` or `[[target|label]]` starting at `from`, or nothing.
 *
 * The grammar is the index's (`WIKI_LINK` in `wikitext.ts`), because a link
 * drawn where nothing was indexed — or indexed where nothing is drawn — is a
 * backlink list that disagrees with the page it lists: one line, no `[` or `]`
 * inside, and a target that normalises to something. The target is what comes
 * before the first `|`; what comes after is only what is shown.
 *
 * The scan stops at the first bracket or newline, so it never passes a
 * character that a later `[[` would scan again — except the one between two
 * `[`, which is nothing. That keeps a body of a thousand unclosed `[[` linear.
 */
export const wikiLinkAt = (
  text: string,
  from: number,
): { target: string; label: string; hasLabel: boolean; keyword: string; end: number } | undefined => {
  if (text[from] !== '[' || text[from + 1] !== '[') return undefined
  let to = from + 2
  while (to < text.length) {
    const char = text[to]!
    if (char === '[' || char === ']' || char === '\n') break
    to += 1
  }
  if (to === from + 2 || text[to] !== ']' || text[to + 1] !== ']') return undefined
  const inner = text.slice(from + 2, to)
  const bar = inner.indexOf('|')
  const target = bar === -1 ? inner : inner.slice(0, bar)
  const keyword = normalizeName(target)
  if (keyword === '') return undefined
  const explicitLabel = bar === -1 ? '' : inner.slice(bar + 1)
  const hasLabel = explicitLabel.trim() !== ''
  const label = bar === -1 ? inner : hasLabel ? explicitLabel : target.trim()
  return { target: target.trim(), label, hasLabel, keyword, end: to + 2 }
}

/** What may stand before a `#12` that is not one: `page#12`, `x.html#12`, `/#12`. */
const BEFORE_ISSUE = /[A-Za-z0-9/]/

/**
 * `#12` starting at `from`, or nothing — the index's rule (`ISSUE_REFERENCE`):
 * not after a letter, a digit or `/`, one to nine digits and not a tenth, and
 * never `#0`. `#012` is issue 12.
 */
export const issueAt = (text: string, from: number): { issueNumber: number; end: number } | undefined => {
  if (text[from] !== '#') return undefined
  if (from > 0 && BEFORE_ISSUE.test(text[from - 1]!)) return undefined
  let to = from + 1
  while (to < text.length && text[to]! >= '0' && text[to]! <= '9') to += 1
  const digits = to - from - 1
  if (digits < 1 || digits > 9) return undefined
  const issueNumber = Number(text.slice(from + 1, to))
  return issueNumber > 0 ? { issueNumber, end: to } : undefined
}

/**
 * A private-use character the body does not hold, to stand in for `|`.
 *
 * GFM cuts a table row into cells at every unescaped `|` before it reads
 * anything inside a cell, so `| [[Design|設計]] |` would be two cells, `[[Design`
 * and `設計]]`, and the link the index reads in it would be drawn as neither.
 * So before the body is parsed, each `|` inside a `[[...]]` is swapped for a
 * character that divides nothing, and swapped back in everything drawn. One
 * UTF-16 unit for one, so every offset in the body — a task's above all — is
 * where it was. Picked from what the body does not use, so a body that holds
 * one of these characters itself is drawn with it, not with a `|`.
 */
export const unusedStandIn = (text: string): string => {
  const used = new Set<number>()
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at)
    if (code >= 0xe000 && code <= 0xfffd) used.add(code)
  }
  let code = 0xe000
  while (used.has(code)) code += 1
  return String.fromCharCode(code)
}

/** Protect wiki-link contents from GFM syntax while preserving source offsets. */
export const maskWikiLinks = (text: string): { masked: string; restore: (value: string) => string } => {
  if (!text.includes('[[')) return { masked: text, restore: (value) => value }
  const chars = '|*_~:/@.'
  let used = text
  const substitutions = new Map<string, string>()
  for (const char of chars) {
    const marker = unusedStandIn(used)
    substitutions.set(char, marker)
    used += marker
  }
  let out = ''
  let from = 0
  let at = text.indexOf('[[')
  while (at !== -1) {
    const link = wikiLinkAt(text, at)
    if (link) {
      const segment = text.slice(at, link.end).replace(/[|*_~:\/@.]/g, (char) => substitutions.get(char)!)
      out += text.slice(from, at) + segment
      from = link.end
      at = text.indexOf('[[', link.end)
    } else at = text.indexOf('[[', at + 1)
  }
  const reverse = new Map([...substitutions].map(([char, marker]) => [marker, char]))
  return {
    masked: out + text.slice(from),
    restore: (value) => [...value].map((char) => reverse.get(char) ?? char).join(''),
  }
}
