import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { FILES_NOT_CARRIED_PATH, FILES_PATH, fileBytesPath, isMissingFile } from '../../shared/export-format'
import type { ArchiveFileNotCarried, ArchivePageFile, Manifest } from '../../shared/export-format'
import { localAvailable } from '../../testing/local'
import {
  archiveOf,
  createPage,
  deleteToCompletion,
  describeWorkspaceRow,
  exportToCompletion,
  failureOf,
  importToCompletion,
  json,
  placeArchive,
  scanAll,
  startDeployment,
  uploadFile,
  verifyFiles,
  workspaceRow,
} from '../import/fixture'
import type { Deployment, Uploaded } from '../import/fixture'
import type { ExportResult } from './handler'

/**
 * A `ready` file whose bytes are not there whole does not pass silently
 * (#165).
 *
 * The workspace has one file of each kind the rule is about: one whose bytes
 * are fine, one that becomes `missing` when its bytes are deleted from the
 * bucket, one that becomes a `size-mismatch` when bytes of another size are
 * written over it, and a `pending` one that was never uploaded. The first
 * export is made before anything is broken, to show the never-uploaded one
 * alone stops nothing; then the bytes are broken.
 */
const available = await localAvailable()

let source: Deployment
const opened: Deployment[] = []
const made: Record<string, Uploaded> = {}
const pages: Record<string, string> = {}

const bytesOf = (seed: number, length: number): Buffer => Buffer.from(Array.from({ length }, (_, i) => (i * seed + 3) % 251))

/** The script `pnpm export:verify` runs, against an archive written to a directory of its own. */
const exportVerify = (files: ReadonlyMap<string, Buffer>, ...flags: string[]) => {
  const dir = mkdtempSync(join(tmpdir(), 'alayashiki-missing-'))
  try {
    for (const [path, data] of files) {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), data)
    }
    const script = join(process.cwd(), 'scripts', 'export-verify.ts')
    const tsx = join(process.cwd(), 'node_modules', '.bin', 'tsx')
    return spawnSync(tsx, [script, dir, ...flags], { encoding: 'utf8' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Invokes, by id, until the export finishes or fails; answers what it ended with. */
const exportOn = async (event: { exportId: string; acceptMissingFiles?: boolean }): Promise<ExportResult> => {
  for (let n = 0; n < 500; n += 1) {
    const last = await source.runExport({ mode: 'export', ...event }, Date.now() + 60_000)
    if (last.complete) return last
  }
  throw new Error('the export did not finish')
}

beforeAll(async () => {
  if (!available) return
  source = await startDeployment('xmiss', 'member-source')
  await describeWorkspaceRow(source, { label: 'mine', purpose: 'personal', projectScope: ['alayashiki'] })
  pages.design = (await createPage(source, 'Design', 'how it fits together')).pageId
  pages.notes = (await createPage(source, 'Notes', 'what we said')).pageId
  made.kept = await uploadFile(source, pages.design, 'kept.png', bytesOf(3, 512), { contentType: 'image/png' })
  made.gone = await uploadFile(source, pages.design, 'gone.png', bytesOf(5, 700), { contentType: 'image/png' })
  made.odd = await uploadFile(source, pages.notes, 'odd.bin', bytesOf(7, 64))
  made.never = await uploadFile(source, pages.notes, 'never.bin', bytesOf(9, 900), { send: false })
}, 240_000)

afterAll(async () => {
  if (!available) return
  for (const d of opened) await d.close()
  await source.close()
}, 120_000)

describe.skipIf(!available)('a ready file whose bytes are missing', () => {
  it('lists a file never uploaded, and does not stop for it', async () => {
    const { exportId, last } = await exportToCompletion(source)
    const never: ArchiveFileNotCarried = {
      fileId: made.never!.fileId,
      pageId: pages.notes!,
      name: 'never.bin',
      sizeBytes: 900,
      status: 'pending',
      reason: 'never-uploaded',
    }
    expect(last).toMatchObject({ complete: true, phase: 'exported', filesNotCarried: [never] })
    const archive = archiveOf(source, exportId)
    expect(json<ArchiveFileNotCarried[]>(archive, FILES_NOT_CARRIED_PATH)).toEqual([never])
    expect(json<Manifest>(archive, 'manifest.json').counts).toMatchObject({ files: 3, filesNotCarried: 1, filesMissing: 0 })
    expect((await verifyFiles(archive)).problems).toEqual([])

    // Information, and no more: export:verify passes it.
    const verified = exportVerify(archive)
    expect(verified.status).toBe(0)
    expect(verified.stdout).toMatch(/^ok: export /)
    expect(verified.stdout).toContain(`- file ${made.never!.fileId} "never.bin" (900 bytes) on page ${pages.notes}: never uploaded`)
    expect(verified.stderr).not.toContain('INCOMPLETE')
    await deleteToCompletion(source, exportId)
  }, 240_000)

  let exportId: string
  let archive: Map<string, Buffer>

  it('does not finish by default, naming every ready file it could not carry, and keeps the hold', async () => {
    // The bytes of one taken out of the bucket, and another's overwritten.
    await source.bytes.send(new DeleteObjectCommand({ Bucket: source.bucket, Key: `files/${made.gone!.fileId}` }))
    await source.bytes.send(
      new PutObjectCommand({ Bucket: source.bucket, Key: `files/${made.odd!.fileId}`, Body: bytesOf(7, 65) }),
    )
    const errors: string[] = []
    const original = console.error
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '))
    }
    let said: string
    try {
      said = await failureOf(exportToCompletion(source))
    } finally {
      console.error = original
    }
    expect(said).toMatch(/^export failed: 2 file\(s\) marked ready have no usable bytes in the bucket/)
    expect(said).toContain(
      `file ${made.gone!.fileId} "gone.png" (700 bytes) on page ${pages.design} "Design": missing: no bytes at files/${made.gone!.fileId}`,
    )
    expect(said).toContain(
      `file ${made.odd!.fileId} "odd.bin" (64 bytes) on page ${pages.notes} "Notes": size mismatch: the bucket holds 65 bytes`,
    )
    expect(said).not.toContain(made.never!.fileId)
    expect(said).toContain('acceptMissingFiles: true')

    // One structured line per file.
    const lines = errors
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.event === 'export.file_missing')
    expect(lines).toHaveLength(2)
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fileId: made.gone!.fileId, name: 'gone.png', pageTitle: 'Design', reason: 'missing' }),
        expect.objectContaining({ fileId: made.odd!.fileId, reason: 'size-mismatch', foundBytes: 65, sizeBytes: 64 }),
      ]),
    )

    const hold = await workspaceRow(source)
    expect(hold).toMatchObject({ transferKind: 'export', transferPhase: 'exporting' })
    exportId = String(hold!.transferId)
    expect(archiveOf(source, exportId).has('manifest.json')).toBe(false)

    // Invoked again as it was, it says the same, and still writes no manifest.
    expect(await failureOf(exportOn({ exportId }))).toMatch(/^export failed: 2 file\(s\) marked ready/)
    expect(archiveOf(source, exportId).has('manifest.json')).toBe(false)
  }, 240_000)

  it('finishes when told to, recording the gap in the archive and the answer', async () => {
    const last = await exportOn({ exportId, acceptMissingFiles: true })
    expect(last).toMatchObject({ complete: true, phase: 'exported' })
    expect(await workspaceRow(source)).toMatchObject({ transferPhase: 'exported' })

    archive = archiveOf(source, exportId)
    const recorded = json<ArchiveFileNotCarried[]>(archive, FILES_NOT_CARRIED_PATH)
    expect(last.filesNotCarried).toEqual(recorded)
    expect(recorded).toEqual(
      expect.arrayContaining([
        { fileId: made.gone!.fileId, pageId: pages.design, name: 'gone.png', sizeBytes: 700, status: 'ready', reason: 'missing' },
        {
          fileId: made.odd!.fileId,
          pageId: pages.notes,
          name: 'odd.bin',
          sizeBytes: 64,
          status: 'ready',
          reason: 'size-mismatch',
          foundBytes: 65,
        },
        { fileId: made.never!.fileId, pageId: pages.notes, name: 'never.bin', sizeBytes: 900, status: 'pending', reason: 'never-uploaded' },
      ]),
    )
    expect(recorded).toHaveLength(3)
    const manifest = json<Manifest>(archive, 'manifest.json')
    expect(manifest.counts).toMatchObject({ files: 1, filesNotCarried: 3, filesMissing: 2 })
    expect(manifest.files.map((entry) => entry.path)).toContain(FILES_NOT_CARRIED_PATH)
    expect(json<ArchivePageFile[]>(archive, FILES_PATH).map((row) => row.fileId)).toEqual([made.kept!.fileId])
    for (const name of ['gone', 'odd', 'never']) expect(archive.has(fileBytesPath(made[name]!.fileId)), name).toBe(false)

    const verified = await verifyFiles(archive)
    expect(verified.problems).toEqual([])
    expect(verified.notCarried.filter(isMissingFile).map((entry) => entry.fileId).sort()).toEqual(
      [made.gone!.fileId, made.odd!.fileId].sort(),
    )
  }, 240_000)

  /**
   * The answer that finished it can be lost — a dropped connection, a client
   * that gave up — and the way back is to invoke again with the same id. That
   * answer must still say the archive is incomplete, or the retry reads as a
   * whole backup and the gap is found only at the restore.
   */
  it('says the same when the finished answer is lost and the export is invoked again', async () => {
    const before = source.fake.events.length
    // Without the flag, as a retry that only knows the id would send it.
    const again = await source.runExport({ mode: 'export', exportId }, Date.now() + 60_000)
    const manifest = json<Manifest>(archive, 'manifest.json')
    expect(again).toMatchObject({ complete: true, phase: 'exported', exportId })
    expect(again.counts).toEqual(manifest.counts)
    expect(again.counts).toMatchObject({ filesMissing: 2, filesNotCarried: 3 })
    expect(again.filesNotCarried).toEqual(json<ArchiveFileNotCarried[]>(archive, FILES_NOT_CARRIED_PATH))
    expect((again.filesNotCarried ?? []).filter(isMissingFile).map((entry) => entry.name).sort()).toEqual([
      'gone.png',
      'odd.bin',
    ])
    // Read back, never written: the archive and the hold are as they were.
    expect(source.fake.events.slice(before).filter((event) => event.operation !== 'get' && event.operation !== 'head')).toEqual([])
    expect(await workspaceRow(source)).toMatchObject({ transferPhase: 'exported' })
  }, 60_000)

  it('is INCOMPLETE to export:verify, exit 3, and passes with --accept-missing', () => {
    const strict = exportVerify(archive)
    expect(strict.status).toBe(3)
    expect(strict.stderr).toMatch(/^INCOMPLETE: export .* does not carry 2 file\(s\) that were ready/)
    expect(strict.stderr).toContain(`- file ${made.gone!.fileId} "gone.png" (700 bytes) on page ${pages.design}: missing`)
    expect(strict.stderr).toContain(`- file ${made.odd!.fileId} "odd.bin" (64 bytes) on page ${pages.notes}: size mismatch`)
    expect(strict.stderr).toContain('--accept-missing')
    expect(strict.stdout).not.toMatch(/^ok:/)

    const accepted = exportVerify(archive, '--accept-missing')
    expect(accepted.status).toBe(0)
    expect(accepted.stderr).toContain('INCOMPLETE')
    expect(accepted.stdout).toMatch(/^ok: export /)
    expect(accepted.stdout).toContain(`- file ${made.never!.fileId} "never.bin" (900 bytes) on page ${pages.notes}: never uploaded`)

    expect(exportVerify(new Map()).status).toBe(1)
  }, 60_000)

  it('imports an archive with the gap, writing nothing for it and listing it in the answer', async () => {
    const d = await startDeployment('xmissdst', 'member-destination')
    opened.push(d)
    await placeArchive(archive, d, 'gap')
    const { last } = await importToCompletion(d, 'gap')
    expect(last).toMatchObject({ complete: true, released: true })
    expect(last.filesNotCarried).toEqual(json<ArchiveFileNotCarried[]>(archive, FILES_NOT_CARRIED_PATH))
    expect((await scanAll(d, 'PageFile')).map((row) => row.fileId)).toEqual([made.kept!.fileId])
    expect(d.fake.keys().filter((key) => key.startsWith('files/'))).toEqual([`files/${made.kept!.fileId}`])
    await deleteToCompletion(source, exportId)
  }, 240_000)

  it('finishes in one go when told to at the start', async () => {
    let last = await source.runExport({ mode: 'export', acceptMissingFiles: true }, Date.now() + 60_000)
    for (let n = 0; !last.complete && n < 500; n += 1) {
      // Not repeated: the first invocation's word is kept.
      last = await source.runExport({ mode: 'export', exportId: last.exportId }, Date.now() + 60_000)
    }
    expect(last).toMatchObject({ complete: true, phase: 'exported', counts: { filesMissing: 2, filesNotCarried: 3 } })
    await deleteToCompletion(source, last.exportId)
  }, 240_000)

  it('refuses an acceptMissingFiles that is not true or false', async () => {
    expect(
      await failureOf(source.runExport({ mode: 'export', acceptMissingFiles: 'yes' as unknown as boolean }, Date.now())),
    ).toMatch(/^export refused: acceptMissingFiles must be true or false/)
    expect(await workspaceRow(source)).not.toHaveProperty('transferId')
  })
})
