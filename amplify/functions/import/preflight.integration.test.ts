import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { fileBytesPath, sha256Hex } from '../../shared/export-format'
import type { Manifest } from '../../shared/export-format'
import { localAvailable } from '../../testing/local'
import type { S3Event } from '../../testing/s3'
import {
  archiveOf,
  createPage,
  deleteToCompletion,
  describeWorkspaceRow,
  exportToCompletion,
  failureOf,
  filesUnder,
  importToCompletion,
  json,
  placeArchive,
  scanAll,
  startDeployment,
  uploadFile,
  workspaceRow,
} from './fixture'
import type { Deployment, Uploaded } from './fixture'
import type { ImportResult } from './handler'

/**
 * The check before the hold that every file's bytes are in the archive at
 * their size (#165), over an archive with enough files that the listing takes
 * several pages — four, at three keys a page — and an invocation that has no
 * time left after each one.
 *
 * What it has to show: the check moves by a page per invocation and carries on
 * from where it stopped rather than from the top; nothing is held until it is
 * over; a file that is not there is refused, by name, before the hold; and an
 * archive replaced part-way is checked again from the start.
 */
const available = await localAvailable()
const ID = 'checked'
const FILES = 12
const PAGE = 3

let source: Deployment
let archive: Map<string, Buffer>
/** The same workspace exported a second time: the same files, another manifest. */
let again: Map<string, Buffer>
const uploaded: Uploaded[] = []
const opened: Deployment[] = []

const bytesOf = (seed: number, length: number): Buffer => Buffer.from(Array.from({ length }, (_, i) => (i * seed + 5) % 251))

const freshDestination = async (name: string): Promise<Deployment> => {
  const d = await startDeployment(name, 'member-destination')
  opened.push(d)
  await placeArchive(archive, d, ID)
  d.fake.pageSize = PAGE
  return d
}

const listingsOf = (d: Deployment, from = 0): S3Event[] =>
  d.fake.events.slice(from).filter((event) => event.operation === 'listObjects')

beforeAll(async () => {
  if (!available) return
  source = await startDeployment('csrc', 'member-source')
  await describeWorkspaceRow(source, { label: 'mine', purpose: 'personal', projectScope: ['alayashiki'] })
  const page = await createPage(source, 'Attachments', 'many files')
  for (let n = 0; n < FILES; n += 1) {
    uploaded.push(await uploadFile(source, page.pageId, `file-${n}.bin`, bytesOf(n + 2, 100 + n)))
  }
  const first = await exportToCompletion(source)
  archive = archiveOf(source, first.exportId)
  await deleteToCompletion(source, first.exportId)
  const second = await exportToCompletion(source)
  again = archiveOf(source, second.exportId)
  await deleteToCompletion(source, second.exportId)
}, 600_000)

afterAll(async () => {
  if (!available) return
  for (const d of opened) await d.close()
  await source.close()
}, 120_000)

describe.skipIf(!available)('the check of the files before the hold', () => {
  it('moves a listing page per invocation, carries on from the token, holds nothing until done, then imports', async () => {
    const d = await freshDestination('cpages')
    const answers: ImportResult[] = []
    let last = await d.runImport({ importId: ID }, Date.now() - 1)
    while (last.phase === 'checking') {
      answers.push(last)
      expect(await workspaceRow(d)).not.toHaveProperty('transferId')
      if (answers.length > 20) throw new Error('the check never finished')
      last = await d.runImport({ importId: ID }, Date.now() - 1)
    }
    // Four pages: three answers that stopped after one each, and the last
    // invocation, which finished the check and went on to take the hold.
    expect(answers.map((answer) => answer.filesChecked)).toEqual([3, 6, 9])
    for (const answer of answers) {
      expect(answer).toMatchObject({ complete: false, phase: 'checking', step: 'checking', filesToCheck: FILES })
    }
    const listings = listingsOf(d)
    expect(listings).toHaveLength(4)
    expect(listings[0]!.continuationToken).toBeUndefined()
    for (const listing of listings.slice(1)) expect(listing.continuationToken).toBeDefined()
    expect(new Set(listings.map((listing) => listing.continuationToken)).size).toBe(4)
    const listed = listings.flatMap((listing) => listing.listed ?? [])
    expect(new Set(listed).size).toBe(listed.length)
    expect(listed.sort()).toEqual(uploaded.map((file) => `imports/${ID}/${fileBytesPath(file.fileId)}`).sort())
    // No file is asked about one at a time before the hold.
    expect(d.fake.events.filter((event) => event.operation === 'head' && event.key.startsWith(`imports/${ID}/`))).toEqual([])

    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
    // Nothing listed again once the check was over.
    expect(listingsOf(d)).toHaveLength(4)
    expect(await scanAll(d, 'PageFile')).toHaveLength(FILES)
    // The check's place went with the archive.
    expect(d.fake.keys().filter((key) => key.startsWith(`imports/${ID}/`))).toEqual([])
  }, 240_000)

  it('refuses a file missing from the archive by name, before the hold, and checks again once it is back', async () => {
    const d = await freshDestination('cmissing')
    const file = uploaded[7]!
    const key = `imports/${ID}/${fileBytesPath(file.fileId)}`
    await d.bytes.send(new DeleteObjectCommand({ Bucket: d.bucket, Key: key }))

    const said = await failureOf(importToCompletion(d, ID))
    expect(said).toMatch(/^import refused: the archive at imports\/checked\/ does not have every file's bytes/)
    expect(said).toContain(
      `files/${file.fileId} ("file-7.bin" on page ${file.pageId}): listed in the manifest but not in the archive`,
    )
    expect(await workspaceRow(d)).not.toHaveProperty('transferId')
    expect(await scanAll(d, 'Page')).toEqual([])

    await d.bytes.send(new PutObjectCommand({ Bucket: d.bucket, Key: key, Body: archive.get(fileBytesPath(file.fileId)) }))
    const from = d.fake.events.length
    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
    // From the top: the last check ended in a refusal.
    expect(listingsOf(d, from)[0]!.continuationToken).toBeUndefined()
    expect(listingsOf(d, from)).toHaveLength(4)
    expect(await scanAll(d, 'PageFile')).toHaveLength(FILES)
  }, 240_000)

  it('begins the check again when the archive is replaced between invocations', async () => {
    const d = await freshDestination('creplaced')
    const first = await d.runImport({ importId: ID }, Date.now() - 1)
    expect(first).toMatchObject({ phase: 'checking', filesChecked: 3 })
    const placeKey = `imports/${ID}/import-preflight.json`
    const before = JSON.parse(filesUnder(d, `imports/${ID}/`).get('import-preflight.json')!.toString('utf8')) as {
      manifestSha256: string
      exportId: string
    }
    expect(before.manifestSha256).toBe(sha256Hex(archive.get('manifest.json')!))
    expect(before.exportId).toBe(json<Manifest>(archive, 'manifest.json').exportId)

    // Another export of the same workspace, synced over the first.
    await placeArchive(again, d, ID)
    const from = d.fake.events.length
    const next = await d.runImport({ importId: ID }, Date.now() - 1)
    expect(next).toMatchObject({ phase: 'checking', filesChecked: 3 })
    expect(listingsOf(d, from)).toHaveLength(1)
    expect(listingsOf(d, from)[0]!.continuationToken).toBeUndefined()
    const after = JSON.parse(d.fake.versions(placeKey).at(-1)!.body.toString('utf8')) as { manifestSha256: string }
    expect(after.manifestSha256).toBe(sha256Hex(again.get('manifest.json')!))

    const done = await importToCompletion(d, ID, () => Date.now() - 1)
    expect(done.last).toMatchObject({ complete: true, released: true })
    expect(await scanAll(d, 'PageFile')).toHaveLength(FILES)
  }, 240_000)
})
