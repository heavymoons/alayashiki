'use client'

/**
 * A deliberately small Markdown renderer.
 *
 * It emits React elements, so nothing is ever parsed as HTML — no
 * `dangerouslySetInnerHTML`, no sanitiser to keep correct. There is no access
 * control inside a workspace, so embedded HTML in a note would be stored XSS
 * against every member, running on this app's own origin. A note is text.
 */

import { isValidElement } from 'react'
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

/** A text block's `at` is where it starts in the body, so that a task in it can be found there again. */
type Block = { kind: 'code'; code: string } | { kind: 'diagram'; source: string } | { kind: 'text'; text: string; at: number }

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
  /** Where the first of `prose` starts in the body. */
  let proseAt = 0
  let code: string[] = []
  let open: { char: string; length: number; diagram: boolean } | undefined

  // A fence whose info string names Mermaid is a diagram (#253), and every
  // other fence is the code block it always was. Only the drawing differs: the
  // index reads both as code, so a `[[...]]` in a diagram links nothing.
  const endCode = () => {
    const body = code.join('\n')
    blocks.push(open?.diagram ? { kind: 'diagram', source: body } : { kind: 'code', code: body })
  }

  // The parts are what `split(/\n{2,}/)` would make of the lines, with where
  // each starts: the blank lines between them are all a cut ever drops.
  const endProse = () => {
    if (prose.length === 0) return
    const joined = prose.join('\n')
    const cuts = /\n{2,}/g
    let from = 0
    for (let cut = cuts.exec(joined); cut !== null; cut = cuts.exec(joined)) {
      blocks.push({ kind: 'text', text: joined.slice(from, cut.index), at: proseAt + from })
      from = cut.index + cut[0].length
    }
    blocks.push({ kind: 'text', text: joined.slice(from), at: proseAt + from })
    prose = []
  }

  /** Where the line being read starts in the body: every line before it and its newline. */
  let lineAt = 0
  for (const line of text.split('\n')) {
    const at = lineAt
    lineAt += line.length + 1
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
    if (prose.length === 0) proseAt = at
    prose.push(line)
  }
  if (open) endCode()
  endProse()
  return blocks
}

const HEADING = /^(#{1,4})\s+(.*)$/
const LIST_ITEM = /^[-*]\s+/

/**
 * A task list item's marker (GFM): `[ ]`, `[x]` or `[X]` at the start of an
 * item, then a space or tab, then something to say. `- [ ]` with nothing after
 * it, `- [y] x` and `- []` stay the text they were — so does `- [x](https://…)`,
 * a link, since what follows its `]` is not a space.
 *
 * A box is only drawn, unless whoever draws the body says what pressing it
 * does (`onToggleTask`). Ticking one rewrites the body, and a body is written
 * only against the revision it was read at (compare-and-swap): so only the
 * page screen, which shows the current revision and knows its id, offers it —
 * an edit's preview, a version in the history and a comment never do. That
 * screen writes the change (`saveTaskToggle` in `task-toggle.ts`), and a
 * refusal because somebody wrote first is said, not worked round.
 */
const TASK = /^\[([ xX])\][ \t]+(?=\S)/

type Align = 'left' | 'center' | 'right' | undefined

type Segment =
  | { kind: 'heading'; line: string }
  /**
   * `inCode[j]`: whether line `j` starts inside a code span, which no task
   * marker is read in. `starts[j]`: where line `j` starts in its block.
   */
  | { kind: 'list'; lines: string[]; inCode: boolean[]; starts: number[] }
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'table'; header: string[]; align: Align[]; rows: string[][] }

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
 * The cells of one table row (#274), or nothing when no `|` in it divides one
 * cell from the next.
 *
 * A `|` divides unless it is escaped as `\|`, stands inside a code span of the
 * row, or stands inside a `[[...]]` the renderer would draw — so that
 * `` `a|b` `` is code and `[[target|label]]` is the link it is everywhere
 * else. Those two exceptions are where this parts from GFM, which cuts a row at
 * every unescaped pipe whatever it is in: here a cut through code or a link
 * would draw half of each, and the link the index reads in `[[a|b]]` (target
 * `a`) would be drawn as two cells of text, a backlink nobody can follow from
 * the page that has it.
 *
 * A backslash takes the character after it when that is `|` or another
 * backslash, so `\\|` is a backslash and then a divider, as in GFM; before
 * anything else it is the backslash it always was, there being no other
 * escapes in this renderer. `\|` is drawn as `|`, inside code too (as GFM
 * does), but not inside a `[[...]]`: the index reads `[[a\|b]]` as target
 * `a\`, and the drawing has to link that, not `a`.
 *
 * One leading and one trailing `|` are the row's edges and not dividers. The
 * cells come back untrimmed, for `fitted` to join and trim. One pass over the row, the code spans found first by
 * `inline`'s own rule, and each `[[` scanned only to its first bracket, tick or
 * end of line, as in `inline`.
 */
const cellsOf = (row: string): string[] | undefined => {
  const spans = codeSpansOf(row)
  let span = 0
  const cells: string[] = []
  let cell = ''
  let dividers = 0
  let at = 0
  while (at < row.length) {
    const char = row[at]!
    if (span < spans.length && spans[span]![0] === at) {
      const close = spans[span]![1]
      cell += row.slice(at, close + 1).replaceAll('\\|', '|')
      at = close + 1
      span += 1
      continue
    }
    if (char === '[' && row[at + 1] === '[') {
      const link = wikiLinkAt(row, at)
      if (link) {
        cell += row.slice(at, link.end)
        at = link.end
        continue
      }
    }
    if (char === '\\' && (row[at + 1] === '|' || row[at + 1] === '\\')) {
      cell += row[at + 1] === '|' ? '|' : '\\\\'
      at += 2
      continue
    }
    if (char === '|') {
      cells.push(cell)
      cell = ''
      dividers += 1
    } else {
      cell += char
    }
    at += 1
  }
  if (dividers === 0) return undefined
  cells.push(cell)
  if (cells[0]!.trim() === '') cells.shift()
  if (cells.length > 0 && cells[cells.length - 1]!.trim() === '') cells.pop()
  return cells
}

/**
 * The alignment of each column, when `line` is a table's delimiter row: cells
 * of one or more `-`, a `:` at either end or both, spaces around, and at least
 * one `|` — so `---` alone is the text (or nothing) it was and not a
 * one-column table, and a single column is written `| --- |`, `--- |` or
 * `| ---`.
 *
 * A row that reads as a list item — `- | -`, which GFM also reads as a list
 * before it reads a table — is not one, so that a list after a line with a pipe
 * in it stays the list it was. Checked character by character before anything
 * is split, so a long line that is not one costs one pass and no more.
 */
const delimiterOf = (raw: string): Align[] | undefined => {
  // A body written with CRLF line ends keeps its `\r` on every line, since
  // lines are cut at `\n` alone and the stored text is never rewritten. The
  // other rows trim it off with their cells; this check is character by
  // character, so it is taken off here, and only here (#276 review).
  const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
  if (!line.includes('|') || !/^[ \t|:-]*$/.test(line) || LIST_ITEM.test(line.trimStart())) return undefined
  const cells = line.split('|')
  if (cells[0]!.trim() === '') cells.shift()
  if (cells.length > 0 && cells[cells.length - 1]!.trim() === '') cells.pop()
  if (cells.length === 0) return undefined
  const align: Align[] = []
  for (const raw of cells) {
    const cell = raw.trim()
    if (!/^:?-+:?$/.test(cell)) return undefined
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    align.push(left && right ? 'center' : right ? 'right' : left ? 'left' : undefined)
  }
  return align
}

/**
 * A row's cells fitted to its table's columns, and trimmed.
 *
 * A short row gets empty cells, as in GFM. A long one does not lose what is
 * past the last column, as it would in GFM: its last cell runs to the end of
 * the row, dividers and all. Dropped, the text would still be in the body and
 * a `[[...]]` or `#12` in it still in the index — a page listed under a link
 * nobody reading it can see, or follow.
 */
const fitted = (cells: string[], columns: number): string[] =>
  (cells.length > columns
    ? [...cells.slice(0, columns - 1), cells.slice(columns - 1).join('|')]
    : [...cells, ...Array<string>(columns - cells.length).fill('')]
  ).map((cell) => cell.trim())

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
 *
 * A table (#274, GFM) starts at a line with a dividing `|` in it (`cellsOf`)
 * when the very next line is a delimiter row (`delimiterOf`) of as many
 * columns; the lines before it in the block stay the paragraph — or list —
 * they were. A heading or a list item is not a table's header, as in GFM, but
 * a header line does end a list it follows, as a heading does: it is not one
 * of the list's lines. Its rows are the lines after the delimiter row that
 * have a dividing `|` and are not a heading or a list item; the first line
 * that is any of those ends the table and is read as it would be anywhere
 * else. GFM would also take a line with no `|` as a row, a cell wide; here it
 * is the paragraph it reads as, which is the safer guess about what was meant.
 *
 * A table row never starts or ends inside a code span of the block, the rule
 * above: a span that runs from one row into the next is code the index reads
 * across both, and cutting cells through it would draw what is inside as text
 * and links. So a header whose code runs on is no header, and a row whose code
 * runs on ends the table before it.
 */
const segmentsOf = (block: string): Segment[] => {
  const segments: Segment[] = []
  const lines = block.split('\n')
  // Whether each line starts inside a code span, worked out before the lines
  // are read, because a table looks one line ahead. The spans come in order
  // and never overlap, and lines start further on each time, so one cursor
  // walks both: a span is passed once it has closed before a line starts, and
  // never looked at again (#207 review — testing every span at every line was
  // lines times spans).
  const spans = codeSpansOf(block)
  const inCode: boolean[] = []
  const starts: number[] = []
  let span = 0
  let start = 0
  for (const line of lines) {
    while (span < spans.length && spans[span]![1] < start) span += 1
    inCode.push(span < spans.length && spans[span]![0] < start && start <= spans[span]![1])
    starts.push(start)
    start += line.length + 1
  }
  /** Line `j` starts and ends outside code: no span runs into it or on out of it. */
  const wholeRow = (j: number) => !inCode[j] && !inCode[j + 1]

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const last = segments[segments.length - 1]
    // Never after a table: its last row ends outside code (`wholeRow`), so the line after it starts outside.
    if (inCode[i] && last && last.kind !== 'table') {
      if (last.kind === 'heading') segments[segments.length - 1] = { kind: 'paragraph', lines: [last.line, line] }
      else if (last.kind === 'list') {
        last.lines.push(line)
        last.inCode.push(true)
        last.starts.push(starts[i]!)
      } else last.lines.push(line)
      continue
    }
    if (HEADING.test(line)) {
      segments.push({ kind: 'heading', line })
      continue
    }
    if (!LIST_ITEM.test(line) && i + 1 < lines.length && wholeRow(i) && wholeRow(i + 1)) {
      // The delimiter row first: it is the cheaper test and the one that fails.
      const align = delimiterOf(lines[i + 1]!)
      const cells = align && cellsOf(line)
      if (align && cells && cells.length === align.length) {
        const header = fitted(cells, align.length)
        const rows: string[][] = []
        let next = i + 2
        while (next < lines.length) {
          const row = lines[next]!
          if (HEADING.test(row) || LIST_ITEM.test(row) || !wholeRow(next)) break
          const cells = cellsOf(row)
          if (!cells) break
          rows.push(fitted(cells, align.length))
          next += 1
        }
        segments.push({ kind: 'table', header, align, rows })
        i = next - 1
        continue
      }
    }
    if (LIST_ITEM.test(line) || last?.kind === 'list') {
      if (last?.kind === 'list') {
        last.lines.push(line)
        last.inCode.push(false)
        last.starts.push(starts[i]!)
      } else segments.push({ kind: 'list', lines: [line], inCode: [false], starts: [starts[i]!] })
    } else if (last?.kind === 'paragraph') last.lines.push(line)
    else segments.push({ kind: 'paragraph', lines: [line] })
  }
  return segments
}

/**
 * What a run of inline nodes says, as words: a link as its label, code and
 * bold as what is inside them, a file as its name or its alt text. The name a
 * task's box is announced by, since the box and its words are siblings and
 * nothing else ties them together.
 *
 * A name rather than `aria-labelledby`: an id would have to be unique on a
 * screen that draws several bodies at once — the page and its comments — and
 * `useId` is not to be had here, where `Markdown` is also called as a plain
 * function.
 */
const plainText = (node: ReactNode): string => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(plainText).join('')
  if (!isValidElement(node)) return ''
  const props = node.props as { children?: ReactNode; label?: unknown; alt?: unknown }
  if (props.children !== undefined) return plainText(props.children)
  return typeof props.label === 'string' ? props.label : typeof props.alt === 'string' ? props.alt : ''
}

/** A task's box, pressed: where its `[` is in the body, and whether it was ticked before the press. */
export type TaskToggle = { offset: number; checked: boolean }

export const Markdown = ({
  text,
  missing,
  onToggleTask,
  pendingTask,
  tasksDisabled,
}: {
  text: string
  /** Keywords known to have no document, drawn as red links. Nothing is asked per link. */
  missing?: ReadonlySet<string>
  /**
   * Makes task boxes something to press, and is called with which one was.
   * Without it — a preview, a version in the history, a comment — a box is
   * only drawn (see `TASK`). The caller writes the change, against the
   * revision it drew.
   */
  onToggleTask?: (task: TaskToggle) => void
  /** The task whose change is being saved: drawn as it will be, and marked as waiting. Every box waits with it. */
  pendingTask?: number | null
  /** Every box held still, while something else on the screen is being written. */
  tasksDisabled?: boolean
}) => {
  const blocks = blocksOf(text)
  const waiting = tasksDisabled === true || (pendingTask !== null && pendingTask !== undefined)
  return (
    <div className="prose">
      {blocks.flatMap((entry, i) => {
        if (entry.kind === 'code') return [<pre key={i}>{entry.code}</pre>]
        if (entry.kind === 'diagram') return [<MermaidDiagram key={i} source={entry.source} />]
        const blockAt = entry.at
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
                {segment.lines.map((line, j) => {
                  const item = line.replace(LIST_ITEM, '')
                  // Only an item's own line, and never one a code span runs into.
                  const task = item !== line && !segment.inCode[j] ? TASK.exec(item) : null
                  if (task) {
                    const content = inline(item.slice(task[0].length), `l${key}-${j}`, missing)
                    // The `[`, in the body: the line's place, past its bullet.
                    const offset = blockAt + segment.starts[j]! + (line.length - item.length)
                    const checked = task[1] !== ' '
                    const pending = pendingTask === offset
                    const name = plainText(content).trim()
                    return (
                      <li key={j} className={pending ? 'task pending' : 'task'} aria-busy={pending || undefined}>
                        {onToggleTask ? (
                          <input
                            type="checkbox"
                            // While it is saved, the box shows what was asked for.
                            checked={pending ? !checked : checked}
                            disabled={waiting}
                            aria-label={name || undefined}
                            onChange={() => onToggleTask({ offset, checked })}
                          />
                        ) : (
                          <input type="checkbox" checked={checked} disabled readOnly aria-label={name || undefined} />
                        )}
                        {content}
                      </li>
                    )
                  }
                  return <li key={j}>{inline(item, `l${key}-${j}`, missing)}</li>
                })}
              </ul>
            )
          }
          if (segment.kind === 'table') {
            // Alignment as an inline style: React writes it as a property, so
            // nothing a page holds becomes markup, and no class is needed per
            // column. Each cell is read by the inline rules, keyed by where it is.
            const cell = (Tag: 'th' | 'td', text: string, row: string, c: number) => (
              <Tag key={c} style={segment.align[c] ? { textAlign: segment.align[c] } : undefined}>
                {inline(text, `t${key}-${row}-${c}`, missing)}
              </Tag>
            )
            return (
              <div key={key} className="table-wrap">
                <table>
                  <thead>
                    <tr>{segment.header.map((text, c) => cell('th', text, 'h', c))}</tr>
                  </thead>
                  {segment.rows.length > 0 ? (
                    <tbody>
                      {segment.rows.map((cells, r) => (
                        <tr key={r}>{cells.map((text, c) => cell('td', text, String(r), c))}</tr>
                      ))}
                    </tbody>
                  ) : null}
                </table>
              </div>
            )
          }
          return <p key={key}>{inline(segment.lines.join('\n'), `p${key}`, missing)}</p>
        })
      })}
    </div>
  )
}
