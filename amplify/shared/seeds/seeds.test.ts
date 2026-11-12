import { describe, expect, it } from 'vitest'

import { normalizeName } from '../keys'
import { utf8ByteLength } from '../content'
import { extractKeywords, keywordRefusal } from '../wikitext'
import { SEED_PAGES } from './index'

/**
 * The seed pages, as the rules that will write them see them.
 *
 * Each is written by `createPage`, which refuses a title or a body the page
 * rules refuse — and a seed refused is a seeding that never finishes, on every
 * connection. So the rules are checked here, where a bad seed fails a test,
 * rather than in a workspace, where it fails quietly into a log.
 */
describe('the seed pages', () => {
  it('are the five #117 §5.1 names and the table-of-contents guide (#169), Home first', () => {
    expect(SEED_PAGES.map((page) => page.title)).toEqual([
      'Home',
      '規約',
      'サーバが決めていること',
      'Template:issue',
      'Template:主題',
      '目次の育て方',
    ])
  })

  it('keep Home well inside what initialize can deliver', () => {
    // Home is handed to every connection inside the instructions' byte budget
    // (#123 §3); what does not fit is cut. Kept under 4 KiB so it arrives whole.
    const home = SEED_PAGES.find((page) => page.title === 'Home')!
    expect(utf8ByteLength(home.content)).toBeLessThan(4 * 1024)
    // And under the 3 KB the guide gives as the point to review it at (#169):
    // a seed that starts past its own threshold tells the reader to fix it.
    expect(utf8ByteLength(home.content)).toBeLessThan(3 * 1024)
  })

  it('have bodies the page rules accept', () => {
    for (const page of SEED_PAGES) {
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
    const titles = new Set(SEED_PAGES.map((page) => normalizeName(page.title)))
    for (const page of SEED_PAGES) {
      const stray = extractKeywords(page.content).filter((keyword) => !titles.has(keyword))
      expect({ title: page.title, stray }).toEqual({ title: page.title, stray: [] })
    }
  })

  /**
   * Home is a table of contents, and every entry in it is a page that exists
   * (#169): no category is listed before there is something in it.
   */
  it('list in Home’s contents only pages that are there', () => {
    const home = SEED_PAGES.find((page) => page.title === 'Home')!
    const contents = home.content.split('## 目次')[1]!.split('\n## ')[0]!
    const titles = new Set(SEED_PAGES.map((page) => normalizeName(page.title)))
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
    const home = SEED_PAGES.find((page) => page.title === 'Home')!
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
    const guide = SEED_PAGES.find((page) => page.title === '目次の育て方')!.content
    expect(guide).toMatch(/全部がリンク切れではありません/)
    for (const prefix of ['repo:', 'url:', 'project:', 'topic:']) expect(guide).toContain(prefix)
    const measure = guide.split('## 効いているかを確かめる')[1]!
    expect(measure).toMatch(/wanted.*ページのタイトルのつもりで書かれたもの/)
  })

  it('keep the guide inside the page rules and well short of the size it asks pages to stay under', () => {
    const guide = SEED_PAGES.find((page) => page.title === '目次の育て方')!
    expect(utf8ByteLength(guide.content)).toBeLessThan(30 * 1024)
    expect(guide.content).toContain('[[Template:主題]]')
  })

  it('lead from Home to all the others', () => {
    const home = SEED_PAGES.find((page) => page.title === 'Home')!
    const linked = new Set(extractKeywords(home.content))
    for (const page of SEED_PAGES.slice(1)) expect(linked).toContain(normalizeName(page.title))
  })

  it('say, in the rules, how to write another tracker’s number without linking an issue here (#170)', () => {
    const rules = SEED_PAGES.find((page) => page.title === '規約')!
    expect(rules.content).toContain('`owner/repo#12`')
    expect(extractKeywords(rules.content).filter((keyword) => keyword.startsWith('#'))).toEqual([])
  })

  it('say that a link in a comment is not indexed, and put links meant to be found in the body (#170)', () => {
    const server = SEED_PAGES.find((page) => page.title === 'サーバが決めていること')!
    expect(server.content).toContain('コメントの中の `[[...]]` と `#12` は、索引されません。')
    const rules = SEED_PAGES.find((page) => page.title === '規約')!
    expect(rules.content).not.toContain('本文かコメントに書きます**（')
    expect(rules.content).toContain('コメントの中のリンクは索引されません。')
  })
})
