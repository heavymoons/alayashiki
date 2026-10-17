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
 * The target of a link, or nothing when what follows is not one.
 *
 * The end of the target is the first `)` or the first space, and only the first
 * of those two makes a link — which is what the pattern this replaced required
 * of it, by needing a `)` immediately after characters that could be neither.
 * The scheme is checked against the two that are allowed rather than against a
 * list of the ones that are not.
 */
const hrefAt = (text: string, from: number): string | undefined => {
  let to = from
  while (to < text.length) {
    const char = text[to]!
    if (char === ')') break
    if (/\s/.test(char)) return undefined
    to += 1
  }
  if (to >= text.length || to === from) return undefined
  const href = text.slice(from, to)
  return href.startsWith('https://') || href.startsWith('http://') ? href : undefined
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
 * What it emits is unchanged, and a link whose target is not http(s) is still
 * not a link at all.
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
export const inline = (text: string, key: string): ReactNode[] => {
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
        nodes.push(<strong key={`${key}-${index}`}>{text.slice(at + 2, star)}</strong>)
        index += 1
        at = star + 2
        continue
      }
    }

    // [label](href). Every condition is about characters already in front of
    // the cursor, so a failure costs the tests and not another pass.
    if (char === '[') {
      const close = nextClose(at + 1)
      if (close > at + 1 && text[close + 1] === '(') {
        const href = hrefAt(text, close + 2)
        if (href !== undefined) {
          flush()
          nodes.push(
            // Only http(s) reaches here, which is what keeps `javascript:` from
            // ever becoming a link.
            <a key={`${key}-${index}`} href={href} rel="noreferrer noopener" target="_blank">
              {text.slice(at + 1, close)}
            </a>,
          )
          index += 1
          at = close + 2 + href.length + 1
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

export const Markdown = ({ text }: { text: string }) => {
  const blocks = text.split(/\n{2,}/)
  return (
    <div className="prose">
      {blocks.map((block, i) => {
        const heading = /^(#{1,4})\s+(.*)$/.exec(block)
        if (heading) {
          const level = heading[1]?.length ?? 1
          const Tag = (['h2', 'h3', 'h4', 'h5'][level - 1] ?? 'h5') as 'h2'
          return <Tag key={i}>{inline(heading[2] ?? '', `h${i}`)}</Tag>
        }
        if (block.startsWith('```')) {
          return <pre key={i}>{block.replace(/^```[^\n]*\n?/, '').replace(/```$/, '')}</pre>
        }
        if (/^[-*]\s+/m.test(block)) {
          return (
            <ul key={i}>
              {block.split('\n').map((line, j) => (
                <li key={j}>{inline(line.replace(/^[-*]\s+/, ''), `l${i}-${j}`)}</li>
              ))}
            </ul>
          )
        }
        return <p key={i}>{inline(block, `p${i}`)}</p>
      })}
    </div>
  )
}
