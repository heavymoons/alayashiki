import { describe, expect, it } from 'vitest'

import { currentSection, currentSideEntry } from './nav'

const at = (url: string) => {
  const { pathname, searchParams } = new URL(url, 'https://example.test')
  return currentSection(pathname, searchParams)
}

describe('currentSection', () => {
  it('is Home only for the page titled Home, however it is written', () => {
    expect(at('/page?title=Home')).toBe('home')
    expect(at('/page?title=%20home%20')).toBe('home')
    expect(at('/page?title=HOME')).toBe('home')
    expect(at('/page/Home')).toBe('home')
    expect(at('/page/%20HOME%20')).toBe('home')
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

  it('is neither for the front screen and for the account screen', () => {
    expect(at('/account')).toBeNull()
    expect(at('/')).toBeNull()
    expect(at('/pagesx')).toBeNull()
  })

  it('does not take a Home title on another path for Home', () => {
    expect(at('/page/edit?title=Home')).toBe('pages')
  })

  it('marks only the matching shortcut when viewing open issues or bookmarks', () => {
    expect(at('/pages?list=open_issues')).toBe('open_issues')
    expect(at('/bookmarks?term=design')).toBe('bookmarks')
    expect(at('/pages?list=closed_issues')).toBe('pages')
  })
})

describe('currentSideEntry', () => {
  const side = (url: string) => {
    const { pathname, searchParams } = new URL(url, 'https://example.test')
    return currentSideEntry(pathname, searchParams)
  }

  it('marks the list the Pages screen shows, the default one included', () => {
    expect(side('/pages')).toBe('active')
    expect(side('/pages?list=open_issues')).toBe('open_issues')
    expect(side('/pages?list=closed_issues')).toBe('closed_issues')
    expect(side('/pages?list=recent')).toBe('recent')
  })

  it('marks nothing for a list or a search the side bar does not carry', () => {
    expect(side('/pages?list=longest')).toBeNull()
    expect(side('/pages?list=contains&q=x')).toBeNull()
  })

  it('marks the keywords on their own screen, and nothing on a page', () => {
    expect(side('/keywords')).toBe('keywords')
    expect(side('/page?title=Home')).toBeNull()
    expect(side('/page?list=recent')).toBeNull()
  })
})
