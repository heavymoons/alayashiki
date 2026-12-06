import { describe, expect, it } from 'vitest'

import { mergeLines } from './merge'

const base = ['# Plan', '', '- [ ] one', '- [ ] two', '', 'Notes', 'last'].join('\n')

describe('putting two edits of one body together (#329)', () => {
  it('applies both when they changed different lines', () => {
    const mine = base.replace('- [ ] one', '- [x] one')
    const theirs = base.replace('Notes', 'Notes, revised')
    expect(mergeLines(base, mine, theirs)).toEqual({
      kind: 'merged',
      content: ['# Plan', '', '- [x] one', '- [ ] two', '', 'Notes, revised', 'last'].join('\n'),
    })
  })

  it('applies an insertion and a removal that are apart, whichever side made which', () => {
    const adds = base.replace('# Plan', '# Plan\nintro')
    const removes = base.replace('\nlast', '')
    const merged = ['# Plan', 'intro', '', '- [ ] one', '- [ ] two', '', 'Notes'].join('\n')
    expect(mergeLines(base, adds, removes)).toEqual({ kind: 'merged', content: merged })
    expect(mergeLines(base, removes, adds)).toEqual({ kind: 'merged', content: merged })
  })

  it('takes a change both sides made once', () => {
    const both = base.replace('- [ ] two', '- [x] two')
    const mine = both.replace('# Plan', '# The plan')
    expect(mergeLines(base, mine, both)).toEqual({ kind: 'merged', content: mine })
  })

  it('is the other body when only one side changed, and either when both made the same', () => {
    const edited = base.replace('last', 'final')
    expect(mergeLines(base, base, edited)).toEqual({ kind: 'merged', content: edited })
    expect(mergeLines(base, edited, base)).toEqual({ kind: 'merged', content: edited })
    expect(mergeLines(base, edited, edited)).toEqual({ kind: 'merged', content: edited })
  })

  it('declines when both changed the same line differently', () => {
    const mine = base.replace('- [ ] one', '- [x] one')
    const theirs = base.replace('- [ ] one', '- [ ] first')
    expect(mergeLines(base, mine, theirs)).toEqual({ kind: 'overlap' })
  })

  it('declines when the changes touch: neighbouring lines, or an insertion where the other side edited', () => {
    const one = base.replace('- [ ] one', '- [x] one')
    const two = base.replace('- [ ] two', '- [x] two')
    expect(mergeLines(base, one, two)).toEqual({ kind: 'overlap' })
    const inserted = base.replace('- [ ] one', '- [ ] zero\n- [ ] one')
    expect(mergeLines(base, inserted, one)).toEqual({ kind: 'overlap' })
    // Two insertions at the same place have no order to give them.
    const other = base.replace('- [ ] one', '- [ ] half\n- [ ] one')
    expect(mergeLines(base, inserted, other)).toEqual({ kind: 'overlap' })
  })

  it('declines when one side removed what the other edited', () => {
    const removed = base.replace('- [ ] one\n- [ ] two\n', '')
    const edited = base.replace('- [ ] two', '- [x] two')
    expect(mergeLines(base, removed, edited)).toEqual({ kind: 'overlap' })
  })

  it('keeps line endings and a trailing newline as they were', () => {
    const crlf = 'a\r\n\r\nb\r\n\r\nc\r\n'
    const mine = crlf.replace('a\r\n', 'A\r\n')
    const theirs = crlf.replace('c\r\n', 'C\r\n')
    expect(mergeLines(crlf, mine, theirs)).toEqual({ kind: 'merged', content: 'A\r\n\r\nb\r\n\r\nC\r\n' })
  })

  it('works out nothing past the diff budget', () => {
    const lines = (prefix: string) => Array.from({ length: 30 }, (_, i) => `${prefix}${i}`).join('\n')
    expect(mergeLines(lines('a'), lines('b'), lines('c'), 100)).toEqual({ kind: 'tooLarge' })
  })

  it('handles an empty starting body', () => {
    expect(mergeLines('', 'mine', '')).toEqual({ kind: 'merged', content: 'mine' })
    expect(mergeLines('', 'mine', 'theirs')).toEqual({ kind: 'overlap' })
  })

  it('can apply a large insertion without passing its lines as function arguments', () => {
    const inserted = 'a\n'.repeat(150_000)
    expect(mergeLines('start\nkeep\nend', `${inserted}start\nkeep\nend`, 'start\nkeep\nchanged')).toEqual({
      kind: 'merged',
      content: `${inserted}start\nkeep\nchanged`,
    })
  })
})
