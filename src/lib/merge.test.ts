import { describe, expect, it } from 'vitest'

import {
  CONFLICT_LATEST,
  CONFLICT_MINE,
  CONFLICT_SPLIT,
  hasConflictMarkers,
  integrateLines,
  mapOffset,
  placeAfter,
} from './merge'

const base = ['# Plan', '', '- [ ] one', '- [ ] two', '', 'Notes', 'last'].join('\n')
const clean = (content: string) => ({ kind: 'integrated', content, conflicts: 0 })
const conflict = (mine: string[], latest: string[]) => [CONFLICT_MINE, ...mine, CONFLICT_SPLIT, ...latest, CONFLICT_LATEST]

describe('taking the latest version’s changes into a draft (#329)', () => {
  it('applies both when they changed different lines', () => {
    const mine = base.replace('- [ ] one', '- [x] one')
    const theirs = base.replace('Notes', 'Notes, revised')
    expect(integrateLines(base, mine, theirs)).toEqual(
      clean(['# Plan', '', '- [x] one', '- [ ] two', '', 'Notes, revised', 'last'].join('\n')),
    )
  })

  it('applies an insertion and a removal that are apart, whichever side made which', () => {
    const adds = base.replace('# Plan', '# Plan\nintro')
    const removes = base.replace('\nlast', '')
    const merged = ['# Plan', 'intro', '', '- [ ] one', '- [ ] two', '', 'Notes'].join('\n')
    expect(integrateLines(base, adds, removes)).toEqual(clean(merged))
    expect(integrateLines(base, removes, adds)).toEqual(clean(merged))
  })

  it('applies edits to neighbouring lines, as a line merge does', () => {
    const one = base.replace('- [ ] one', '- [x] one')
    const two = base.replace('- [ ] two', '- [x] two')
    expect(integrateLines(base, one, two)).toEqual(
      clean(['# Plan', '', '- [x] one', '- [x] two', '', 'Notes', 'last'].join('\n')),
    )
  })

  it('takes a change both sides made once', () => {
    const both = base.replace('- [ ] two', '- [x] two')
    const mine = both.replace('# Plan', '# The plan')
    expect(integrateLines(base, mine, both)).toEqual(clean(mine))
  })

  it('is the other body when only one side changed, and either when both made the same', () => {
    const edited = base.replace('last', 'final')
    expect(integrateLines(base, base, edited)).toEqual(clean(edited))
    expect(integrateLines(base, edited, base)).toEqual(clean(edited))
    expect(integrateLines(base, edited, edited)).toEqual(clean(edited))
  })

  it('sets a line both changed differently between markers, and still applies what is apart', () => {
    const mine = base.replace('- [ ] one', '- [x] one').replace('last', 'my last')
    const theirs = base.replace('- [ ] one', '- [ ] first').replace('# Plan', '# Their plan')
    expect(integrateLines(base, mine, theirs)).toEqual({
      kind: 'integrated',
      conflicts: 1,
      content: [
        '# Their plan',
        '',
        ...conflict(['- [x] one'], ['- [ ] first']),
        '- [ ] two',
        '',
        'Notes',
        'my last',
      ].join('\n'),
    })
  })

  it('is a conflict when both inserted different lines at the same place, or one inserted where the other edited', () => {
    const inserted = base.replace('- [ ] one', '- [ ] zero\n- [ ] one')
    const other = base.replace('- [ ] one', '- [ ] half\n- [ ] one')
    expect(integrateLines(base, inserted, other)).toMatchObject({ conflicts: 1 })
    expect((integrateLines(base, inserted, other) as { content: string }).content).toContain(
      conflict(['- [ ] zero'], ['- [ ] half']).join('\n'),
    )

    const edited = base.replace('- [ ] one', '- [x] one')
    const result = integrateLines(base, inserted, edited)
    expect(result).toMatchObject({ conflicts: 1 })
    expect((result as { content: string }).content).toContain(
      conflict(['- [ ] zero', '- [ ] one'], ['- [x] one']).join('\n'),
    )
  })

  it('makes one conflict of a removal and the edits inside it', () => {
    const removed = base.replace('- [ ] one\n- [ ] two\n', '')
    const edited = base.replace('- [ ] two', '- [x] two')
    expect(integrateLines(base, removed, edited)).toEqual({
      kind: 'integrated',
      conflicts: 1,
      content: ['# Plan', '', ...conflict([], ['- [ ] one', '- [x] two']), '', 'Notes', 'last'].join('\n'),
    })
  })

  it('keeps line endings, a trailing newline, and CRLF on the markers of a CRLF body', () => {
    const crlf = 'a\r\n\r\nb\r\n\r\nc\r\n'
    expect(integrateLines(crlf, crlf.replace('a\r\n', 'A\r\n'), crlf.replace('c\r\n', 'C\r\n'))).toEqual(
      clean('A\r\n\r\nb\r\n\r\nC\r\n'),
    )
    const result = integrateLines(crlf, crlf.replace('b', 'mine'), crlf.replace('b', 'theirs'))
    expect(result).toEqual({
      kind: 'integrated',
      conflicts: 1,
      content: `a\r\n\r\n${CONFLICT_MINE}\r\nmine\r\n${CONFLICT_SPLIT}\r\ntheirs\r\n${CONFLICT_LATEST}\r\n\r\nc\r\n`,
    })
    expect(hasConflictMarkers((result as { content: string }).content)).toBe(true)
  })

  it('works out nothing past the diff budget', () => {
    const lines = (prefix: string) => Array.from({ length: 30 }, (_, i) => `${prefix}${i}`).join('\n')
    expect(integrateLines(lines('a'), lines('b'), lines('c'), 100)).toEqual({ kind: 'tooLarge' })
  })

  it('handles an empty starting body', () => {
    expect(integrateLines('', 'mine', '')).toEqual(clean('mine'))
    expect(integrateLines('', 'mine', 'theirs')).toEqual({
      kind: 'integrated',
      conflicts: 1,
      content: conflict(['mine'], ['theirs']).join('\n'),
    })
  })

  it('can apply a large insertion without passing its lines as function arguments', () => {
    const inserted = 'a\n'.repeat(150_000)
    expect(integrateLines('start\nkeep\nend', `${inserted}start\nkeep\nend`, 'start\nkeep\nchanged')).toEqual(
      clean(`${inserted}start\nkeep\nchanged`),
    )
  })
})

describe('conflict markers in a body', () => {
  it('are found only as this product’s own lines', () => {
    expect(hasConflictMarkers(`a\n${CONFLICT_MINE}\nb`)).toBe(true)
    expect(hasConflictMarkers(`a\n${CONFLICT_SPLIT}\r\nb`)).toBe(true)
    expect(hasConflictMarkers(`${CONFLICT_LATEST}`)).toBe(true)
  })

  it('are not Git’s markers in an example, nor a marker quoted inside a line', () => {
    expect(hasConflictMarkers('```\n<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> main\n```')).toBe(false)
    expect(hasConflictMarkers(`The line \`${CONFLICT_MINE}\` marks a conflict in alayashiki.`)).toBe(false)
    expect(hasConflictMarkers('')).toBe(false)
  })

  it('are gone once the person has settled every one', () => {
    const result = integrateLines('a\nb\nc', 'a\nmine\nc', 'a\ntheirs\nc')
    if (result.kind !== 'integrated') throw new Error('not integrated')
    expect(hasConflictMarkers(result.content)).toBe(true)
    expect(hasConflictMarkers('a\nmine and theirs\nc')).toBe(false)
  })
})

describe('keeping a place in a body that changed around it', () => {
  const before = 'one\ntwo\nthree'

  it('is where it was when nothing changed, and kept in range', () => {
    expect(mapOffset(before, before, 5)).toBe(5)
    expect(mapOffset(before, before, 99)).toBe(before.length)
    expect(mapOffset(before, before, -1)).toBe(0)
  })

  it('moves with its line when lines are added or removed above it', () => {
    // In "two", after the "t".
    expect(mapOffset(before, `zero\n${before}`, 5)).toBe(10)
    expect(mapOffset(before, 'two\nthree', 5)).toBe(1)
  })

  it('stays put when the change is below it', () => {
    expect(mapOffset(before, 'one\ntwo\nthree\nfour', 5)).toBe(5)
    expect(mapOffset(before, 'one\ntwo', 5)).toBe(5)
  })

  it('goes to the start of what follows when its own line is gone or rewritten', () => {
    // "two" was replaced: the place lands where the lines after the removed one begin.
    expect(mapOffset(before, 'one\nTWO!\nthree', 5)).toBe(4)
    expect(mapOffset(before, 'one\nthree', 5)).toBe(4)
    expect(mapOffset(before, 'one', 9)).toBe(3)
  })

  it('is only kept in range past the diff budget', () => {
    const lines = (prefix: string) => Array.from({ length: 30 }, (_, i) => `${prefix}${i}`).join('\n')
    expect(mapOffset(lines('a'), lines('b'), 7, 100)).toBe(7)
  })

  it('moves a selection with its lines, and the scroll by the lines added above the caret', () => {
    // "tw" of "two" selected; two lines are taken in above it.
    expect(placeAfter(before, `zero\nhalf\n${before}`, { start: 4, end: 6, scrollTop: 100 }, 20)).toEqual({
      start: 14,
      end: 16,
      scrollTop: 140,
    })
    // A change below the caret moves nothing.
    expect(placeAfter(before, `${before}\nfour`, { start: 4, end: 6, scrollTop: 100 }, 20)).toEqual({
      start: 4,
      end: 6,
      scrollTop: 100,
    })
    // Lines removed above: the scroll goes up with them, and never below nothing.
    expect(placeAfter(before, 'two\nthree', { start: 4, end: 6, scrollTop: 10 }, 20)).toEqual({
      start: 0,
      end: 2,
      scrollTop: 0,
    })
  })

  it('keeps a selection whose lines were taken into a conflict from turning inside out', () => {
    const merged = `one\n${CONFLICT_MINE}\ntwo\n${CONFLICT_SPLIT}\n2\n${CONFLICT_LATEST}\nthree`
    const place = placeAfter(before, merged, { start: 4, end: 9, scrollTop: 0 }, 20)
    expect(place.start).toBe(merged.indexOf('two'))
    expect(place.end).toBe(merged.indexOf('three') + 1)
    expect(place.end).toBeGreaterThanOrEqual(place.start)
  })
})
