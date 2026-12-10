import { describe, expect, it } from 'vitest'

import {
  CLOSED,
  DEFAULT_VIEW,
  formatSize,
  isOpenFor,
  listViewSearch,
  readListView,
  searchFrom,
  searchLabelKey,
  searchScopeKey,
  tabAfterKey,
  takesType,
  titleSearchHref,
  toggledFor,
  type ListView,
} from './list-view'

const read = (query: string) => readListView(new URLSearchParams(query))

describe('readListView', () => {
  it('is the default for an empty address', () => {
    expect(read('')).toEqual(DEFAULT_VIEW)
  })

  it('reads the list, the type and the term', () => {
    expect(read('list=contains&type=issue&q=%20design%20')).toEqual({
      list: 'contains',
      type: 'issue',
      term: 'design',
      keyword: '',
      descendants: false,
    })
  })

  it('reads a keyword filter, and below it only with a keyword (#336)', () => {
    expect(read('list=open_issues&keyword=%20project%2Fa%20&includeDescendants=1')).toMatchObject({
      keyword: 'project/a',
      descendants: true,
    })
    expect(read('list=open_issues&includeDescendants=1')).toMatchObject({ keyword: '', descendants: false })
  })

  it('reads what it does not know as the default rather than refusing', () => {
    expect(read('list=everything&type=folder')).toEqual(DEFAULT_VIEW)
  })
})

describe('listViewSearch', () => {
  it('is nothing for the default, so the plain address stays plain', () => {
    expect(listViewSearch(DEFAULT_VIEW)).toBe('')
  })

  it('carries only what the list reads', () => {
    expect(listViewSearch({ list: 'recent', type: 'issue', term: 'x' })).toBe('?list=recent')
    expect(listViewSearch({ list: 'ancient', type: 'issue', term: 'x' })).toBe('?list=ancient&type=issue')
    expect(listViewSearch({ list: 'prefix', type: 'document', term: '' })).toBe('?list=prefix')
  })

  it('reads back as the view it was written from', () => {
    const views: ListView[] = [
      { list: 'contains', type: 'issue', term: 'a & b', keyword: '', descendants: false },
      { list: 'prefix', type: 'document', term: 'Skill:', keyword: '', descendants: false },
      { list: 'longest', type: 'document', term: '', keyword: '', descendants: false },
      { list: 'open_issues', type: 'document', term: '', keyword: 'プロジェクト/a & b', descendants: true },
      { list: 'closed_issues', type: 'document', term: '', keyword: 'repo:github.com/o/n', descendants: false },
    ]
    for (const view of views) expect(read(listViewSearch(view).slice(1))).toEqual(view)
  })

  it('carries a keyword on the issue lists only (#336)', () => {
    expect(listViewSearch({ list: 'closed_issues', type: 'document', term: '', keyword: 'a', descendants: true })).toBe(
      '?list=closed_issues&keyword=a&includeDescendants=1',
    )
    expect(listViewSearch({ list: 'open_issues', type: 'document', term: '', keyword: '', descendants: true })).toBe(
      '?list=open_issues',
    )
    expect(listViewSearch({ list: 'recent', type: 'document', term: '', keyword: 'a', descendants: true })).toBe(
      '?list=recent',
    )
  })
})

describe('tabAfterKey', () => {
  it('moves along the row and round its ends', () => {
    expect(tabAfterKey('ArrowRight', 0, 3)).toBe(1)
    expect(tabAfterKey('ArrowRight', 2, 3)).toBe(0)
    expect(tabAfterKey('ArrowLeft', 0, 3)).toBe(2)
  })

  it('goes to the ends for Home and End', () => {
    expect(tabAfterKey('Home', 2, 3)).toBe(0)
    expect(tabAfterKey('End', 0, 3)).toBe(2)
  })

  it('leaves every other key alone', () => {
    expect(tabAfterKey('Enter', 1, 3)).toBeUndefined()
    expect(tabAfterKey('ArrowDown', 1, 3)).toBeUndefined()
    expect(tabAfterKey('ArrowRight', 0, 0)).toBeUndefined()
  })
})

describe('formatSize', () => {
  const unit = { bytes: 'bytes', kilobytes: 'KB' }

  it('says bytes while a page is small', () => {
    expect(formatSize(0, unit)).toBe('0 bytes')
    expect(formatSize(1023, unit)).toBe('1023 bytes')
  })

  it('says kilobytes after that, with a decimal only while it tells something', () => {
    expect(formatSize(1024, unit)).toBe('1.0 KB')
    expect(formatSize(1536, unit)).toBe('1.5 KB')
    expect(formatSize(40 * 1024, unit)).toBe('40 KB')
  })
})

describe('titleSearchHref', () => {
  it('opens the contains search for documents, which is a list that offers issues too', () => {
    const href = titleSearchHref('  design ')
    expect(href).toBe('/pages?list=contains&q=design')
    const view = readListView(new URLSearchParams(href.split('?')[1]))
    expect(view).toEqual({ list: 'contains', type: 'document', term: 'design', keyword: '', descendants: false })
    // The results screen draws the document/issue switch only for these.
    expect(takesType(view.list)).toBe(true)
  })
})

describe('the comments disclosure', () => {
  it('starts closed', () => {
    expect(isOpenFor(CLOSED, 'a')).toBe(false)
  })

  it('stays open while the same page is read again after a write', () => {
    const opened = toggledFor('a', true)
    // A reload draws "loading" and then the same page: nothing about it changes the state.
    expect(isOpenFor(opened, 'a')).toBe(true)
  })

  it('is closed on another page, without being told', () => {
    expect(isOpenFor(toggledFor('a', true), 'b')).toBe(false)
  })

  it('stays closed when somebody closed it', () => {
    expect(isOpenFor(toggledFor('a', false), 'a')).toBe(false)
  })
})

describe('searchFrom', () => {
  const on = (list: ListView['list'], type: ListView['type'] = 'document'): ListView => ({ list, type, term: '' })

  it('searches issues from the open and the closed issue lists', () => {
    expect(searchFrom(on('open_issues'), ' deploy ')).toEqual({ list: 'contains', type: 'issue', term: 'deploy' })
    expect(searchFrom(on('closed_issues'), 'deploy')).toEqual({ list: 'contains', type: 'issue', term: 'deploy' })
  })

  it('carries no state into the search, which the server cannot narrow by one', () => {
    const asked = searchFrom(on('closed_issues'), 'x')
    expect(Object.keys(asked).sort()).toEqual(['list', 'term', 'type'])
    // What the address says is all a reader gets back: no status in it.
    expect(listViewSearch(asked)).toBe('?list=contains&type=issue&q=x')
  })

  it('keeps the type chosen on the other list that takes one', () => {
    expect(searchFrom(on('ancient', 'issue'), 'x').type).toBe('issue')
    expect(searchFrom(on('ancient', 'document'), 'x').type).toBe('document')
  })

  it('searches documents, the server default, from the lists that hold both', () => {
    expect(searchFrom(on('recent', 'issue'), 'x')).toEqual({ list: 'contains', type: 'document', term: 'x' })
    expect(searchFrom(on('longest'), 'x').type).toBe('document')
  })

  it('stays on a search tab, with its kind and type', () => {
    expect(searchFrom(on('prefix', 'issue'), 'Skill:')).toEqual({ list: 'prefix', type: 'issue', term: 'Skill:' })
    expect(searchFrom(on('contains', 'document'), 'a')).toEqual({ list: 'contains', type: 'document', term: 'a' })
  })
})

describe('what the search box and its results say', () => {
  const view = (list: ListView['list'], type: ListView['type'] = 'document'): ListView => ({ list, type, term: '' })

  it('names issues on the issue lists, before anything is searched', () => {
    expect(searchLabelKey(view('open_issues'))).toBe('pages.containsIssues')
    expect(searchLabelKey(view('closed_issues'))).toBe('pages.containsIssues')
    expect(searchLabelKey(view('recent'))).toBe('pages.containsDocuments')
    expect(searchLabelKey(view('prefix', 'issue'))).toBe('pages.prefixIssues')
  })

  it('says the scope of a search only over a search, by the type that was searched', () => {
    expect(searchScopeKey(view('contains', 'issue'))).toBe('pages.scopeIssues')
    expect(searchScopeKey(view('prefix', 'document'))).toBe('pages.scopeDocuments')
    expect(searchScopeKey(view('open_issues'))).toBeNull()
  })

  it('says, in both languages, that open and closed both match', async () => {
    const { STRINGS } = await import('./i18n')
    expect(STRINGS.en['pages.scopeIssues']).toMatch(/open and closed/i)
    expect(STRINGS.ja['pages.scopeIssues']).toContain('開いているものも閉じたものも')
    expect(STRINGS.ja['pages.scopeDocuments']).toContain('閉じたもの')
  })
})
