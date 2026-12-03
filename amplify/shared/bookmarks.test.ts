import { describe, expect, it } from 'vitest'

import {
  bookmarkLimit,
  bookmarkSearchTerm,
  DEFAULT_BOOKMARK_PAGE_SIZE,
  isPageId,
  MAX_BOOKMARK_PAGE_SIZE,
  MAX_BOOKMARK_SEARCH_LENGTH,
  parseBookmarkCursor,
  titleMatches,
} from './bookmarks'
import { bookmarkKey, bookmarkMemberPk, bookmarkMemberSk } from './keys'

const PAGE = '0b3c5d7e-1234-4abc-8def-0123456789ab'

describe('bookmark keys', () => {
  it('scopes a member’s list by workspace and orders it by time, ending in the page', () => {
    expect(bookmarkKey('m1', PAGE)).toBe(`m1#${PAGE}`)
    expect(bookmarkMemberPk('ws-default', 'm1')).toBe('WS#ws-default#MEMBER#m1')
    expect(bookmarkMemberSk('2026-12-03T00:00:00.000Z', PAGE)).toBe(`2026-12-03T00:00:00.000Z#${PAGE}`)
  })
})

describe('bookmark cursors', () => {
  it('reads back the position a listing handed out', () => {
    expect(parseBookmarkCursor(bookmarkMemberSk('2026-12-03T00:00:00.000Z', PAGE))).toEqual({
      createdAt: '2026-12-03T00:00:00.000Z',
      pageId: PAGE,
    })
    expect(parseBookmarkCursor(undefined)).toBeNull()
    expect(parseBookmarkCursor('')).toBeNull()
  })

  it('refuses anything else, a partition key above all', () => {
    for (const forged of ['WS#ws-default#MEMBER#someone', `then#${PAGE}`, '2026-12-03T00:00:00.000Z#not-a-page', PAGE]) {
      expect(() => parseBookmarkCursor(forged), forged).toThrow(/invalid/)
    }
  })
})

describe('bookmark limits and search', () => {
  it('clamps the page size and refuses a fraction', () => {
    expect(bookmarkLimit(undefined)).toBe(DEFAULT_BOOKMARK_PAGE_SIZE)
    expect(bookmarkLimit(0)).toBe(1)
    expect(bookmarkLimit(10_000)).toBe(MAX_BOOKMARK_PAGE_SIZE)
    expect(() => bookmarkLimit(1.5)).toThrow(/invalid/)
  })

  it('matches titles ignoring case and width, and treats an empty term as none', () => {
    const term = bookmarkSearchTerm(' ＭＥＥＴ ')
    expect(term).toBe('meet')
    expect(titleMatches('Weekly meeting', term)).toBe(true)
    expect(titleMatches('Design', term)).toBe(false)
    expect(bookmarkSearchTerm('   ')).toBeNull()
    expect(titleMatches('anything', null)).toBe(true)
    expect(() => bookmarkSearchTerm('x'.repeat(MAX_BOOKMARK_SEARCH_LENGTH + 1))).toThrow(/invalid/)
  })

  it('recognises page ids as newId makes them', () => {
    expect(isPageId(PAGE)).toBe(true)
    expect(isPageId('Home')).toBe(false)
    expect(isPageId(undefined)).toBe(false)
  })
})
