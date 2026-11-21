import { beforeAll, describe, expect, it } from 'vitest'

import { pageProblems } from '../../shared/export-format'

/**
 * A page an administrator is purging, or has purged (#231), as an export
 * writes it: blanked, whatever its rows still hold.
 *
 * An export begun after the purge's mark reads rows the purge may not have
 * reached yet — a revision with its body, a comment with its words. What it
 * writes has to be what the purge will leave, so that no archive in the
 * bucket ever holds what is being purged, and has to verify. Built from rows
 * as the tables hold them, with no database.
 */
let archivePageOf: typeof import('./handler').archivePageOf

beforeAll(async () => {
  process.env.AWS_REGION ??= 'ap-northeast-1'
  ;({ archivePageOf } = await import('./handler'))
})

const STARTED = '2026-11-20T00:00:00.000Z'
const DONE = '2026-11-20T00:05:00.000Z'

/** A deleted document whose purge has begun: its title gone from the row, its first revision not reached yet. */
const pageRow = (extra: Record<string, unknown> = {}) => ({
  workspaceId: 'ws-default',
  pageId: 'p-1',
  type: 'document',
  status: 'active',
  title: '',
  currentRevisionId: 'r2',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: STARTED,
  createdByActorId: 'writer',
  lastEditedByActorId: 'writer',
  deletedAt: '2026-11-10T00:00:00.000Z',
  commentCount: 2,
  activeCommentCount: 1,
  purgeState: 'purging',
  purgeStartedAt: STARTED,
  purgedByActorId: 'admin',
  writeCount: 9,
  ...extra,
})

type Rows = { revisions: Record<string, unknown>[]; comments: Record<string, unknown>[]; keywords: Record<string, unknown>[] }

const rows = (): Rows => ({
  revisions: [
    {
      revisionId: 'r1',
      title: 'MARKER-title',
      type: 'document',
      content: 'MARKER-body [[marker-link]]',
      createdAt: '2026-11-01T00:00:00.000Z',
      createdByActorId: 'writer',
    },
    {
      revisionId: 'r2',
      parentRevisionId: 'r1',
      title: '',
      type: 'document',
      content: '',
      createdAt: '2026-11-10T00:00:00.000Z',
      createdByActorId: 'writer',
      redactedAt: STARTED,
      redactedByActorId: 'admin',
    },
  ],
  comments: [
    { commentId: 'c1', kind: 'comment', body: 'MARKER-comment', status: 'active', createdAt: '2026-11-02T00:00:00.000Z', createdByActorId: 'writer' },
    { commentId: 'c2', kind: 'comment', body: 'hidden MARKER', status: 'inactive', createdAt: '2026-11-03T00:00:00.000Z', createdByActorId: 'writer' },
  ],
  keywords: [{ keyword: 'marker-link', linkedAt: '2026-11-01T00:00:00.000Z' }],
})

describe('an export of a page being purged', () => {
  it('writes it blanked, every revision and comment redacted, and no keyword — and it verifies', () => {
    const archived = archivePageOf(pageRow(), rows())
    expect(JSON.stringify(archived)).not.toContain('MARKER')
    expect(JSON.stringify(archived)).not.toContain('marker')
    expect(archived).toMatchObject({ title: '', keywords: [], activeCommentCount: 0, commentCount: 2, purgedAt: STARTED })
    // The one the purge had not reached: redacted as of the purge's start, by its administrator.
    expect(archived.revisions[0]).toMatchObject({ title: '', content: '', redactedAt: STARTED, redactedByActorId: 'admin' })
    expect(archived.revisions[1]).toMatchObject({ redactedAt: STARTED, redactedByActorId: 'admin' })
    for (const comment of archived.comments) {
      expect(comment).toMatchObject({ body: '', status: 'inactive', redactedAt: STARTED, redactedByActorId: 'admin' })
    }
    expect(pageProblems(archived)).toEqual([])
  })

  it('carries purgedAt as the purge finished it, once it has', () => {
    const archived = archivePageOf(pageRow({ purgeState: 'purged', purgedAt: DONE }), rows())
    expect(archived.purgedAt).toBe(DONE)
    expect(pageProblems(archived)).toEqual([])
  })

  it('leaves an event as it is: it says nothing anybody wrote', () => {
    const withEvent = rows()
    withEvent.comments.push({
      commentId: 'e1',
      kind: 'event',
      body: 'status: active → inactive',
      fromStatus: 'active',
      toStatus: 'inactive',
      createdAt: '2026-11-04T00:00:00.000Z',
      createdByActorId: 'writer',
    })
    const archived = archivePageOf(pageRow({ status: 'inactive' }), withEvent)
    expect(archived.comments.find((comment) => comment.commentId === 'e1')).toMatchObject({
      kind: 'event',
      body: 'status: active → inactive',
    })
    expect(archived.comments.find((comment) => comment.commentId === 'e1')?.redactedAt).toBeUndefined()
  })

  it('writes a page nobody is purging as it was', () => {
    const plain: Record<string, unknown> = pageRow({ title: 'Kept' })
    for (const field of ['purgeState', 'purgeStartedAt', 'purgedByActorId']) delete plain[field]
    const archived = archivePageOf(plain, rows())
    expect(archived.title).toBe('Kept')
    expect(archived.purgedAt).toBeUndefined()
    expect(archived.revisions[0]!.content).toContain('MARKER-body')
  })
})
