import { PutObjectCommand } from '@aws-sdk/client-s3'
import { PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { FILES_NOT_CARRIED_PATH, FILES_PATH, fileBytesPath, serialise } from '../../shared/export-format'
import type { ArchiveFileNotCarried, ArchivePageFile, Manifest } from '../../shared/export-format'
import type { DdbEvent } from '../../testing/ddb'
import { localAvailable } from '../../testing/local'
import type { S3Event } from '../../testing/s3'
import type { ExportResult } from '../export/handler'
import {
  archiveOf,
  createPage,
  deletePage,
  deleteToCompletion,
  describeWorkspaceRow,
  editPage,
  exportToCompletion,
  failureOf,
  fileBytes,
  importToCompletion,
  json,
  normalise,
  placeArchive,
  scanAll,
  snapshot,
  startDeployment,
  uploadFile,
  verifyFiles,
  workspaceRow,
} from './fixture'
import type { Deployment, Uploaded } from './fixture'

/**
 * Page files carried in an archive and back (#165).
 *
 * The source has a file of every kind the export has to decide about, each
 * made by the real fields the way an agent makes one: one asked about with
 * `fileUrl` and so `ready`, one whose bytes were sent and never asked about and
 * so still `pending`, one requested and never sent, one with a Japanese name,
 * and one on a page deleted afterwards. It is exported, imported into empty
 * deployments that share an owner — so that two of them can be compared row
 * for row — and exported again.
 */
const available = await localAvailable()
const ID = 'files'
const OWNER = 'member-destination'

let source: Deployment
let destination: Deployment
let first: Map<string, Buffer>
let second: Map<string, Buffer>
let baseline: Record<string, unknown>
const opened: Deployment[] = []
const made: Record<string, Uploaded> = {}
const sent: Record<string, Buffer> = {}

const bytesOf = (seed: number, length: number): Buffer => Buffer.from(Array.from({ length }, (_, i) => (i * seed + 11) % 251))

const freshDestination = async (name: string, files: ReadonlyMap<string, Buffer> = first): Promise<Deployment> => {
  const d = await startDeployment(name, OWNER)
  opened.push(d)
  await placeArchive(files, d, ID)
  return d
}

const rowsOf = (files: ReadonlyMap<string, Buffer>): ArchivePageFile[] => json<ArchivePageFile[]>(files, FILES_PATH)

beforeAll(async () => {
  if (!available) return
  source = await startDeployment('fsrc', 'member-source')

  let design = await createPage(source, 'Design', 'how it fits together')
  sent.ready = bytesOf(3, 4096)
  made.ready = await uploadFile(source, design.pageId, 'screenshot.png', sent.ready, { contentType: 'image/png' })
  sent.pendingSent = bytesOf(5, 1500)
  made.pendingSent = await uploadFile(source, design.pageId, 'build.log', sent.pendingSent, {
    contentType: 'text/plain',
    confirm: false,
  })
  made.neverSent = await uploadFile(source, design.pageId, 'never.bin', bytesOf(7, 900), { send: false })
  sent.japanese = bytesOf(9, 2048)
  made.japanese = await uploadFile(source, design.pageId, '設計図 第2版.pdf', sent.japanese, {
    contentType: 'application/pdf',
  })
  design = await editPage(source, design, {
    content: `how it fits together: [the screen](alayashiki-file:${made.ready.fileId})`,
  })

  const trash = await createPage(source, 'Trash', 'about to go')
  sent.onDeleted = bytesOf(13, 300)
  made.onDeleted = await uploadFile(source, trash.pageId, 'old.txt', sent.onDeleted)
  await deletePage(source, trash)

  await describeWorkspaceRow(source, { label: 'mine', purpose: 'personal', projectScope: ['alayashiki'] })
  const exported = await exportToCompletion(source)
  first = archiveOf(source, exported.exportId)
  await deleteToCompletion(source, exported.exportId)

  destination = await freshDestination('fdst')
  await importToCompletion(destination, ID)
  baseline = await snapshot(destination)

  const again = await exportToCompletion(destination)
  second = archiveOf(destination, again.exportId)
  await deleteToCompletion(destination, again.exportId)
}, 600_000)

afterEach(() => {
  if (!available) return
  for (const d of [source, ...opened]) {
    d.fake.onRequest = undefined
    d.proxy.onRequest = undefined
  }
})

afterAll(async () => {
  if (!available) return
  for (const d of opened) await d.close()
  await source.close()
}, 120_000)

describe.skipIf(!available)('page files in an archive', () => {
  it('carries every file whose bytes are there, as ready, and counts the one never sent', async () => {
    expect((await verifyFiles(first)).problems).toEqual([])
    const manifest = json<Manifest>(first, 'manifest.json')
    expect(manifest.formatVersion).toBe(3)
    expect(manifest.counts).toMatchObject({ files: 4, filesNotCarried: 1, filesMissing: 0 })
    // Named, as information: it was never a usable file.
    expect(json<ArchiveFileNotCarried[]>(first, FILES_NOT_CARRIED_PATH)).toEqual([
      {
        fileId: made.neverSent!.fileId,
        pageId: made.neverSent!.pageId,
        name: 'never.bin',
        sizeBytes: 900,
        status: 'pending',
        reason: 'never-uploaded',
      },
    ])

    const rows = rowsOf(first)
    const carried = [made.ready, made.pendingSent, made.japanese, made.onDeleted].map((file) => file!.fileId).sort()
    expect(rows.map((row) => row.fileId)).toEqual(carried)
    expect(rows.map((row) => row.fileId)).not.toContain(made.neverSent!.fileId)
    expect(rows.find((row) => row.fileId === made.japanese!.fileId)).toMatchObject({
      name: '設計図 第2版.pdf',
      contentType: 'application/pdf',
      sizeBytes: sent.japanese!.length,
      readyAt: expect.any(String),
    })
    // Carried as ready, without a time it never saw, and the source left as it was.
    const pending = rows.find((row) => row.fileId === made.pendingSent!.fileId)!
    expect(pending).not.toHaveProperty('readyAt')
    expect(pending).not.toHaveProperty('status')
    const sourceRows = await scanAll(source, 'PageFile')
    expect(sourceRows.find((row) => row.fileId === made.pendingSent!.fileId)).toMatchObject({ status: 'pending' })
    expect(sourceRows.find((row) => row.fileId === made.pendingSent!.fileId)).not.toHaveProperty('readyAt')

    for (const [name, file] of Object.entries({ ...made })) {
      if (name === 'neverSent') continue
      expect(first.get(fileBytesPath(file.fileId))!.equals(sent[name]!), name).toBe(true)
    }
    expect(first.has(fileBytesPath(made.neverSent!.fileId))).toBe(false)
  })

  it('restores every carried file, bytes identical, its row ready and written by the owner', async () => {
    const rows = await scanAll(destination, 'PageFile')
    expect(rows).toHaveLength(4)
    for (const row of rows) {
      expect(row).toMatchObject({ status: 'ready', createdByActorId: OWNER })
      expect(row).not.toHaveProperty('__typename')
    }
    for (const [name, file] of Object.entries({ ...made })) {
      if (name === 'neverSent') continue
      expect(fileBytes(destination, file.fileId)!.equals(sent[name]!), name).toBe(true)
    }
    expect(fileBytes(destination, made.neverSent!.fileId)).toBeUndefined()
    expect(await workspaceRow(destination)).not.toHaveProperty('transferId')
  })

  it('serves a restored file through fileUrl, and refuses the one on a deleted page as gone', async () => {
    for (const name of ['ready', 'pendingSent', 'japanese']) {
      const answer = (await destination.query('fileUrl', { fileId: made[name]!.fileId })) as { url: string; name: string }
      const got = await fetch(answer.url)
      expect(got.status, name).toBe(200)
      expect(Buffer.from(await got.arrayBuffer()).equals(sent[name]!), name).toBe(true)
    }
    expect(await failureOf(destination.query('fileUrl', { fileId: made.onDeleted!.fileId }))).toMatch(/^gone:/)
  })

  it('exports back to the same files, file for file', () => {
    const fileId = (path: string) => path === FILES_PATH || path.startsWith('files/')
    expect([...second.keys()].filter(fileId).sort()).toEqual([...first.keys()].filter(fileId).sort())
    for (const path of [...first.keys()].filter((path) => path.startsWith('files/'))) {
      expect(second.get(path)!.equals(first.get(path)!), path).toBe(true)
    }
    expect(normalise(rowsOf(second), OWNER)).toEqual(normalise(rowsOf(first), 'member-source'))
    // Nothing is left to be not carried: every row there is one that had its bytes.
    expect(json<Manifest>(second, 'manifest.json').counts).toMatchObject({ files: 4, filesNotCarried: 0, filesMissing: 0 })
    expect(json<ArchiveFileNotCarried[]>(second, FILES_NOT_CARRIED_PATH)).toEqual([])
  })

  it('carries on from where an export stopped inside the files, and writes each file once', async () => {
    const steps: string[] = []
    const puts: string[] = []
    source.fake.onRequest = (event: S3Event) => {
      if (event.operation === 'put' && /^exports\/[^/]+\/files\//.test(event.key)) puts.push(event.key)
    }
    let last: ExportResult = await source.runExport({ mode: 'export' }, Date.now() - 1)
    for (let n = 0; !last.complete; n += 1) {
      if (n > 500) throw new Error('the export did not finish')
      if (last.step) steps.push(last.step)
      last = await source.runExport({ mode: 'export', exportId: last.exportId }, Date.now() - 1)
    }
    source.fake.onRequest = undefined
    // One invocation per file, every one of them stopping in the files.
    expect(steps.filter((step) => step === 'files').length).toBeGreaterThanOrEqual(5)
    expect(puts).toHaveLength(4)
    expect(new Set(puts).size).toBe(4)

    const resumed = archiveOf(source, last.exportId)
    expect((await verifyFiles(resumed)).problems).toEqual([])
    expect(resumed.get(FILES_PATH)!.equals(first.get(FILES_PATH)!)).toBe(true)
    for (const path of [...first.keys()].filter((path) => path.startsWith('files/'))) {
      expect(resumed.get(path)!.equals(first.get(path)!), path).toBe(true)
    }
    await deleteToCompletion(source, last.exportId)
  }, 240_000)

  it('fails an export whose ready file has bytes of another size, naming it, and keeps the hold', async () => {
    const page = await createPage(source, 'Odd', 'one more')
    const odd = await uploadFile(source, page.pageId, 'odd.bin', bytesOf(17, 64))
    // Bytes nobody signed for, over the ones that were seen.
    await source.bytes.send(
      new PutObjectCommand({ Bucket: source.bucket, Key: `files/${odd.fileId}`, Body: bytesOf(17, 65) }),
    )
    const said = await failureOf(exportToCompletion(source))
    expect(said).toMatch(/^export failed: 1 file\(s\) marked ready have no usable bytes in the bucket/)
    expect(said).toContain(
      `file ${odd.fileId} "odd.bin" (64 bytes) on page ${page.pageId} "Odd": size mismatch: the bucket holds 65 bytes`,
    )
    const hold = await workspaceRow(source)
    expect(hold).toMatchObject({ transferKind: 'export', transferPhase: 'exporting' })
    await deleteToCompletion(source, String(hold!.transferId))
    // Put back as they were, so later exports of the source are of what it had.
    await source.bytes.send(
      new PutObjectCommand({ Bucket: source.bucket, Key: `files/${odd.fileId}`, Body: bytesOf(17, 64) }),
    )
  }, 240_000)
})

describe.skipIf(!available)('an archive from before files', () => {
  it('imports a version-2 archive, with no files and everything else as a version-3 one restores', async () => {
    const v2 = new Map([...first].filter(([path]) => path !== FILES_PATH && !path.startsWith('files/')))
    expect(v2.has(FILES_NOT_CARRIED_PATH)).toBe(true)
    const manifest = json<Manifest>(first, 'manifest.json')
    manifest.formatVersion = 2
    delete manifest.counts.files
    delete manifest.counts.filesNotCarried
    delete manifest.counts.filesMissing
    v2.delete(FILES_NOT_CARRIED_PATH)
    manifest.files = manifest.files.filter(
      (entry) => entry.path !== FILES_PATH && entry.path !== FILES_NOT_CARRIED_PATH && !entry.path.startsWith('files/'),
    )
    v2.set('manifest.json', Buffer.from(serialise(manifest)))
    expect((await verifyFiles(v2)).problems).toEqual([])

    const d = await freshDestination('fv2', v2)
    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
    expect(done.last.counts).toMatchObject({ files: 0 })
    expect(await snapshot(d)).toEqual({ ...baseline, PageFile: [] })
    expect(d.fake.keys().filter((key) => key.startsWith('files/'))).toEqual([])
  }, 240_000)
})

describe.skipIf(!available)('a file’s bytes changed or found on the way in', () => {
  it('is refused by the full verification, as export:verify runs it', async () => {
    const files = new Map(first)
    const path = fileBytesPath(made.ready!.fileId)
    const changed = Buffer.from(files.get(path)!)
    changed[100] = changed[100]! ^ 1
    files.set(path, changed)
    expect((await verifyFiles(files)).problems).toEqual([
      expect.objectContaining({ path, problem: expect.stringMatching(/^sha256 is .*; the manifest says/) }),
    ])
  })

  it('stops the import at the file whose bytes changed after the check before the hold, and goes on once they are put back', async () => {
    const d = await freshDestination('ftamper')
    const fileId = made.ready!.fileId
    const key = `imports/${ID}/${fileBytesPath(fileId)}`
    const swapped = Buffer.from(sent.ready!)
    swapped[100] = swapped[100]! ^ 1
    let swappedYet = false
    d.fake.onRequest = async (event: S3Event) => {
      // The first read of these bytes is the files step's: the check before the
      // hold only asked their size.
      if (event.operation !== 'get' || event.key !== key || swappedYet) return
      swappedYet = true
      await d.bytes.send(new PutObjectCommand({ Bucket: d.bucket, Key: key, Body: swapped }))
    }
    const said = await failureOf(importToCompletion(d, ID))
    d.fake.onRequest = undefined
    expect(swappedYet).toBe(true)
    expect(said).toMatch(
      new RegExp(`^import failed: file ${fileId}'s bytes at imports/${ID}/files/${fileId} are not the ones the archive was made with`),
    )
    expect(fileBytes(d, fileId)).toBeUndefined()
    expect((await scanAll(d, 'PageFile')).map((row) => row.fileId)).not.toContain(fileId)
    expect(await workspaceRow(d)).toMatchObject({ transferId: ID, transferPhase: 'importing' })

    await d.bytes.send(new PutObjectCommand({ Bucket: d.bucket, Key: key, Body: first.get(fileBytesPath(fileId)) }))
    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
    expect(await snapshot(d)).toEqual(baseline)
  }, 240_000)

  it('stops at bytes already in place that are not the archive’s, and overwrites nothing', async () => {
    const d = await freshDestination('ftaken')
    const fileId = made.japanese!.fileId
    const theirs = bytesOf(99, sent.japanese!.length)
    await d.bytes.send(new PutObjectCommand({ Bucket: d.bucket, Key: `files/${fileId}`, Body: theirs }))
    const said = await failureOf(importToCompletion(d, ID))
    expect(said).toMatch(new RegExp(`^import conflict: files/${fileId} is already in the bucket and is not this archive's bytes`))
    expect(fileBytes(d, fileId)!.equals(theirs)).toBe(true)
    expect(d.fake.versions(`files/${fileId}`)).toHaveLength(1)
  }, 240_000)
})

describe.skipIf(!available)('an import stopped inside the files, and carried on', () => {
  const putsOfFiles = (d: Deployment) => {
    const puts: string[] = []
    d.fake.onRequest = (event: S3Event) => {
      if (event.operation === 'put' && event.key.startsWith('files/')) puts.push(event.key)
    }
    return puts
  }

  it('advances one file per invocation when there is no time, and writes each file once', async () => {
    const d = await freshDestination('fnotime')
    const puts = putsOfFiles(d)
    const { invocations } = await importToCompletion(d, ID, () => Date.now() - 1)
    expect(invocations).toBeGreaterThan(4)
    expect(puts.sort()).toEqual(rowsOf(first).map((row) => `files/${row.fileId}`).sort())
    expect(await snapshot(d)).toEqual(baseline)
  }, 600_000)

  it('recognises bytes an invocation put before it died writing the row, and does not put them again', async () => {
    const d = await freshDestination('frow')
    const puts = putsOfFiles(d)
    let rows = 0
    d.proxy.onRequest = (event: DdbEvent) => {
      if (event.operation !== 'PutItem' || event.table !== d.table('PageFile')) return
      rows += 1
      // Every one after the first, retries included: the invocation is gone.
      if (rows > 1) throw new Error('the invocation died here')
    }
    expect(await failureOf(importToCompletion(d, ID))).toContain('the invocation died here')
    d.proxy.onRequest = undefined
    expect(await scanAll(d, 'PageFile')).toHaveLength(1)
    expect(puts).toHaveLength(2)

    const heads: string[] = []
    d.fake.onRequest = (event: S3Event) => {
      if (event.key.startsWith('files/')) (event.operation === 'put' ? puts : heads).push(event.key)
    }
    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
    // Each file's bytes were put exactly once across both runs; the one whose
    // row was lost was found by its size and hash instead.
    expect([...puts].sort()).toEqual(rowsOf(first).map((row) => `files/${row.fileId}`).sort())
    expect(heads.length).toBeGreaterThan(0)
    expect(await snapshot(d)).toEqual(baseline)
  }, 240_000)

  it('takes bytes that landed between the look and the write as its own when they are the same', async () => {
    const d = await freshDestination('frace')
    const fileId = made.pendingSent!.fileId
    let raced = false
    d.fake.onRequest = async (event: S3Event) => {
      if (event.operation !== 'put' || event.key !== `files/${fileId}` || raced) return
      raced = true
      // The same bytes, written by somebody else a moment first: the import's
      // own conditional write is then refused, and it looks again.
      await d.bytes.send(new PutObjectCommand({ Bucket: d.bucket, Key: `files/${fileId}`, Body: sent.pendingSent }))
    }
    const done = await importToCompletion(d, ID)
    expect(raced).toBe(true)
    expect(done.last).toMatchObject({ complete: true, released: true })
    expect(d.fake.versions(`files/${fileId}`)).toHaveLength(1)
    expect(await snapshot(d)).toEqual(baseline)
  }, 240_000)
})

describe.skipIf(!available)('what an import asks of PageFile', () => {
  const stray = (d: Deployment, pageId: string) => {
    d.use()
    return d.db.send(
      new PutCommand({
        TableName: d.table('PageFile'),
        Item: {
          workspaceId: WORKSPACE_ID,
          fileId: STRAY,
          pageId,
          name: 'stray.txt',
          contentType: 'text/plain',
          sizeBytes: 5,
          status: 'pending',
          createdAt: new Date().toISOString(),
          createdByActorId: OWNER,
        },
      }),
    )
  }
  const STRAY = '9f9f9f9f-0000-4000-8000-000000000000'

  it('refuses a deployment that already has a file row, before taking the hold', async () => {
    const d = await freshDestination('fnotempty')
    await stray(d, 'some-page')
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).toMatch(
      /^import refused: this deployment is not empty: a PageFile row is already here/,
    )
    expect(await workspaceRow(d)).not.toHaveProperty('transferId')
  })

  it('stops short of cleanup when a file row appeared that the archive does not carry', async () => {
    const d = await freshDestination('fextra')
    let last = await d.runImport({ importId: ID }, Date.now() - 1)
    for (let n = 0; last.step !== 'finish'; n += 1) {
      if (n > 1000 || last.complete) throw new Error('the import never stopped at finish')
      last = await d.runImport({ importId: ID }, Date.now() - 1)
    }
    await stray(d, made.ready!.pageId)
    const said = await failureOf(importToCompletion(d, ID))
    expect(said).toMatch(/^import conflict: this deployment holds 1 thing\(s\) the archive does not carry/)
    expect(said).toContain(`the file ${STRAY}, on page ${made.ready!.pageId}`)
    expect(await workspaceRow(d)).toMatchObject({ transferId: ID, transferPhase: 'importing' })
  }, 600_000)
})
