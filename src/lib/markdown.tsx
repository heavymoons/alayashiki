'use client'

/**
 * A deliberately small Markdown renderer.
 *
 * It emits React elements, so nothing is ever parsed as HTML — no
 * `dangerouslySetInnerHTML`, no sanitiser to keep correct. There is no access
 * control inside a workspace, so embedded HTML in a note would be stored XSS
 * against every member, running on this app's own origin. A note is text.
 */

import type { ReactNode } from 'react'

import { issueKeyword, normalizeName } from '../../amplify/shared/keys'
import { isMermaidInfo } from './diagram'
import { MermaidDiagram } from './diagram-view'
import { linkTargetAt } from './file-links'
import { FileImage, FileLink, QueuedFile } from './file-view'
// A link in a preview leaves the edit it previews: it asks first, as the header does.
import { GuardedLink as Link } from './leave-guard'
import { pageHref } from './pages'

/**
 * The delimiter a rule closes with, found once and never looked for twice.
 *
 * `indexOf` from the cursor would be correct and would also be the whole
 * problem: a thousand unclosed `[`, each searching the rest of the text for a
 * `]`, is the same quadratic cost as the regular expression this replaced,
 * arrived at by another route. The position only moves forward — the first `]`
 * at or after a later character cannot be before the first `]` at or after an
 * earlier one — so it is kept and advanced rather than recomputed. Each
 * character of the text is passed over at most once per rule.
 */
const seeker = (text: string, char: string) => {
  let found = text.indexOf(char)
  return (from: number): number => {
    while (found !== -1 && found < from) found = text.indexOf(char, found + 1)
    return found
  }
}

/**
 * `[[target]]` or `[[target|label]]` starting at `from`, or nothing.
 *
 * The grammar is the index's (`amplify/shared/wikitext.ts`), because a link
 * drawn where nothing was indexed — or indexed where nothing is drawn — is a
 * backlink list that disagrees with the page it lists: one line, no `[` or `]`
 * inside, and a target that normalises to something. The target is what comes
 * before the first `|`; what comes after is only what is shown.
 *
 * One rule more than the index has: no backtick inside. The index removes code
 * spans before it looks for links, so `[[a `b]]` c`` is code there and no
 * link; refusing the backtick is how a left-to-right scan arrives at the same
 * answer without looking ahead for where a code span would close.
 *
 * The scan stops at the first bracket, newline or backtick, so it never passes
 * a character that a later `[[` would scan again — except the one between two
 * `[`, which is nothing.
 */
const wikiLinkAt = (
  text: string,
  from: number,
): { target: string; label: string; keyword: string; end: number } | undefined => {
  if (text[from] !== '[' || text[from + 1] !== '[') return undefined
  let to = from + 2
  while (to < text.length) {
    const char = text[to]!
    if (char === '[' || char === ']' || char === '\n' || char === '`') break
    to += 1
  }
  if (to === from + 2 || text[to] !== ']' || text[to + 1] !== ']') return undefined
  const inner = text.slice(from + 2, to)
  const bar = inner.indexOf('|')
  const target = bar === -1 ? inner : inner.slice(0, bar)
  const keyword = normalizeName(target)
  if (keyword === '') return undefined
  const label = bar === -1 ? inner : inner.slice(bar + 1)
  return { target: target.trim(), label: label.trim() === '' ? target.trim() : label, keyword, end: to + 2 }
}

/** What may stand before a `#12` that is not one: `page#12`, `x.html#12`, `/#12`. */
const BEFORE_ISSUE = /[A-Za-z0-9/]/

/**
 * `#12` starting at `from`, or nothing — the index's rule again: not after a
 * letter, a digit or `/`, one to nine digits and not a tenth, and never `#0`.
 * `#012` is issue 12.
 */
const issueAt = (text: string, from: number): { issueNumber: number; end: number } | undefined => {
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
 * The inline rules, applied in one pass from left to right.
 *
 * They were one regular expression, and the link rule in it read as a single
 * scan and was not: `\[[^\]]+\]` against a run of `[` with no `]` after it
 * starts the inner match at every one of them and backtracks the length of the
 * rest of the text each time. Sixty thousand characters — well inside what a
 * note holds inline — took three and a half seconds, on the main thread of
 * whoever opened the note, with the body handed here synchronously. Six times
 * the input cost thirty-eight times the time, and the note only had to be
 * saved once for every reader of it to pay that.
 *
 * Nothing here can do that, because nothing here backtracks: a rule either
 * finds its closing delimiter ahead of the cursor or gives up, and the
 * character becomes text. The code and emphasis rules never amplified — their
 * inner classes exclude the delimiter itself, so they failed at once — but they
 * are written the same way, because a rule that is safe by accident is one the
 * next edit breaks.
 *
 * What it emits was unchanged by that, and a link whose target is not http(s)
 * is still not a link at all. Two things were added since, for pages (#129):
 * `[[...]]` and `#12` are links into this workspace, read by the index's own
 * grammar, and the inside of `**...**` is read by these rules too, so that a
 * link written in bold is drawn where the index has it.
 *
 * Where the drawing and the index still part, it is at code spans that the
 * index sees and these rules do not: a span of two or more backticks holding
 * a single one, and a span that crosses a blank line or a list item's line —
 * the index reads code across the whole body, this one block or line at a
 * time. A `#12` inside an external link's label or address is indexed and
 * drawn as part of that link, and a `[[...]]` holding a backtick is never
 * drawn as a link (see `wikiLinkAt`). `markdown.test.ts` names each of these.
 */
/**
 * Exported for the test beside this, and only for it.
 *
 * What is worth asserting is the node sequence this produces and the time it
 * takes to produce it, and both are properties of this function rather than of
 * the blocks around it. Reaching them through `Markdown` would mean asserting
 * on a tree whose shape is mostly about headings and lists, which is not what
 * was wrong.
 */
export const inline = (
  text: string,
  key: string,
  /** Keywords known to have no document: their `[[…]]` is drawn as a red link. */
  missing?: ReadonlySet<string>,
): ReactNode[] => {
  const nodes: ReactNode[] = []
  const nextTick = seeker(text, '`')
  const nextStar = seeker(text, '*')
  const nextClose = seeker(text, ']')

  let literal = ''
  let index = 0
  let at = 0

  /** The run of ordinary characters standing before the element being pushed. */
  const flush = () => {
    if (literal !== '') {
      nodes.push(literal)
      literal = ''
    }
  }

  while (at < text.length) {
    const char = text[at]

    // `code`, and the closing tick has to be past at least one character: an
    // empty pair is two characters of text, as it was.
    if (char === '`') {
      const close = nextTick(at + 1)
      if (close > at + 1) {
        flush()
        nodes.push(<code key={`${key}-${index}`}>{text.slice(at + 1, close)}</code>)
        index += 1
        at = close + 1
        continue
      }
    }

    // **strong**, whose content may hold no `*` — which is what decides where
    // it ends. The first star after the opening pair either begins the closing
    // pair or there is no match to be had from here.
    if (char === '*' && text[at + 1] === '*') {
      const star = nextStar(at + 2)
      if (star > at + 2 && text[star + 1] === '*') {
        flush()
        // What is inside is read with the same rules, so `**[[Design]]**` is a
        // link as the index has it. It holds no `*`, so this goes one deep.
        nodes.push(
          <strong key={`${key}-${index}`}>
            {inline(text.slice(at + 2, star), `${key}-${index}`, missing)}
          </strong>,
        )
        index += 1
        at = star + 2
        continue
      }
    }

    // ![alt](alayashiki-file:<id>), a picture of a file of this workspace
    // (#268) — and only that: `![alt](https://…)` is the `!` and the link it
    // always was, so no page can make a reader's browser fetch an address
    // somebody wrote. Before the other rules, which would take the `[` alone.
    if (char === '!' && text[at + 1] === '[') {
      const close = nextClose(at + 2)
      if (close > at + 2 && text[close + 1] === '(') {
        const target = linkTargetAt(text, close + 2)
        if (target !== undefined && ('fileId' in target || 'localId' in target)) {
          const alt = text.slice(at + 2, close)
          flush()
          nodes.push(
            'fileId' in target ? (
              <FileImage key={`${key}-${index}`} fileId={target.fileId} alt={alt} />
            ) : (
              <QueuedFile key={`${key}-${index}`} localId={target.localId} label={alt} image />
            ),
          )
          index += 1
          at = close + 2 + target.href.length + 1
          continue
        }
      }
    }

    // [[target|label]], before [label](href) — which would otherwise take the
    // first `[` as the start of a label.
    if (char === '[') {
      const link = wikiLinkAt(text, at)
      if (link) {
        flush()
        nodes.push(
          <Link
            key={`${key}-${index}`}
            href={pageHref({ by: 'title', title: link.target })}
            className={missing?.has(link.keyword) ? 'wiki missing' : 'wiki'}
            data-keyword={link.keyword}
          >
            {link.label}
          </Link>,
        )
        index += 1
        at = link.end
        continue
      }
    }

    if (char === '#') {
      const issue = issueAt(text, at)
      if (issue) {
        flush()
        nodes.push(
          <Link
            key={`${key}-${index}`}
            href={pageHref({ by: 'issue', issueNumber: issue.issueNumber })}
            className="issue"
            data-keyword={issueKeyword(issue.issueNumber)}
          >
            {text.slice(at, issue.end)}
          </Link>,
        )
        index += 1
        at = issue.end
        continue
      }
    }

    // [label](href). Every condition is about characters already in front of
    // the cursor, so a failure costs the tests and not another pass.
    if (char === '[') {
      const close = nextClose(at + 1)
      if (close > at + 1 && text[close + 1] === '(') {
        // The end of the target is the first `)` or the first space, and only
        // the first of those two makes a link (`linkTargetAt`). The scheme is
        // checked against the ones that are allowed rather than against a list
        // of the ones that are not.
        const target = linkTargetAt(text, close + 2)
        if (target !== undefined) {
          flush()
          nodes.push(
            'fileId' in target ? (
              // A file of this workspace (#163): a button that asks for a
              // download URL when pressed. The body holds the id and never a
              // URL, and none is put in the page before the press.
              <FileLink key={`${key}-${index}`} fileId={target.fileId} label={text.slice(at + 1, close)} />
            ) : 'localId' in target ? (
              // A file an editor holds and uploads on save (#268): its name,
              // never a link, since no file of that id exists to link to.
              <QueuedFile key={`${key}-${index}`} localId={target.localId} label={text.slice(at + 1, close)} image={false} />
            ) : (
              // Only http(s) reaches here, which is what keeps `javascript:`
              // from ever becoming a link.
              <a key={`${key}-${index}`} href={target.href} rel="noreferrer noopener" target="_blank">
                {text.slice(at + 1, close)}
              </a>
            ),
          )
          index += 1
          at = close + 2 + target.href.length + 1
          continue
        }
      }
    }

    literal += char
    at += 1
  }

  flush()
  return nodes
}

/**
 * A fence opens a block when it starts a line, after at most three spaces, and
 * the block ends at a fence of the same character at least as long with
 * nothing after it — the rule the index reads code by (`wikitext.ts`), so that
 * what is drawn as code here is what was left out of the index there. An
 * unclosed fence runs to the end of the body, in both.
 */
const FENCE = /^ {0,3}(`{3,}|~{3,})/

type Block = { kind: 'code'; code: string } | { kind: 'diagram'; source: string } | { kind: 'text'; text: string }

/**
 * The body as blocks: fenced code, and between fences, text cut at blank lines.
 *
 * Fences are found before blank lines are, because a code block may hold a
 * blank line — cut there first, its second half was a paragraph, and the
 * `[[...]]` written in it as an example became a link the index never had.
 */
const blocksOf = (text: string): Block[] => {
  const blocks: Block[] = []
  let prose: string[] = []
  let code: string[] = []
  let open: { char: string; length: number; diagram: boolean } | undefined

  // A fence whose info string names Mermaid is a diagram (#253), and every
  // other fence is the code block it always was. Only the drawing differs: the
  // index reads both as code, so a `[[...]]` in a diagram links nothing.
  const endCode = () => {
    const body = code.join('\n')
    blocks.push(open?.diagram ? { kind: 'diagram', source: body } : { kind: 'code', code: body })
  }

  const endProse = () => {
    if (prose.length === 0) return
    for (const part of prose.join('\n').split(/\n{2,}/)) blocks.push({ kind: 'text', text: part })
    prose = []
  }

  for (const line of text.split('\n')) {
    const fence = FENCE.exec(line)
    if (open) {
      if (
        fence &&
        fence[1]![0] === open.char &&
        fence[1]!.length >= open.length &&
        line.slice(fence[0].length).trim() === ''
      ) {
        endCode()
        open = undefined
        code = []
      } else {
        code.push(line)
      }
      continue
    }
    if (fence) {
      endProse()
      open = {
        char: fence[1]![0]!,
        length: fence[1]!.length,
        diagram: isMermaidInfo(line.slice(fence[0].length)),
      }
      continue
    }
    prose.push(line)
  }
  if (open) endCode()
  endProse()
  return blocks
}

const HEADING = /^(#{1,4})\s+(.*)$/
const LIST_ITEM = /^[-*]\s+/

type Segment = { kind: 'heading'; line: string } | { kind: 'list'; lines: string[] } | { kind: 'paragraph'; lines: string[] }

/**
 * Where `inline` would draw code in a block: the offsets of each span's two
 * backticks. Its rule exactly — a backtick is closed by the next one, so long
 * as at least one character stands between them; an empty pair is text, and
 * its second backtick may open a span of its own.
 */
const codeSpansOf = (block: string): [number, number][] => {
  const spans: [number, number][] = []
  let at = block.indexOf('`')
  while (at !== -1) {
    const close = block.indexOf('`', at + 1)
    if (close === -1) break
    if (close > at + 1) {
      spans.push([at, close])
      at = block.indexOf('`', close + 1)
    } else {
      at = close
    }
  }
  return spans
}

/**
 * A text block as the headings, paragraphs and lists it is made of.
 *
 * A block is cut only at blank lines, and what agents write rarely leaves one
 * between a heading and the list under it: `## Status\n- one\n- two` was
 * drawn as three bullets, the first reading `## Status`, and `## Title\ntext`
 * as one paragraph starting with the hashes. So a heading line is a heading
 * wherever in a block it stands, and the lines before a block's first list
 * item are a paragraph of their own. Once a list has started, a line that is
 * not a heading stays in it, one item per line, as every line of a list block
 * always was — so a block that was all heading, all list or all paragraph is
 * drawn exactly as before.
 *
 * A line that starts inside a code span is never where a heading or a list
 * begins (#207 review): `` a `x\n## [[Secret]]\ny` b `` is one paragraph with
 * code in it, as it was before this and as the index reads it, not a heading
 * linking Secret. Such a line stays in whatever came before it — a heading it
 * continues becomes the paragraph the whole was before.
 */
const segmentsOf = (block: string): Segment[] => {
  const segments: Segment[] = []
  // The spans come in order and never overlap, and lines start further on
  // each time, so one cursor walks both: a span is passed once it has closed
  // before a line starts, and never looked at again (#207 review — testing
  // every span at every line was lines times spans).
  const spans = codeSpansOf(block)
  let span = 0
  let start = 0
  for (const line of block.split('\n')) {
    const last = segments[segments.length - 1]
    while (span < spans.length && spans[span]![1] < start) span += 1
    const inCode = span < spans.length && spans[span]![0] < start && start <= spans[span]![1]
    start += line.length + 1
    if (inCode && last) {
      if (last.kind === 'heading') segments[segments.length - 1] = { kind: 'paragraph', lines: [last.line, line] }
      else last.lines.push(line)
    } else if (HEADING.test(line)) segments.push({ kind: 'heading', line })
    else if (LIST_ITEM.test(line) || last?.kind === 'list') {
      if (last?.kind === 'list') last.lines.push(line)
      else segments.push({ kind: 'list', lines: [line] })
    } else if (last?.kind === 'paragraph') last.lines.push(line)
    else segments.push({ kind: 'paragraph', lines: [line] })
  }
  return segments
}

export const Markdown = ({
  text,
  missing,
}: {
  text: string
  /** Keywords known to have no document, drawn as red links. Nothing is asked per link. */
  missing?: ReadonlySet<string>
}) => {
  const blocks = blocksOf(text)
  return (
    <div className="prose">
      {blocks.flatMap((entry, i) => {
        if (entry.kind === 'code') return [<pre key={i}>{entry.code}</pre>]
        if (entry.kind === 'diagram') return [<MermaidDiagram key={i} source={entry.source} />]
        return segmentsOf(entry.text).map((segment, s) => {
          const key = `${i}-${s}`
          if (segment.kind === 'heading') {
            const heading = HEADING.exec(segment.line)!
            const level = heading[1]?.length ?? 1
            const Tag = (['h2', 'h3', 'h4', 'h5'][level - 1] ?? 'h5') as 'h2'
            return <Tag key={key}>{inline(heading[2] ?? '', `h${key}`, missing)}</Tag>
          }
          if (segment.kind === 'list') {
            return (
              <ul key={key}>
                {segment.lines.map((line, j) => (
                  <li key={j}>{inline(line.replace(LIST_ITEM, ''), `l${key}-${j}`, missing)}</li>
                ))}
              </ul>
            )
          }
          return <p key={key}>{inline(segment.lines.join('\n'), `p${key}`, missing)}</p>
        })
      })}
    </div>
  )
}
