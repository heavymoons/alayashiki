import { describe, expect, it } from 'vitest'

import { nextParam, safeNext } from './return-to'

const ORIGIN = 'https://wiki.example.com'

describe('what the gate puts in next', () => {
  it('keeps the query, which is where a page is named', () => {
    expect(nextParam('/page/edit', '?id=abc')).toBe('/page/edit?id=abc')
  })

  it('is the path alone when there is no query', () => {
    expect(nextParam('/pages', '')).toBe('/pages')
    expect(nextParam('/pages', '?')).toBe('/pages')
  })

  it('round-trips through the front door', () => {
    const home = new URL('/', ORIGIN)
    home.searchParams.set('next', nextParam('/page', '?title=a%26b&x=1'))
    expect(safeNext(home.searchParams.get('next'), ORIGIN)).toBe('/page?title=a%26b&x=1')
  })
})

describe('where signing in may return to', () => {
  it('accepts a path on this site, with its query', () => {
    expect(safeNext('/page/edit?id=x', ORIGIN)).toBe('/page/edit?id=x')
    expect(safeNext('/pages', ORIGIN)).toBe('/pages')
    expect(safeNext('/page?id=x#c', ORIGIN)).toBe('/page?id=x#c')
  })

  it.each([
    ['another site', 'https://evil.example/'],
    ['a scheme-relative host', '//evil.example'],
    ['a backslash host', '/\\evil.example'],
    ['a script', 'javascript:alert(1)'],
    ['a bare word', 'evil.example'],
    ['empty', ''],
  ])('refuses %s', (_, raw) => {
    expect(safeNext(raw, ORIGIN)).toBeNull()
  })

  it('is null when there is no next', () => {
    expect(safeNext(null, ORIGIN)).toBeNull()
    expect(safeNext(undefined, ORIGIN)).toBeNull()
  })
})
