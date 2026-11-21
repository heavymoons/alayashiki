import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { FILES_NOT_CARRIED_PATH, FILES_PATH, fileBytesPath } from '../../shared/export-format'
import type { ArchiveFileNotCarried, ArchivePageFile, Manifest } from '../../shared/export-format'
import { localAvailable } from '../../testing/local'
import {
  archiveOf,
  createPage,
  deleteToCompletion,
  describeWorkspaceRow,
  exportToCompletion,
  failureOf,
  json,
  startDeployment,
  uploadFile,
  verifyFiles,
  workspaceRow,
} from '../import/fixture'
import type { Deployment, Uploaded } from '../import/fixture'

/**
 * A purged file and an export (#231), in both orders.
 *
 * Marked first: an export begun afterwards reads the row strongly, finds it
 * being purged or purged, and carries neither its bytes nor its row — while
 * the file beside it is carried as before, and the archive still verifies.
 * Held first: the purge is refused for as long as the export holds the
 * workspace, and goes through once the archive is deleted and the hold
 * released.
 */
const available = await localAvailable()

let source: Deployment
const made: Record<string, Uploaded> = {}

const bytesOf = (seed: number, length: number): Buffer => Buffer.from(Array.from({ length }, (_, i) => (i * seed + 3) % 251))

beforeAll(async () => {
  if (!available) return
  source = await startDeployment('xpurge', 'member-source')
  await describeWorkspaceRow(source, { label: 'mine', purpose: 'personal', projectScope: ['alayashiki'] })
  const pageId = (await createPage(source, 'Attachments', 'files on it')).pageId
  made.kept = await uploadFile(source, pageId, 'kept.png', bytesOf(3, 300), { contentType: 'image/png' })
  made.purged = await uploadFile(source, pageId, 'secret-a.pdf', bytesOf(5, 400))
  made.stopped = await uploadFile(source, pageId, 'secret-b.pdf', bytesOf(7, 500))
  made.later = await uploadFile(source, pageId, 'later.bin', bytesOf(9, 600))

  await source.call('purgePageFile', { fileId: made.purged.fileId })
  // One purge stopped part-way: marked, its bytes not all gone.
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
  source.fake.onRequest = (event) => {
    if (event.operation === 'delete') throw new Error('injected')
  }
  try {
    await failureOf(source.call('purgePageFile', { fileId: made.stopped.fileId }))
  } finally {
    source.fake.onRequest = undefined
    quiet.mockRestore()
  }
}, 240_000)

afterAll(async () => {
  if (!available) return
  await source.close()
}, 120_000)

describe.skipIf(!available)('a purged file and an export', () => {
  let exportId: string

  it('leaves out a file marked before the export began, purged or still purging, and carries the rest', async () => {
    const { exportId: id, last } = await exportToCompletion(source)
    exportId = id
    expect(last).toMatchObject({ complete: true, phase: 'exported' })
    const archive = archiveOf(source, exportId)
    expect(json<ArchivePageFile[]>(archive, FILES_PATH).map((row) => row.fileId).sort()).toEqual(
      [made.kept!.fileId, made.later!.fileId].sort(),
    )
    expect(json<ArchiveFileNotCarried[]>(archive, FILES_NOT_CARRIED_PATH)).toEqual([])
    for (const name of ['purged', 'stopped']) {
      expect(archive.has(fileBytesPath(made[name]!.fileId)), name).toBe(false)
    }
    const everything = [...archive.values()].map((data) => data.toString('latin1')).join('\n')
    expect(everything).not.toContain('secret-a.pdf')
    expect(everything).not.toContain('secret-b.pdf')
    expect(json<Manifest>(archive, 'manifest.json').counts).toMatchObject({ files: 2, filesNotCarried: 0, filesMissing: 0 })
    expect((await verifyFiles(archive)).problems).toEqual([])
  }, 240_000)

  it('refuses a purge while the export holds the workspace, and takes it once the hold is released', async () => {
    expect(await workspaceRow(source)).toMatchObject({ transferKind: 'export', transferPhase: 'exported' })
    expect(await failureOf(source.call('purgePageFile', { fileId: made.later!.fileId }))).toMatch(
      new RegExp(`^conflict: export ${exportId} holds this workspace`),
    )
    // Nothing was marked: the archive's copy of it is the reason.
    expect(archiveOf(source, exportId).has(fileBytesPath(made.later!.fileId))).toBe(true)

    await deleteToCompletion(source, exportId)
    expect((await workspaceRow(source))?.transferId).toBeUndefined()
    const done = (await source.call('purgePageFile', { fileId: made.later!.fileId })) as { versionsDeleted: number }
    expect(done.versionsDeleted).toBe(1)
  }, 240_000)

  it('lets a stopped purge finish while the workspace is held by a later export', async () => {
    const { exportId: second } = await exportToCompletion(source)
    const done = (await source.call('purgePageFile', { fileId: made.stopped!.fileId })) as { versionsDeleted: number }
    expect(done.versionsDeleted).toBe(1)
    await deleteToCompletion(source, second)
  }, 240_000)
})
