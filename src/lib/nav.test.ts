import { describe, expect, it } from 'vitest'

import { currentSection } from './nav'

const at = (url: string) => {
  const { pathname, searchParams } = new URL(url, 'https://example.test')
  return currentSection(pathname, searchParams)
}

describe('currentSection', () => {
  it('is Home only for the page titled Home, however it is written', () => {
    expect(at('/page?title=Home')).toBe('home')
    expect(at('/page?title=%20home%20')).toBe('home')
    expect(at('/page?title=HOME')).toBe('home')
  })

  it('is Pages for every other page, for the screens around one, and for the listings', () => {
    expect(at('/page?id=x')).toBe('pages')
    expect(at('/page?title=Other')).toBe('pages')
    expect(at('/page')).toBe('pages')
    expect(at('/page/edit?id=x')).toBe('pages')
    expect(at('/page/history?id=x')).toBe('pages')
    expect(at('/pages')).toBe('pages')
    expect(at('/keywords')).toBe('pages')
  })

  it('is neither for the screens from before the wiki and for the account screen', () => {
    expect(at('/notes')).toBeNull()
    expect(at('/')).toBeNull()
    expect(at('/pagesx')).toBeNull()
  })

  it('does not take a Home title on another path for Home', () => {
    expect(at('/page/edit?title=Home')).toBe('pages')
  })
})
