import { DeleteObjectCommand } from '@aws-sdk/client-s3'
import { UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { bytesPath, objectPath, sha256Hex } from '../../shared/export-format'
import type { ArchiveObject, Manifest } from '../../shared/export-format'
import { workspaceObjectId } from '../../shared/keys'
import { localAvailable } from '../../testing/local'
import {
  ACTOR,
  archiveOf,
  clearBackfillState,
  comparable,
  describeWorkspaceRow,
  directory,
  dropFile,
  exportToCompletion,
  fileNode,
  importToCompletion,
  json,
  note,
  placeArchive,
  scanAll,
  startDeployment,
  task,
  upload,
  versionsUnder,
  workspaceRow,
} from './fixture'
import type { Deployment, Written } from './fixture'

/**
 * A workspace out of one deployment and into another, and then out again.
 *
 * The claim an import has to make is not "it wrote some rows" but "this is the
 * same workspace". The only way to ask that is to export the destination and
 * compare the two archives: every object's envelope, facet, tags and revision
 * chain, the bytes by their hash, the audit record of what was purged, and what
 * the workspace calls itself. Two things are put to one side — the actor, which
 * an import rewrites on purpose, and an S3 version id, which is new bytes in a
 * new bucket — and `fixture.ts` says why.
 *
 * Beside that, the destination is asked the three questions a reader asks, so
 * that the index keys the archive deliberately does not carry are shown to have
 * been rebuilt: `findContext`, `listTasks` and `listDirectory`.
 */
const available = await localAvailable()
let source: Deployment
let destination: Deployment

const longBody = 'あ'.repeat(25_000)
const made: Record<string, Written> = {}

/** The archive the source produced, and the one the destination produced from it. */
let sent: Map<string, Buffer>
let back: Map<string, Buffer>
/** The destination as the import left it, before anything else touched it. */
let afterImport: { transferId: unknown; versions: number }
const IMPORT_ID = 'roundtrip'

beforeAll(async () => {
  if (!available) return
  source = await startDeployment('src', 'member-source', { backfillSettled: true })
  destination = await startDeployment('dst', 'member-destination')

  // Two topics on one note, because a `TagPair` row exists only for a pair of
  // them — one topic tallies nothing to compare.
  made.plain = await note(source, 'plain', 'hello', ['topic:export', 'topic:transfer'])
  made.plain = (await source.call('updateObject', {
    objectId: made.plain.objectId,
    expectedRevisionId: made.plain.revisionId,
    content: 'hello again',
  })) as unknown as Written
  made.long = await note(source, 'long', longBody)
  made.finding = await note(source, 'a finding', 'what is true now', [
    'repo:heavymoons/alayashiki',
    'type:research',
    'status:current',
  ])

  made.dated = await task(source, 'dated', { dueAt: '2026-10-01' })
  made.undated = await task(source, 'undated')
  made.waiting = await task(source, 'waiting', { status: 'waiting' })
  made.scheduled = await task(source, 'scheduled', { status: 'scheduled', dueAt: '2026-11-02' })
  made.someday = await task(source, 'someday', { status: 'someday' })
  made.next = await task(source, 'actionable', { status: 'next' })
  made.done = await task(source, 'finished', { status: 'done' })

  const gone = await note(source, 'gone', 'about to go')
  await source.call('deleteObject', { objectId: gone.objectId, expectedRevisionId: gone.revisionId })
  made.gone = gone

  made.docs = await directory(source, 'docs')
  made.nested = await directory(source, 'nested', made.docs.objectId)
  const report = await fileNode(source, 'report.txt', made.docs.objectId)
  const first = await upload(source, report, 'version one')
  made.report = await upload(source, first, 'version two')
  made.copy = await dropFile(source, 'copy.txt', 'version one')
  const deleted = await dropFile(source, 'deleted.txt', 'deleted bytes')
  await source.call('deleteNode', { objectId: deleted.objectId, expectedRevisionId: deleted.revisionId })
  made.deleted = deleted
  made.secret = await dropFile(source, 'secret.txt', 'the secret bytes')
  await source.purgeCompletely(made.secret.objectId)
  made.pending = await fileNode(source, 'waiting.bin', made.docs.objectId, true)

  // Ephemeral bytes whose week is up, as the sweep leaves them: the revision
  // still names them and the bucket no longer has them.
  made.expired = await dropFile(source, 'old.png', 'expired bytes', 'ephemeral')
  await source.db.send(
    new UpdateCommand({
      TableName: source.table('ObjectRevision'),
      Key: {
        workspaceObjectId: workspaceObjectId(WORKSPACE_ID, made.expired.objectId),
        revisionId: made.expired.revisionId,
      },
      UpdateExpression: 'SET artifactExpiresAt = :past',
      ExpressionAttributeValues: { ':past': '2026-01-01T00:00:00.000Z' },
    }),
  )
  const expiredKey = source.fake.keys().find((key) => key.startsWith('ephemeral/'))!
  for (const version of source.fake.versions(expiredKey)) {
    await source.bytes.send(
      new DeleteObjectCommand({ Bucket: source.bucket, Key: expiredKey, VersionId: version.versionId }),
    )
  }

  // The source's own tallies are rebuilt the same way the destination's will be,
  // so that comparing them afterwards compares two recounts rather than a live
  // count against a recount. It is also what raises the due-date flag an export
  // insists on.
  await clearBackfillState(source)
  await source.runBackfill()
  await describeWorkspaceRow(source, { label: 'mine', purpose: 'personal', projectScope: ['alayashiki'] })

  const exported = await exportToCompletion(source)
  sent = archiveOf(source, exported.exportId)
  await placeArchive(sent, destination, IMPORT_ID)

  const imported = await importToCompletion(destination, IMPORT_ID)
  expect(imported.last).toMatchObject({ complete: true, released: true })
  // Read before the destination is exported again, which takes a hold of its
  // own and would otherwise be the hold this sees.
  afterImport = {
    transferId: (await workspaceRow(destination))?.transferId,
    versions: versionsUnder(destination, `imports/${IMPORT_ID}/`),
  }

  await destination.runBackfill()
  const again = await exportToCompletion(destination)
  back = archiveOf(destination, again.exportId)
}, 600_000)

afterAll(async () => {
  if (!available) return
  await source.close()
  await destination.close()
})

const object = (files: ReadonlyMap<string, Buffer>, objectId: string) =>
  json<ArchiveObject>(files, objectPath(objectId))

describe.skipIf(!available)('a workspace carried from one deployment to another', () => {
  it('lets the workspace go, and leaves nothing of the archive in the bucket', () => {
    expect(afterImport.transferId).toBeUndefined()
    expect(afterImport.versions).toBe(0)
  })

  it('exports back to the same objects, file for file', () => {
    const paths = (files: ReadonlyMap<string, Buffer>) =>
      [...files.keys()].filter((path) => path.startsWith('objects/')).sort()
    expect(paths(back)).toEqual(paths(sent))
    expect(paths(back).length).toBeGreaterThan(10)

    for (const path of paths(sent)) {
      expect(comparable(back, path, destination.owner), path).toEqual(
        comparable(sent, path, source.owner),
      )
    }
  })

  it('carries the same bytes, by the same hashes', () => {
    const hashes = (files: ReadonlyMap<string, Buffer>) =>
      [...files.keys()].filter((path) => path.startsWith('bytes/')).sort()
    expect(hashes(back)).toEqual(hashes(sent))
    for (const path of hashes(sent)) expect(back.get(path)!.equals(sent.get(path)!), path).toBe(true)
    expect(back.get(bytesPath(sha256Hex(longBody)))!.toString('utf8')).toBe(longBody)
  })

  it('restores what the workspace calls itself, and who described it', () => {
    expect(comparable(back, 'workspace.json', destination.owner)).toEqual(
      comparable(sent, 'workspace.json', source.owner),
    )
    expect(json(back, 'workspace.json')).toMatchObject({
      label: 'mine',
      purpose: 'personal',
      projectScope: ['alayashiki'],
      describedBy: destination.owner,
    })
  })

  it('restores the record of what was purged, as the destination’s owner', () => {
    expect(comparable(back, 'audit.json', destination.owner)).toEqual(
      comparable(sent, 'audit.json', source.owner),
    )
    expect(comparable(back, 'audit.json', destination.owner)).toEqual([
      expect.objectContaining({ action: 'purge', actorId: ACTOR, objectId: made.secret!.objectId }),
    ])
  })

  it('counts the same things, leaving out only what the archive never carried', () => {
    const strip = (manifest: Manifest) => ({ ...manifest.counts, pendingUploads: 0 })
    expect(strip(json<Manifest>(back, 'manifest.json'))).toEqual(strip(json<Manifest>(sent, 'manifest.json')))
    expect(json<Manifest>(sent, 'manifest.json').counts).toMatchObject({
      pendingUploads: 1,
      purged: 1,
      tombstones: 3,
      expiredBytes: 1,
      auditEvents: 1,
    })
    // The file that was still waiting for its first upload was never in the
    // archive, so it is not in the destination either.
    expect(back.has(objectPath(made.pending!.objectId))).toBe(false)
  })

  it('brings a purged file across as its skeleton, and none of its bytes', async () => {
    const secret = object(back, made.secret!.objectId)
    expect(secret).toMatchObject({ title: '[purged]', purgeState: expect.any(String) })
    for (const revision of secret.revisions) {
      expect(revision.redactedAt).toEqual(expect.any(String))
      expect(revision).not.toHaveProperty('content')
      expect(revision).not.toHaveProperty('artifact')
    }
    const needle = Buffer.from('the secret bytes')
    for (const key of destination.fake.keys()) {
      for (const version of destination.fake.versions(key)) {
        expect(version.body.includes(needle), key).toBe(false)
      }
    }
  })

  it('names bytes past their deadline without making any', () => {
    const expired = object(back, made.expired!.objectId)
    const revision = expired.revisions.find((one) => one.artifact)!
    expect(revision.bytes).toBe('expired')
    expect(destination.fake.keys().some((key) => key.startsWith('ephemeral/'))).toBe(false)
  })

  it('rebuilds the child counts from the children it actually wrote', async () => {
    const facets = await scanAll(destination, 'FileFacet')
    const countOf = (objectId: string) =>
      facets.find((row) => row.objectId === objectId)?.childCount
    // docs holds the nested directory and report.txt; the tombstoned file and
    // the purged one are in neither listing nor count.
    expect(countOf(made.docs!.objectId)).toBe(2)
    expect(countOf(made.nested!.objectId)).toBe(0)
    for (const row of facets) {
      const mine = [...sent.keys()].includes(objectPath(String(row.objectId)))
      if (!mine) continue
      const archived = object(sent, String(row.objectId)).file?.childCount
      expect(row.childCount ?? undefined, String(row.objectId)).toEqual(archived ?? undefined)
    }
  })

  it('rebuilds the tag tallies the archive never carried', async () => {
    // Both sides are recounts by the same backfill, so this compares what two
    // deployments believe about the same tags rather than a live tally against
    // a rebuilt one.
    const tally = (rows: Record<string, unknown>[], key: string) =>
      Object.fromEntries(rows.map((row) => [String(row[key]), Number(row.objects ?? row.count ?? 0)]))

    const stats = tally(await scanAll(destination, 'TagStat'), 'tag')
    const sourceStats = tally(await scanAll(source, 'TagStat'), 'tag')
    // One object is in the source and deliberately not in the archive: the file
    // still waiting for its first upload. It carries exactly one tag — the
    // `userId:` every write gets — so that is the one tally that differs, by
    // one, and naming it here is what keeps the rest of the comparison exact.
    expect(stats).toEqual({
      ...sourceStats,
      [`userId:${source.owner}`]: sourceStats[`userId:${source.owner}`]! - 1,
    })
    expect(Object.keys(stats).length).toBeGreaterThan(0)

    const pairs = tally(await scanAll(destination, 'TagPair'), 'pair')
    expect(pairs).toEqual(tally(await scanAll(source, 'TagPair'), 'pair'))
    expect(Object.keys(pairs).length).toBeGreaterThan(0)
  })
})

describe.skipIf(!available)('what a reader finds on the far side', () => {
  const both = async (fieldName: string, args: Record<string, unknown>) => ({
    source: await source.query(fieldName, args),
    destination: await destination.query(fieldName, args),
  })

  it('answers findContext the same way', async () => {
    const answers = await both('findContext', { anchors: ['repo:heavymoons/alayashiki'], kinds: ['note', 'task'] })
    const titles = (answer: Record<string, unknown>) =>
      ((answer.items ?? []) as { title: string }[]).map((item) => item.title).sort()
    expect(titles(answers.destination)).toEqual(titles(answers.source))
    expect(titles(answers.destination)).toContain('a finding')
  })

  it('answers listTasks the same way, status by status', async () => {
    for (const status of ['inbox', 'next', 'waiting', 'scheduled', 'someday', 'done']) {
      const answers = await both('listTasks', { status })
      const rows = (answer: Record<string, unknown>) =>
        ((answer.items ?? []) as { objectId: string; title: string; status?: string }[]).map(
          (item) => `${item.title}#${item.objectId}`,
        )
      expect(rows(answers.destination), status).toEqual(rows(answers.source))
    }
  })

  it('answers listDirectory the same way, at the root and below it', async () => {
    for (const parentObjectId of ['root', made.docs!.objectId]) {
      const answers = await both('listDirectory', { parentObjectId })
      const rows = (answer: Record<string, unknown>) =>
        ((answer.items ?? []) as { objectId: string; title: string }[]).map(
          (item) => `${item.title}#${item.objectId}`,
        )
      expect(rows(answers.destination), parentObjectId).toEqual(rows(answers.source))
      expect(rows(answers.destination).length).toBeGreaterThan(0)
    }
  })
})
