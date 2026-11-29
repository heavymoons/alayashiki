import { describe, expect, it } from 'vitest'

import { normalizeName } from '../keys'
import { utf8ByteLength } from '../content'
import { SUPPORTED_LOCALES } from '../decisions'
import { extractKeywords, keywordRefusal } from '../wikitext'
import { DEFAULT_SEED_LOCALE, SEED_PAGES, SEED_SETS } from './index'

const JA = SEED_SETS.ja
const EN = SEED_SETS.en

/**
 * The seed pages, as the rules that will write them see them.
 *
 * Each is written by `createPage`, which refuses a title or a body the page
 * rules refuse — and a seed refused is a seeding that never finishes, on every
 * connection. So the rules are checked here, where a bad seed fails a test,
 * rather than in a workspace, where it fails quietly into a log.
 */
describe.each(SUPPORTED_LOCALES.map((locale) => [locale] as const))('the %s seed set (#174)', (locale) => {
  const set = SEED_SETS[locale]
  const titles = new Set(set.map((page) => normalizeName(page.title)))
  const home = set[0]!

  it('has eight pages, Home first, under the titles the server and the screens read', () => {
    expect(set).toHaveLength(8)
    expect(home.title).toBe('Home')
    expect(set.map((page) => page.title)).toContain('Template:issue')
    expect(new Set(set.map((page) => normalizeName(page.title))).size).toBe(8)
  })

  it('keeps Home well inside what initialize can deliver, and under the 3 KB the guide reviews at', () => {
    expect(utf8ByteLength(home.content)).toBeLessThan(3 * 1024)
  })

  it('has bodies the page rules accept', () => {
    for (const page of set) {
      expect({ title: page.title, refused: keywordRefusal(extractKeywords(page.content)) }).toEqual({
        title: page.title,
        refused: null,
      })
    }
  })

  it('links only its own titles, so no example and no other language leaks into the index', () => {
    for (const page of set) {
      const stray = extractKeywords(page.content).filter((keyword) => !titles.has(keyword))
      expect({ title: page.title, stray }).toEqual({ title: page.title, stray: [] })
    }
  })

  it('leads from Home to all the others', () => {
    const linked = new Set(extractKeywords(home.content))
    for (const page of set.slice(1)) expect(linked).toContain(normalizeName(page.title))
  })

  it('keeps every page well short of the size its rules ask pages to stay under', () => {
    for (const page of set) expect(utf8ByteLength(page.content)).toBeLessThan(30 * 1024)
  })
})

/**
 * The two sets are one set of pages in two languages (#174): the same eight
 * roles in the same order, each page linking the same pages as its
 * counterpart — read through the pairing of titles — and saying the same
 * things the server enforces. A translation that dropped a link, or a section,
 * would leave one language's workspaces with less than the other's.
 */
describe('the English and Japanese sets', () => {
  const pairs = new Map(EN.map((page, index) => [normalizeName(page.title), normalizeName(JA[index]!.title)]))

  it('link the same pages, page for page', () => {
    for (const [index, en] of EN.entries()) {
      const translated = extractKeywords(en.content).map((keyword) => pairs.get(keyword) ?? keyword)
      expect({ title: en.title, links: new Set(translated) }).toEqual({
        title: en.title,
        links: new Set(extractKeywords(JA[index]!.content)),
      })
    }
  })

  it('have the same sections, page for page', () => {
    const headings = (content: string) => content.split('\n').filter((line) => /^#{1,6} /.test(line)).length
    for (const [index, en] of EN.entries()) {
      expect({ title: en.title, headings: headings(en.content) }).toEqual({
        title: en.title,
        headings: headings(JA[index]!.content),
      })
    }
  })

  it('show the same code, page for page: tool names, fields, prefixes and examples are not translated', () => {
    const tokens = (content: string) =>
      [...content.matchAll(/`([^`\n]+)`/g)]
        .map((match) => match[1]!)
        .filter((token) => /^[\x20-\x7e]+$/.test(token))
        .sort()
    for (const [index, en] of EN.entries()) {
      const ja = JA[index]!
      expect({ title: en.title, code: tokens(en.content).filter((token) => tokens(ja.content).includes(token)) }).toEqual({
        title: en.title,
        code: tokens(ja.content),
      })
    }
  })

  it('default to English, which is what SEED_PAGES is', () => {
    expect(DEFAULT_SEED_LOCALE).toBe('en')
    expect(SEED_PAGES).toBe(EN)
  })
})

describe('the Japanese seed pages', () => {
  it('are the five #117 §5.1 names and the table-of-contents guide (#169), Home first', () => {
    expect(JA.map((page) => page.title)).toEqual([
      'Home',
      '規約',
      'サーバが決めていること',
      'Template:issue',
      'Template:主題',
      '目次の育て方',
      'プロジェクト',
      'メモ',
    ])
  })

  it('keep Home short, since every agent that starts work here reads all of it', () => {
    // Since #216 Home is read with read_page at the start of work rather than
    // handed over with the connection; under 4 KiB is what the editor warns past.
    const home = JA.find((page) => page.title === 'Home')!
    expect(utf8ByteLength(home.content)).toBeLessThan(4 * 1024)
    // And under the 3 KB the guide gives as the point to review it at (#169):
    // a seed that starts past its own threshold tells the reader to fix it.
    expect(utf8ByteLength(home.content)).toBeLessThan(3 * 1024)
  })

  it('have bodies the page rules accept', () => {
    for (const page of JA) {
      expect({ title: page.title, refused: keywordRefusal(extractKeywords(page.content)) }).toEqual({
        title: page.title,
        refused: null,
      })
    }
  })

  /**
   * Every keyword a seed declares is another seed's title.
   *
   * The convention pages show the link syntax — `[[repo:github.com/o/r]]`,
   * `#12` — and an example written outside code is a link: it would put a
   * keyword nobody means in the vocabulary of every new workspace, and a
   * page nobody should write in its wanted list. So examples stay in code, and
   * this is what notices one that did not.
   */
  it('link only each other, so no example leaks into the index', () => {
    const titles = new Set(JA.map((page) => normalizeName(page.title)))
    for (const page of JA) {
      const stray = extractKeywords(page.content).filter((keyword) => !titles.has(keyword))
      expect({ title: page.title, stray }).toEqual({ title: page.title, stray: [] })
    }
  })

  /**
   * Home is a table of contents, and every entry in it is a page that exists
   * (#169): even the starter entry points are real pages.
   */
  it('list in Home’s contents only pages that are there', () => {
    const home = JA.find((page) => page.title === 'Home')!
    const contents = home.content.split('## alayashiki の使い方')[1]!.split('\n## ')[0]!
    const titles = new Set(JA.map((page) => normalizeName(page.title)))
    const listed = extractKeywords(contents)
    expect(listed.length).toBeGreaterThan(0)
    expect(listed.filter((keyword) => !titles.has(keyword))).toEqual([])
  })

  /**
   * A link alone gives an agent no moment to follow it (#169 review): Home
   * says when to read the guide — adding or changing a page, not finding
   * something, noticing a duplicate or something stale.
   */
  it('tell, in Home, when to read the guide and update the contents', () => {
    const home = JA.find((page) => page.title === 'Home')!
    const said = home.content.split('\n').find((line) => line.includes('[[目次の育て方]]') && line.includes('読み'))
    expect(said).toBeDefined()
    expect(said).toMatch(/ページを足/)
    expect(said).toMatch(/目次と索引を直/)
  })

  /**
   * `wanted` lists every keyword no document is titled — the repo:, url:,
   * project: and topic: keywords meant for searching among them — so the
   * guide must not count it all as broken links (#169 review).
   */
  it('do not count every wanted keyword as a broken link', () => {
    const guide = JA.find((page) => page.title === '目次の育て方')!.content
    expect(guide).toMatch(/全部がリンク切れではありません/)
    for (const prefix of ['repo:', 'url:', 'project:', 'topic:']) expect(guide).toContain(prefix)
    const measure = guide.split('## 効いているかを確かめる')[1]!
    expect(measure).toMatch(/wanted.*ページのタイトルのつもりで書かれたもの/)
  })

  it('keep the guide inside the page rules and well short of the size it asks pages to stay under', () => {
    const guide = JA.find((page) => page.title === '目次の育て方')!
    expect(utf8ByteLength(guide.content)).toBeLessThan(30 * 1024)
    expect(guide.content).toContain('[[Template:主題]]')
  })

  it('lead from Home to all the others', () => {
    const home = JA.find((page) => page.title === 'Home')!
    const linked = new Set(extractKeywords(home.content))
    for (const page of JA.slice(1)) expect(linked).toContain(normalizeName(page.title))
  })

  it('say, in the rules, how to write another tracker’s number without linking an issue here (#170)', () => {
    const rules = JA.find((page) => page.title === '規約')!
    expect(rules.content).toContain('`owner/repo#12`')
    expect(extractKeywords(rules.content).filter((keyword) => keyword.startsWith('#'))).toEqual([])
  })

  it('say that a link in a comment is not indexed, and put links meant to be found in the body (#170)', () => {
    const server = JA.find((page) => page.title === 'サーバが決めていること')!
    expect(server.content).toContain('コメントの中の `[[...]]` と `#12` は、索引されません。')
    const rules = JA.find((page) => page.title === '規約')!
    expect(rules.content).not.toContain('本文かコメントに書きます**（')
    expect(rules.content).toContain('コメントの中のリンクは索引されません。')
  })
})

/**
 * Where working notes go, and how they are folded in (#270), said the same way
 * in both languages: in Home as one example among the ways to use it — never
 * as an entry of the contents — and in the guide as a section of its own that
 * says it is one way. The notes page is named in code, so its example title
 * links nothing and no workspace starts with it wanted.
 */
describe.each([
  { locale: 'en', ways: '## Ways to use it', contents: '## Using alayashiki', section: '## Work notes', notes: '`Notes:<topic>`', oneWay: /One way/, guide: 'Growing the contents' },
  { locale: 'ja', ways: '## 使い方の例', contents: '## alayashiki の使い方', section: '## 作業メモ', notes: '`メモ:<主題>`', oneWay: /一例/, guide: '目次の育て方' },
] as const)('the work-notes guidance in $locale (#270)', ({ locale, ways, contents, section, notes, oneWay, guide }) => {
  const set = SEED_SETS[locale]
  const home = set[0]!.content
  const toc = set.find((page) => page.title === guide)!.content
  const sectionOf = (content: string, heading: string) => content.split(`${heading}\n`)[1]!.split('\n## ')[0]!

  it('gives Home one example of where notes go, among the ways to use it and not in the contents', () => {
    const example = sectionOf(home, ways).split('\n').filter((line) => line.includes(notes))
    expect(example).toHaveLength(1)
    expect(sectionOf(home, contents)).not.toContain(notes)
  })

  it('gives the guide a section on notes that calls itself one way, sitting where the guide still leads to it', () => {
    expect(toc).toContain(`${section}\n`)
    const body = sectionOf(toc, section)
    expect(body.split('\n').find((line) => line.trim() !== '')).toMatch(oneWay)
    expect(body).toContain(notes)
    // Comments first, folding in with resolvesComments, inactive rather than deleted, history kept.
    for (const code of ['`comment_on_page`', '`pages_linking`', '`resolvesComments`', '`write_page`', '`page_history`', '`pagesPastBody`', '`survey_wiki`']) {
      expect(body).toContain(code)
    }
    expect(body).toContain('inactive')
    // The Shape section's line about records points at it rather than saying it again.
    expect(sectionOf(toc, locale === 'en' ? '## Shape' : '## 形')).toContain(locale === 'en' ? '"Work notes"' : '「作業メモ」')
  })

  it('names the notes page in code only, so it links nothing', () => {
    const prefix = normalizeName(notes.slice(1, notes.indexOf(':') + 1))
    for (const content of [home, toc]) {
      expect(extractKeywords(content).filter((keyword) => keyword.startsWith(prefix))).toEqual([])
    }
  })
})

describe('the work-notes guidance in both languages (#270)', () => {
  it('sits at the same place in the guide', () => {
    const headings = (content: string) => content.split('\n').filter((line) => line.startsWith('## '))
    const en = headings(EN[5]!.content)
    const ja = headings(JA[5]!.content)
    expect(en.indexOf('## Work notes')).toBeGreaterThan(-1)
    expect(en.indexOf('## Work notes')).toBe(ja.indexOf('## 作業メモ'))
  })

  it('keeps Home short in both, with the example in', () => {
    for (const set of [EN, JA]) expect(utf8ByteLength(set[0]!.content)).toBeLessThan(3 * 1024)
  })
})

describe.each([
  {
    locale: 'ja',
    projects: 'プロジェクト',
    notes: 'メモ',
    example: 'プロジェクト/プロジェクトA/サブプロジェクトA',
    first: '## プロジェクトとメモ',
    after: ['## alayashiki の使い方', '## 使い方の例'],
  },
  {
    locale: 'en',
    projects: 'Projects',
    notes: 'Notes',
    example: 'Projects/Project A/Subproject A',
    first: '## Projects and notes',
    after: ['## Using alayashiki', '## Ways to use it'],
  },
] as const)('project and notes starting points in $locale', ({ locale, projects, notes, example, first, after }) => {
  /**
   * The way into the work comes first (#284): Home opens with the projects and
   * the notes, and the guidance on using the wiki — what it is, the contents,
   * the ways to use it — follows. Only in the starter: a workspace's own Home
   * is its own, and seeding never writes over it.
   */
  it('opens Home with the projects and notes, and puts the guidance after them', () => {
    const home = SEED_SETS[locale][0]!.content
    expect(home.startsWith(`${first}\n`)).toBe(true)
    const section = home.slice(first.length).split('\n## ')[0]!
    expect(extractKeywords(section)).toEqual([normalizeName(projects), normalizeName(notes)])
    // Listed once, there, and not again in the contents below.
    expect(extractKeywords(home).filter((keyword) => keyword === normalizeName(projects))).toHaveLength(1)
    expect(extractKeywords(home).filter((keyword) => keyword === normalizeName(notes))).toHaveLength(1)
    const headings = home.split('\n').filter((line) => line.startsWith('## '))
    expect(headings).toEqual([first, ...after])
  })

  it('links two real starting pages from Home without creating or linking fictional children', () => {
    const pages = SEED_SETS[locale]
    const home = pages[0]!.content
    expect(extractKeywords(home)).toContain(normalizeName(projects))
    expect(extractKeywords(home)).toContain(normalizeName(notes))
    const project = pages.find((page) => page.title === projects)!
    expect(project.content).toContain(`\`${example}\``)
    expect(pages.map((page) => page.title)).not.toContain(example)
    expect(extractKeywords(project.content)).not.toContain(normalizeName(example))
  })
})
