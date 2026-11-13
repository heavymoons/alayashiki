import { describe, expect, it, vi } from 'vitest'

import { readUntilFound, type Answer } from './read-until-found'

/** An `ask` that answers from a script, one answer per call, and records the cursors it was given. */
const scripted = (answers: Answer<string>[]) => {
  const seen: (string | null)[] = []
  const ask = vi.fn(async (cursor: string | null) => {
    seen.push(cursor)
    return answers[seen.length - 1]!
  })
  return { ask, seen }
}

describe('reading until something is found', () => {
  it('stops at a match on the first answer, and keeps its cursor', async () => {
    const { ask } = scripted([{ items: ['a'], cursor: 'c1' }])
    expect(await readUntilFound(ask, null, 5)).toEqual({ items: ['a'], cursor: 'c1' })
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('asks again past empty answers until one has a match, and no further', async () => {
    const { ask, seen } = scripted([
      { items: [], cursor: 'c1' },
      { items: [], cursor: 'c2' },
      { items: ['b'], cursor: 'c3' },
      { items: ['never'], cursor: 'c4' },
    ])
    expect(await readUntilFound(ask, 'c0', 5)).toEqual({ items: ['b'], cursor: 'c3' })
    expect(seen).toEqual(['c0', 'c1', 'c2'])
  })

  it('ends with no cursor when there is never a match to the end', async () => {
    const { ask } = scripted([
      { items: [], cursor: 'c1' },
      { items: [], cursor: null },
    ])
    expect(await readUntilFound(ask, null, 5)).toEqual({ items: [], cursor: undefined })
    expect(ask).toHaveBeenCalledTimes(2)
  })

  it('stops at the maximum and returns the cursor to go on from', async () => {
    const { ask, seen } = scripted([
      { items: [], cursor: 'c1' },
      { items: [], cursor: 'c2' },
      { items: [], cursor: 'c3' },
    ])
    expect(await readUntilFound(ask, null, 3)).toEqual({ items: [], cursor: 'c3' })
    expect(seen).toEqual([null, 'c1', 'c2'])
  })

  it('hands each returned cursor to the next ask', async () => {
    const { ask, seen } = scripted([
      { items: [], cursor: 'x' },
      { items: [], cursor: 'y' },
      { items: ['z'] },
    ])
    expect(await readUntilFound(ask, 'start', 5)).toEqual({ items: ['z'], cursor: undefined })
    expect(seen).toEqual(['start', 'x', 'y'])
  })
})
