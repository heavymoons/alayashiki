import { describe, expect, it } from 'vitest'

import {
  backlinkKeyword,
  editHref,
  historyHref,
  keywordHref,
  newPageHref,
  pageArguments,
  pageHref,
  readAddress,
  titleFromPath,
  refusalOf,
  type PageAddress,
} from './pages'

/** A link as the browser follows it: parsed against an origin, then read back. */
const follow = (href: string) => {
  const url = new URL(href, 'https://example.com')
  const parts = url.pathname.startsWith('/page/') ? url.pathname.slice(6).split('/').map(decodeURIComponent) : undefined
  return { pathname: url.pathname, address: parts ? { by: 'title', title: parts.join('/') } : readAddress(url.searchParams) }
}

describe('naming a page in a URL', () => {
  it('carries every title there is, and gives it back unchanged', () => {
    for (const title of [
      'Home',
      '.',
      '..',
      '../..',
      '/',
      'a/b',
      '?',
      '#12 is not a document title, but a title may hold #',
      '100% & more = less + 1',
      ' leading and trailing ',
      'ログイン修正',
      'emoji 🦊',
      '[[x]]',
    ]) {
      const href = pageHref({ by: 'title', title })
      const { pathname, address } = follow(href)
      expect(pathname.startsWith('/page'), title).toBe(true)
      expect(address, title).toEqual({ by: 'title', title })
    }
  })

  it('uses readable paths without route collisions or path-normalized names', () => {
    expect(pageHref({ by: 'title', title: 'プロジェクト/alayashiki' })).toBe('/page/%E3%83%97%E3%83%AD%E3%82%B8%E3%82%A7%E3%82%AF%E3%83%88/alayashiki')
    expect(pageHref({ by: 'title', title: 'new' })).toBe('/page?title=new')
    expect(pageHref({ by: 'title', title: 'edit/child' })).toBe('/page?title=edit%2Fchild')
    expect(pageHref({ by: 'title', title: 'a/../b' })).toBe('/page?title=a%2F..%2Fb')
  })

  it('reads the encoded browser pathname once, including literal percent sequences', () => {
    for (const title of ['heavymoons/alayashiki#173 日本語', '100% & more', '%23', '%E3%81%82', 'a/%2F/b', '設計/概要']) {
      const href = pageHref({ by: 'title', title })
      const pathname = new URL(href, 'https://example.com').pathname
      expect(titleFromPath(pathname), title).toBe(title)
    }
    expect(titleFromPath('/page/%E3%81')).toBeNull()
    expect(titleFromPath('/page')).toBeNull()
  })

  it('carries an issue number and a page id', () => {
    expect(follow(pageHref({ by: 'issue', issueNumber: 12 })).address).toEqual({
      by: 'issue',
      issueNumber: 12,
    })
    expect(follow(pageHref({ by: 'id', pageId: 'p-1/2' })).address).toEqual({
      by: 'id',
      pageId: 'p-1/2',
    })
  })

  it('opens a history by id only', () => {
    const url = new URL(historyHref('abc def'), 'https://example.com')
    expect(url.pathname).toBe('/page/history')
    expect(url.searchParams.get('id')).toBe('abc def')
    expect([...url.searchParams.keys()]).toEqual(['id'])
  })

  it('opens a history on one revision\'s change, still by id', () => {
    const url = new URL(historyHref('abc def', 'rev 1'), 'https://example.com')
    expect(url.pathname).toBe('/page/history')
    expect(url.searchParams.get('id')).toBe('abc def')
    expect(url.searchParams.get('revision')).toBe('rev 1')
  })

  it('reads an issue as the index reads #12', () => {
    const read = (issue: string) => readAddress(new URLSearchParams({ issue }))
    expect(read('012')).toEqual({ by: 'issue', issueNumber: 12 })
    expect(read('0').by).toBe('none')
    expect(read('1234567890').by).toBe('none')
    expect(read('-1').by).toBe('none')
    expect(read('1.5').by).toBe('none')
    expect(read('').by).toBe('none')
  })

  it('names exactly one page', () => {
    expect(readAddress(new URLSearchParams('')).by).toBe('none')
    expect(readAddress(new URLSearchParams('title=a&id=b')).by).toBe('none')
    expect(readAddress(new URLSearchParams('title=')).by).toBe('none')
    expect(readAddress(new URLSearchParams('id=')).by).toBe('none')
  })

  it('asks the server with the same name', () => {
    const cases: [PageAddress, unknown][] = [
      [{ by: 'title', title: '..' }, { title: '..' }],
      [{ by: 'issue', issueNumber: 3 }, { issueNumber: 3 }],
      [{ by: 'id', pageId: 'p' }, { pageId: 'p' }],
    ]
    for (const [address, args] of cases) expect(pageArguments(address)).toEqual(args)
  })
})

describe('the keyword a page is linked by', () => {
  it('is the normalised title for a document', () => {
    expect(backlinkKeyword({ type: 'document', title: '  Design ' })).toBe('design')
    expect(backlinkKeyword({ type: 'document', title: 'ＤＥＳＩＧＮ' })).toBe('design')
    expect(backlinkKeyword({ type: 'document', title: '..' })).toBe('..')
  })

  it('is #number for an issue, whatever its title', () => {
    expect(backlinkKeyword({ type: 'issue', title: 'ログイン修正', issueNumber: 12 })).toBe('#12')
  })

  it('falls back to the title for an issue with no number', () => {
    expect(backlinkKeyword({ type: 'issue', title: 'X', issueNumber: null })).toBe('x')
  })

  it('leads back to the page it names', () => {
    expect(follow(keywordHref('#12')).address).toEqual({ by: 'issue', issueNumber: 12 })
    expect(follow(keywordHref('design')).address).toEqual({ by: 'title', title: 'design' })
    expect(follow(keywordHref('repo:github.com/o/r')).address).toEqual({
      by: 'title',
      title: 'repo:github.com/o/r',
    })
  })
})

describe('a refusal', () => {
  it('is read by its code', () => {
    expect(refusalOf('gone: this page has been deleted')).toEqual({
      code: 'gone',
      detail: 'this page has been deleted',
    })
    expect(refusalOf('notFound: no document is titled "x: y"')).toEqual({
      code: 'notFound',
      detail: 'no document is titled "x: y"',
    })
  })

  it('is something else when it starts with no code', () => {
    expect(refusalOf('Network error: oops')).toEqual({ code: null, detail: 'Network error: oops' })
    expect(refusalOf('no colon at all').code).toBeNull()
  })
})

describe('the write screens', () => {
  it('edit a page by its id', () => {
    const url = new URL(editHref('a/b c'), 'https://example.com')
    expect(url.pathname).toBe('/page/edit')
    expect(url.searchParams.get('id')).toBe('a/b c')
  })

  it('make a page with what was given, any title included', () => {
    expect(newPageHref()).toBe('/page/new')
    for (const title of ['.', '..', 'a&b=c', 'Design|設計']) {
      const url = new URL(newPageHref({ type: 'document', title }), 'https://example.com')
      expect(url.pathname).toBe('/page/new')
      expect(url.searchParams.get('type')).toBe('document')
      expect(url.searchParams.get('title')).toBe(title)
    }
  })

  it('ask for a drawing by name, and for Markdown by saying nothing (#339)', () => {
    expect(newPageHref({ type: 'document', format: 'svg' })).toBe('/page/new?type=document&format=svg')
    expect(newPageHref({ type: 'document', format: 'markdown' })).toBe('/page/new?type=document')
  })
})
