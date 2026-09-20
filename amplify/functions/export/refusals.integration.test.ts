import { createHash } from 'node:crypto'

import { DeleteObjectCommand } from '@aws-sdk/client-s3'
import { DeleteCommand, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { DUE_DATE_COMPLETE_PHASE, SWEEP_GRACE_MS, WORKSPACE_ID } from '../../shared/constants'
import { bytesPath, objectPath } from '../../shared/export-format'
import type { ArchiveObject } from '../../shared/export-format'
import { workspaceObjectId } from '../../shared/keys'
import type { DdbEvent } from '../../testing/ddb'
import { localAvailable } from '../../testing/local'
import type { S3Event } from '../../testing/s3'
import {
  archiveOf,
  deleteToCompletion,
  dropFile,
  exportToCompletion,
  failureOf,
  json,
  note,
  purgeCompletely,
  startExportFixture,
  verifyFiles,
  versionsUnder,
  workspaceRow,
} from './fixture'
import type { ExportFixture, Written } from './fixture'

/**
 * The exports that must not happen, and the ones that must not pretend to.
 *
 * Two kinds of case, and they end differently on purpose. A **refusal** is
 * decided before anything is taken — not a personal workspace, a due-date
 * migration not finished, a purge already under way — and leaves no hold and
 * nothing in the bucket. A **failure** is found part-way, in the data: bytes a
 * revision names that are not there, or not what the revision says. That one
 * keeps the hold, because the archive it had begun is in the bucket, and a
 * purge let through beside it would leave that copy behind.
 *
 * And the race the hold exists for, both ways round: a purge that arrives after
 * the export has begun copying is refused, and an export that begins after a
 * purge was requested is refused and gives its hold back.
 */
const available = await localAvailable()
let fx: ExportFixture

beforeAll(async () => {
  if (!available) return
  fx = await startExportFixture('exportno')
  await note(fx, 'a note', 'something to export')
}, 240_000)

afterEach(async () => {
  if (!available) return
  fx.fake.onRequest = undefined
  fx.proxy.onRequest = undefined
  // Whatever a failing case left held is taken out through its own delete.
  const held = await workspaceRow(fx)
  if (held?.transferId) await deleteToCompletion(fx, String(held.transferId))
})

afterAll(async () => {
  if (!available) return
  await fx.close()
})

const exportKeys = () => fx.fake.keys().filter((key) => key.startsWith('exports/'))

const objectRow = async (objectId: string) =>
  (
    await fx.db.send(
      new GetCommand({ TableName: fx.table('Object'), Key: { workspaceId: WORKSPACE_ID, objectId }, ConsistentRead: true }),
    )
  ).Item

const revisionRow = async (written: Written) =>
  (
    await fx.db.send(
      new GetCommand({
        TableName: fx.table('ObjectRevision'),
        Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, written.objectId), revisionId: written.revisionId },
        ConsistentRead: true,
      }),
    )
  ).Item as Record<string, unknown>

describe.skipIf(!available)('an export refused before it takes anything', () => {
  it('refuses a workspace that is not personal', async () => {
    const before = exportKeys().length
    await fx.db.send(
      new UpdateCommand({
        TableName: fx.table('Workspace'),
        Key: { workspaceId: WORKSPACE_ID },
        UpdateExpression: 'SET purpose = :p',
        ExpressionAttributeValues: { ':p': 'project' },
      }),
    )
    try {
      expect(await failureOf(fx.runExport({ mode: 'export' }, Date.now() + 60_000))).toBe(
        "export refused: only a personal workspace can be exported, and this one's purpose is project",
      )
      expect((await workspaceRow(fx))?.transferId).toBeUndefined()
      expect(exportKeys()).toHaveLength(before)
    } finally {
      await fx.db.send(
        new UpdateCommand({
          TableName: fx.table('Workspace'),
          Key: { workspaceId: WORKSPACE_ID },
          UpdateExpression: 'SET purpose = :p',
          ExpressionAttributeValues: { ':p': 'personal' },
        }),
      )
    }
  })

  it('refuses while the due-date backfill has not finished', async () => {
    const before = exportKeys().length
    await fx.db.send(new DeleteCommand({ TableName: fx.table('BackfillState'), Key: { phase: DUE_DATE_COMPLETE_PHASE } }))
    try {
      expect(await failureOf(fx.runExport({ mode: 'export' }, Date.now() + 60_000))).toMatch(
        /^export refused: the due-date backfill has not finished \(complete-due-dates is not up\)/,
      )
      expect((await workspaceRow(fx))?.transferId).toBeUndefined()
      expect(exportKeys()).toHaveLength(before)
    } finally {
      await fx.db.send(
        new PutCommand({
          TableName: fx.table('BackfillState'),
          Item: {
            phase: DUE_DATE_COMPLETE_PHASE,
            finishedAt: new Date(Date.now() - SWEEP_GRACE_MS - 60_000).toISOString(),
            updatedAt: 'now',
          },
        }),
      )
    }
  })
})

describe.skipIf(!available)('an export and a purge, whichever comes first', () => {
  it('refuses a purge that arrives while the export is copying bytes, and changes nothing', async () => {
    const target = await dropFile(fx, 'raced.txt', 'bytes the purge wants')
    const before = await objectRow(target.objectId)

    let said: string | undefined
    fx.fake.onRequest = async (event: S3Event) => {
      if (event.operation !== 'copy' || !event.key.includes('/bytes/')) return
      fx.fake.onRequest = undefined
      said = await failureOf(fx.call('purgeObject', { objectId: target.objectId }))
    }

    const { exportId } = await exportToCompletion(fx)
    expect(said).toMatch(/^purge is held by a workspace transfer: export .* \(phase exporting\)/)
    expect(await objectRow(target.objectId)).toEqual(before)

    // And the export that was running is whole, with the bytes the purge did not get.
    const files = archiveOf(fx, exportId)
    expect((await verifyFiles(files)).ok).toBe(true)
    const archived = json<ArchiveObject>(files, objectPath(target.objectId))
    expect(archived.purgeState).toBeUndefined()
    const sha = archived.revisions.find((revision) => revision.artifact)!.artifact!.sha256!
    expect(files.get(bytesPath(sha))!.toString()).toBe('bytes the purge wants')

    // The export is done; the archive is still there, so the purge still is not.
    expect(await failureOf(fx.call('purgeObject', { objectId: target.objectId }))).toMatch(/phase exported/)

    await deleteToCompletion(fx, exportId)
    await purgeCompletely(fx, target.objectId)
    expect(exportKeys().filter((key) => key.startsWith(`exports/${exportId}/`))).toEqual([])
  }, 120_000)

  it('refuses an export begun after a purge was requested, and gives the hold back', async () => {
    const target = await dropFile(fx, 'purging.txt', 'bytes being destroyed')
    // The request commits its job; its own run is stopped at the lease, so the
    // job is still open when the export looks — as a slow worker leaves it.
    fx.proxy.onRequest = (event: DdbEvent) => {
      if (event.operation === 'UpdateItem' && event.table === fx.table('CleanupJob')) {
        throw new Error('the request’s own run could not take the job')
      }
    }
    await fx.call('purgeObject', { objectId: target.objectId })
    fx.proxy.onRequest = undefined

    const keys = exportKeys().length
    const said = await failureOf(fx.runExport({ mode: 'export' }, Date.now() + 60_000))
    expect(said).toMatch(/^export refused: a purge is in progress \(job .* for object /)
    expect(said).toContain(target.objectId)
    const row = await workspaceRow(fx)
    expect(row?.transferId).toBeUndefined()
    expect(row?.transferPhase).toBeUndefined()
    expect(exportKeys()).toHaveLength(keys)

    await purgeCompletely(fx, target.objectId)
  }, 120_000)
})

describe.skipIf(!available)('an export that finds data it will not paper over', () => {
  it('fails when a version a revision names is gone from committed/, and keeps the hold', async () => {
    const target = await dropFile(fx, 'vanished.txt', 'bytes that vanish')
    const revision = await revisionRow(target)
    await fx.bytes.send(
      new DeleteObjectCommand({
        Bucket: fx.bucket,
        Key: String(revision.artifactS3Key),
        VersionId: String(revision.artifactVersionId),
      }),
    )

    const said = await failureOf(exportToCompletion(fx))
    const exportId = String((await workspaceRow(fx))?.transferId)
    expect(said).toBe(
      `export failed: bytes missing: ${String(revision.artifactS3Key)} version ${String(revision.artifactVersionId)} is not in the bucket`,
    )
    expect(await workspaceRow(fx)).toMatchObject({ transferId: exportId, transferPhase: 'exporting' })
    expect(fx.fake.keys()).not.toContain(`exports/${exportId}/manifest.json`)
    // Asked again, it fails again: nothing about it was quietly skipped.
    expect(await failureOf(exportToCompletionFrom(exportId))).toBe(said)

    await deleteToCompletion(fx, exportId)
    expect(versionsUnder(fx, exportId)).toBe(0)
    await purgeCompletely(fx, target.objectId)
  }, 120_000)

  it('fails when the bytes do not hash to what the revision says, and leaves no mislabelled copy', async () => {
    const target = await dropFile(fx, 'rotted.txt', 'bytes that rot')
    const revision = await revisionRow(target)
    // The stored bytes change underneath their recorded checksum.
    const stored = fx.fake.versions(String(revision.artifactS3Key)).find((v) => v.versionId === revision.artifactVersionId)!
    stored.body = Buffer.from('bytes that rotted')

    const said = await failureOf(exportToCompletion(fx))
    const exportId = String((await workspaceRow(fx))?.transferId)
    const sha = Buffer.from(String(revision.artifactChecksumSha256), 'base64').toString('hex')
    expect(said).toBe(
      `export failed: checksum mismatch: ${String(revision.artifactS3Key)} version ${String(revision.artifactVersionId)}` +
        ` hashes to ${createHash('sha256').update('bytes that rotted').digest('base64')}, not ${String(revision.artifactChecksumSha256)}`,
    )
    expect(await workspaceRow(fx)).toMatchObject({ transferId: exportId, transferPhase: 'exporting' })
    expect(fx.fake.versions(`exports/${exportId}/${bytesPath(sha)}`)).toEqual([])

    await deleteToCompletion(fx, exportId)
    await purgeCompletely(fx, target.objectId)
  }, 120_000)
})

const exportToCompletionFrom = async (exportId: string) => {
  for (let i = 0; i < 100; i += 1) {
    const result = await fx.runExport({ mode: 'export', exportId }, Date.now() + 60_000)
    if (result.complete) return result
  }
  throw new Error('did not finish')
}
