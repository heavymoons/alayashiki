import { describe, expect, it } from 'vitest'

import { anchorIndex } from './scroll-anchor'

describe('finding the block a reader was at (#329)', () => {
  it('finds it where it was when nothing above it changed', () => {
    expect(anchorIndex(['a', 'b', 'c'], { index: 1, text: 'b' })).toBe(1)
  })

  it('follows it when lines were added or removed above', () => {
    expect(anchorIndex(['new', 'a', 'b', 'c'], { index: 1, text: 'b' })).toBe(2)
    expect(anchorIndex(['b', 'c'], { index: 1, text: 'b' })).toBe(0)
  })

  it('takes the nearest of several with the same text', () => {
    expect(anchorIndex(['- item', 'x', '- item', 'y', '- item'], { index: 3, text: '- item' })).toBe(2)
    expect(anchorIndex(['- item', 'x', '- item', 'y', '- item'], { index: 4, text: '- item' })).toBe(4)
  })

  it('answers nothing when the text is gone, so the window is left where it is', () => {
    expect(anchorIndex(['a', 'c'], { index: 1, text: 'b' })).toBeNull()
    expect(anchorIndex([], { index: 0, text: 'b' })).toBeNull()
  })
})
