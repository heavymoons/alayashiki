import { describe, expect, it } from 'vitest'

import { diffLines, MAX_DIFF_CELLS } from './diff'

const lines = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${prefix}${i}`).join('\n')

describe('a line diff', () => {
  it('marks what was removed and added, keeping what stayed', () => {
    expect(diffLines('a\nb\nc', 'a\nB\nc\nd')).toEqual({
      kind: 'diff',
      lines: [
        { op: 'same', text: 'a' },
        { op: 'removed', text: 'b' },
        { op: 'added', text: 'B' },
        { op: 'same', text: 'c' },
        { op: 'added', text: 'd' },
      ],
    })
  })

  it('finds the common lines in the middle', () => {
    const result = diffLines('x\n1\n2\n3\ny', 'p\n1\n3\nq')
    expect(result.kind).toBe('diff')
    if (result.kind !== 'diff') return
    expect(result.lines.filter((line) => line.op === 'same').map((line) => line.text)).toEqual(['1', '3'])
    // Reading the removed and same lines gives the old body; added and same, the new.
    const side = (keep: 'removed' | 'added') =>
      result.lines.filter((line) => line.op !== (keep === 'removed' ? 'added' : 'removed')).map((line) => line.text)
    expect(side('removed')).toEqual(['x', '1', '2', '3', 'y'])
    expect(side('added')).toEqual(['p', '1', '3', 'q'])
  })

  it('compares with an empty version, either way round', () => {
    expect(diffLines('', 'a\nb')).toEqual({
      kind: 'diff',
      lines: [
        { op: 'added', text: 'a' },
        { op: 'added', text: 'b' },
      ],
    })
    expect(diffLines('a', '')).toEqual({ kind: 'diff', lines: [{ op: 'removed', text: 'a' }] })
    expect(diffLines('', '')).toEqual({ kind: 'diff', lines: [] })
  })

  it('works out a table of exactly the budget', () => {
    // 2 × 1,000,000 = MAX_DIFF_CELLS, with nothing in common at either end.
    const result = diffLines(lines('a', 2), lines('b', 1_000_000))
    expect(2 * 1_000_000).toBe(MAX_DIFF_CELLS)
    expect(result.kind).toBe('diff')
    if (result.kind === 'diff') expect(result.lines).toHaveLength(1_000_002)
  })

  it('declines one cell past it, and says how many it would have needed', () => {
    // 3 × 666,667 = 2,000,001.
    expect(diffLines(lines('a', 3), lines('b', 666_667))).toEqual({
      kind: 'tooLarge',
      cells: 2_000_001,
      limit: MAX_DIFF_CELLS,
    })
  })

  it('holds the boundary for any budget', () => {
    expect(diffLines(lines('a', 4), lines('b', 5), 20).kind).toBe('diff')
    expect(diffLines(lines('a', 4), lines('b', 5), 19).kind).toBe('tooLarge')
  })

  it('sets aside the shared start and end before counting', () => {
    // Twenty thousand lines a side: four hundred million cells, were the shared
    // lines counted. Only the middle two are.
    const shared = lines('s', 10_000)
    const before = `${shared}\nold\n${shared}`
    const after = `${shared}\nnew\n${shared}`
    const started = Date.now()
    const result = diffLines(before, after)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(result.kind).toBe('diff')
    if (result.kind !== 'diff') return
    expect(result.lines.filter((line) => line.op !== 'same')).toEqual([
      { op: 'removed', text: 'old' },
      { op: 'added', text: 'new' },
    ])
    expect(result.lines).toHaveLength(20_002)
  })

  it('declines a large body changed throughout without building anything', () => {
    const started = Date.now()
    const result = diffLines(lines('a', 10_000), lines('b', 10_000))
    expect(result).toEqual({ kind: 'tooLarge', cells: 100_000_000, limit: MAX_DIFF_CELLS })
    expect(Date.now() - started).toBeLessThan(1_000)
  })
})
