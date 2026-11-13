import { describe, expect, it } from 'vitest'

import { continueTarget, nextParam, safeNext } from './return-to'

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
    expect(safeNext(home.searchParams.get('next'), ORIGIN)).toBe(`${ORIGIN}/page?title=a%26b&x=1`)
  })
})

describe('where signing in may return to', () => {
  it('accepts a path on this site, with its query', () => {
    expect(safeNext('/page/edit?id=x', ORIGIN)).toBe(`${ORIGIN}/page/edit?id=x`)
    expect(safeNext('/pages', ORIGIN)).toBe(`${ORIGIN}/pages`)
    expect(safeNext('/page?id=x#c', ORIGIN)).toBe(`${ORIGIN}/page?id=x#c`)
  })

  it('answers with a URL on this site, its path and query kept', () => {
    const url = new URL(safeNext('/page/edit?id=x', ORIGIN) ?? '')
    expect(url.origin).toBe(ORIGIN)
    expect(url.pathname).toBe('/page/edit')
    expect(url.search).toBe('?id=x')
  })

  // The path these normalise to is `//evil.example`, which is another host
  // when read again relative to the page — so what comes back must not be.
  it.each([['/..//evil.example'], ['/%2e%2e//evil.example']])(
    'leads nowhere off this site from %s',
    (raw) => {
      const next = safeNext(raw, ORIGIN)
      if (next !== null) expect(new URL(next, ORIGIN).origin).toBe(ORIGIN)
    },
  )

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

describe('where a signed-in visitor carries on to', () => {
  it('is the checked URL, labelled with its path and query', () => {
    expect(continueTarget('/page?title=Home', ORIGIN)).toEqual({
      href: `${ORIGIN}/page?title=Home`,
      label: '/page?title=Home',
    })
  })

  it('is nothing when next is absent or is not this site', () => {
    expect(continueTarget(null, ORIGIN)).toBeNull()
    expect(continueTarget('//evil.example', ORIGIN)).toBeNull()
    expect(continueTarget('https://evil.example/', ORIGIN)).toBeNull()
  })
})
