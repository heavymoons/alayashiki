import { describe, expect, it } from 'vitest'

import {
  RECENT_KEYWORDS,
  addCounts,
  forgetKeyword,
  readRecentKeywords,
  recentNotMain,
  rememberKeyword,
  topKeywords,
  writeRecentKeywords,
} from './issue-keywords'

const memory = () => {
  const items = new Map<string, string>()
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
    items,
  }
}

describe('counting the main keywords', () => {
  it('adds the batches up and keeps the six most linked, ties in keyword order', () => {
    const total = new Map<string, number>()
    addCounts(total, [
      { keyword: 'a', count: 2 },
      { keyword: 'b', count: 1 },
    ])
    addCounts(total, [
      { keyword: 'b', count: 2 },
      { keyword: 'c', count: 3 },
      { keyword: 'd', count: 1 },
      { keyword: 'e', count: 1 },
      { keyword: 'f', count: 1 },
      { keyword: 'g', count: 1 },
    ])
    expect(topKeywords(total)).toEqual([
      { keyword: 'b', count: 3 },
      { keyword: 'c', count: 3 },
      { keyword: 'a', count: 2 },
      { keyword: 'd', count: 1 },
      { keyword: 'e', count: 1 },
      { keyword: 'f', count: 1 },
    ])
  })
})

describe('recent keywords', () => {
  it('puts the latest first, once, normalised, and keeps ten', () => {
    let recent: string[] = []
    for (let i = 0; i < RECENT_KEYWORDS + 2; i += 1) recent = rememberKeyword(recent, `k${i}`)
    expect(recent).toHaveLength(RECENT_KEYWORDS)
    expect(recent[0]).toBe(`k${RECENT_KEYWORDS + 1}`)
    recent = rememberKeyword(recent, ' K5 ')
    expect(recent[0]).toBe('k5')
    expect(recent.filter((keyword) => keyword === 'k5')).toHaveLength(1)
  })

  it('forgets one, and leaves out those offered among the main ones', () => {
    expect(forgetKeyword(['a', 'b', 'c'], 'b')).toEqual(['a', 'c'])
    expect(recentNotMain(['a', 'b', 'c'], [{ keyword: 'b', count: 4 }])).toEqual(['a', 'c'])
  })

  it('round-trips through storage, clears it when empty, and reads junk as none', () => {
    const storage = memory()
    writeRecentKeywords(['a', 'b'], storage)
    expect(readRecentKeywords(storage)).toEqual(['a', 'b'])
    writeRecentKeywords([], storage)
    expect(storage.items.size).toBe(0)
    storage.setItem('alayashiki:issueKeywords', '{not json')
    expect(readRecentKeywords(storage)).toEqual([])
    storage.setItem('alayashiki:issueKeywords', JSON.stringify(['a', 3, 'b']))
    expect(readRecentKeywords(storage)).toEqual(['a', 'b'])
  })
})
