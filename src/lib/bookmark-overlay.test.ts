import { expect, it } from 'vitest'

import { applyOverlay, type BookmarkRow, type OverlayEntry } from './bookmark-overlay'

const row = (pageId: string, title: string): BookmarkRow => ({
  pageId,
  title,
  type: 'document',
  status: 'active',
  issueNumber: null,
  deleted: false,
  gone: false,
  bookmarkedAt: '2026-12-03T00:00:00.000Z',
})

it('shows the last saved change while the index is behind, respecting title search', () => {
  const added = row('added', 'Ｐｒｏｊｅｃｔ notes')
  const removed = row('removed', 'Project plan')
  const other = row('other', 'Meeting notes')
  const changes = new Map<string, OverlayEntry>([
    [added.pageId, { bookmarked: true, row: added, at: 1 }],
    [removed.pageId, { bookmarked: false, at: 2 }],
    [other.pageId, { bookmarked: true, row: other, at: 3 }],
  ])

  expect(applyOverlay([removed], changes, 'project')).toEqual([added])
  const current = { ...added, title: 'Project renamed' }
  expect(applyOverlay([current], changes, 'project')).toEqual([current])
})
