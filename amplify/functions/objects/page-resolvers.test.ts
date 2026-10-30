import { describe, expect, it } from 'vitest'

import { extractKeywords } from '../../shared/wikitext'
import { keywordArgument } from './page-resolvers'

/**
 * A keyword as a caller writes it, against how a body's own links are read.
 *
 * `pagesLinking` answers from the posting list, whose keywords were read out
 * of bodies — `[[X|label]]` as `x`, `#012` as `#12`. A caller who pastes the
 * link as it appears in a page has to land on the same row, or the backlinks
 * of a page come back empty for the way they were written.
 */
describe('a keyword as a caller may write it', () => {
  it.each([
    ['repo:github.com/o/r', 'repo:github.com/o/r'],
    ['  Design notes  ', 'Design notes'],
    ['[[Design notes]]', 'design notes'],
    ['[[Design notes|the notes]]', 'design notes'],
    ['#12', '#12'],
    ['#012', '#12'],
    ['[[#012]]', '#012'],
    ['[[#0]]', '#0'],
  ])('%s is %s', (raw, keyword) => {
    expect(keywordArgument(raw)).toBe(keyword)
  })

  /**
   * The same function on both sides, checked here as a property rather than
   * trusted: whatever a body declares by writing exactly `x`, asking with `x`
   * finds. `[[#012]]` is the case that drifted — a link's target is a title,
   * and reading it as an issue number searched a list nothing was ever in.
   */
  it.each([
    ['[[#012]]'],
    ['[[#0]]'],
    ['[[#12]]'],
    ['[[ a | b ]]'],
    ['[[Release #4]]'],
    ['[[ＡＢＣ]]'],
    ['[[ｆｏｏ|ラベル]]'],
    ['[[Ⅻ]]'],
    ['[[ Mixed CASE ]]'],
    ['  [[padded]]  '],
    ['#012'],
    ['#12'],
    ['#123456789'],
    ['#000000012'],
  ])('%s asks for exactly what a body writing it declares', (raw) => {
    const declared = extractKeywords(raw)
    expect(declared).toHaveLength(1)
    expect(keywordArgument(raw)).toBe(declared[0])
  })

  it('refuses nothing at all, and what a body would not have declared', () => {
    expect(() => keywordArgument('   ')).toThrow(/name a keyword/)
    expect(() => keywordArgument('[[ ]]')).toThrow(/name a keyword/)
    expect(() => keywordArgument('[[ |label]]')).toThrow(/name a keyword/)
    expect(() => keywordArgument('#0')).toThrow(/#0/)
    expect(() => keywordArgument('#000')).toThrow(/#0/)
    expect(() => keywordArgument('#1234567890')).toThrow(/nine digits/)
    // Ten digits with the zeros, which a body does not read as `#12` either.
    expect(() => keywordArgument('#0000000012')).toThrow(/nine digits/)
    for (const raw of ['   ', '[[ ]]', '[[ |label]]', '#0', '#000', '#1234567890', '#0000000012']) {
      expect(extractKeywords(raw)).toEqual([])
    }
  })

  it('refuses more than one link, or a link with brackets inside, rather than reading part of it', () => {
    expect(() => keywordArgument('[[a]] [[b]]')).toThrow(/one link/)
    expect(() => keywordArgument('[[a[b]]')).toThrow(/one link/)
    expect(() => keywordArgument('[[a\nb]]')).toThrow(/one link/)
  })
})
