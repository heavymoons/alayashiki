import { describe, expect, it } from 'vitest'

import { MAX_KEYWORDS_PER_PAGE, MAX_NAME_BYTES } from './constants'
import { extractKeywords, keywordRefusal } from './wikitext'

/**
 * What a body declares, which is the whole of what the index will know.
 *
 * The cases are the ones a wiki page actually contains: links written several
 * ways, references in prose, and the places `[[` and `#` appear without being
 * either — code showing the syntax, a heading, a URL's fragment.
 */
describe('reading keywords out of a body', () => {
  it('takes [[target]] and the part of [[target|label]] before the pipe', () => {
    expect(extractKeywords('see [[Design]] and [[Data Model|the model]]')).toEqual([
      'design',
      'data model',
    ])
  })

  it('normalises the way a title is, so one subject is one keyword', () => {
    expect(extractKeywords('[[Foo]] [[ foo ]] [[FOO|the foo]] [[ｆｏｏ]]')).toEqual(['foo'])
  })

  it('drops a link that normalises to nothing', () => {
    expect(extractKeywords('[[   ]] [[ |label]] [[a]]')).toEqual(['a'])
  })

  it('takes #12 in prose and after non-ASCII text', () => {
    expect(extractKeywords('fixes #12, see also (#7) and 課題#3')).toEqual(['#12', '#7', '#3'])
  })

  it('does not take a heading, a URL fragment or #12 inside a word', () => {
    expect(
      extractKeywords(
        [
          '# 1 Heading',
          '## 2. Next',
          'https://example.com/#12 and https://example.com/page.html#34',
          'issue#56 x/#78',
        ].join('\n'),
      ),
    ).toEqual([])
  })

  it('reads #012 as #12, ignores #0, and leaves a long run of digits alone', () => {
    expect(extractKeywords('#012 #0 #1234567890 #123456789')).toEqual(['#12', '#123456789'])
  })

  it('does not look for references inside a link', () => {
    expect(extractKeywords('[[Release #4]]')).toEqual(['release #4'])
  })

  it('reads nothing inside a fenced block, closed or not', () => {
    const body = [
      'before [[A]]',
      '```md',
      'write [[B]] and #1',
      '```',
      'between [[C]]',
      '~~~~',
      '[[D]]',
      '~~~',
      'still in the block [[E]]',
      '~~~~',
      'after [[F]]',
      '  ```',
      '[[G]] never closed',
    ].join('\n')
    expect(extractKeywords(body)).toEqual(['a', 'c', 'f'])
  })

  it('reads nothing inside inline code, of any fence length', () => {
    expect(extractKeywords('`[[A]]` and ``a ` [[B]] #3`` but [[C]] #4')).toEqual(['c', '#4'])
  })

  it('treats an unclosed backtick as a backtick', () => {
    expect(extractKeywords('a ` stray [[A]] #5')).toEqual(['a', '#5'])
  })

  it('does not join text across a removed span into a new keyword', () => {
    // The span is blanked rather than cut out, so `[` and `[A]]` do not meet.
    expect(extractKeywords('[`x`[A]]')).toEqual([])
  })

  it('keeps one of each, in the order first written', () => {
    expect(extractKeywords('[[B]] #2 [[A]] [[b]] #2 #02')).toEqual(['b', 'a', '#2'])
  })

  it('does not read a link across lines', () => {
    expect(extractKeywords('[[split\nlink]]')).toEqual([])
  })
})

describe('what a body may declare', () => {
  const keywords = (count: number) => Array.from({ length: count }, (_, i) => `k${i}`)

  it(`allows ${MAX_KEYWORDS_PER_PAGE} and refuses one more`, () => {
    expect(keywordRefusal(keywords(MAX_KEYWORDS_PER_PAGE))).toBeNull()
    expect(keywordRefusal(keywords(MAX_KEYWORDS_PER_PAGE + 1))).toMatch(/at most 100/)
  })

  it('counts after removing duplicates', () => {
    const body = Array.from({ length: 150 }, (_, i) => `[[k${i % MAX_KEYWORDS_PER_PAGE}]]`).join(' ')
    expect(keywordRefusal(extractKeywords(body))).toBeNull()
  })

  it(`allows a keyword of ${MAX_NAME_BYTES} bytes once normalised and refuses a longer one`, () => {
    // Three bytes a character, so the boundary is in bytes and not characters.
    const at = 'あ'.repeat(MAX_NAME_BYTES / 4) + 'a'.repeat(MAX_NAME_BYTES - (MAX_NAME_BYTES / 4) * 3)
    expect(keywordRefusal(extractKeywords(`[[${at}]]`))).toBeNull()
    expect(keywordRefusal(extractKeywords(`[[${at}a]]`))).toMatch(/at most 512/)
  })

  it('measures after NFKC, which can make a keyword longer', () => {
    // `㍿` is three bytes and normalises to `株式会社`, twelve.
    const body = `[[${'㍿'.repeat(50)}]]`
    expect(Buffer.byteLength(body, 'utf8')).toBeLessThan(MAX_NAME_BYTES)
    expect(keywordRefusal(extractKeywords(body))).toMatch(/600 bytes/)
  })
})
