import { describe, expect, it } from 'vitest'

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
    ['[[Design notes]]', 'Design notes'],
    ['[[Design notes|the notes]]', 'Design notes'],
    ['#12', '#12'],
    ['#012', '#12'],
  ])('%s is %s', (raw, keyword) => {
    expect(keywordArgument(raw)).toBe(keyword)
  })

  it('refuses nothing at all, and #0', () => {
    expect(() => keywordArgument('   ')).toThrow(/name a keyword/)
    expect(() => keywordArgument('[[ ]]')).toThrow(/name a keyword/)
    expect(() => keywordArgument('#0')).toThrow(/#0/)
  })
})
