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
  it('are the five #117 §5.1 names, Home first', () => {
    expect(SEED_PAGES.map((page) => page.title)).toEqual([
      'Home',
      '規約',
      'サーバが決めていること',
      'Template:issue',
      'Template:主題',
    ])
  })

  it('keep Home well inside what initialize can deliver', () => {
    // Home is handed to every connection inside the instructions' byte budget
    // (#123 §3); what does not fit is cut. Kept under 4 KiB so it arrives whole.
    const home = SEED_PAGES.find((page) => page.title === 'Home')!
    expect(utf8ByteLength(home.content)).toBeLessThan(4 * 1024)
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

  it('lead from Home to the other four', () => {
    const home = SEED_PAGES.find((page) => page.title === 'Home')!
    const linked = new Set(extractKeywords(home.content))
    for (const page of SEED_PAGES.slice(1)) expect(linked).toContain(normalizeName(page.title))
  })
})
