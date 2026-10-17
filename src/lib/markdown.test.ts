import { createElement } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { describe, expect, it } from 'vitest'

import { inline } from './markdown'

/**
 * The inline rules, against the regular expression they replaced.
 *
 * The replacement was made for the time it takes and not for what it produces,
 * so the thing most worth asserting is that what it produces did not move. The
 * old implementation is kept here as the reference — not as a second opinion
 * about what Markdown is, but as the exact behaviour every note already in the
 * workspace was written against. Its JSX is written out as `createElement`,
 * which is what that JSX compiled to, because this file is a `.test.ts`: the
 * suite's `include` is `**\/*.test.ts` and a `.tsx` test would be collected by
 * nothing and pass by never running.
 */
const before = (text: string, key: string): ReactNode[] => {
  const nodes: ReactNode[] = []
  const pattern = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[[^\]]+\]\((https?:\/\/[^)\s]+)\))/g
  let last = 0
  let match: RegExpExecArray | null
  let index = 0

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) nodes.push(text.slice(last, match.index))
    const [whole] = match
    if (whole.startsWith('`')) {
      nodes.push(createElement('code', { key: `${key}-${index}` }, whole.slice(1, -1)))
    } else if (whole.startsWith('**')) {
      nodes.push(createElement('strong', { key: `${key}-${index}` }, whole.slice(2, -2)))
    } else {
      const label = whole.slice(1, whole.indexOf(']'))
      const href = match[4] ?? '#'
      nodes.push(
        createElement(
          'a',
          { key: `${key}-${index}`, href, rel: 'noreferrer noopener', target: '_blank' },
          label,
        ),
      )
    }
    last = match.index + whole.length
    index += 1
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

/** Everything about a node that a reader of the page would notice. */
const shape = (nodes: readonly ReactNode[]): unknown[] =>
  nodes.map((node) => {
    if (typeof node === 'string') return node
    const element = node as ReactElement<{ children?: ReactNode; href?: string }>
    return {
      type: element.type,
      key: element.key,
      href: element.props.href,
      text: element.props.children,
    }
  })

const same = (text: string) => {
  expect(shape(inline(text, 'k')), JSON.stringify(text).slice(0, 120)).toEqual(
    shape(before(text, 'k')),
  )
}

describe('what the inline rules render', () => {
  it('agrees with the pattern it replaced, case by case', () => {
    for (const text of [
      '',
      'plain words',
      'a `code` b',
      'a **strong** b',
      'a [label](https://example.com) b',
      'all three: `c` **s** [l](http://e.com/x)',
      // Adjacent and empty delimiters, which the old inner classes refused.
      '``',
      '` `',
      '****',
      '** **',
      '[]()',
      '[a]()',
      '[](https://e.com)',
      // Three stars, where the match starts one character in rather than at the
      // first star — the case a left-to-right scanner is easiest to get wrong.
      '***a***',
      '*a*',
      '*****',
      // A link whose label holds other delimiters, which stay literal because
      // the label is not parsed again.
      '[a`b`c](https://e.com)',
      '[a**b**c](https://e.com)',
      // Code around a link, where code wins by starting first.
      '`[a](https://e.com)`',
      // Schemes that are not links at all.
      '[a](javascript:alert(1))',
      '[a](data:text/html,x)',
      '[a](ftp://e.com)',
      '[a](/relative)',
      '[a](HTTPS://e.com)',
      // A target with a space or a bracket in it, which the old pattern refused
      // by requiring the closing paren immediately after characters that could
      // be neither.
      '[a](https://e.com/a b)',
      '[a](https://e.com/a(b)',
      '[a](https://e.com',
      // Unclosed everything, which is what this was reported for.
      '['.repeat(40),
      '[a'.repeat(40),
      '`'.repeat(40),
      '*'.repeat(40),
      'text [ more ` and ** end',
      // Delimiters at the very edges.
      '`a',
      'a`',
      '**a',
      'a**',
      '[a',
      'a]',
      '](a)',
      // A newline inside a target, which is whitespace and so is not one.
      '[a](https://e.com/\na)',
    ]) {
      same(text)
    }
  })

  it('agrees with it on text assembled at random, too', () => {
    /*
     * The cases above are the ones somebody thought of; these are the ones
     * nobody did. Short strings over exactly the alphabet the rules key on, so
     * that delimiters land beside each other in combinations a list misses —
     * and a generator written out rather than `Math.random`, so a disagreement
     * can be reproduced from the seed rather than reported once and never seen
     * again.
     */
    const alphabet = [...'ab`*[]()hts:/ .\n']
    let seed = 20261017
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed / 0x7fffffff
    }
    for (let round = 0; round < 4000; round += 1) {
      const length = 1 + Math.floor(next() * 24)
      let text = ''
      for (let i = 0; i < length; i += 1) {
        text += alphabet[Math.floor(next() * alphabet.length)]
      }
      same(text)
    }
  })

  it('renders a link as a link, and nothing else as one', () => {
    const [node] = inline('[go](https://example.com/a)', 'k') as ReactElement<{
      href?: string
    }>[]
    expect(node?.type).toBe('a')
    expect(node?.props.href).toBe('https://example.com/a')
    // The whole of why embedded HTML is not a worry here: a target that is not
    // http(s) does not become an element at all, so there is no href to carry
    // a scheme nobody wants.
    expect(shape(inline('[go](javascript:alert(1))', 'k'))).toEqual([
      '[go](javascript:alert(1))',
    ])
  })
})

describe('how long the inline rules take', () => {
  /**
   * The reported fault, as a measurement rather than a story.
   *
   * `[` repeated is an input a member can save in a note and every reader of it
   * then pays for: the old pattern started its inner match at each one and
   * backtracked the rest of the text each time. Sixty thousand characters —
   * inside what a note holds inline — took about three and a half seconds of
   * the reader's main thread on the machine this was measured on.
   */
  it('answers a run of unclosed brackets that used to take seconds', () => {
    const started = Date.now()
    expect(shape(inline('['.repeat(60_000), 'k'))).toEqual(['['.repeat(60_000)])
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  /*
   * Asserted as a ratio and not as a duration, which took a correction.
   *
   * A duration cannot tell a quadratic scan from a loaded machine, and it ran
   * the other way too: `indexOf` is native and fast enough that a search
   * repeated from every `[` still finished a sixty-thousand character note in
   * eighteen milliseconds — a bound of a second passed, and the test described
   * a fault it could not have caught. Eight times the input is what separates
   * them: linear is about eight, and the square is sixty-four.
   */
  const ratio = (shape: (chars: number) => string) => {
    const cost = (chars: number) => {
      const text = shape(chars)
      const started = process.hrtime.bigint()
      for (let i = 0; i < 20; i += 1) inline(text, 'k')
      return Number(process.hrtime.bigint() - started) / 1e6
    }
    // Warmed, so the first measurement is not paying for the compile.
    cost(1_000)
    const small = cost(10_000)
    const large = cost(80_000)
    return large / Math.max(small, 0.01)
  }

  it('grows with the input rather than with its square', () => {
    expect(ratio((chars) => '['.repeat(chars))).toBeLessThan(20)
  })

  it('grows that way too when the bracket does close, right at the end', () => {
    // The shape a naive repair gets wrong in the other direction: a search for
    // the closing delimiter from each `[` finds one every time and scans the
    // whole text to do it. The old pattern was quadratic here as well — 41ms at
    // ten thousand characters, 1,403ms at sixty thousand.
    expect(ratio((chars) => `${'[a'.repeat(chars / 2)}]`)).toBeLessThan(20)
  })
})
