import { createElement } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { normalizeName } from '../../amplify/shared/keys'
import { extractKeywords } from '../../amplify/shared/wikitext'
import { Markdown } from './markdown'
import { toggleTask } from './task-toggle'

/*
 * The renderer is GFM (`react-markdown` and `remark-gfm`, #277) with this
 * workspace's own links, files, diagrams and task boxes on top. What is
 * asserted here is those, and that GFM's own rules are the ones a reader
 * gets: not the old hand-written renderer's, whose fixtures went with it.
 *
 * This file is a `.test.ts`, as the suite's `include` asks, so elements are
 * written as `createElement` rather than JSX.
 */

/** A body as the markup a reader's browser is handed. */
const htmlOf = (text: string, missing?: ReadonlySet<string>): string =>
  renderToStaticMarkup(createElement(Markdown, { text, missing }))

/**
 * Everything a rendered body links into the workspace, in the order drawn.
 *
 * `Markdown` calls no hooks, so it can be called as a function and its tree
 * walked as it is: each `[[...]]` and `#12` is an element carrying the
 * keyword it links as `data-keyword`.
 */
const linkedFrom = (node: ReactNode): string[] => {
  if (node === null || node === undefined || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(linkedFrom)
  const element = node as ReactElement<{ children?: ReactNode; 'data-keyword'?: string }>
  const own = element.props['data-keyword']
  return [...(own === undefined ? [] : [own]), ...linkedFrom(element.props.children)]
}

const drawn = (text: string): string[] => linkedFrom(Markdown({ text }))

/** Every element of a given intrinsic type a body draws, in order. */
const elementsOf = (node: ReactNode, type: string): ReactElement<Record<string, unknown>>[] => {
  if (node === null || node === undefined || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap((child) => elementsOf(child, type))
  const element = node as ReactElement<Record<string, unknown> & { children?: ReactNode }>
  return [...(element.type === type ? [element] : []), ...elementsOf(element.props.children, type)]
}

describe('links into the workspace', () => {
  it('draws [[target|label]] to the target, showing the label', () => {
    expect(htmlOf('see [[Design|設計]] here')).toContain(
      '<a class="wiki" data-keyword="design" href="/page/Design">設計</a>',
    )
    expect(htmlOf('[[Design]]')).toContain('<a class="wiki" data-keyword="design" href="/page/Design">Design</a>')
    // The label may hold its own bars; only the first one divides.
    expect(htmlOf('[[a|b|c]]')).toContain('href="/page/a">b|c</a>')
    // An empty label shows the target.
    expect(htmlOf('[[g|]]')).toContain('href="/page/g">g</a>')
  })

  it('shows a title with parents as a page heading reads, unless a label is written (#319)', () => {
    const title = 'プロジェクト/サイト制作／トップページ'
    const html = htmlOf(`[[${title}]]`, new Set([normalizeName(title)]))
    // One link, its address and keyword as before, its words the title as written.
    expect(html.match(/<a /g)).toHaveLength(1)
    expect(html).toContain(`<a class="wiki missing" data-keyword="${normalizeName(title)}" href="/page/`)
    expect(html).toContain('<span class="wiki-parents">プロジェクト/サイト制作／</span><span class="wiki-name">トップページ</span></a>')
    expect(drawn(`[[${title}]]`)).toEqual([normalizeName(title)])
    // An empty label falls back to the target, drawn the same way.
    expect(htmlOf('[[a/b|]]')).toContain('<span class="wiki-parents">a/</span><span class="wiki-name">b</span></a>')
    // A label is shown as written, even when it says the target itself.
    expect(htmlOf('[[a/b|a/b]]')).toContain('href="/page/a/b">a/b</a>')
    expect(htmlOf('[[a/b|B]]')).toContain('href="/page/a/b">B</a>')
    // A blank segment means the slashes are the name's, as in the sidebar.
    expect(htmlOf('[[a//b]]')).not.toContain('wiki-parents')
    // Ordinary links, issue references and code are as they were.
    expect(htmlOf('[a/b](https://e.com/a/b) #12 `[[a/b]]`')).not.toContain('wiki-parents')
    // Read out, and listed under a task, as the whole title.
    expect(elementsOf(Markdown({ text: '- [ ] see [[a/b]]' }), 'input')[0]!.props['aria-label']).toBe('see a/b')
  })

  it('links only what fits on one line with no bracket inside', () => {
    for (const body of ['[[a\nb]]', '[[a[b]]', '[[a]b]]', '[[ ]]', '[[|label]]']) {
      expect(drawn(body), JSON.stringify(body)).toEqual([])
    }
    // The innermost pair that closes is the link, as the index reads it.
    expect(drawn('[[[a]]]')).toEqual(['a'])
  })

  it('reads #12 as the index does', () => {
    expect(htmlOf('#12')).toContain('<a class="issue" data-keyword="#12" href="/page?issue=12">#12</a>')
    expect(htmlOf('see #012.')).toContain('<a class="issue" data-keyword="#12" href="/page?issue=12">#012</a>')
    expect(drawn('#0 and #00')).toEqual([])
    expect(drawn('#123456789')).toEqual(['#123456789'])
    expect(drawn('#1234567890')).toEqual([])
    expect(drawn('page#12 x.html#12 /#12 https://e.com/#12')).toEqual([])
    expect(drawn('(#12) あ#3 -#4')).toEqual(['#12', '#3', '#4'])
    // A link's own text is not looked into for references.
    expect(drawn('[[#12]]')).toEqual(['#12'])
    expect(drawn('[[about #12]]')).toEqual(['about #12'])
  })

  it('links nothing inside code', () => {
    expect(drawn('`[[a]] #12`')).toEqual([])
    expect(drawn('```\n[[a]]\n\n#12\n```')).toEqual([])
    expect(drawn('~~~md\n[[a]]\n~~~\n[[b]]')).toEqual(['b'])
    // A span of two backticks holding one is code, as the index has it.
    expect(drawn('`` a`[[x]]`b ``')).toEqual([])
  })

  it('reads links wherever GFM leaves text: bold, headings, quotes, lists at any depth, table cells', () => {
    expect(drawn('**[[a]] and #3**')).toEqual(['a', '#3'])
    expect(drawn('## About [[b]]')).toEqual(['b'])
    expect(drawn('> see [[c]]')).toEqual(['c'])
    expect(drawn('- one\n  - two [[d]]\n    1. three #4')).toEqual(['d', '#4'])
    expect(drawn('| a |\n|---|\n| [[e]] |')).toEqual(['e'])
  })

  it('draws a link to a page known to be unwritten in red', () => {
    const html = htmlOf('[[A]] [[B]]', new Set(['a']))
    expect(html).toContain('<a class="wiki missing" data-keyword="a"')
    expect(html).toContain('<a class="wiki" data-keyword="b"')
    expect(htmlOf('| a |\n|---|\n| [[Nowhere]] |', new Set(['nowhere']))).toContain('class="wiki missing"')
  })

  it('carries every title there is, . and .. included', () => {
    const html = htmlOf('[[.]] [[..]]')
    expect(html).toContain('href="/page?title=."')
    expect(html).toContain('href="/page?title=.."')
  })

  /**
   * The property the grammar is written for: what a reader can follow from a
   * page is what the page is listed under. A body here that draws a link the
   * index does not have — or the other way round — is a backlink list that
   * disagrees with the page it lists. Over ordinary bodies, the two agree.
   */
  it('draws exactly the keywords the index reads, over a corpus', () => {
    const corpus = [
      '',
      'plain text with no links',
      '# Design\n\nSee [[Design|設計]] and [[ design ]] and [[DESIGN]].',
      'Fixes #12, see #012 and #0 and #1234567890.',
      'page#12 x.html#12 /#12 a#1 (#2) [#3] あ#4',
      '[[a]] `[[b]]` ``[[c]]`` **[[d]]** **#5**',
      '```\n[[in code]]\n\n#6 still code\n```\n[[after]]',
      'text\n```js\n[[fenced without a blank line]]\n```\n#7',
      '~~~\n[[tilde]]\n~~~~\n#8',
      '````\n```\n[[still in]]\n````\n[[out]]',
      '```\nunclosed [[x]] #9',
      '- [[item one]]\n  - #10 nested\n    1. [[deep]]\n- `#11`',
      '## Heading with [[link]] and #13\n\n### #14',
      '[[a\nb]] [[c[d]] [[e]f]] [[ ]] [[|x]] [[g|]]',
      '[[#15]] [[#016]] [[x #17]] #18',
      '[[[nested]]] [[x]]] ]]y[[',
      '[label](https://e.com/a) [[real]] #19',
      '[[.]] [[..]] [[ . ]]',
      'mixed **bold [[b1]]** and `code #20` and #21',
      '> quoted [[q]] and #22',
      'text ~~[[struck]]~~ *[[em]]* _#23_',
      '| [[A|a]] | #3 |\n|---|---|\n| [[B]] | `#4` |',
      'Results:\n\n| a | b |\n|:-:|--|\n| [[G|g]] | #24 |\n\n## [[H]]',
      '- [ ] write [[Design]] for #25\n- [x] done',
      '[[a`b]] and <b>[[html]]</b> #26',
      '> ~~~\n> [[example]]\n> ~~~\n[[outside]]',
      '| col |\n| --- |\n| `[[a|b]]` |',
      '[see #12](https://e.com)',
      '[go to [[x]]](https://e.com)',
      '[[a]](https://e.com)',
      '[[a *b* c]]',
      'para\n\n    [[indented]]',
      '`a\n\n[[x]]`',
      '&#35;12',
    ]
    for (const body of corpus) {
      expect(new Set(drawn(body)), JSON.stringify(body)).toEqual(new Set(extractKeywords(body)))
    }
  })


})

describe('GFM, as a reader gets it', () => {
  it('keeps URLs and Markdown punctuation inside wiki links', () => {
    for (const title of ['url:https://example.com/x', 'ishinao@example.com', '2*3*4', 'a~~b~~']) {
      const body = `[[${title}]]`
      expect(drawn(body)).toEqual([title])
      expect(extractKeywords(body)).toEqual([title])
    }
  })

  it('nests lists, unordered and ordered, at any depth (#288)', () => {
    const html = htmlOf('- one\n  - two\n    1. three\n    2. four\n- five')
    expect(html).toMatch(/<ul>\s*<li>one\s*<ul>\s*<li>two\s*<ol>\s*<li>three<\/li>\s*<li>four<\/li>\s*<\/ol>\s*<\/li>\s*<\/ul>\s*<\/li>\s*<li>five<\/li>\s*<\/ul>/)
  })

  it('starts an ordered list where it was numbered from', () => {
    expect(htmlOf('3. c\n4. d')).toContain('<ol start="3">')
  })

  it('draws a heading one level down, since a page’s title is its h1', () => {
    expect(htmlOf('# A')).toContain('<h2>A</h2>')
    expect(htmlOf('## B')).toContain('<h3>B</h3>')
    expect(htmlOf('##### E')).toContain('<h6>E</h6>')
    expect(htmlOf('###### F')).toContain('<h6>F</h6>')
    expect(htmlOf('## Status\n- one\n- two')).toMatch(/<h3>Status<\/h3>\s*<ul>/)
  })

  it('draws quotations, emphasis and strikethrough — two tildes, not one', () => {
    expect(htmlOf('> quoted')).toMatch(/<blockquote>\s*<p>quoted<\/p>\s*<\/blockquote>/)
    expect(htmlOf('*em* and **strong** and ~~gone~~')).toContain('<em>em</em> and <strong>strong</strong> and <del>gone</del>')
    // A single tilde is how a range is written: 3~5日 is not struck through.
    expect(htmlOf('3~5日 and 7~9日')).not.toContain('<del>')
  })

  it('links a bare web address, as GitHub does, and only to the web', () => {
    expect(htmlOf('see https://e.com/x here')).toContain(
      '<a href="https://e.com/x" rel="noreferrer noopener">https://e.com/x</a>',
    )
    // An email address is not a mailto: link here, only its words.
    expect(htmlOf('write to a@e.com')).not.toContain('<a')
  })

  it('draws code as GFM does, a fence as a block and a span inline', () => {
    expect(htmlOf('```js\nconst a = 1\n```')).toContain('<pre><code class="language-js">const a = 1\n</code></pre>')
    expect(htmlOf('a `b` c')).toContain('<p>a <code>b</code> c</p>')
  })
})

describe('what is never drawn as markup', () => {
  it('shows HTML as the text it is, inline and as a block', () => {
    for (const body of ['<script>alert(1)</script>', 'a <img src=x onerror=alert(1)> b', '<div>\n\n[[x]]\n\n</div>']) {
      const html = htmlOf(body)
      expect(html, body).not.toMatch(/<script|<img|<div>/)
    }
    expect(htmlOf('a <b>bold</b> c')).toContain('a &lt;b&gt;bold&lt;/b&gt; c')
    expect(htmlOf('<script>alert(1)</script>')).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
  })

  it('shows an SVG written in a Markdown page as text: a body is never read as a drawing for looking like one (#339)', () => {
    const html = htmlOf('<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>')
    expect(html).not.toMatch(/<svg|<rect/)
    expect(html).toContain('&lt;svg viewBox=')
  })

  it('links only http(s), and leaves the words of any other link as text', () => {
    for (const body of [
      '[a](javascript:alert(1))',
      '[a](data:text/html,x)',
      '[a](ftp://e.com)',
      '[a](/relative)',
      '[a](#anchor)',
      '[a](mailto:x@e.com)',
      '<mailto:x@e.com>',
      '[a](HTTPS://e.com)',
    ]) {
      const html = htmlOf(body)
      expect(html, body).not.toContain('<a')
      expect(html, body).not.toContain('href')
    }
    expect(htmlOf('[a](javascript:alert(1))')).toContain('<p>a</p>')
  })

  it('opens an external link in the same tab without a referrer', () => {
    expect(htmlOf('[go](https://example.com/a)')).toContain(
      '<a href="https://example.com/a" rel="noreferrer noopener">go</a>',
    )
  })

  it('never makes a reader fetch an image somebody linked: it is a link to it', () => {
    const html = htmlOf('![a cat](https://example.com/cat.png)')
    expect(html).not.toContain('<img')
    expect(html).toContain('<a href="https://example.com/cat.png" rel="noreferrer noopener">a cat</a>')
    expect(htmlOf('![x](javascript:alert(1))')).not.toMatch(/<img|<a/)
  })

  it('draws a footnote as the marks it was written with, with no ids or # links', () => {
    const html = htmlOf('text[^1]\n\n[^1]: the note')
    expect(html).not.toMatch(/ id=|href="#/)
    expect(html).toContain('[^1]')
    expect(html).toContain('the note')
  })
})

describe('tables', () => {
  it('draws a table in a scrolling wrapper, aligned by its delimiter row', () => {
    const html = htmlOf('| l | c | r | n |\n| :-- | :-: | --: | --- |\n| 1 | 2 | 3 | 4 |')
    expect(html).toContain('<div class="table-wrap"><table>')
    expect(html).toContain('<th style="text-align:left">l</th>')
    expect(html).toContain('<th style="text-align:center">c</th>')
    expect(html).toContain('<td style="text-align:right">3</td>')
    expect(html).toContain('<td>4</td>')
  })

  it('keeps [[target|label]] one cell: its | divides nothing', () => {
    const html = htmlOf('| what | how |\n|---|---|\n| [[Design|設計]] | [[p|q|r]] |')
    expect(html).toContain('<td><a class="wiki" data-keyword="design" href="/page/Design">設計</a></td>')
    expect(html).toContain('<td><a class="wiki" data-keyword="p" href="/page/p">q|r</a></td>')
    expect(html.match(/<td/g)).toHaveLength(2)
  })

  it('keeps a body that uses a private-use character itself as it was', () => {
    // The stand-in for `|` is one the body does not hold.
    expect(htmlOf(' and [[a|b]]')).toContain('<p> and <a class="wiki" data-keyword="a" href="/page/a">b</a></p>')
  })

  it('reads a table written with CRLF line ends as the same table written with LF', () => {
    const lf = '| a | b |\n|:---|---:|\n| [[x|y]] | 2 |'
    expect(htmlOf(lf.replaceAll('\n', '\r\n'))).toBe(htmlOf(lf))
  })
})

/**
 * Mermaid fences (#253): drawn by `MermaidDiagram`, every other fence as the
 * code block it is. Before the frame answers, the diagram is its source, so
 * the markup says which a fence became.
 */
describe('Mermaid fences', () => {
  const isDiagram = (html: string) => html.includes('<figure class="diagram">')

  it('draws a fence whose info string is mermaid as a diagram of its body', () => {
    const html = htmlOf('```mermaid\ngraph TD\n  A --> B\n```')
    expect(isDiagram(html)).toBe(true)
    expect(html).toContain('<pre>graph TD\n  A --&gt; B</pre>')
  })

  it('reads the first word of the info string, in any case, with either fence character', () => {
    for (const fence of ['```Mermaid', '```MERMAID', '``` mermaid', '```mermaid title="x"', '~~~mermaid']) {
      const close = fence.startsWith('~') ? '~~~' : '```'
      expect(isDiagram(htmlOf(`${fence}\ngraph LR\n${close}`)), fence).toBe(true)
    }
  })

  it('leaves every other fence the code block it was', () => {
    for (const fence of ['```', '```js', '```mermaidx', '```text mermaid', '~~~']) {
      const close = fence.startsWith('~') ? '~~~' : '```'
      const html = htmlOf(`${fence}\ngraph TD\n${close}`)
      expect(isDiagram(html), fence).toBe(false)
      expect(html, fence).toContain('<pre><code')
    }
  })

  it('links nothing inside a diagram, as the index reads it as code, and hands its source over as text', () => {
    const body = 'See [[Design]]\n```mermaid\ngraph TD\n  A["[[Secret]] #12"] --> B\n```\nafter #3'
    expect(new Set(drawn(body))).toEqual(new Set(extractKeywords(body)))
    expect(drawn(body)).not.toContain(normalizeName('Secret'))
    const hostile = 'graph TD\n  A["<img src=x onerror=alert(1)>"] --> B'
    expect(htmlOf(`\`\`\`mermaid\n${hostile}\n\`\`\``)).not.toContain('<img')
  })
})

describe('task lists', () => {
  it('draws [ ], [x] and [X] at the start of an item as a box that cannot be ticked', () => {
    expect(htmlOf('- [x] done')).toContain(
      '<li class="task"><input type="checkbox" disabled="" readOnly="" aria-label="done" checked=""/>done</li>',
    )
    const boxes = elementsOf(Markdown({ text: '- [ ] open\n- [x] done\n* [X] also\n- plain' }), 'input')
    expect(boxes.map((box) => [box.props.checked, box.props.disabled, box.props.readOnly])).toEqual([
      [false, true, true],
      [true, true, true],
      [true, true, true],
    ])
  })

  it('draws a task in a nested list, an ordered list and a loose list', () => {
    expect(elementsOf(Markdown({ text: '- a\n  - [ ] b\n    1. [x] c\n\n- [ ] d\n\n  more' }), 'input')).toHaveLength(3)
  })

  it('leaves what is not a task marker the text it was', () => {
    for (const body of ['- [ ]', '- [y] x', '- [] x', '- [ ]x', '[ ] not a list', 'para [ ] text', '- [x](https://e.com) link']) {
      expect(htmlOf(body), body).not.toContain('<input')
    }
  })

  it('names each box by what its item says, as words', () => {
    const ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
    const body = [
      '- [ ] read [[Design|the design]] and #12',
      '- [x] `code` and **bold** and [a link](https://e.com/x)',
      `- [ ] attach [the shot](alayashiki-file:${ID}) ![a picture](alayashiki-file:${ID})`,
      '- [ ] parent\n  - [ ] child',
    ].join('\n')
    expect(elementsOf(Markdown({ text: body }), 'input').map((box) => box.props['aria-label'])).toEqual([
      'read the design and #12',
      'code and bold and a link',
      'attach the shot a picture',
      'parent',
      'child',
    ])
  })
})

describe('task boxes that can be pressed (#276)', () => {
  /** Presses every box a body draws, in order, and says what each press asked for. */
  const press = (text: string) => {
    const pressed: { offset: number; checked: boolean }[] = []
    for (const box of elementsOf(Markdown({ text, onToggleTask: (task) => pressed.push(task) }), 'input')) {
      ;(box.props.onChange as () => void)()
    }
    return pressed
  }

  it('can be pressed only when the caller says what pressing does', () => {
    const [still] = elementsOf(Markdown({ text: '- [ ] a' }), 'input')
    expect(still!.props.disabled).toBe(true)
    expect(still!.props.onChange).toBeUndefined()
    const [live] = elementsOf(Markdown({ text: '- [ ] a', onToggleTask: () => {} }), 'input')
    expect(live!.props.disabled).toBe(false)
    expect(live!.props.readOnly).toBeUndefined()
    expect(press('- [ ] a')).toEqual([{ offset: 2, checked: false }])
  })

  /*
   * The whole of why a box may be pressed at all: the offset is the `[` of
   * the marker in the body as stored, so `toggleTask` flips that box and no
   * other — at any depth, in any kind of list, after fences and tables.
   */
  it('finds each task where its [ is in the body, wherever in the body it is', () => {
    const body = [
      'intro [x] not a task',
      '',
      '- [ ] first',
      '  - [x] nested',
      '    1. [ ] ordered deep',
      '- plain',
      '',
      '```',
      '- [ ] in a fence',
      '```',
      '',
      '| a | b |',
      '|---|---|',
      '| - [ ] | x |',
      '',
      '2) [X] ordered paren',
      '',
      '> - [ ] quoted',
      '',
      '* [ ] [ ] two',
      '+   [x]   spaced',
    ].join('\n')
    const pressed = press(body)
    expect(pressed.map(({ offset }) => body.slice(offset).split('\n')[0])).toEqual([
      '[ ] first',
      '[x] nested',
      '[ ] ordered deep',
      '[X] ordered paren',
      '[ ] quoted',
      '[ ] [ ] two',
      '[x]   spaced',
    ])
    expect(pressed.map(({ checked }) => checked)).toEqual([false, true, false, true, false, false, true])
    for (const { offset, checked } of pressed) {
      const flipped = toggleTask(body, offset, checked)
      expect(flipped).not.toBeNull()
      // One box changed, nothing else: the rest of the body is as it was.
      expect(flipped!.slice(0, offset)).toBe(body.slice(0, offset))
      expect(flipped!.slice(offset + 3)).toBe(body.slice(offset + 3))
    }
  })

  it('finds them the same with CRLF line endings, and leaves the CRs alone', () => {
    const body = 'a\r\n\r\n- [ ] one\r\n  - [x] two\r\n1. [ ] three\r\n'
    const pressed = press(body)
    expect(pressed.map(({ offset }) => body.slice(offset, offset + 3))).toEqual(['[ ]', '[x]', '[ ]'])
    expect(toggleTask(body, pressed[1]!.offset, true)).toBe('a\r\n\r\n- [ ] one\r\n  - [ ] two\r\n1. [ ] three\r\n')
  })

  it('finds them in a table body too, when a [[a|b]] stands in a cell before them', () => {
    const body = '| [[a|b]] | c |\n|---|---|\n| 1 | 2 |\n\n- [ ] after'
    expect(press(body).map(({ offset }) => body.slice(offset, offset + 3))).toEqual(['[ ]'])
  })

  it('draws the task being saved as asked, marked as waiting, and holds every box until it answers', () => {
    const text = '- [ ] one\n- [x] two'
    const shown = Markdown({ text, onToggleTask: () => {}, pendingTask: 2 })
    expect(elementsOf(shown, 'input').map((box) => [box.props.checked, box.props.disabled])).toEqual([
      [true, true],
      [true, true],
    ])
    expect(elementsOf(shown, 'li').map((item) => [item.props.className, item.props['aria-busy']])).toEqual([
      ['task pending', true],
      ['task', undefined],
    ])
    const held = Markdown({ text, onToggleTask: () => {}, tasksDisabled: true })
    expect(elementsOf(held, 'input').map((box) => [box.props.checked, box.props.disabled])).toEqual([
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

/*
 * How long a body takes, as a ratio and not as a duration: a duration cannot
 * tell a quadratic scan from a loaded machine. Eight times the input is what
 * separates them — linear is about eight, the square sixty-four. The least of
 * several runs of each, since a pause on a shared CI runner only ever adds
 * time. These are the inputs that were quadratic in renderers before this one:
 * runs of unclosed `[`, `[[` and `#`, which a member can save and every reader
 * then pays for.
 */
describe('how long a body takes', () => {
  const ratio = (shape: (chars: number) => string) => {
    const cost = (text: string) => {
      const started = process.hrtime.bigint()
      Markdown({ text })
      return Number(process.hrtime.bigint() - started) / 1e6
    }
    cost(shape(1_000))
    const least = (chars: number) => {
      const text = shape(chars)
      return Math.min(...Array.from({ length: 3 }, () => cost(text)))
    }
    return least(80_000) / Math.max(least(10_000), 0.01)
  }

  it('grows with the input rather than with its square', () => {
    expect(ratio((chars) => '['.repeat(chars))).toBeLessThan(20)
    expect(ratio((chars) => `${'[a'.repeat(chars / 2)}]`)).toBeLessThan(20)
    expect(ratio((chars) => '[['.repeat(chars / 2))).toBeLessThan(20)
    expect(ratio((chars) => `[[${'a'.repeat(chars)}`)).toBeLessThan(20)
    expect(ratio((chars) => '#'.repeat(chars))).toBeLessThan(20)
  }, 60_000)

  it('renders a long page of links within a practical budget', () => {
    const started = Date.now()
    Markdown({ text: '[[a|b]] #1 '.repeat(80_000 / 11) })
    expect(Date.now() - started).toBeLessThan(5_000)
  }, 30_000)

  it('draws two thousand rows of ten columns well inside a budget', () => {
    const header = `|${' h |'.repeat(10)}\n|${' :-: |'.repeat(10)}\n`
    const row = '| [[a|b]] | `c` | x \\| y | **s** | #12 | e | f | g | h | i |\n'
    const started = Date.now()
    const html = htmlOf(header + row.repeat(2_000))
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(html.match(/<tr>/g)).toHaveLength(2_001)
  }, 30_000)
})
