import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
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
  expireWriterLease,
  exportToCompletion,
  leaveALeaseBehind,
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
    // A budget rather than none, so this invocation certainly reaches an object
    // to write: with the deadline already past it may stop on one the export
    // skips — the root, or a file still waiting for bytes — and never reach the
    // hook at all.
    const said = await failureOf(fx.runExport({ mode: 'export', exportId: started.exportId }, Date.now() + 60_000))
    expect(said).toMatch(/^export conflict: another invocation saved export .*'s place first/)
    await deleteToCompletion(fx, started.exportId)
  })

  /** A finished archive. Its writer handed the lease back on its way out, so a delete may begin at once. */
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

describe.skipIf(!available)("a delete beside an invocation that is still writing", () => {
  /** A copy held open, so that a delete really does arrive mid-write rather than beside one. */
  const heldCopy = (): { released: Promise<void>; release: () => void; reached: Promise<void> } => {
    let release!: () => void
    let arrived!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const reached = new Promise<void>((resolve) => {
      arrived = resolve
    })
    fx.fake.onRequest = async (event: S3Event) => {
      if (event.operation !== 'copy' || !event.key.includes('/bytes/')) return
      fx.fake.onRequest = undefined
      arrived()
      await released
    }
    return { released, release, reached }
  }

  it('refuses the delete while the lease runs, and deletes the moment it is handed back', async () => {
    const target = await dropFile(fx, 'in-flight.txt', 'bytes still being copied')
    const copy = heldCopy()
    const running = exportToCompletion(fx)
    await copy.reached

    const exportId = String((await workspaceRow(fx))?.transferId)
    const said = await failureOf(fx.runExport({ mode: 'delete', exportId }, Date.now() + 60_000))
    expect(said).toMatch(/^export refused: an invocation of export .* may still be writing its archive/)
    expect(said).toContain('Invoke delete again after')
    // Refused before anything: the phase has not moved and the archive is whole.
    expect((await workspaceRow(fx))?.transferPhase).toBe('exporting')

    copy.release()
    const finished = await running
    expect(finished.exportId).toBe(exportId)
    expect((await verifyFiles(archiveOf(fx, exportId))).ok).toBe(true)
    // The invocation that finished it gave the lease up on its way out, so
    // nobody waits the window out for an invocation that is demonstrably over.
    const afterwards = await workspaceRow(fx)
    expect(afterwards?.transferLeaseUntil).toBeUndefined()
    expect(afterwards?.transferLeaseOwner).toBeUndefined()

    const { last } = await deleteToCompletion(fx, exportId)
    expect(last).toMatchObject({ complete: true, released: true })
    expect(versionsUnder(fx, exportId)).toBe(0)
    expect((await workspaceRow(fx))?.transferId).toBeUndefined()

    // And with nothing holding the workspace, a purge is allowed again.
    await purgeCompletely(fx, target.objectId)
    expect((await fx.db.send(
      new GetCommand({
        TableName: fx.table('Object'),
        Key: { workspaceId: WORKSPACE_ID, objectId: target.objectId },
        ConsistentRead: true,
      }),
    )).Item).toMatchObject({ purgeState: expect.any(String) })
  }, 120_000)

  it('writes nothing from an invocation that arrives after the delete moved the phase', async () => {
    const started = await fx.runExport({ mode: 'export' }, Date.now() - 1)
    expect(started.complete).toBe(false)

    // The delete gets as far as recording `deleting` and then dies.
    fx.fake.onRequest = (event: S3Event) => {
      if (event.operation === 'list') throw new Error('the invocation died here')
    }
    await failureOf(fx.runExport({ mode: 'delete', exportId: started.exportId }, Date.now() + 60_000))
    fx.fake.onRequest = undefined
    expect((await workspaceRow(fx))?.transferPhase).toBe('deleting')

    const before = versionsUnder(fx, started.exportId)
    const said = await failureOf(fx.runExport({ mode: 'export', exportId: started.exportId }, Date.now() + 60_000))
    expect(said).toMatch(/is being deleted/)
    expect(versionsUnder(fx, started.exportId)).toBe(before)

    await deleteToCompletion(fx, started.exportId)
    expect((await workspaceRow(fx))?.transferId).toBeUndefined()
  }, 120_000)
})

describe.skipIf(!available)('an export of a tree that moved underneath it', () => {
  it('fails rather than finishing an archive whose tree is not one', async () => {
    /*
     * A cycle no read ever saw.
     *
     * Two directories, nested so that the **inner** one is the one the scan
     * reaches first — the scan goes in objectId order, so which is inside is
     * decided after both ids are known, and the interleaving below is then the
     * same every run. Once the inner one has been written, naming the outer as
     * its parent, the two are turned around: the outer goes to the root and the
     * inner becomes its parent. The database is a correct tree at every moment;
     * the archive ends up holding both halves of a loop.
     */
    const one = await directory(fx, 'first')
    const two = await directory(fx, 'second')
    const [inner, outer] = one.objectId < two.objectId ? [one, two] : [two, one]
    let moved = (await fx.call('moveNode', {
      objectId: inner.objectId,
      expectedRevisionId: inner.revisionId,
      newParentObjectId: outer.objectId,
    })) as unknown as Written

    /*
     * The turn-around, made at the moment the inner one has just been written.
     *
     * Anything thrown in here would be answered with a 500 the SDK simply
     * retries — by which time the hook has stood down — so a failure is kept
     * and asserted on rather than trusted to surface by itself.
     */
    let hookError: string | undefined
    fx.fake.onRequest = async (event: S3Event) => {
      if (event.operation !== 'put' || !event.key.endsWith(`/objects/${inner.objectId}.json`)) return
      fx.fake.onRequest = undefined
      try {
        moved = (await fx.call('moveNode', {
          objectId: moved.objectId,
          expectedRevisionId: moved.revisionId,
          newParentObjectId: 'root',
        })) as unknown as Written
        await fx.call('moveNode', {
          objectId: outer.objectId,
          expectedRevisionId: outer.revisionId,
          newParentObjectId: inner.objectId,
        })
      } catch (error) {
        hookError = String(error)
      }
    }

    const said = await failureOf(exportToCompletion(fx))
    expect(hookError).toBeUndefined()
    const exportId = String((await workspaceRow(fx))?.transferId)
    expect(said).toMatch(/^export failed: the tree in this archive is not one: object /)
    expect(said).toMatch(/the tree loops: /)
    expect(said).toContain(inner.objectId)
    expect(said).toContain(`{ mode: "delete", exportId: "${exportId}" }`)
    // Stopped before the manifest, and still holding, as every failure does.
    expect(fx.fake.keys()).not.toContain(`exports/${exportId}/manifest.json`)
    expect((await workspaceRow(fx))?.transferPhase).toBe('exporting')

    await deleteToCompletion(fx, exportId)

    // The tree is sound again now that nothing is moving, so an export of it is too.
    const { exportId: second } = await exportToCompletion(fx)
    expect((await verifyFiles(archiveOf(fx, second))).ok).toBe(true)
    await deleteToCompletion(fx, second)
  }, 180_000)
})

describe.skipIf(!available)('two invocations of one export', () => {
  /**
   * The second one must not write a single file.
   *
   * The compare-and-swap on `progress.json` is not enough on its own, and the
   * archive this would leave is the reason: two invocations that both got past
   * it would each write `objects/X.json` and its bytes, and the one that
   * finished would list in its manifest the hash of a file the other had since
   * replaced. That archive reports `complete: true` and fails its own
   * verification, which is the one outcome an export must never produce.
   *
   * So the first one is stopped inside the PUT of an object file — really
   * inside it, with the response held open — and the second is invoked against
   * the same id while it is there.
   */
  it('refuses the second while the first is inside a write, and writes nothing from it', async () => {
    const started = await fx.runExport({ mode: 'export' }, Date.now() - 1)
    expect(started.complete).toBe(false)

    let release!: () => void
    let arrived!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const reached = new Promise<void>((resolve) => {
      arrived = resolve
    })
    fx.fake.onRequest = async (event: S3Event) => {
      if (event.operation !== 'put' || !event.key.includes('/objects/')) return
      fx.fake.onRequest = undefined
      arrived()
      await held
    }

    const first = fx.runExport({ mode: 'export', exportId: started.exportId }, Date.now() + 60_000)
    await reached

    const before = versionsUnder(fx, started.exportId)
    const said = await failureOf(fx.runExport({ mode: 'export', exportId: started.exportId }, Date.now() + 60_000))
    expect(said).toMatch(/^export refused: another invocation of export .* may still be writing its archive/)
    expect(said).toContain('Invoke again after')
    // Nothing at all: not an object, not a byte, not a place.
    expect(versionsUnder(fx, started.exportId)).toBe(before)

    release()
    const finished = await first
    expect(finished.complete).toBe(true)
    const files = archiveOf(fx, started.exportId)
    expect((await verifyFiles(files)).ok).toBe(true)

    await deleteToCompletion(fx, started.exportId)
  }, 120_000)

  it('carries straight on from an invocation that ran out of budget', async () => {
    const started = await fx.runExport({ mode: 'export' }, Date.now() - 1)
    expect(started.complete).toBe(false)
    // Out of budget is an ordinary end, so the lease is already back.
    const between = await workspaceRow(fx)
    expect(between?.transferLeaseUntil).toBeUndefined()

    // And the next invocation is not made to wait for anything.
    const next = await fx.runExport({ mode: 'export', exportId: started.exportId }, Date.now() - 1)
    expect(next).toMatchObject({ complete: false, exportId: started.exportId, phase: 'exporting' })

    const { last } = await exportToCompletionFrom(started.exportId)
    expect(last.complete).toBe(true)
    await deleteToCompletion(fx, started.exportId)
  }, 120_000)

  it('waits out the lease of an invocation that was killed, and then carries on', async () => {
    const started = await fx.runExport({ mode: 'export' }, Date.now() - 1)
    const until = new Date(Date.now() + 20 * 60 * 1000).toISOString()
    await leaveALeaseBehind(fx, until)

    const said = await failureOf(fx.runExport({ mode: 'export', exportId: started.exportId }, Date.now() + 60_000))
    expect(said).toBe(
      `export refused: another invocation of export ${started.exportId} may still be writing its archive;` +
        ` nothing was written. Invoke again after ${until}`,
    )
    // A delete is held off by the same lease, for the same reason.
    expect(await failureOf(fx.runExport({ mode: 'delete', exportId: started.exportId }, Date.now() + 60_000))).toMatch(
      /may still be writing its archive/,
    )

    await expireWriterLease(fx)
    const { last } = await exportToCompletionFrom(started.exportId)
    expect(last.complete).toBe(true)
    expect((await verifyFiles(archiveOf(fx, started.exportId))).ok).toBe(true)
    await deleteToCompletion(fx, started.exportId)
  }, 120_000)
})

/** Invokes one export, by id, until it says it is done. */
const exportToCompletionFrom = async (exportId: string) => {
  for (let invocation = 0; invocation < 200; invocation += 1) {
    const last = await fx.runExport({ mode: 'export', exportId }, Date.now() + 60_000)
    if (last.complete) return { last, invocations: invocation + 1 }
  }
  throw new Error('the export did not finish')
}
