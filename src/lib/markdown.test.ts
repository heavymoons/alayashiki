import { createElement } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { describe, expect, it } from 'vitest'

import { normalizeName } from '../../amplify/shared/keys'
import { extractKeywords } from '../../amplify/shared/wikitext'
import { MermaidDiagram } from './diagram-view'
import { inline, Markdown } from './markdown'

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
      // The inside of a strong span is read by the same rules now (#129), so
      // the reference reads it again too. It holds no `*`, so this is one deep.
      nodes.push(
        createElement(
          'strong',
          { key: `${key}-${index}` },
          before(whole.slice(2, -2), `${key}-${index}`),
        ),
      )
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
    const children = element.props.children
    return {
      type: element.type,
      key: element.key,
      href: element.props.href,
      text: Array.isArray(children) ? shape(children) : children,
    }
  })

/** Whether `text` holds a `[[...]]` the renderer draws, by the rule `wikiLinkAt` follows. */
const formsWikiLink = (text: string): boolean =>
  [...text.matchAll(/\[\[([^[\]\n`]+?)\]\]/g)].some(
    (match) => normalizeName(match[1]!.split('|')[0]!) !== '',
  )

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
      // A `[[...]]` is a rule the reference never had, and is checked against
      // the index instead (below). Everything else is still what it was.
      if (formsWikiLink(text)) continue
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
    // The least of several runs of each: a pause on a shared CI runner — a
    // collection, a neighbour — only ever adds time, so the minimum is the
    // measurement nearest the work itself. One run of each read 22 for a
    // linear scan there (run 43162434360); the square is still sixty-four.
    const least = (chars: number) => Math.min(...Array.from({ length: 5 }, () => cost(chars)))
    const small = least(10_000)
    const large = least(80_000)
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

/**
 * Everything a rendered body links into the workspace, in the order drawn.
 *
 * `Markdown` calls no hooks, so it can be called as a function and its tree
 * walked as it is — which is the tree a reader is shown, blocks and all.
 */
const linkedFrom = (node: ReactNode): string[] => {
  if (node === null || node === undefined || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(linkedFrom)
  const element = node as ReactElement<{ children?: ReactNode; 'data-keyword'?: string }>
  const own = element.props['data-keyword']
  return [...(own === undefined ? [] : [own]), ...linkedFrom(element.props.children)]
}

const drawn = (text: string): string[] => linkedFrom(Markdown({ text }))

type Linked = { keyword: string; href: string; text: unknown; className: string }

const links = (text: string, missing?: ReadonlySet<string>): Linked[] =>
  inline(text, 'k', missing)
    .filter((node): node is ReactElement<Record<string, unknown>> => typeof node === 'object' && node !== null)
    .filter((element) => element.props['data-keyword'] !== undefined)
    .map((element) => ({
      keyword: element.props['data-keyword'] as string,
      href: element.props.href as string,
      text: element.props.children,
      className: element.props.className as string,
    }))

describe('links into the workspace', () => {
  it('draws [[target|label]] to the target, showing the label', () => {
    expect(links('see [[Design|設計]] here')).toEqual([
      { keyword: 'design', href: '/page?title=Design', text: '設計', className: 'wiki' },
    ])
    expect(links('[[Design]]')).toEqual([
      { keyword: 'design', href: '/page?title=Design', text: 'Design', className: 'wiki' },
    ])
    // The label may hold its own bars; only the first one divides.
    expect(links('[[a|b|c]]').map((link) => [link.keyword, link.text])).toEqual([['a', 'b|c']])
  })

  it('links only what fits on one line with no bracket inside', () => {
    expect(links('[[a\nb]]')).toEqual([])
    expect(links('[[a[b]]')).toEqual([])
    expect(links('[[a]b]]')).toEqual([])
    expect(links('[[ ]]')).toEqual([])
    expect(links('[[|label]]')).toEqual([])
    // The innermost pair that closes is the link, as the index reads it.
    expect(links('[[[a]]]').map((link) => link.keyword)).toEqual(['a'])
  })

  it('takes [[...]] before [label](href)', () => {
    expect(links('[[a]](https://e.com)').map((link) => link.keyword)).toEqual(['a'])
  })

  it('reads #12 as the index does', () => {
    expect(links('#12').map((link) => [link.keyword, link.href, link.text])).toEqual([
      ['#12', '/page?issue=12', '#12'],
    ])
    expect(links('see #012.').map((link) => [link.keyword, link.href, link.text])).toEqual([
      ['#12', '/page?issue=12', '#012'],
    ])
    expect(links('#0 and #00')).toEqual([])
    expect(links('#123456789').map((link) => link.keyword)).toEqual(['#123456789'])
    expect(links('#1234567890')).toEqual([])
    expect(links('page#12 x.html#12 /#12 https://e.com/#12')).toEqual([])
    expect(links('(#12) あ#3 -#4').map((link) => link.keyword)).toEqual(['#12', '#3', '#4'])
    // A link's own text is not looked into for references.
    expect(links('[[#12]]').map((link) => link.keyword)).toEqual(['#12'])
    expect(links('[[about #12]]').map((link) => link.keyword)).toEqual(['about #12'])
  })

  it('links nothing inside code', () => {
    expect(links('`[[a]] #12`')).toEqual([])
    expect(drawn('```\n[[a]]\n\n#12\n```')).toEqual([])
    expect(drawn('~~~md\n[[a]]\n~~~\n[[b]]')).toEqual(['b'])
  })

  it('reads the inside of bold with the same rules', () => {
    expect(links('**[[a]]**')).toEqual([])
    expect(drawn('**[[a]] and #3**')).toEqual(['a', '#3'])
  })

  it('draws a link to a page known to be unwritten in red', () => {
    expect(links('[[A]] [[B]]', new Set(['a'])).map((link) => link.className)).toEqual([
      'wiki missing',
      'wiki',
    ])
  })

  it('carries every title there is, . and .. included', () => {
    expect(links('[[.]] [[..]]').map((link) => link.href)).toEqual([
      '/page?title=.',
      '/page?title=..',
    ])
  })

  /**
   * The property the grammar is written for: what a reader can follow from a
   * page is what the page is listed under. A body here that draws a link the
   * index does not have — or the other way round — is a backlink list that
   * disagrees with the page it lists, and this is where that shows.
   */
  it('draws exactly the keywords the index reads, over a corpus', () => {
    const corpus = [
      '',
      'plain text with no links',
      '# Design\n\nSee [[Design|設計]] and [[ design ]] and [[DESIGN]].',
      'Fixes #12, see #012 and #0 and #1234567890.',
      'page#12 x.html#12 https://e.com/#12 /#12 a#1 (#2) [#3] あ#4',
      '[[a]] `[[b]]` ``[[c]]`` **[[d]]** **#5**',
      '```\n[[in code]]\n\n#6 still code\n```\n[[after]]',
      'text\n```js\n[[fenced without a blank line]]\n```\n#7',
      '~~~\n[[tilde]]\n~~~~\n#8',
      '````\n```\n[[still in]]\n````\n[[out]]',
      '```\nunclosed [[x]] #9',
      '- [[item one]]\n- #10\n- `#11`',
      '## Heading with [[link]] and #13\n\n### #14',
      '[[a\nb]] [[c[d]] [[e]f]] [[ ]] [[|x]] [[g|]]',
      '[[#15]] [[#016]] [[x #17]] #18',
      '[[[nested]]] [[x]]] ]]y[[',
      '[label](https://e.com/a) [[real]] #19',
      '[[.]] [[..]] [[ . ]]',
      'mixed **bold [[b1]]** and `code #20` and #21',
    ]
    for (const body of corpus) {
      expect(new Set(drawn(body)), JSON.stringify(body)).toEqual(new Set(extractKeywords(body)))
    }
  })

  /**
   * Where the two still part, written down so that each is a decision rather
   * than a surprise. The index reads code spans across the whole body with
   * CommonMark's rule of matching backtick runs; the renderer reads a single
   * backtick to the next, one block or one list line at a time.
   */
  it('parts from the index only where it says it does', () => {
    const divergences: [string, string[], string[]][] = [
      // A run of two holding a single backtick.
      ['`` a`[[x]]`b ``', ['x'], []],
      // A code span the index carries across a blank line.
      ['`a\n\n[[x]]`', ['x'], []],
      // An issue number inside an external link's label.
      ['[see #12](https://e.com)', [], ['#12']],
      // A backtick inside [[...]] that opens no code span.
      ['[[a`b]]', [], ['a`b']],
    ]
    for (const [body, rendered, indexed] of divergences) {
      expect(drawn(body), JSON.stringify(body)).toEqual(rendered)
      expect(extractKeywords(body), JSON.stringify(body)).toEqual(indexed)
    }
  })

  it('stays linear on runs of [[ and #', () => {
    const ratio = (shape: (chars: number) => string) => {
      const cost = (chars: number) => {
        const text = shape(chars)
        const started = process.hrtime.bigint()
        for (let i = 0; i < 20; i += 1) inline(text, 'k')
        return Number(process.hrtime.bigint() - started) / 1e6
      }
      cost(1_000)
      // The least of five runs each, as above: a pause on a busy machine only adds time.
      const least = (chars: number) => Math.min(...Array.from({ length: 5 }, () => cost(chars)))
      return least(80_000) / Math.max(least(10_000), 0.01)
    }
    expect(ratio((chars) => '[['.repeat(chars / 2))).toBeLessThan(20)
    expect(ratio((chars) => `[[${'a'.repeat(chars)}`)).toBeLessThan(20)
    expect(ratio((chars) => '#'.repeat(chars))).toBeLessThan(20)
  })
})

/** The text a node draws, links and emphasis flattened. */
const textOf = (node: ReactNode): string => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf((node as ReactElement<{ children?: ReactNode }>).props.children)
}

/** The blocks a body is drawn as: each block's tag, and its text — a list's, item by item. */
const shapeOf = (text: string): [string, string | string[]][] => {
  const root = Markdown({ text }) as ReactElement<{ children: ReactElement<{ children?: ReactNode }>[] }>
  return root.props.children.map((block) => {
    const tag = String(block.type)
    if (tag === 'ul') {
      const items = block.props.children as ReactElement<{ children?: ReactNode }>[]
      return [tag, items.map((item) => textOf(item.props.children))]
    }
    return [tag, textOf(block.props.children)]
  })
}

describe('how a block of text is drawn', () => {
  it('draws a heading with a list straight under it as a heading and a list, the way agents write them', () => {
    expect(shapeOf('## Status\n- one\n- two')).toEqual([
      ['h3', 'Status'],
      ['ul', ['one', 'two']],
    ])
  })

  it('draws a heading with text straight under it as a heading and a paragraph', () => {
    expect(shapeOf('### Title\nsome text\nmore')).toEqual([
      ['h4', 'Title'],
      ['p', 'some text\nmore'],
    ])
  })

  it('draws the lines before a list as a paragraph, and the list after them', () => {
    expect(shapeOf('Done today:\n- a\n- b')).toEqual([
      ['p', 'Done today:'],
      ['ul', ['a', 'b']],
    ])
  })

  it('ends a list at a heading, and keeps any other line after an item in the list', () => {
    expect(shapeOf('- a\n  continued\n## Next\n- b')).toEqual([
      ['ul', ['a', '  continued']],
      ['h3', 'Next'],
      ['ul', ['b']],
    ])
  })

  it('draws a block that is all heading, all list or all paragraph as it always did', () => {
    expect(shapeOf('## Alone')).toEqual([['h3', 'Alone']])
    expect(shapeOf('- x\n* y\nz')).toEqual([['ul', ['x', 'y', 'z']]])
    expect(shapeOf('one\ntwo')).toEqual([['p', 'one\ntwo']])
    expect(shapeOf('# A\n\n- b\n\nc')).toEqual([
      ['h2', 'A'],
      ['ul', ['b']],
      ['p', 'c'],
    ])
  })

  /**
   * A code span that runs across lines (#207 review): the lines inside it are
   * code, wherever they look like a heading or a list item, so nothing in them
   * is cut out as one — and nothing in them is drawn as a link, as the index
   * reads nothing in code.
   */
  it('does not cut a heading or a list out of a code span that runs across lines', () => {
    const bodies = [
      'a `x\n## [[Secret]]\ny` b',
      'intro `x\n- [[Secret]] #31\n` end',
      '## Title `x\n[[Secret]]` after',
      'before\n`one\n## [[Secret]]\n- [[Other]]\ntwo`\n## [[After]]',
    ]
    for (const body of bodies) {
      expect(new Set(drawn(body)), JSON.stringify(body)).toEqual(new Set(extractKeywords(body)))
    }
    expect(shapeOf('a `x\n## [[Secret]]\ny` b')).toEqual([['p', 'a x\n## [[Secret]]\ny b']])
    expect(shapeOf('intro `x\n- [[Secret]]\n` end')).toEqual([['p', 'intro x\n- [[Secret]]\n end']])
    // A heading a span continues out of is the paragraph the whole was before.
    expect(shapeOf('## Title `x\n[[Secret]]` after')).toEqual([['p', '## Title x\n[[Secret]] after']])
    // The code ends where its backtick does, and a heading after it is a heading again.
    expect(shapeOf('before\n`one\n## [[Secret]]\n- [[Other]]\ntwo`\n## [[After]]')).toEqual([
      ['p', 'before\none\n## [[Secret]]\n- [[Other]]\ntwo'],
      ['h3', 'After'],
    ])
  })

  /**
   * How long it takes to read a block of many code spans over many lines
   * (#207 review): testing every span at every line was lines times spans, and
   * a body of short lines each holding code is an input anybody can save and
   * every reader then pays for. Asserted as a ratio, as the inline rules are:
   * eight times the lines is about eight times the time when it is linear, and
   * sixty-four when it is the square.
   */
  it('grows with the lines and the code spans in a block, not with their product', () => {
    const cost = (text: string) => {
      const started = process.hrtime.bigint()
      for (let i = 0; i < 5; i += 1) Markdown({ text })
      return Number(process.hrtime.bigint() - started) / 1e6
    }
    const ratio = (shape: (lines: number) => string) => {
      cost(shape(500))
      const least = (lines: number) => Math.min(...Array.from({ length: 5 }, () => cost(shape(lines))))
      return least(16_000) / Math.max(least(2_000), 0.01)
    }
    // A short closed span on every line, then spans that each run across one.
    expect(ratio((lines) => 'a `b` c\n'.repeat(lines))).toBeLessThan(20)
    expect(ratio((lines) => 'a `b\n## c` d\n'.repeat(lines / 2))).toBeLessThan(20)
  })

  it('leaves a heading inside a code block alone', () => {
    expect(shapeOf('```\n## not a heading\n- nor a list\n```')).toEqual([['pre', '## not a heading\n- nor a list']])
  })
})

/**
 * Mermaid fences (#253): drawn by `MermaidDiagram`, every other fence as the
 * `<pre>` it always was. The diagram component is only named here, never
 * rendered — it is an element whose `type` is that component and whose
 * `source` is the fence's body, untouched.
 */
describe('Mermaid fences', () => {
  type Drawn = ['diagram', string] | ['pre', string] | [string, unknown]
  const fencesOf = (text: string): Drawn[] => {
    const root = Markdown({ text }) as ReactElement<{ children: ReactElement<{ children?: ReactNode; source?: string }>[] }>
    return root.props.children.map((block): Drawn =>
      block.type === MermaidDiagram ? ['diagram', block.props.source!] : [String(block.type), textOf(block.props.children)],
    )
  }

  it('draws a fence whose info string is mermaid as a diagram of its body', () => {
    expect(fencesOf('```mermaid\ngraph TD\n  A --> B\n```')).toEqual([['diagram', 'graph TD\n  A --> B']])
  })

  it('reads the first word of the info string, in any case, with either fence character', () => {
    for (const fence of ['```Mermaid', '```MERMAID', '``` mermaid', '```mermaid title="x"', '~~~mermaid', '   ````mermaid']) {
      const close = fence.trim().startsWith('~') ? '~~~' : '````'
      expect(fencesOf(`${fence}\ngraph LR\n${close}`), fence).toEqual([['diagram', 'graph LR']])
    }
  })

  it('leaves every other fence the code block it was', () => {
    for (const fence of ['```', '```js', '```mermaidx', '```mmd', '```text mermaid', '~~~']) {
      const close = fence.startsWith('~') ? '~~~' : '```'
      expect(fencesOf(`${fence}\ngraph TD\n${close}`), fence).toEqual([['pre', 'graph TD']])
    }
  })

  it('draws an unclosed Mermaid fence to the end of the body, as an unclosed code fence runs', () => {
    expect(fencesOf('before\n```mermaid\ngraph TD\n\nA --> B')).toEqual([
      ['p', 'before'],
      ['diagram', 'graph TD\n\nA --> B'],
    ])
  })

  it('keeps the text around a diagram as it was, and links nothing inside it, as the index reads it as code', () => {
    const body = 'See [[Design]]\n```mermaid\ngraph TD\n  A["[[Secret]] #12"] --> B\n```\nafter #3'
    expect(fencesOf(body)).toEqual([
      ['p', 'See Design'],
      ['diagram', 'graph TD\n  A["[[Secret]] #12"] --> B'],
      ['p', 'after #3'],
    ])
    expect(new Set(drawn(body))).toEqual(new Set(extractKeywords(body)))
    expect(drawn(body)).not.toContain(normalizeName('Secret'))
  })

  it('hands the source over as text, whatever markup it holds', () => {
    const hostile = 'graph TD\n  A["<img src=x onerror=alert(1)>"] --> B\n  click A href "javascript:alert(1)"'
    expect(fencesOf(`\`\`\`mermaid\n${hostile}\n\`\`\``)).toEqual([['diagram', hostile]])
  })
})
