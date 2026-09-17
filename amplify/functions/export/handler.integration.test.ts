import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { bytesPath, markdownPath, objectPath, sha256Hex } from '../../shared/export-format'
import type { ArchiveObject, Manifest } from '../../shared/export-format'
import { workspaceObjectId } from '../../shared/keys'
import type { DdbEvent } from '../../testing/ddb'
import { localAvailable } from '../../testing/local'
import type { S3Event } from '../../testing/s3'
import {
  OWNER,
  archiveOf,
  deleteToCompletion,
  directory,
  dropFile,
  exportToCompletion,
  failureOf,
  fileNode,
  json,
  note,
  purgeCompletely,
  startExportFixture,
  task,
  upload,
  verifyFiles,
  versionsUnder,
  workspaceRow,
} from './fixture'
import type { ExportFixture, Written } from './fixture'

/**
 * An export, end to end, against the handlers that write what it reads.
 *
 * The workspace is built once, by the real writers, with every shape an export
 * has to carry: a note edited twice, a body past the inline limit, tasks with
 * and without a due date, a directory, a file replaced twice, a file dropped in
 * one call, tombstones of both kinds, a purged file carried through the worker,
 * ephemeral bytes past their deadline, and a file still waiting for its first
 * upload. Every export here is of that one workspace, and each deletes its
 * archive before the next begins, because one hold is all a workspace has.
 */
const available = await localAvailable()
let fx: ExportFixture

const longBody = 'あ'.repeat(25_000)
const made: Record<string, Written> = {}

/** The first complete archive, kept for the comparisons that need one. */
let reference: Map<string, Buffer>
let referenceId: string

beforeAll(async () => {
  if (!available) return
  fx = await startExportFixture('export')

  made.plain = await note(fx, 'plain', 'hello', ['topic:export'])
  made.plain = (await fx.call('updateObject', {
    objectId: made.plain.objectId,
    expectedRevisionId: made.plain.revisionId,
    content: 'hello again',
  })) as unknown as Written
  made.long = await note(fx, 'long', longBody)
  made.dated = await task(fx, 'dated', { dueAt: '2026-10-01' })
  made.undated = await task(fx, 'undated')
  const gone = await note(fx, 'gone', 'about to go')
  await fx.call('deleteObject', { objectId: gone.objectId, expectedRevisionId: gone.revisionId })
  made.gone = gone

  made.docs = await directory(fx, 'docs')
  const report = await fileNode(fx, 'report.txt', made.docs.objectId)
  const first = await upload(fx, report, 'version one')
  made.report = await upload(fx, first, 'version two')
  made.copy = await dropFile(fx, 'copy.txt', 'version one')
  const deleted = await dropFile(fx, 'deleted.txt', 'deleted bytes')
  await fx.call('deleteNode', { objectId: deleted.objectId, expectedRevisionId: deleted.revisionId })
  made.deleted = deleted
  made.secret = await dropFile(fx, 'secret.txt', 'the secret bytes')
  await purgeCompletely(fx, made.secret.objectId)
  made.pending = await fileNode(fx, 'waiting.bin', made.docs.objectId, true)

  // Ephemeral bytes whose week is up, collected the way the sweep collects
  // them: the revision still names them and the bucket no longer has them.
  made.expired = await dropFile(fx, 'old.png', 'expired bytes', 'ephemeral')
  await fx.db.send(
    new UpdateCommand({
      TableName: fx.table('ObjectRevision'),
      Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, made.expired.objectId), revisionId: made.expired.revisionId },
      UpdateExpression: 'SET artifactExpiresAt = :past',
      ExpressionAttributeValues: { ':past': '2026-01-01T00:00:00.000Z' },
    }),
  )
  const expiredKey = fx.fake.keys().find((key) => key.startsWith('ephemeral/'))!
  for (const version of fx.fake.versions(expiredKey)) {
    await fx.bytes.send(new DeleteObjectCommand({ Bucket: fx.bucket, Key: expiredKey, VersionId: version.versionId }))
  }
}, 240_000)

afterEach(() => {
  if (!available) return
  fx.fake.onRequest = undefined
  fx.proxy.onRequest = undefined
})

afterAll(async () => {
  if (!available) return
  await fx.close()
})

const object = (files: Map<string, Buffer>, objectId: string) => json<ArchiveObject>(files, objectPath(objectId))

describe.skipIf(!available)('an export of a whole workspace', () => {
  it('writes an archive that verifies, and holds the workspace until it is deleted', async () => {
    const { exportId, last } = await exportToCompletion(fx)
    expect(last).toMatchObject({ complete: true, phase: 'exported', exportId })
    expect(await workspaceRow(fx)).toMatchObject({ transferKind: 'export', transferId: exportId, transferPhase: 'exported' })

    const files = archiveOf(fx, exportId)
    const verified = await verifyFiles(files)
    expect(verified.problems).toEqual([])
    expect(verified.ok).toBe(true)
    reference = files
    referenceId = exportId

    const manifest = json<Manifest>(files, 'manifest.json')
    expect(manifest).toMatchObject({
      formatVersion: 1,
      exportId,
      source: { purpose: 'personal', label: 'mine', workspaceRef: `ref-${fx.suffix}` },
    })
    expect(Object.keys(manifest.backfillFlags).sort()).toEqual(['complete', 'complete-due-dates'])
    expect(manifest.counts).toMatchObject({ pendingUploads: 1, purged: 1, tombstones: 3, expiredBytes: 1, auditEvents: 1 })
    expect(manifest.actors).toEqual([
      { actorId: OWNER, member: true, role: 'admin', status: 'active', displayName: 'Owner', email: 'owner@example.com' },
    ])
    // The place is beside the archive, never in it.
    expect(manifest.files.map((file) => file.path)).not.toContain('progress.json')
    expect(files.has('progress.json')).toBe(true)

    // Nothing that is not the workspace's: no root, no file still waiting for bytes.
    expect(files.has(objectPath('root'))).toBe(false)
    expect(files.has(objectPath(made.pending!.objectId))).toBe(false)

    expect(json(files, 'workspace.json')).toEqual({
      label: 'mine',
      purpose: 'personal',
      projectScope: ['alayashiki'],
      describedBy: OWNER,
      describedAt: expect.any(String),
    })
    expect(json<unknown[]>(files, 'audit.json')).toEqual([
      expect.objectContaining({ action: 'purge', actorId: OWNER, objectId: made.secret!.objectId }),
    ])
  })

  it('carries each object as its chain of revisions', () => {
    const plain = object(reference, made.plain!.objectId)
    expect(plain).toMatchObject({ kind: 'note', title: 'plain', tags: expect.arrayContaining(['topic:export']) })
    expect(plain.currentRevisionId).toBe(made.plain!.revisionId)
    expect(plain.revisions.map((revision) => revision.content)).toEqual(['hello', 'hello again'])
    expect(plain.revisions[1]!.parentRevisionId).toBe(plain.revisions[0]!.revisionId)
    // Logical, not rows: no index key anywhere.
    expect(JSON.stringify(plain)).not.toMatch(/actorPk|wsUpdatedPk|statusDueSk|workspaceObjectId/)

    const long = object(reference, made.long!.objectId)
    const [body] = long.revisions
    expect(body!.content).toBeUndefined()
    expect(reference.get(bytesPath(body!.contentSha256!))!.toString('utf8')).toBe(longBody)

    expect(object(reference, made.dated!.objectId).task).toMatchObject({ dueAt: '2026-10-01' })
    expect(object(reference, made.undated!.objectId).task?.dueAt).toBeUndefined()
    expect(object(reference, made.gone!.objectId).deletedAt).toEqual(expect.any(String))
  })

  it('carries every version a revision named, once each, by its hash', () => {
    const report = object(reference, made.report!.objectId)
    expect(report.file).toMatchObject({ parentObjectId: made.docs!.objectId })
    const artifacts = report.revisions.filter((revision) => revision.artifact).map((revision) => revision.artifact!)
    expect(artifacts).toHaveLength(2)
    expect(new Set(artifacts.map((artifact) => artifact.versionId)).size).toBe(2)
    expect(artifacts.map((artifact) => reference.get(bytesPath(artifact.sha256!))!.toString('utf8'))).toEqual([
      'version one',
      'version two',
    ])

    // The same bytes under two files are one file in the archive.
    const copy = object(reference, made.copy!.objectId)
    expect(copy.revisions.at(-1)!.artifact!.sha256).toBe(artifacts[0]!.sha256)
    expect([...reference.keys()].filter((path) => path.startsWith('bytes/'))).toHaveLength(
      json<Manifest>(reference, 'manifest.json').counts.bytes,
    )

    // A tombstoned file still carries what its history named.
    const deleted = object(reference, made.deleted!.objectId)
    expect(deleted.deletedAt).toEqual(expect.any(String))
    expect(reference.get(bytesPath(deleted.revisions.find((r) => r.artifact)!.artifact!.sha256!))!.toString()).toBe('deleted bytes')
  })

  it('records bytes past their deadline as expired, without failing', () => {
    const expired = object(reference, made.expired!.objectId)
    const revision = expired.revisions.find((r) => r.artifact)!
    expect(revision.bytes).toBe('expired')
    expect(reference.has(bytesPath(revision.artifact!.sha256!))).toBe(false)
  })

  it('carries a purged file as its redacted skeleton, and none of its bytes', () => {
    const secret = object(reference, made.secret!.objectId)
    expect(secret).toMatchObject({ title: '[purged]', purgeState: expect.any(String), deletedAt: expect.any(String) })
    expect(secret.revisions.length).toBeGreaterThan(0)
    for (const revision of secret.revisions) {
      expect(revision.redactedAt).toEqual(expect.any(String))
      expect(revision).not.toHaveProperty('content')
      expect(revision).not.toHaveProperty('artifact')
      expect(revision).not.toHaveProperty('contentSha256')
    }
    const needle = Buffer.from('the secret bytes')
    for (const [path, data] of reference) {
      expect(data.includes(needle), path).toBe(false)
    }
    expect(reference.has(bytesPath(sha256Hex(needle)))).toBe(false)
  })

  it('writes Markdown for what is still there, and an index of files by path', () => {
    const plain = object(reference, made.plain!.objectId)
    const text = reference.get(markdownPath(plain))!.toString('utf8')
    expect(text).toMatch(/^---\ntitle: "plain"\ntags:\n/)
    expect(text).toContain(`objectId: "${plain.objectId}"`)
    expect(text.endsWith('hello again\n')).toBe(true)

    const dated = object(reference, made.dated!.objectId)
    expect(reference.get(markdownPath(dated))!.toString('utf8')).toContain('dueAt: "2026-10-01"')
    expect(reference.get(markdownPath(object(reference, made.long!.objectId)))!.toString('utf8')).toContain(longBody)
    expect(reference.has(markdownPath(object(reference, made.gone!.objectId)))).toBe(false)

    const index = reference.get('markdown/index.md')!.toString('utf8')
    const two = object(reference, made.report!.objectId).revisions.at(-1)!.artifact!.sha256!
    expect(index).toContain(`- [/docs/report.txt](../bytes/${two})`)
    expect(index).not.toContain('secret')
    expect(index).not.toContain('deleted.txt')
  })

  it('does nothing when invoked again once exported', async () => {
    const before = fx.fake.events.length
    const again = await fx.runExport({ mode: 'export', exportId: referenceId }, Date.now() + 60_000)
    expect(again).toMatchObject({ complete: true, phase: 'exported' })
    expect(fx.fake.events.slice(before).filter((event) => event.operation !== 'head' && event.operation !== 'get')).toEqual([])
  })

  it('names the file a changed byte is in, through pnpm export:verify as well', () => {
    const dir = mkdtempSync(join(tmpdir(), 'alayashiki-export-'))
    try {
      for (const [path, data] of reference) {
        mkdirSync(dirname(join(dir, path)), { recursive: true })
        writeFileSync(join(dir, path), data)
      }
      const script = join(process.cwd(), 'scripts', 'export-verify.ts')
      const tsx = join(process.cwd(), 'node_modules', '.bin', 'tsx')
      const passing = spawnSync(tsx, [script, dir], { encoding: 'utf8' })
      expect(passing.stdout).toMatch(/^ok: export /)
      expect(passing.status).toBe(0)

      const target = objectPath(made.plain!.objectId)
      const tampered = Buffer.from(reference.get(target)!)
      tampered[tampered.length - 3] = tampered[tampered.length - 3]! ^ 1
      writeFileSync(join(dir, target), tampered)

      const failing = spawnSync(tsx, [script, dir], { encoding: 'utf8' })
      expect(failing.status).toBe(1)
      expect(failing.stderr).toContain(`- ${target}: sha256 is`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('verifies the change in memory too, naming the file', async () => {
    const copy = new Map(reference)
    const target = objectPath(made.plain!.objectId)
    const tampered = Buffer.from(copy.get(target)!)
    tampered[10] = tampered[10]! ^ 1
    copy.set(target, tampered)
    const result = await verifyFiles(copy)
    expect(result.ok).toBe(false)
    expect(result.problems).toContainEqual(expect.objectContaining({ path: target, problem: expect.stringMatching(/^sha256 is/) }))
  })

  it('deletes every version from exported, and lets the workspace go', async () => {
    expect(versionsUnder(fx, referenceId)).toBeGreaterThan(0)
    const { last } = await deleteToCompletion(fx, referenceId)
    expect(last).toMatchObject({ complete: true, released: true })
    expect(versionsUnder(fx, referenceId)).toBe(0)
    expect((await workspaceRow(fx))?.transferId).toBeUndefined()
  })
})

describe.skipIf(!available)('an export that runs out of time', () => {
  it('advances on every invocation and ends with the same archive', async () => {
    // A deadline already past: each invocation does one object and stops.
    const { exportId, invocations } = await exportToCompletion(fx, () => Date.now() - 1)
    const counts = json<Manifest>(reference, 'manifest.json').counts
    expect(invocations).toBeGreaterThan(counts.objects)

    const files = archiveOf(fx, exportId)
    expect((await verifyFiles(files)).ok).toBe(true)

    const comparable = (archive: Map<string, Buffer>) =>
      new Map([...archive].filter(([path]) => path !== 'manifest.json' && path !== 'progress.json'))
    expect([...comparable(files).keys()].sort()).toEqual([...comparable(reference).keys()].sort())
    for (const [path, data] of comparable(reference)) expect(files.get(path)!.equals(data), path).toBe(true)

    const strip = (manifest: Manifest) => ({ ...manifest, exportId: '', exportedAt: '', completedAt: '' })
    expect(strip(json<Manifest>(files, 'manifest.json'))).toEqual(strip(json<Manifest>(reference, 'manifest.json')))

    const { invocations: deletes } = await deleteToCompletion(fx, exportId, () => Date.now() - 1)
    expect(deletes).toBeGreaterThan(1)
    expect(versionsUnder(fx, exportId)).toBe(0)
    expect((await workspaceRow(fx))?.transferId).toBeUndefined()
  }, 240_000)
})

describe.skipIf(!available)('the phases of an export', () => {
  /** `aws s3 rm`, as a person tidying up would: a delete marker over the versions, which stay. */
  const clearProgress = async (exportId: string) => {
    await fx.bytes.send(new DeleteObjectCommand({ Bucket: fx.bucket, Key: `exports/${exportId}/progress.json` }))
    expect(fx.fake.versions(`exports/${exportId}/progress.json`).at(-1)?.deleteMarker).toBe(true)
  }

  it('stops as a conflict when exporting has lost its progress, and keeps the hold', async () => {
    const started = await fx.runExport({ mode: 'export' }, Date.now() - 1)
    expect(started.complete).toBe(false)
    await clearProgress(started.exportId)

    const said = await failureOf(fx.runExport({ mode: 'export', exportId: started.exportId }, Date.now() + 60_000))
    expect(said).toMatch(/^export conflict: export .* is exporting but its progress\.json is gone/)
    expect(said).toContain('"delete"')
    expect(await workspaceRow(fx)).toMatchObject({ transferId: started.exportId, transferPhase: 'exporting' })

    // Abandoning from exporting takes everything out and releases.
    const { last } = await deleteToCompletion(fx, started.exportId)
    expect(last).toMatchObject({ complete: true, released: true })
    expect(versionsUnder(fx, started.exportId)).toBe(0)
    expect((await workspaceRow(fx))?.transferId).toBeUndefined()
  })

  it('refuses to start a second export while one holds the workspace', async () => {
    const started = await fx.runExport({ mode: 'export' }, Date.now() - 1)
    expect(await failureOf(fx.runExport({ mode: 'export' }, Date.now() + 60_000))).toMatch(
      /^export refused: the workspace is already held by export /,
    )
    await deleteToCompletion(fx, started.exportId)
  })

  it('stops an invocation whose place another invocation saved first', async () => {
    const started = await fx.runExport({ mode: 'export' }, Date.now() - 1)
    const key = `exports/${started.exportId}/progress.json`
    // Another invocation saves the place while this one is copying an object.
    fx.fake.onRequest = async (event: S3Event) => {
      if (event.operation !== 'put' || !event.key.includes('/objects/')) return
      fx.fake.onRequest = undefined
      const current = fx.fake.versions(key).at(-1)!
      await fx.bytes.send(
        new PutObjectCommand({
          Bucket: fx.bucket,
          Key: key,
          Body: Buffer.concat([current.body.subarray(0, current.body.length - 1), Buffer.from(' }')]),
        }),
      )
    }
    const said = await failureOf(fx.runExport({ mode: 'export', exportId: started.exportId }, Date.now() - 1))
    expect(said).toMatch(/^export conflict: another invocation saved export .*'s place first/)
    await deleteToCompletion(fx, started.exportId)
  })

  const exported = async (): Promise<string> => (await exportToCompletion(fx)).exportId

  it('finishes a delete interrupted just after it recorded deleting', async () => {
    const exportId = await exported()
    const count = versionsUnder(fx, exportId)
    fx.fake.onRequest = (event: S3Event) => {
      if (event.operation === 'list') throw new Error('the invocation died here')
    }
    expect(await failureOf(fx.runExport({ mode: 'delete', exportId }, Date.now() + 60_000))).not.toBe('it succeeded')
    fx.fake.onRequest = undefined
    expect(await workspaceRow(fx)).toMatchObject({ transferId: exportId, transferPhase: 'deleting' })
    expect(versionsUnder(fx, exportId)).toBe(count)

    // A deleting export is not carried on as an export.
    expect(await failureOf(fx.runExport({ mode: 'export', exportId }, Date.now() + 60_000))).toMatch(/is being deleted/)

    const { last } = await deleteToCompletion(fx, exportId)
    expect(last).toMatchObject({ complete: true, released: true })
    expect(versionsUnder(fx, exportId)).toBe(0)
    expect((await workspaceRow(fx))?.transferId).toBeUndefined()
  }, 120_000)

  it('finishes a delete interrupted part-way through the versions', async () => {
    const exportId = await exported()
    const count = versionsUnder(fx, exportId)
    let deletes = 0
    fx.fake.onRequest = (event: S3Event) => {
      if (event.operation !== 'delete') return
      deletes += 1
      if (deletes > 3) throw new Error('the invocation died here')
    }
    expect(await failureOf(fx.runExport({ mode: 'delete', exportId }, Date.now() + 60_000))).not.toBe('it succeeded')
    fx.fake.onRequest = undefined
    const left = versionsUnder(fx, exportId)
    expect(left).toBeGreaterThan(0)
    expect(left).toBeLessThan(count)
    expect((await workspaceRow(fx))?.transferPhase).toBe('deleting')

    const { last } = await deleteToCompletion(fx, exportId)
    expect(last).toMatchObject({ complete: true, released: true })
    expect(versionsUnder(fx, exportId)).toBe(0)
    expect((await workspaceRow(fx))?.transferId).toBeUndefined()
  }, 120_000)

  it('finishes a delete interrupted after the prefix was empty and before the release', async () => {
    const exportId = await exported()
    let workspaceUpdates = 0
    fx.proxy.onRequest = (event: DdbEvent) => {
      if (event.operation !== 'UpdateItem' || event.table !== fx.table('Workspace')) return
      workspaceUpdates += 1
      // The first is the move into deleting; everything after is the release.
      if (workspaceUpdates > 1) throw new Error('the invocation died here')
    }
    expect(await failureOf(fx.runExport({ mode: 'delete', exportId }, Date.now() + 60_000))).not.toBe('it succeeded')
    fx.proxy.onRequest = undefined
    expect(versionsUnder(fx, exportId)).toBe(0)
    expect(await workspaceRow(fx)).toMatchObject({ transferId: exportId, transferPhase: 'deleting' })

    const { last } = await deleteToCompletion(fx, exportId)
    expect(last).toMatchObject({ complete: true, released: true, versionsDeleted: 0 })
    expect((await workspaceRow(fx))?.transferId).toBeUndefined()
  }, 120_000)

  it('refuses an id that is not one it would have minted', async () => {
    expect(await failureOf(fx.runExport({ mode: 'delete', exportId: '' }, Date.now()))).toMatch(/^export refused: exportId must be/)
    expect(await failureOf(fx.runExport({ mode: 'delete', exportId: '../committed' }, Date.now()))).toMatch(
      /^export refused: exportId must be/,
    )
  })
})
