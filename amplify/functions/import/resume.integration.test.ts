import { DeleteObjectCommand } from '@aws-sdk/client-s3'
import { PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import type { DdbEvent } from '../../testing/ddb'
import { localAvailable } from '../../testing/local'
import type { S3Event } from '../../testing/s3'
import {
  archiveOf,
  commentOn,
  createPage,
  describeWorkspaceRow,
  editPage,
  expireLease,
  exportToCompletion,
  failureOf,
  importToCompletion,
  placeArchive,
  scanAll,
  setCommentStatus,
  snapshot,
  startDeployment,
  versionsUnder,
  workspaceRow,
} from './fixture'
import type { Deployment } from './fixture'

/**
 * An import stopped at every point #124 §7-3 names, and carried on.
 *
 * Every case ends the same way: invoked until complete, the deployment holds
 * exactly the rows an uninterrupted import of the same archive leaves, row for
 * row. The destinations share their owner's id so that "exactly" can be taken
 * literally.
 *
 * Stops come two ways. A deadline already past stops an invocation after every
 * row, which is the budget running out — the place is saved, and the next
 * invocation must carry on from it rather than begin the page again. A request
 * failed at the wire stops it dead, with the place left wherever it was last
 * saved, which is a Lambda killed or a write that never returned — the next
 * invocation finds rows it has no record of writing and must recognise them as
 * its own.
 */
const available = await localAvailable()
const ID = 'resume'
const OWNER = 'member-destination'

let source: Deployment
let archive: Map<string, Buffer>
let baseline: Record<string, unknown>
const opened: Deployment[] = []

const freshDestination = async (name: string): Promise<Deployment> => {
  const d = await startDeployment(name, OWNER)
  opened.push(d)
  await placeArchive(archive, d, ID)
  return d
}

const died = (): never => {
  throw new Error('the invocation died here')
}

beforeAll(async () => {
  if (!available) return
  source = await startDeployment('rsrc', 'member-source')
  await source.call('seedPages', {})
  // One page with more of every kind of row than a stop needs to land inside.
  let long = await createPage(source, 'Long', 'version 0')
  for (let n = 1; n <= 12; n += 1) {
    const links = Array.from({ length: n + 8 }, (_, i) => `[[topic ${i}]]`).join(' ')
    long = await editPage(source, long, { content: `version ${n} ${links} #1` })
  }
  const sks: string[] = []
  for (let n = 1; n <= 10; n += 1) sks.push(await commentOn(source, long.pageId, `remark ${n}`))
  await setCommentStatus(source, long.pageId, sks.slice(0, 3), 'inactive')
  await createPage(source, 'Topic 1', 'a document some links point at')
  await createPage(source, 'An issue', 'linked as #1', 'issue')
  await describeWorkspaceRow(source, { label: 'mine', purpose: 'personal', projectScope: ['alayashiki'] })
  const exported = await exportToCompletion(source)
  archive = archiveOf(source, exported.exportId)

  const clean = await freshDestination('rclean')
  await importToCompletion(clean, ID)
  baseline = await snapshot(clean)
}, 600_000)

afterEach(() => {
  if (!available) return
  for (const d of opened) {
    d.fake.onRequest = undefined
    d.proxy.onRequest = undefined
  }
})

afterAll(async () => {
  if (!available) return
  for (const d of opened) await d.close()
  await source.close()
}, 120_000)

describe.skipIf(!available)('an import interrupted, and carried on', () => {
  /** Fails every write to one table after the first `after` of them, and says how many got through. */
  const dieAfter = (d: Deployment, model: string, after: number) => {
    let puts = 0
    d.proxy.onRequest = (event: DdbEvent) => {
      if (event.operation !== 'PutItem' || event.table !== d.table(model)) return
      puts += 1
      if (puts > after) died()
    }
  }

  const interrupted = async (name: string, model: string, after: number) => {
    const d = await freshDestination(name)
    dieAfter(d, model, after)
    expect(await failureOf(importToCompletion(d, ID))).toContain('the invocation died here')
    d.proxy.onRequest = undefined
    expect((await scanAll(d, model)).length).toBe(after)
    expect(await workspaceRow(d)).toMatchObject({ transferId: ID, transferPhase: 'importing' })
    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
    expect(await snapshot(d)).toEqual(baseline)
  }

  it('in the middle of a page’s revisions', () => interrupted('rrev', 'PageRevision', 9), 240_000)
  it('in the middle of a page’s comments', () => interrupted('rcom', 'Comment', 4), 240_000)
  it('in the middle of a page’s keyword rows', () => interrupted('rkw', 'PageKeyword', 7), 240_000)
  it('after a page’s rows and before the page itself', () => interrupted('rpage', 'Page', 0), 240_000)
  it('in the middle of the keyword tallies', () => interrupted('rstat', 'KeywordStat', 3), 240_000)
  it('in the middle of the names', () => interrupted('rname', 'PageName', 2), 240_000)

  it('advances on every invocation when there is no time at all, without writing a row twice', async () => {
    const d = await freshDestination('rnotime')
    // A row this import had already written would be refused by its condition
    // and read back to be recognised; a place carried on from properly never
    // asks for one.
    const recognised: string[] = []
    d.proxy.onRequest = (event: DdbEvent) => {
      if (event.operation === 'GetItem' && ['PageRevision', 'Comment', 'PageKeyword', 'Page'].some((model) => event.table === d.table(model))) {
        recognised.push(String(event.table))
      }
    }
    const { invocations } = await importToCompletion(d, ID, () => Date.now() - 1)
    const rows = (baseline.PageRevision as unknown[]).length + (baseline.Comment as unknown[]).length
    expect(invocations).toBeGreaterThan(rows)
    expect(recognised).toEqual([])
    expect(await snapshot(d)).toEqual(baseline)
  }, 600_000)

  it('rebuilds its place from the deployment when the place is lost', async () => {
    const d = await freshDestination('rlost')
    for (let round = 0; round < 40; round += 1) await d.runImport({ importId: ID }, Date.now() - 1)
    expect((await scanAll(d, 'PageRevision')).length).toBeGreaterThan(0)
    await d.bytes.send(new DeleteObjectCommand({ Bucket: d.bucket, Key: `imports/${ID}/import-progress.json` }))
    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
    expect(await snapshot(d)).toEqual(baseline)
  }, 240_000)

  it('stops on a row of the same key holding something else', async () => {
    const d = await freshDestination('rother')
    // Past the emptiness check, and with the page this row belongs to still to come.
    expect((await d.runImport({ importId: ID }, Date.now() - 1)).complete).toBe(false)
    const rows = (baseline.PageRevision as string[]).map((text) => JSON.parse(text) as Record<string, unknown>)
    const last = rows.reduce((at, row) => (String(row.pageId) > String(at.pageId) ? row : at))
    await d.db.send(new PutCommand({ TableName: d.table('PageRevision'), Item: { ...last, content: 'somebody else wrote this' } }))
    const said = await failureOf(importToCompletion(d, ID))
    expect(said).toMatch(/^import conflict: revision .* is already there and is not what this import would write: content: expected/)
    expect(await workspaceRow(d)).toMatchObject({ transferId: ID, transferPhase: 'importing' })
  }, 240_000)
})

describe.skipIf(!available)('the phases an import passes through', () => {
  /** `aws s3 rm --recursive`, as a person tidying up would: delete markers over the versions. */
  const removeArchive = async (d: Deployment) => {
    for (const key of d.fake.keys()) {
      if (!key.startsWith(`imports/${ID}/`)) continue
      await d.bytes.send(new DeleteObjectCommand({ Bucket: d.bucket, Key: key }))
    }
  }

  it('keeps the hold and writes nothing when the archive goes while importing', async () => {
    const d = await freshDestination('rp1')
    const first = await d.runImport({ importId: ID }, Date.now() - 1)
    expect(first.complete).toBe(false)
    await removeArchive(d)

    const before = await snapshot(d)
    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(said).toMatch(/^import conflict: import .* holds this workspace but there is no archive/)
    expect(await workspaceRow(d)).toMatchObject({ transferId: ID, transferPhase: 'importing' })
    expect(await snapshot(d)).toEqual(before)

    await placeArchive(archive, d, ID)
    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
    expect(await snapshot(d)).toEqual(baseline)
    expect(versionsUnder(d, `imports/${ID}/`)).toBe(0)
  }, 120_000)

  it('finishes a cleanup interrupted at each of its three points', async () => {
    const d = await freshDestination('rp2')

    d.fake.onRequest = (event: S3Event) => {
      if (event.operation === 'list') died()
    }
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).not.toBe('it succeeded')
    d.fake.onRequest = undefined
    expect(await workspaceRow(d)).toMatchObject({ transferId: ID, transferPhase: 'cleanup' })
    const whole = versionsUnder(d, `imports/${ID}/`)
    expect(whole).toBeGreaterThan(0)

    let deletes = 0
    d.fake.onRequest = (event: S3Event) => {
      if (event.operation !== 'delete') return
      deletes += 1
      if (deletes > 3) died()
    }
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).not.toBe('it succeeded')
    d.fake.onRequest = undefined
    const left = versionsUnder(d, `imports/${ID}/`)
    expect(left).toBeGreaterThan(0)
    expect(left).toBeLessThan(whole)

    let workspaceUpdates = 0
    d.proxy.onRequest = (event: DdbEvent) => {
      if (event.operation !== 'UpdateItem' || event.table !== d.table('Workspace')) return
      workspaceUpdates += 1
      if (workspaceUpdates > 1) died()
    }
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).not.toBe('it succeeded')
    d.proxy.onRequest = undefined
    expect(versionsUnder(d, `imports/${ID}/`)).toBe(0)
    expect(await workspaceRow(d)).toMatchObject({ transferId: ID, transferPhase: 'cleanup' })
    await expireLease(d)

    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true, versionsDeleted: 0 })
    expect(await workspaceRow(d)).not.toHaveProperty('transferId')
    expect(await snapshot(d)).toEqual(baseline)
  }, 120_000)

  it('refuses an id it would never have read an archive from', async () => {
    const d = await freshDestination('rp3')
    expect(await failureOf(d.runImport({ importId: '' }, Date.now()))).toMatch(/^import refused: importId must be/)
    expect(await failureOf(d.runImport({ importId: '../exports' }, Date.now()))).toMatch(/^import refused: importId must be/)
    expect(await failureOf(d.runImport({ mode: 'delete', importId: ID }, Date.now()))).toMatch(/^import refused: mode must be import/)
    expect(await workspaceRow(d)).not.toHaveProperty('transferId')
  })

  it('refuses to carry on an import the workspace is not holding for it', async () => {
    const d = await freshDestination('rp4')
    await d.runImport({ importId: ID }, Date.now() - 1)
    expect(await failureOf(d.runImport({ importId: 'another' }, Date.now() + 60_000))).toMatch(
      /^import refused: the workspace is held by import .* not by import another/,
    )
  })
})
