import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Which page fields publish a webhook event, and when (#323).
 *
 * The library under the fields is stubbed: what is asserted is that each
 * transition publishes exactly one canonical event after its write has
 * returned, and that a write that was refused, changed nothing or is
 * bookkeeping publishes none.
 */
const lib = vi.hoisted(() => ({
  createPage: vi.fn(),
  editPage: vi.fn(),
  setPageStatus: vi.fn(),
  addComment: vi.fn(),
  deletePage: vi.fn(),
  markPageUseful: vi.fn(),
  hideComments: vi.fn(),
  restoreComments: vi.fn(),
  fileDownloadUrl: vi.fn(),
}))

vi.mock('../shared/pages', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/pages')>()),
  createPage: lib.createPage,
  editPage: lib.editPage,
  setPageStatus: lib.setPageStatus,
  addComment: lib.addComment,
  deletePage: lib.deletePage,
  markPageUseful: lib.markPageUseful,
  hideComments: lib.hideComments,
  restoreComments: lib.restoreComments,
}))
vi.mock('../shared/files', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/files')>()),
  fileDownloadUrl: lib.fileDownloadUrl,
}))
vi.mock('../shared/page-reads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/page-reads')>()),
  activeCommentsSinceBody: vi.fn(async () => ({ count: 0, complete: true })),
}))

const { PageRefusal } = await import('../shared/pages')
const { resolvePageField } = await import('./page-resolvers')
type Deps = import('./page-resolvers').PageResolverDeps

const PAGE = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
const REVISION = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e'
const FILE = '0f8fad5b-d9cb-469f-a165-70867728950e'

/** Comments as the thread keys them: `{createdAt}#{commentId}`. Only the first is ever changed below. */
const COMMENT1 = 'c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f'
const SK1 = `2026-12-07T01:00:00.000Z#${COMMENT1}`
const SK2 = '2026-12-07T02:00:00.000Z#d4e5f6a7-b8c9-4d0e-9f1a-2b3c4d5e6f70'
const SK3 = '2026-12-07T03:00:00.000Z#e5f6a7b8-c9d0-4e1f-8a2b-3c4d5e6f7081'

/**
 * `hideComments` (or, with `restoring`, `restoreComments`) as the library
 * behaves: one comment at a time, in order, `onChanged` after each one it
 * changed, and a refusal that stops the call where it happens.
 */
const hiding =
  (outcomes: Record<string, 'hidden' | 'alreadyHidden' | 'refused'>, restoring = false) =>
  async (_client: unknown, args: { commentSks: string[]; onChanged?: (sk: string) => Promise<void> }) => {
    const changed: string[] = []
    const unchanged: string[] = []
    for (const sk of args.commentSks) {
      if (outcomes[sk] === 'refused') throw new PageRefusal('invalid', `${sk} is an event, not a comment, and is never shown`)
      if (outcomes[sk] === 'hidden') {
        changed.push(sk)
        await args.onChanged?.(sk)
      } else unchanged.push(sk)
    }
    return restoring ? { restored: changed, alreadyActive: unchanged } : { hidden: changed, alreadyHidden: unchanged }
  }

const publish = vi.fn(async () => {})
const deps: Deps = {
  client: {} as DynamoDBDocumentClient,
  requireMember: async () => ({ memberId: 'm1', role: 'member', status: 'active' }),
  actorOf: () => 'm1',
  agentOf: () => undefined,
  workspaceRef: async () => 'ref',
  publish,
}

const call = (fieldName: string, args: Record<string, unknown>) =>
  resolvePageField(deps, { fieldName, arguments: args, identity: { sub: 'm1' } } as never)

const published = () => publish.mock.calls.map((args) => (args as unknown[])[0])

beforeEach(() => {
  publish.mockClear()
  for (const fn of Object.values(lib)) fn.mockReset()
})

describe('a page transition publishes one event', () => {
  it('on create, after the page is written', async () => {
    lib.createPage.mockImplementation(async () => {
      expect(publish).not.toHaveBeenCalled()
      return { pageId: PAGE, revisionId: REVISION, updatedAt: 't', indexed: true, issueNumber: 3 }
    })
    await call('writePage', { type: 'issue', title: 'A task', content: 'x' })
    expect(published()).toEqual([{ type: 'page.created', pageId: PAGE, revisionId: REVISION }])
  })

  it('on an edit, once, whatever it changed — a rename and a close included', async () => {
    lib.editPage.mockResolvedValue({ pageId: PAGE, revisionId: REVISION, updatedAt: 't', indexed: true })
    await call('writePage', { pageId: PAGE, expectedRevisionId: 'r0', title: 'Renamed', status: 'inactive', content: 'y' })
    expect(published()).toEqual([{ type: 'page.updated', pageId: PAGE, revisionId: REVISION }])
  })

  it('on an edit that also hides comments, once for the edit and once for each comment it actually hid', async () => {
    lib.editPage.mockResolvedValue({ pageId: PAGE, revisionId: REVISION, updatedAt: 't', indexed: true })
    // c1 is hidden now, c2 was hidden already, and c3 is refused: only c1 changed.
    lib.hideComments.mockImplementation(hiding({ [SK1]: 'hidden', [SK2]: 'alreadyHidden', [SK3]: 'refused' }))
    const answer = (await call('writePage', {
      pageId: PAGE,
      expectedRevisionId: 'r0',
      content: 'y',
      resolvesComments: [SK1, SK2, SK3],
    })) as Record<string, unknown>
    expect(published()).toEqual([
      { type: 'page.updated', pageId: PAGE, revisionId: REVISION },
      { type: 'comment.status_changed', pageId: PAGE, commentId: COMMENT1 },
    ])
    expect(answer.commentsNotHidden).toEqual([{ commentSk: SK3, reason: expect.stringMatching(/^invalid: /) }])
  })

  it('on an edit that carries a comment, as the edit and as that comment', async () => {
    lib.editPage.mockResolvedValue({ pageId: PAGE, revisionId: REVISION, updatedAt: 't', indexed: true, commentId: COMMENT1, commentSk: SK1 })
    await call('writePage', { pageId: PAGE, expectedRevisionId: 'r0', content: 'y', comment: 'why' })
    expect(published()).toEqual([
      { type: 'page.updated', pageId: PAGE, revisionId: REVISION },
      { type: 'comment.created', pageId: PAGE, commentId: COMMENT1 },
    ])
  })

  it('on a create that carries a comment, as the page and as that comment', async () => {
    lib.createPage.mockResolvedValue({ pageId: PAGE, revisionId: REVISION, updatedAt: 't', indexed: true, commentId: COMMENT1, commentSk: SK1 })
    await call('writePage', { title: 'A page', content: 'x', comment: 'first' })
    expect(published()).toEqual([
      { type: 'page.created', pageId: PAGE, revisionId: REVISION },
      { type: 'comment.created', pageId: PAGE, commentId: COMMENT1 },
    ])
  })

  it('on a status change that changed it, and not on one that did not', async () => {
    lib.setPageStatus.mockResolvedValueOnce({ changed: true, updatedAt: 't' })
    await call('setPageStatus', { pageId: PAGE, status: 'inactive' })
    expect(published()).toEqual([{ type: 'page.status_changed', pageId: PAGE }])
    lib.setPageStatus.mockResolvedValueOnce({ changed: false })
    await call('setPageStatus', { pageId: PAGE, status: 'inactive' })
    expect(published()).toHaveLength(1)
  })

  it('on a comment, as comment.created, after it is written', async () => {
    lib.addComment.mockImplementationOnce(async () => {
      expect(publish).not.toHaveBeenCalled()
      return { commentId: COMMENT1, commentSk: SK1, updatedAt: 't', statusChanged: false }
    })
    await call('commentOnPage', { pageId: PAGE, body: 'progress' })
    expect(published()).toEqual([{ type: 'comment.created', pageId: PAGE, commentId: COMMENT1 }])
  })

  it('on a comment that closed the page, as the comment and as that status change', async () => {
    lib.addComment.mockResolvedValueOnce({ commentId: COMMENT1, commentSk: SK1, updatedAt: 't', statusChanged: true })
    const answer = (await call('commentOnPage', { pageId: PAGE, body: 'done', status: 'inactive' })) as Record<string, unknown>
    expect(published()).toEqual([
      { type: 'comment.created', pageId: PAGE, commentId: COMMENT1 },
      { type: 'page.status_changed', pageId: PAGE },
    ])
    expect(answer).not.toHaveProperty('statusChanged')
  })

  it('on a comment that named the status the page already had, as the comment alone', async () => {
    lib.addComment.mockResolvedValueOnce({ commentId: COMMENT1, commentSk: SK1, updatedAt: 't', statusChanged: false })
    await call('commentOnPage', { pageId: PAGE, body: 'still open', status: 'active' })
    expect(published()).toEqual([{ type: 'comment.created', pageId: PAGE, commentId: COMMENT1 }])
  })

  it.each([
    ['inactive', 'hideComments'],
    ['active', 'restoreComments'],
  ] as const)('on setting comments %s, once for each comment whose status changed', async (status, fn) => {
    lib[fn].mockImplementation(hiding({ [SK1]: 'hidden', [SK2]: 'alreadyHidden' }, fn === 'restoreComments'))
    const answer = (await call('setCommentStatus', { pageId: PAGE, commentSks: [SK1, SK2], status })) as Record<string, unknown>
    expect(published()).toEqual([{ type: 'comment.status_changed', pageId: PAGE, commentId: COMMENT1 }])
    expect(answer).toMatchObject({ changed: [SK1], unchanged: [SK2] })
  })

  it('on comments hidden before a later one was refused, though the call fails', async () => {
    lib.hideComments.mockImplementation(hiding({ [SK1]: 'hidden', [SK3]: 'refused', [SK2]: 'hidden' }))
    await expect(
      call('setCommentStatus', { pageId: PAGE, commentSks: [SK1, SK3, SK2], status: 'inactive' }),
    ).rejects.toThrow(/^invalid: /)
    expect(published()).toEqual([{ type: 'comment.status_changed', pageId: PAGE, commentId: COMMENT1 }])
  })

  it('on a soft delete', async () => {
    lib.deletePage.mockResolvedValue({ pageId: PAGE, revisionId: REVISION, updatedAt: 't', indexed: true })
    await call('deletePage', { pageId: PAGE, expectedRevisionId: 'r0' })
    expect(published()).toEqual([{ type: 'page.deleted', pageId: PAGE, revisionId: REVISION }])
  })
})

describe('no event is published', () => {
  it('for a write that was refused', async () => {
    lib.editPage.mockRejectedValue(new PageRefusal('conflict', 'stale'))
    await expect(call('writePage', { pageId: PAGE, expectedRevisionId: 'r0', content: 'y' })).rejects.toThrow(/^conflict: /)
    lib.deletePage.mockRejectedValue(new PageRefusal('gone', 'deleted'))
    await expect(call('deletePage', { pageId: PAGE, expectedRevisionId: 'r0' })).rejects.toThrow(/^gone: /)
    lib.setPageStatus.mockRejectedValue(new PageRefusal('importing', 'held'))
    await expect(call('setPageStatus', { pageId: PAGE, status: 'active' })).rejects.toThrow(/^importing: /)
    expect(publish).not.toHaveBeenCalled()
  })

  it('for a create refused before anything was written', async () => {
    await expect(call('writePage', { title: 'x', status: 'inactive' })).rejects.toThrow(/^invalid: /)
    expect(lib.createPage).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
  })

  it('for marking a page useful', async () => {
    lib.markPageUseful.mockResolvedValue({ lastActiveAt: 't' })
    await call('markPageUseful', { pageId: PAGE })
    expect(publish).not.toHaveBeenCalled()
  })

  it('for a comment that was refused, or comments that already had the status asked for', async () => {
    lib.addComment.mockRejectedValueOnce(new PageRefusal('gone', 'this page has been deleted'))
    await expect(call('commentOnPage', { pageId: PAGE, body: 'late' })).rejects.toThrow(/^gone: /)
    lib.hideComments.mockImplementation(hiding({ [SK1]: 'alreadyHidden' }))
    lib.restoreComments.mockImplementation(hiding({ [SK1]: 'alreadyHidden' }, true))
    await call('setCommentStatus', { pageId: PAGE, commentSks: [SK1], status: 'inactive' })
    await call('setCommentStatus', { pageId: PAGE, commentSks: [SK1], status: 'active' })
    expect(publish).not.toHaveBeenCalled()
  })

  it('for an edit that carried no comment', async () => {
    lib.editPage.mockResolvedValue({ pageId: PAGE, revisionId: REVISION, updatedAt: 't', indexed: true })
    await call('writePage', { pageId: PAGE, expectedRevisionId: 'r0', content: 'y', comment: '' })
    expect(published()).toEqual([{ type: 'page.updated', pageId: PAGE, revisionId: REVISION }])
  })
})

describe('a file', () => {
  const answer = { fileId: FILE, pageId: PAGE, name: 'a.pdf', contentType: 'application/pdf', sizeBytes: 1, url: 'u', expiresAt: 'e' }

  it('publishes file.ready when this call is the one that confirmed it', async () => {
    lib.fileDownloadUrl.mockImplementation(async (_client, args: { onConfirmed?: (file: { fileId: string; pageId: string }) => Promise<void> }) => {
      await args.onConfirmed?.({ fileId: FILE, pageId: PAGE })
      return answer
    })
    await call('fileUrl', { fileId: FILE })
    expect(published()).toEqual([{ type: 'file.ready', pageId: PAGE, fileId: FILE }])
  })

  it('publishes nothing for a file that was ready already, or that a read-only key may not confirm', async () => {
    lib.fileDownloadUrl.mockResolvedValueOnce(answer)
    await call('fileUrl', { fileId: FILE })
    lib.fileDownloadUrl.mockRejectedValueOnce(new PageRefusal('forbidden', 'not confirmed'))
    await expect(call('fileUrl', { fileId: FILE, confirmUpload: false })).rejects.toThrow(/^forbidden: /)
    expect(publish).not.toHaveBeenCalled()
  })
})
