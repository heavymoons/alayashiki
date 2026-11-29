import { createElement } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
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

/** A body as the markup a reader's browser is handed. */
const htmlOf = (text: string, missing?: ReadonlySet<string>): string =>
  renderToStaticMarkup(createElement(Markdown, { text, missing }))

/** What a table is drawn as: its header cells, then each row's, as text, and each column's alignment. */
const tableOf = (text: string) => {
  const html = htmlOf(text)
  const table = /<table>(.*?)<\/table>/s.exec(html)?.[1]
  if (table === undefined) return undefined
  const rowsOf = (part: string | undefined) =>
    [...(part ?? '').matchAll(/<tr>(.*?)<\/tr>/gs)].map((row) =>
      [...row[1]!.matchAll(/<t[hd][^>]*>(.*?)<\/t[hd]>/gs)].map((cell) => cell[1]!),
    )
  const head = /<thead>(.*?)<\/thead>/s.exec(table)?.[1]
  const body = /<tbody>(.*?)<\/tbody>/s.exec(table)?.[1]
  const align = [...(head ?? '').matchAll(/<th( style="text-align:(\w+)")?>/g)].map((cell) => cell[2] ?? null)
  return { header: rowsOf(head)[0], rows: rowsOf(body), align, hasBody: body !== undefined }
}

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'

/**
 * Everything that is not a table or a task list is drawn exactly as it was
 * before either was read (#274). The markup on the right was taken from the
 * renderer before the change, over bodies chosen to sit next to the new rules
 * — pipes with no delimiter row, delimiter rows that do not fit, `[ ]` where it
 * is no task — and over the bodies the tests above describe.
 */
describe('what is neither a table nor a task list', () => {
  it('is drawn exactly as it was before either was read', () => {
    const fixtures: [string, string][] = [
      ["a | b", "<div class=\"prose\"><p>a | b</p></div>"],
      ["a | b\nc | d", "<div class=\"prose\"><p>a | b\nc | d</p></div>"],
      ["| a |\n---", "<div class=\"prose\"><p>| a |\n---</p></div>"],
      ["a | b\n--- | --- | ---", "<div class=\"prose\"><p>a | b\n--- | --- | ---</p></div>"],
      ["| a | b |\n|---|", "<div class=\"prose\"><p>| a | b |\n|---|</p></div>"],
      ["|---|---|", "<div class=\"prose\"><p>|---|---|</p></div>"],
      ["|---|---|\n| a | b |", "<div class=\"prose\"><p>|---|---|\n| a | b |</p></div>"],
      ["text\n---", "<div class=\"prose\"><p>text\n---</p></div>"],
      ["a \\| b\n--- | ---", "<div class=\"prose\"><p>a \\| b\n--- | ---</p></div>"],
      ["a `|` b\n--- | ---", "<div class=\"prose\"><p>a <code>|</code> b\n--- | ---</p></div>"],
      ["[[x|y]]\n--- | ---", "<div class=\"prose\"><p><a class=\"wiki\" data-keyword=\"x\" href=\"/page?title=x\">y</a>\n--- | ---</p></div>"],
      ["a | `b\n|---|---|\n` c", "<div class=\"prose\"><p>a | <code>b\n|---|---|\n</code> c</p></div>"],
      ["## a | b\n|---|---|", "<div class=\"prose\"><h3>a | b</h3><p>|---|---|</p></div>"],
      ["- a | b\n|---|---|", "<div class=\"prose\"><ul><li>a | b</li><li>|---|---|</li></ul></div>"],
      ["a | b\n|-x-|---|", "<div class=\"prose\"><p>a | b\n|-x-|---|</p></div>"],
      ["a | b\n| : | --- |", "<div class=\"prose\"><p>a | b\n| : | --- |</p></div>"],
      ["a | b\n\n|---|---|", "<div class=\"prose\"><p>a | b</p><p>|---|---|</p></div>"],
      ["- [ ]", "<div class=\"prose\"><ul><li>[ ]</li></ul></div>"],
      ["- [ ]   ", "<div class=\"prose\"><ul><li>[ ]   </li></ul></div>"],
      ["-[ ] x", "<div class=\"prose\"><p>-[ ] x</p></div>"],
      ["- [y] x", "<div class=\"prose\"><ul><li>[y] x</li></ul></div>"],
      ["- [] x", "<div class=\"prose\"><ul><li>[] x</li></ul></div>"],
      ["- [ ]x", "<div class=\"prose\"><ul><li>[ ]x</li></ul></div>"],
      ["* [x]", "<div class=\"prose\"><ul><li>[x]</li></ul></div>"],
      ["- [[link]] x", "<div class=\"prose\"><ul><li><a class=\"wiki\" data-keyword=\"link\" href=\"/page?title=link\">link</a> x</li></ul></div>"],
      ["- [x](https://e.com) link", "<div class=\"prose\"><ul><li><a href=\"https://e.com\" rel=\"noreferrer noopener\" target=\"_blank\">x</a> link</li></ul></div>"],
      ["- a\n  [ ] b", "<div class=\"prose\"><ul><li>a</li><li>  [ ] b</li></ul></div>"],
      ["[ ] not a list", "<div class=\"prose\"><p>[ ] not a list</p></div>"],
      ["[x] not a list", "<div class=\"prose\"><p>[x] not a list</p></div>"],
      ["para [ ] text", "<div class=\"prose\"><p>para [ ] text</p></div>"],
      ["## Status\n- one\n- two", "<div class=\"prose\"><h3>Status</h3><ul><li>one</li><li>two</li></ul></div>"],
      ["### Title\nsome text\nmore", "<div class=\"prose\"><h4>Title</h4><p>some text\nmore</p></div>"],
      ["Done today:\n- a\n- b", "<div class=\"prose\"><p>Done today:</p><ul><li>a</li><li>b</li></ul></div>"],
      ["- a\n  continued\n## Next\n- b", "<div class=\"prose\"><ul><li>a</li><li>  continued</li></ul><h3>Next</h3><ul><li>b</li></ul></div>"],
      ["- x\n* y\nz", "<div class=\"prose\"><ul><li>x</li><li>y</li><li>z</li></ul></div>"],
      ["# A\n\n- b\n\nc", "<div class=\"prose\"><h2>A</h2><ul><li>b</li></ul><p>c</p></div>"],
      ["a `x\n## [[Secret]]\ny` b", "<div class=\"prose\"><p>a <code>x\n## [[Secret]]\ny</code> b</p></div>"],
      ["intro `x\n- [[Secret]] #31\n` end", "<div class=\"prose\"><p>intro <code>x\n- [[Secret]] #31\n</code> end</p></div>"],
      ["## Title `x\n[[Secret]]` after", "<div class=\"prose\"><p>## Title <code>x\n[[Secret]]</code> after</p></div>"],
      ["before\n`one\n## [[Secret]]\n- [[Other]]\ntwo`\n## [[After]]", "<div class=\"prose\"><p>before\n<code>one\n## [[Secret]]\n- [[Other]]\ntwo</code></p><h3><a class=\"wiki\" data-keyword=\"after\" href=\"/page?title=After\">After</a></h3></div>"],
      ["```\n## not a heading\n- nor a list\n```", "<div class=\"prose\"><pre>## not a heading\n- nor a list</pre></div>"],
      ["```\n| a | b |\n|---|---|\n```", "<div class=\"prose\"><pre>| a | b |\n|---|---|</pre></div>"],
      ["See [[Design]]\n```mermaid\ngraph TD\n  A[\"[[Secret]] #12\"] --> B\n```\nafter #3", "<div class=\"prose\"><p>See <a class=\"wiki\" data-keyword=\"design\" href=\"/page?title=Design\">Design</a></p><figure class=\"diagram\"><pre>graph TD\n  A[&quot;[[Secret]] #12&quot;] --&gt; B</pre><figcaption class=\"diagram-status\">Mermaid diagram — shown as source until it is drawn.</figcaption></figure><p>after <a class=\"issue\" data-keyword=\"#3\" href=\"/page?issue=3\">#3</a></p></div>"],
      [`see [the screenshot](alayashiki-file:${ID}) and ![pic](alayashiki-file:${ID}) and [q](alayashiki-file:local-1)`, "<div class=\"prose\"><p>see <button type=\"button\" class=\"link file\" title=\"Download\" data-file-id=\"0f8fad5b-d9cb-469f-a165-70867728950e\">the screenshot</button> and <span class=\"file-image loading\">pic</span> and <span class=\"file-queued\">q <span class=\"hint\">(not attached — editing the page can fix it)</span></span></p></div>"],
      ["mixed **bold [[b1]]** and `code #20` and #21 | pipe", "<div class=\"prose\"><p>mixed <strong>bold <a class=\"wiki\" data-keyword=\"b1\" href=\"/page?title=b1\">b1</a></strong> and <code>code #20</code> and <a class=\"issue\" data-keyword=\"#21\" href=\"/page?issue=21\">#21</a> | pipe</p></div>"],
      ["[label](https://e.com/a|b) [[real|shown]] #19", "<div class=\"prose\"><p><a href=\"https://e.com/a|b\" rel=\"noreferrer noopener\" target=\"_blank\">label</a> <a class=\"wiki\" data-keyword=\"real\" href=\"/page?title=real\">shown</a> <a class=\"issue\" data-keyword=\"#19\" href=\"/page?issue=19\">#19</a></p></div>"],
      ["##### five\n###### six", "<div class=\"prose\"><p>##### five\n###### six</p></div>"],
      ["> quote\n1. one\n2. two", "<div class=\"prose\"><p>&gt; quote\n1. one\n2. two</p></div>"],
    ]
    for (const [text, html] of fixtures) expect(htmlOf(text), JSON.stringify(text)).toBe(html)
  })
})

describe('tables (#274)', () => {
  // #276 review: a body stored with CRLF line ends, never rewritten.
  it('reads a table written with CRLF line ends as the same table written with LF', () => {
    const lf = '| a | :-: | b |\n|:---|:---:|---:|\n| 1 | [[x|y]] | `c|d` |\n| 2 | 3 |\n\nafter'
    const crlf = lf.replaceAll('\n', '\r\n')
    const drawn = htmlOf(crlf)
    expect(drawn).toContain('<table>')
    expect(drawn).toContain('text-align:center')
    expect(drawn).toContain('text-align:right')
    // Every cell trims its CR away, so the table is the LF one exactly. Only the
    // table: a CRLF blank line is not cut at (`\n{2,}`), as before this change,
    // so the paragraph after it is drawn as it was.
    const table = (html: string) => html.slice(html.indexOf('<table>'), html.indexOf('</table>') + 8)
    expect(table(drawn)).toBe(table(htmlOf(lf)))
    expect(table(drawn)).not.toContain('\r')
  })

  it('still reads a CRLF delimiter row only when it is one, and its tasks at the same offsets', () => {
    expect(htmlOf('| a |\r\n|-x-|\r\n')).not.toContain('<table>')
    expect(htmlOf('| a |\r\n---\r\n')).not.toContain('<table>')
    expect(htmlOf('| a |\r\n| --- |\r\n- [ ] after\r\n')).toContain('<table>')
  })

  it('draws a header, a delimiter row and rows as a table in a scrolling wrapper', () => {
    const html = htmlOf('| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |')
    expect(html).toBe(
      '<div class="prose"><div class="table-wrap"><table>' +
        '<thead><tr><th>a</th><th>b</th></tr></thead>' +
        '<tbody><tr><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></tbody>' +
        '</table></div></div>',
    )
  })

  it('reads the delimiter row with or without outer pipes, short or long, spaced or not', () => {
    for (const body of [
      '| a | b |\n|---|---|\n| 1 | 2 |',
      'a | b\n--- | ---\n1 | 2',
      '| a | b\n|-|-\n| 1 | 2',
      'a | b |\n-|-|\n1 | 2 |',
      '|a|b|\n|  -  |  ------  |\n|1|2|',
      '| a | b |\n|\t---\t|\t---\t|\n| 1 | 2 |',
    ]) {
      expect(tableOf(body), JSON.stringify(body)).toEqual({
        header: ['a', 'b'],
        rows: [['1', '2']],
        align: [null, null],
        hasBody: true,
      })
    }
  })

  it('aligns each column by the colons of its delimiter cell, as an inline style', () => {
    const table = tableOf('| l | c | r | n |\n| :-- | :-: | --: | --- |\n| 1 | 2 | 3 | 4 |')
    expect(table?.align).toEqual(['left', 'center', 'right', null])
    expect(htmlOf('| l | r |\n|:-|-:|\n| 1 | 2 |')).toContain(
      '<tr><td style="text-align:left">1</td><td style="text-align:right">2</td></tr>',
    )
  })

  it('has no body when there are no rows, as in GFM', () => {
    expect(tableOf('| a | b |\n|---|---|')).toEqual({ header: ['a', 'b'], rows: [], align: [null, null], hasBody: false })
  })

  /*
   * GFM drops what a long row has past the last column. Here the last cell
   * keeps it: dropped, a `[[...]]` in it would be indexed and never drawn.
   */
  it('pads a short row with empty cells, and runs a long row\'s last cell to the end of the row', () => {
    expect(tableOf('| a | b | c |\n|---|---|---|\n| 1 |\n| 1 | 2 | 3 | 4 | 5 |\n|  | 2 |')?.rows).toEqual([
      ['1', '', ''],
      ['1', '2', '3 | 4 | 5'],
      ['', '2', ''],
    ])
    const body = '| a | b |\n|---|---|\n| 1 | 2 | [[Past]] | #8 |'
    expect(drawn(body)).toEqual(['past', '#8'])
    expect(extractKeywords(body)).toEqual(['past', '#8'])
  })

  it('reads a cell with the inline rules: links, code, bold, issues and files', () => {
    const html = htmlOf(
      `| what | how |\n|---|---|\n| [[Design|設計]] | **bold** and #12 |\n| \`a|b\` | [shot](alayashiki-file:${ID}) |`,
    )
    expect(html).toContain('<td><a class="wiki" data-keyword="design" href="/page?title=Design">設計</a></td>')
    expect(html).toContain('<td><strong>bold</strong> and <a class="issue" data-keyword="#12" href="/page?issue=12">#12</a></td>')
    expect(html).toContain('<td><code>a|b</code></td>')
    expect(html).toContain(`data-file-id="${ID}">shot</button></td>`)
    expect(tableOf('| a | b |\n|---|---|\n| [[x|y]] | [[p|q|r]] |')?.rows[0]).toHaveLength(2)
  })

  it('draws a cell link to a page known to be unwritten in red', () => {
    expect(htmlOf('| a |\n|---|\n| [[Nowhere]] |', new Set(['nowhere']))).toContain('class="wiki missing"')
  })

  it('reads \\| as a pipe that divides nothing, in code too, and a backslash before it as itself', () => {
    expect(tableOf('| a | b |\n|---|---|\n| x \\| y | `p \\| q` |')?.rows).toEqual([['x | y', '<code>p | q</code>']])
    // `\\|` is a backslash and then a divider, as in GFM.
    expect(tableOf('| a | b |\n|---|---|\n| x \\\\| y |')?.rows).toEqual([['x \\\\', 'y']])
    // No other backslash means anything new.
    expect(tableOf('| a |\n|---|\n| \\* \\` \\[ |')?.rows).toEqual([['\\* \\` \\[']])
  })

  it('links what the index links, [[a\\|b]] included, over a corpus of tables', () => {
    const corpus = [
      '| [[A|a]] | #3 |\n|---|---|\n| [[B]] | `[[C]] | #4` |',
      '| a | b |\n|---|---|\n| [[x\\|y]] | #5 |',
      '| a | b |\n|---|---|\n| [[ |z]] | x|#6 |',
      '| a |\n|---|\n| **[[D]]** |\n| `x\n| [[E]] |\n| y` |',
      'text [[F]]\n| a | b |\n|:-:|--|\n| [[G|g]] | #7 |\n## [[H]]',
    ]
    for (const body of corpus) {
      expect(new Set(drawn(body)), JSON.stringify(body)).toEqual(new Set(extractKeywords(body)))
    }
    expect(drawn('| a |\n|---|\n| [[x\\|y]] |')).toEqual([normalizeName('x\\')])
  })

  /*
   * What is not a table, decided here once. GFM needs a delimiter row of as
   * many cells as the header, straight after it; this renderer asks a little
   * more — a `|` in the delimiter row too, and that it not read as a list item.
   */
  it('is not a table without a delimiter row of as many columns straight after the header', () => {
    expect(shapeOf('| a | b |\n| 1 | 2 |')).toEqual([['p', '| a | b |\n| 1 | 2 |']])
    expect(shapeOf('| a | b |\n|---|\n| 1 | 2 |')).toEqual([['p', '| a | b |\n|---|\n| 1 | 2 |']])
    expect(shapeOf('| a |\n|---|---|')).toEqual([['p', '| a |\n|---|---|']])
    expect(shapeOf('|---|---|')).toEqual([['p', '|---|---|']])
    expect(shapeOf('|---|---|\n|---|---|')).toEqual([['div', '------']])
    expect(shapeOf('| a | b |\n\n|---|---|')).toEqual([
      ['p', '| a | b |'],
      ['p', '|---|---|'],
    ])
    expect(shapeOf('| a | b |\n|-x-|---|')).toEqual([['p', '| a | b |\n|-x-|---|']])
    expect(shapeOf('| a | b |\n| : | --- |')).toEqual([['p', '| a | b |\n| : | --- |']])
  })

  it('takes one column with a pipe in both rows, and leaves --- without one the text it was', () => {
    expect(tableOf('| a |\n| --- |\n| 1 |')?.rows).toEqual([['1']])
    expect(tableOf('a |\n--- |\n1 |')?.rows).toEqual([['1']])
    expect(tableOf('| a\n| ---\n| 1')?.rows).toEqual([['1']])
    expect(shapeOf('| a |\n---')).toEqual([['p', '| a |\n---']])
    expect(shapeOf('a\n---')).toEqual([['p', 'a\n---']])
    // A header of nothing but its edge has no column to align a delimiter with.
    expect(shapeOf('|\n|-|')).toEqual([['p', '|\n|-|']])
  })

  it('leaves a heading, a list item, or a delimiter that reads as one, what it was', () => {
    expect(shapeOf('## a | b\n|---|---|')).toEqual([
      ['h3', 'a | b'],
      ['p', '|---|---|'],
    ])
    expect(shapeOf('- a | b\n|---|---|')).toEqual([['ul', ['a | b', '|---|---|']]])
    expect(shapeOf('a | b\n- | -')).toEqual([
      ['p', 'a | b'],
      ['ul', ['| -']],
    ])
  })

  it('keeps the lines before it a paragraph, and reads what ends it as it would be read anywhere', () => {
    expect(shapeOf('Results:\n| a | b |\n|---|---|\n| 1 | 2 |\nThat is all.')).toEqual([
      ['p', 'Results:'],
      ['div', 'ab12'],
      ['p', 'That is all.'],
    ])
    expect(shapeOf('| a | b |\n|---|---|\n| 1 | 2 |\n## Next\n- one | two\n- three')).toEqual([
      ['div', 'ab12'],
      ['h3', 'Next'],
      ['ul', ['one | two', 'three']],
    ])
    // A list before it ends at its header, as at a heading.
    expect(shapeOf('- one\n| a | b |\n|---|---|\n- two')).toEqual([
      ['ul', ['one']],
      ['div', 'ab'],
      ['ul', ['two']],
    ])
    // A line with a pipe after it is a row, however it looks; one without ends it.
    expect(tableOf('| a |\n|---|\n| 1 |\nb | c\n--|--')?.rows).toEqual([['1'], ['b | c'], ['--|--']])
    expect(shapeOf('| a |\n|---|\n| 1 |\nend\n| b |\n|---|')).toEqual([
      ['div', 'a1'],
      ['p', 'end'],
      ['div', 'b'],
    ])
  })

  it('is drawn beside fences, and not inside one', () => {
    expect(shapeOf('```\nx\n```\n| a | b |\n|---|---|\n| 1 | 2 |\n```\ny\n```')).toEqual([
      ['pre', 'x'],
      ['div', 'ab12'],
      ['pre', 'y'],
    ])
    expect(shapeOf('```\n| a | b |\n|---|---|\n```')).toEqual([['pre', '| a | b |\n|---|---|']])
  })

  /** The rule of #207: a code span that runs across lines is code, and no row is cut out of it. */
  it('does not cut a table out of a code span that runs across lines', () => {
    // Into the delimiter row: no table.
    expect(shapeOf('a | `b\n|---|---|\n` c')).toEqual([['p', 'a | b\n|---|---|\n c']])
    // Out of the header into the row after the delimiter.
    expect(shapeOf('a `b | c\n|---|---|\n| x` | y |').map(([tag]) => tag)).toEqual(['p'])
    // Out of a body row: the table ends before it, and the rest is a paragraph with code in it.
    expect(shapeOf('| a | b |\n|---|---|\n| 1 | 2 |\n| `x | y |\n| [[Z]]` | w |')).toEqual([
      ['div', 'ab12'],
      ['p', '| x | y |\n| [[Z]] | w |'],
    ])
    const body = '| a | b |\n|---|---|\n| `x | y |\n| [[Z]]` | w |'
    expect(drawn(body)).toEqual([])
    expect(extractKeywords(body)).toEqual([])
  })

  it('keys every cell by where it is', () => {
    const root = Markdown({ text: '| [[a]] | b |\n|---|---|\n| `c` | [[d]] |' }) as ReactElement<{ children: ReactElement[] }>
    const wrap = root.props.children[0] as ReactElement<{ className: string; children: ReactElement }>
    expect(wrap.props.className).toBe('table-wrap')
    const [thead, tbody] = (wrap.props.children as ReactElement<{ children: ReactElement[] }>).props.children as ReactElement<{
      children: ReactElement<{ children: ReactElement<{ children: ReactNode[] }>[] }>
      | ReactElement<{ children: ReactElement<{ children: ReactNode[] }>[] }>[]
    }>[]
    const headRow = thead!.props.children as ReactElement<{ children: ReactElement<{ children: ReactNode[] }>[] }>
    const bodyRows = tbody!.props.children as ReactElement<{ children: ReactElement<{ children: ReactNode[] }>[] }>[]
    expect(headRow.props.children.map((cell) => cell.key)).toEqual(['0', '1'])
    expect((headRow.props.children[0]!.props.children[0] as ReactElement).key).toBe('t0-0-h-0-0')
    expect(bodyRows.map((row) => row.key)).toEqual(['0'])
    expect(bodyRows[0]!.props.children.map((cell) => (cell.props.children[0] as ReactElement).key)).toEqual([
      't0-0-0-0-0',
      't0-0-0-1-0',
    ])
  })
})

describe('task lists', () => {
  /** Each item of a body's first list: whether it is a task, ticked or not, and its text. */
  const itemsOf = (text: string) => {
    const root = Markdown({ text }) as ReactElement<{ children: ReactElement<{ children: ReactElement[] }>[] }>
    const list = root.props.children.find((block) => block.type === 'ul')!
    return list.props.children.map((item) => {
      const element = item as ReactElement<{ className?: string; children: ReactNode }>
      if (element.props.className !== 'task') return ['item', textOf(element.props.children)]
      const [box, rest] = element.props.children as [ReactElement<Record<string, unknown>>, ReactNode]
      expect(box.type).toBe('input')
      expect(box.props).toEqual({
        type: 'checkbox',
        checked: box.props.checked,
        disabled: true,
        readOnly: true,
        'aria-label': textOf(rest).trim(),
      })
      return [box.props.checked ? 'done' : 'todo', textOf(rest)]
    })
  }

  it('draws [ ], [x] and [X] at the start of an item as a box that cannot be ticked', () => {
    expect(itemsOf('- [ ] open\n- [x] done\n* [X] also done\n- [ ]\ttabbed')).toEqual([
      ['todo', 'open'],
      ['done', 'done'],
      ['done', 'also done'],
      ['todo', 'tabbed'],
    ])
    expect(htmlOf('- [x] done')).toBe(
      '<div class="prose"><ul><li class="task"><input type="checkbox" disabled="" readOnly="" aria-label="done" checked=""/>done</li></ul></div>',
    )
  })

  it('reads the rest of a task with the inline rules', () => {
    expect(drawn('- [ ] write [[Design]] for #4')).toEqual(['design', '#4'])
    expect(itemsOf('- [x] `code` and **bold**')).toEqual([['done', 'code and bold']])
  })

  it('mixes tasks and plain items in one list', () => {
    expect(itemsOf('- [ ] a\n- b\n- [x] c\n  continued')).toEqual([
      ['todo', 'a'],
      ['item', 'b'],
      ['done', 'c'],
      ['item', '  continued'],
    ])
  })

  it('leaves what is not a task marker the text it was', () => {
    expect(itemsOf('- [ ]\n- [ ]   \n- [y] x\n- [] x\n- [ ]x\n- [x](https://e.com) link\n- [[x]] y\n- a\n  [ ] b')).toEqual([
      ['item', '[ ]'],
      ['item', '[ ]   '],
      ['item', '[y] x'],
      ['item', '[] x'],
      ['item', '[ ]x'],
      ['item', 'x link'],
      ['item', 'x y'],
      ['item', 'a'],
      ['item', '  [ ] b'],
    ])
    expect(shapeOf('-[ ] x')).toEqual([['p', '-[ ] x']])
    expect(shapeOf('[x] not a list')).toEqual([['p', '[x] not a list']])
  })

  it('reads no marker on a line a code span runs into', () => {
    expect(itemsOf('- a `x\n- [ ] y` z')).toEqual([
      ['item', 'a `x'],
      ['item', '[ ] y` z'],
    ])
  })

  it('keys an item\'s content as it was keyed before it could be a task', () => {
    const root = Markdown({ text: '- [ ] [[a]]\n- [[b]]' }) as ReactElement<{ children: ReactElement<{ children: ReactElement[] }>[] }>
    const [task, plain] = root.props.children[0]!.props.children as ReactElement<{ children: ReactNode }>[]
    const [, rest] = task!.props.children as [ReactElement, ReactElement[]]
    expect(rest.map((node) => node.key)).toEqual(['l0-0-0-0'])
    expect((plain!.props.children as ReactElement[]).map((node) => node.key)).toEqual(['l0-0-1-0'])
  })
})

describe('how long a table takes', () => {
  it('draws five thousand rows of ten columns well inside a budget', () => {
    const header = `|${' h |'.repeat(10)}\n|${' :-: |'.repeat(10)}\n`
    const row = '| [[a|b]] | `c|d` | x \\| y | **s** | #12 | e | f | g | h | i |\n'
    const text = header + row.repeat(5_000)
    const started = Date.now()
    const html = htmlOf(text)
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(html.match(/<tr>/g)).toHaveLength(5_001)
  })

  it('reads a single row of two hundred thousand pipes, backslashes, ticks and brackets well inside a budget', () => {
    const noise = '|\\|`|[[|a\\\\|`[[x|y]]|'.repeat(10_000)
    for (const text of [
      `| a | b |\n|---|---|\n${noise}`,
      `${noise}\n|---|---|`,
      `| a |\n|---|\n|${'['.repeat(200_000)}|`,
      `| a |\n|---|\n|${'`|'.repeat(100_000)}`,
      `| a |\n|---|\n|${'\\|'.repeat(100_000)}`,
    ]) {
      const started = Date.now()
      htmlOf(text)
      expect(Date.now() - started, text.slice(0, 40)).toBeLessThan(1_500)
    }
  })

  it('grows with the rows and with the length of a row, not with their square', () => {
    const cost = (text: string) => {
      const started = process.hrtime.bigint()
      Markdown({ text })
      return Number(process.hrtime.bigint() - started) / 1e6
    }
    const ratio = (shape: (n: number) => string) => {
      cost(shape(500))
      // Least of three, each built once: enough to steady a ratio, few enough
      // for a slow CI runner to finish (it timed out at five, three renders each).
      const least = (n: number) => {
        const text = shape(n)
        return Math.min(...Array.from({ length: 3 }, () => cost(text)))
      }
      return least(16_000) / Math.max(least(2_000), 0.01)
    }
    expect(ratio((rows) => `| a | b |\n|---|---|\n${'| `x` | [[y|z]] |\n'.repeat(rows)}`)).toBeLessThan(20)
    expect(ratio((chars) => `| a |\n|---|\n|${'[[a|`|\\|'.repeat(chars / 8)}`)).toBeLessThan(20)
    // Lines that each look like a header and are never followed by a delimiter.
    expect(ratio((lines) => 'a | b\n'.repeat(lines))).toBeLessThan(20)
  }, 30_000)
})

/** Every task box a body draws, with the item it is in, in the order drawn. */
const boxesOf = (node: ReactNode): { box: ReactElement<Record<string, unknown>>; item: ReactElement<Record<string, unknown>> }[] => {
  if (node === null || node === undefined || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(boxesOf)
  const element = node as ReactElement<Record<string, unknown> & { children?: ReactNode }>
  if (element.type === 'li' && element.props.className?.toString().startsWith('task')) {
    const [box] = element.props.children as [ReactElement<Record<string, unknown>>]
    return [{ box, item: element }]
  }
  return boxesOf(element.props.children)
}

describe('task boxes, named (#276 review)', () => {
  it('names each box by what its item says, as words', () => {
    const body = [
      '- [ ] read [[Design|the design]] and #12',
      '- [x] `code` and **bold** and [a link](https://e.com/x)',
      `- [ ] attach [the shot](alayashiki-file:${ID}) ![a picture](alayashiki-file:${ID})`,
    ].join('\n')
    expect(boxesOf(Markdown({ text: body })).map(({ box }) => box.props['aria-label'])).toEqual([
      'read the design and #12',
      'code and bold and a link',
      'attach the shot a picture',
    ])
  })

  it('is named the same way where it can be pressed', () => {
    const [only] = boxesOf(Markdown({ text: '- [ ] write **it**', onToggleTask: () => {} }))
    expect(only!.box.props['aria-label']).toBe('write it')
  })
})

describe('task boxes that can be pressed (#276)', () => {
  it('can be pressed only when the caller says what pressing does', () => {
    const [still] = boxesOf(Markdown({ text: '- [ ] a' }))
    expect(still!.box.props.disabled).toBe(true)
    expect(still!.box.props.onChange).toBeUndefined()
    const pressed: unknown[] = []
    const [live] = boxesOf(Markdown({ text: '- [ ] a', onToggleTask: (task) => pressed.push(task) }))
    expect(live!.box.props.disabled).toBe(false)
    expect(live!.box.props.readOnly).toBeUndefined()
    ;(live!.box.props.onChange as () => void)()
    expect(pressed).toEqual([{ offset: 2, checked: false }])
  })

  it('finds each task where its [ is in the body, wherever in the body it is', () => {
    const body = [
      'intro [x] not a task',
      '',
      '## Heading',
      '- [ ] first',
      '- plain',
      '* [X] second',
      '  - [ ] continuation',
      '',
      '```',
      '- [ ] in a fence',
      '```',
      '| a | b |',
      '|---|---|',
      '| - [ ] | x |',
      '- [x] after the table',
      '',
      '',
      '',
      '~~~md',
      '- [x] tilde fence',
      '~~~',
      'text',
      '-   [ ]   spaced',
    ].join('\n')
    const pressed: { offset: number; checked: boolean }[] = []
    const boxes = boxesOf(Markdown({ text: body, onToggleTask: (task) => pressed.push(task) }))
    for (const { box } of boxes) (box.props.onChange as () => void)()
    expect(pressed.map(({ offset }) => body.slice(offset, offset + 3))).toEqual(['[ ]', '[X]', '[x]', '[ ]'])
    expect(pressed.map(({ checked }) => checked)).toEqual([false, true, true, false])
    expect(pressed.map(({ offset }) => body.slice(offset).split('\n')[0])).toEqual([
      '[ ] first',
      '[X] second',
      '[x] after the table',
      '[ ]   spaced',
    ])
  })

  it('finds them the same with CRLF line endings', () => {
    const body = 'a\r\n\r\n- [ ] one\r\n- [x] two\r\n'
    const pressed: number[] = []
    for (const { box } of boxesOf(Markdown({ text: body, onToggleTask: ({ offset }) => pressed.push(offset) }))) {
      ;(box.props.onChange as () => void)()
    }
    expect(pressed.map((offset) => body.slice(offset, offset + 3))).toEqual(['[ ]', '[x]'])
  })

  it('draws the task being saved as asked, marked as waiting, and holds every box until it answers', () => {
    const text = '- [ ] one\n- [x] two'
    const boxes = boxesOf(Markdown({ text, onToggleTask: () => {}, pendingTask: 2 }))
    expect(boxes.map(({ box }) => [box.props.checked, box.props.disabled])).toEqual([
      [true, true],
      [true, true],
    ])
    expect(boxes.map(({ item }) => [item.props.className, item.props['aria-busy']])).toEqual([
      ['task pending', true],
      ['task', undefined],
    ])
    const held = boxesOf(Markdown({ text, onToggleTask: () => {}, tasksDisabled: true }))
    expect(held.map(({ box }) => [box.props.checked, box.props.disabled])).toEqual([
      [false, true],
      [true, true],
    ])
  })

  it('leaves everything that is not a task as it was, a press handler given or not', () => {
    for (const text of ['a | b', '## Status\n- one\n- two', '| a |\n|---|\n| 1 |', '- [y] x\n- [ ]']) {
      expect(renderToStaticMarkup(createElement(Markdown, { text, onToggleTask: () => {} }))).toBe(htmlOf(text))
    }
  })
})
