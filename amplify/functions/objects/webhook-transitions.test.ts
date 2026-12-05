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

  it('on an edit that also hides comments, still once: hiding is bookkeeping', async () => {
    lib.editPage.mockResolvedValue({ pageId: PAGE, revisionId: REVISION, updatedAt: 't', indexed: true })
    lib.hideComments.mockResolvedValue({ hidden: ['c1'], alreadyHidden: [] })
    await call('writePage', { pageId: PAGE, expectedRevisionId: 'r0', content: 'y', resolvesComments: ['c1', 'c2'] })
    expect(published()).toHaveLength(1)
  })

  it('on a status change that changed it, and not on one that did not', async () => {
    lib.setPageStatus.mockResolvedValueOnce({ changed: true, updatedAt: 't' })
    await call('setPageStatus', { pageId: PAGE, status: 'inactive' })
    expect(published()).toEqual([{ type: 'page.status_changed', pageId: PAGE }])
    lib.setPageStatus.mockResolvedValueOnce({ changed: false })
    await call('setPageStatus', { pageId: PAGE, status: 'inactive' })
    expect(published()).toHaveLength(1)
  })

  it('on a comment that closed the page, as that status change — and not on a comment alone', async () => {
    lib.addComment.mockResolvedValueOnce({ commentId: 'c', commentSk: 'sk', updatedAt: 't', statusChanged: true })
    const answer = (await call('commentOnPage', { pageId: PAGE, body: 'done', status: 'inactive' })) as Record<string, unknown>
    expect(published()).toEqual([{ type: 'page.status_changed', pageId: PAGE }])
    expect(answer).not.toHaveProperty('statusChanged')
    lib.addComment.mockResolvedValueOnce({ commentId: 'c', commentSk: 'sk', updatedAt: 't', statusChanged: false })
    await call('commentOnPage', { pageId: PAGE, body: 'progress' })
    expect(published()).toHaveLength(1)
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

  it('for marking a page useful, or hiding and showing comments', async () => {
    lib.markPageUseful.mockResolvedValue({ lastActiveAt: 't' })
    lib.hideComments.mockResolvedValue({ hidden: ['c1'], alreadyHidden: [] })
    lib.restoreComments.mockResolvedValue({ restored: ['c1'], alreadyActive: [] })
    await call('markPageUseful', { pageId: PAGE })
    await call('setCommentStatus', { pageId: PAGE, commentSks: ['c1'], status: 'inactive' })
    await call('setCommentStatus', { pageId: PAGE, commentSks: ['c1'], status: 'active' })
    expect(publish).not.toHaveBeenCalled()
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
