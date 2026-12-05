import { describe, expect, it } from 'vitest'
import { pageTree, titleTrail, type TreePage } from './page-tree'

const page = (title: string, overrides: Partial<TreePage> = {}): TreePage => ({
  title, pageId: title, type: 'document', status: 'active', ...overrides,
})

describe('page title breadcrumb', () => {
  it('keeps each ancestor address and displays only the last segment as the heading', () => {
    expect(titleTrail('プロジェクト／サイト制作/トップページ')).toEqual({
      ancestors: [
        { name: 'プロジェクト', title: 'プロジェクト' },
        { name: 'サイト制作', title: 'プロジェクト/サイト制作' },
      ],
      name: 'トップページ',
    })
  })

  it.each(['Home', '/first', 'A//B', 'A/ /B', 'A/'])('preserves the literal title %s', (title) => {
    expect(titleTrail(title)).toEqual({ ancestors: [], name: title })
  })
})

describe('page title tree', () => {
  it('shows standalone active documents as root pages', () => {
    expect(pageTree([page('Projects'), page('Notes'), page('Hidden', { status: 'inactive' })])).toEqual([
      { name: 'Notes', title: 'Notes', pageId: 'Notes', children: [] },
      { name: 'Projects', title: 'Projects', pageId: 'Projects', children: [] },
    ])
  })

  it('groups slash titles even when the parent page does not exist', () => {
    expect(pageTree([page('プロジェクト/alayashiki/設計')])).toEqual([
      { name: 'プロジェクト', title: 'プロジェクト', pageId: undefined, children: [
        { name: 'alayashiki', title: 'プロジェクト/alayashiki', pageId: undefined, children: [
          { name: '設計', title: 'プロジェクト/alayashiki/設計', pageId: 'プロジェクト/alayashiki/設計', children: [] },
        ] },
      ] },
    ])
  })

  it('links a real parent page, excludes inactive pages and issues, and retains literal titles', () => {
    const tree = pageTree([
      page('A'), page('A/B'), page('A/hidden', { status: 'inactive' }),
      page('A/issue', { type: 'issue' }), page('A//literal'), page('/literal'), page('A/'),
    ])
    expect(tree).toEqual([
      { name: '/literal', title: '/literal', pageId: '/literal', children: [] },
      { name: 'A', title: 'A', pageId: 'A', children: [
        { name: 'B', title: 'A/B', pageId: 'A/B', children: [] },
      ] },
      { name: 'A/', title: 'A/', pageId: 'A/', children: [] },
      { name: 'A//literal', title: 'A//literal', pageId: 'A//literal', children: [] },
    ])
  })

  it('merges case and width variants using actual page titles and ids', () => {
    const tree = pageTree([
      page('Project'), page('project/A'), page('ＰＲＯＪＥＣＴ/B'),
      page('PROJECT/a/Child'),
    ])
    expect(tree).toEqual([{ name: 'Project', title: 'Project', pageId: 'Project', children: [
      { name: 'A', title: 'project/A', pageId: 'project/A', children: [
        { name: 'Child', title: 'PROJECT/a/Child', pageId: 'PROJECT/a/Child', children: [] },
      ] },
      { name: 'B', title: 'ＰＲＯＪＥＣＴ/B', pageId: 'ＰＲＯＪＥＣＴ/B', children: [] },
    ] }])
  })

  it('treats fullwidth and ASCII slashes as the same boundaries regardless of input order', () => {
    const first = page('A／B/C')
    const second = page('A/B/D')
    const expected = [{ name: 'A', title: 'A', pageId: undefined, children: [
      { name: 'B', title: 'A/B', pageId: undefined, children: [
        { name: 'C', title: first.title, pageId: first.pageId, children: [] },
        { name: 'D', title: second.title, pageId: second.pageId, children: [] },
      ] },
    ] }]
    expect(pageTree([first, second])).toEqual(expected)
    expect(pageTree([second, first])).toEqual(expected)
  })
})
