import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { SEED_PAGES } from '../../shared/seeds'
import { pageMarkdownPath, pagePath } from '../../shared/export-format'
import type { ArchiveName, ArchivePage, ArchiveSequence, Manifest } from '../../shared/export-format'
import type { DdbEvent } from '../../testing/ddb'
import { localAvailable } from '../../testing/local'
import type { S3Event } from '../../testing/s3'
import {
  OWNER,
  archiveOf,
  commentOn,
  createPage,
  deletePage,
  deleteToCompletion,
  editPage,
  expireLease,
  exportOnFrom,
  exportToCompletion,
  failureOf,
  json,
  leaveALeaseBehind,
  setCommentStatus,
  setStatus,
  startExportFixture,
  verifyFiles,
  versionsUnder,
  workspaceRow,
} from './fixture'
import type { Deployment, Written } from './fixture'

/**
 * An export, end to end, against the page fields that write what it reads.
 *
 * The workspace is built once, by the real writers, with the shapes an export
 * has to carry: a document edited twice and renamed, an issue closed, reopened
 * and closed again, comments of which one was taken in by an edit and one
 * hidden and shown again, a deleted document, and the seed pages. Every export
 * here is of that workspace, and each deletes its archive before the next
 * begins, because one hold is all a workspace has.
 */
const available = await localAvailable()
let fx: Deployment

const made: Record<string, Written> = {}
const sks: Record<string, string> = {}

/** The first complete archive, kept for the comparisons that need one. */
let reference: Map<string, Buffer>
let referenceId: string

beforeAll(async () => {
  if (!available) return
  fx = await startExportFixture('export')
  await fx.call('seedPages', {})

  made.design = await createPage(fx, 'Design', 'how it is put together')
  let home = await createPage(fx, 'Draft', 'see [[Design]]')
  home = await editPage(fx, home, { content: 'see [[Design]] and #1' })
  made.home = await editPage(fx, home, { title: 'Start' })

  let bug = await createPage(fx, 'Bug', 'it breaks', 'issue')
  sks.resolved = await commentOn(fx, bug.pageId, 'try turning it off and on')
  sks.restored = await commentOn(fx, bug.pageId, 'hidden by mistake')
  sks.open = await commentOn(fx, bug.pageId, 'still here')
  bug = await editPage(fx, bug, { content: 'it breaks; restart fixes it', resolvesComments: [sks.resolved] })
  await setCommentStatus(fx, bug.pageId, [sks.restored], 'inactive')
  await setCommentStatus(fx, bug.pageId, [sks.restored], 'active')
  await setStatus(fx, bug.pageId, 'inactive')
  await commentOn(fx, bug.pageId, 'came back', 'active')
  await setStatus(fx, bug.pageId, 'inactive')
  made.bug = bug

  const trash = await createPage(fx, 'Trash', 'about to go [[Design]]')
  await deletePage(fx, trash)
  made.trash = trash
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

const page = (files: Map<string, Buffer>, pageId: string) => json<ArchivePage>(files, pagePath(pageId))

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
      formatVersion: 3,
      exportId,
      source: { purpose: 'personal', label: 'mine', workspaceRef: `ref-${fx.suffix}` },
    })
    expect(manifest).not.toHaveProperty('backfillFlags')
    expect(manifest.counts).toEqual({
      pages: SEED_PAGES.length + 4,
      deletedPages: 1,
      revisions: SEED_PAGES.length + 1 + 3 + 2 + 2,
      comments: 4,
      hiddenComments: 1,
      events: 3,
      names: SEED_PAGES.length + 3,
      sequences: 2,
      auditEvents: 0,
      files: 0,
      filesNotCarried: 0,
      filesMissing: 0,
    })
    expect(manifest.actors).toEqual([
      { actorId: OWNER, member: true, role: 'admin', status: 'active', displayName: 'Owner of export', email: 'export@example.com' },
    ])
    // The place is beside the archive, never in it, and nothing of the old model is.
    expect(manifest.files.map((file) => file.path)).not.toContain('progress.json')
    expect(files.has('progress.json')).toBe(true)
    expect([...files.keys()].filter((path) => /^(objects|bytes|spool)\//.test(path))).toEqual([])

    expect(json(files, 'workspace.json')).toEqual({
      label: 'mine',
      purpose: 'personal',
      projectScope: ['alayashiki'],
      describedBy: OWNER,
      describedAt: expect.any(String),
      // Seeding finished here, so its language is nothing an import needs:
      // the archive stays version 3, readable where it was before (#174).
    })
    expect(json<unknown[]>(files, 'audit.json')).toEqual([])
  })

  it('carries each page as its chain of revisions, bodies and all, and nothing derived', () => {
    const home = page(reference, made.home!.pageId)
    expect(home).toMatchObject({ type: 'document', status: 'active', title: 'Start', currentRevisionId: made.home!.revisionId })
    expect(home.revisions.map((revision) => [revision.title, revision.content])).toEqual([
      ['Draft', 'see [[Design]]'],
      ['Draft', 'see [[Design]] and #1'],
      ['Start', 'see [[Design]] and #1'],
    ])
    expect(home.revisions[1]!.parentRevisionId).toBe(home.revisions[0]!.revisionId)
    expect(home.keywords).toEqual([
      { keyword: 'design', linkedAt: home.revisions[0]!.createdAt },
      { keyword: '#1', linkedAt: home.revisions[1]!.createdAt },
    ])
    // Logical, not rows: no index key and nothing derived, anywhere.
    expect(JSON.stringify(home)).not.toMatch(
      /actorPk|wsUpdatedPk|typeStatus|titlePk|sizeSk|normalizedTitle|snippet|contentBytes|indexedRevisionId|commentSk|writeCount/,
    )
  })

  it('carries the whole thread: hidden comments, the revision that took one in, and every event', () => {
    const bug = page(reference, made.bug!.pageId)
    expect(bug).toMatchObject({ type: 'issue', issueNumber: 1, status: 'inactive', commentCount: 4, activeCommentCount: 3 })
    const byId = new Map(bug.comments.map((comment) => [`${comment.createdAt}#${comment.commentId}`, comment]))
    expect(byId.get(sks.resolved!)).toMatchObject({
      status: 'inactive',
      resolvedRevisionId: made.bug!.revisionId,
      hiddenByActorId: OWNER,
    })
    expect(byId.get(sks.restored!)).toMatchObject({ status: 'active', restoredByActorId: OWNER, restoredAt: expect.any(String) })
    expect(byId.get(sks.restored!)).not.toHaveProperty('hiddenAt')
    expect(bug.comments.filter((comment) => comment.kind === 'event').map((event) => event.toStatus)).toEqual([
      'inactive',
      'active',
      'inactive',
    ])
  })

  it('carries a deleted page with its history, and the names and counters as they stand', () => {
    const trash = page(reference, made.trash!.pageId)
    expect(trash.deletedAt).toEqual(expect.any(String))
    expect(trash.revisions.map((revision) => revision.content)).toEqual(['about to go [[Design]]', ''])
    expect(trash.keywords).toEqual([])

    const names = json<ArchiveName[]>(reference, 'names.json').map((row) => row.name)
    expect(names).toContain('t:start')
    expect(names).toContain('n:1')
    expect(names).not.toContain('t:draft')
    expect(names).not.toContain('t:trash')
    const sequences = json<ArchiveSequence[]>(reference, 'sequence.json')
    expect(sequences).toEqual([{ name: 'issue', value: 1 }, { name: 'seeds', completedAt: expect.any(String) }])
  })

  it('writes Markdown for what is still there, and an index of it', () => {
    const text = reference.get(pageMarkdownPath(made.home!.pageId))!.toString('utf8')
    expect(text).toMatch(/^---\ntitle: "Start"\ntype: "document"\nstatus: "active"\n/)
    expect(text.endsWith('see [[Design]] and #1\n')).toBe(true)
    expect(reference.has(pageMarkdownPath(made.trash!.pageId))).toBe(false)
    const index = reference.get('markdown/index.md')!.toString('utf8')
    expect(index).toContain(`- [Start](pages/${made.home!.pageId}.md)`)
    expect(index).toContain(`- [#1 Bug](pages/${made.bug!.pageId}.md)`)
    expect(index).not.toContain('Trash')
  })

  it('does nothing when invoked again once exported', async () => {
    const before = fx.fake.events.length
    const again = await fx.runExport({ mode: 'export', exportId: referenceId }, Date.now() + 60_000)
    expect(again).toMatchObject({ complete: true, phase: 'exported' })
    // The same counts the finishing answer had, read back from the manifest,
    // so a retry after a lost answer still says what the archive holds.
    expect(again.counts).toEqual(
      (JSON.parse(archiveOf(fx, referenceId).get('manifest.json')!.toString('utf8')) as { counts: unknown }).counts,
    )
    expect(again.filesNotCarried).toBeUndefined()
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

      const target = pagePath(made.home!.pageId)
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

  it('deletes every version from exported, and lets the workspace go', async () => {
    expect(versionsUnder(fx, referenceId)).toBeGreaterThan(0)
    const { last } = await deleteToCompletion(fx, referenceId)
    expect(last).toMatchObject({ complete: true, released: true })
    expect(versionsUnder(fx, referenceId)).toBe(0)
    expect((await workspaceRow(fx))?.transferId).toBeUndefined()
  })
})

/** The archive without what differs between two exports of one workspace: the place, and the manifest's own ids and times. */
const sameArchive = (files: Map<string, Buffer>, other: Map<string, Buffer>) => {
  const content = (archive: Map<string, Buffer>) =>
    new Map([...archive].filter(([path]) => path !== 'manifest.json' && path !== 'progress.json'))
  expect([...content(files).keys()].sort()).toEqual([...content(other).keys()].sort())
  for (const [path, data] of content(other)) expect(files.get(path)!.equals(data), path).toBe(true)
  const strip = (manifest: Manifest) => ({ ...manifest, exportId: '', exportedAt: '', completedAt: '' })
  expect(strip(json<Manifest>(files, 'manifest.json'))).toEqual(strip(json<Manifest>(other, 'manifest.json')))
}

describe.skipIf(!available)('an export that runs out of time', () => {
  it('advances on every invocation and ends with the same archive', async () => {
    // A deadline already past: each invocation does one unit and stops.
    const { exportId, invocations } = await exportToCompletion(fx, () => Date.now() - 1)
    expect(invocations).toBeGreaterThan(json<Manifest>(reference, 'manifest.json').counts.pages)
    const files = archiveOf(fx, exportId)
    expect((await verifyFiles(files)).ok).toBe(true)
    sameArchive(files, reference)

    const { invocations: deletes } = await deleteToCompletion(fx, exportId, () => Date.now() - 1)
    expect(deletes).toBeGreaterThan(1)
    expect(versionsUnder(fx, exportId)).toBe(0)
    expect((await workspaceRow(fx))?.transferId).toBeUndefined()
  }, 240_000)
})

/** The place an export has saved, as the next invocation will read it. */
const placeOf = (exportId: string) =>
  JSON.parse(fx.fake.versions(`exports/${exportId}/progress.json`).at(-1)!.body.toString('utf8')) as {
    step: string
    within?: { pageId: string; attempt: number; stage: string; parts: number }
  }

describe.skipIf(!available)('a page longer than one invocation', () => {
  let long: Written
  let straight: Map<string, Buffer>

  beforeAll(async () => {
    if (!available) return
    // More of each kind of row than one read returns, so that reading the page
    // takes several reads and a starved invocation stops between them.
    long = await createPage(fx, 'Long history', 'version 0')
    for (let n = 1; n <= 120; n += 1) long = await editPage(fx, long, { content: `version ${n} of [[Design]]` })
    for (let n = 1; n <= 110; n += 1) await commentOn(fx, long.pageId, `remark ${n}`)
    const { exportId } = await exportToCompletion(fx)
    straight = archiveOf(fx, exportId)
    await deleteToCompletion(fx, exportId)
  }, 600_000)

  it('carries on inside the page from where it stopped, and ends with the same archive', async () => {
    const stops: string[] = []
    let last = await fx.runExport({ mode: 'export' }, Date.now() - 1)
    const exportId = last.exportId
    while (!last.complete) {
      const within = placeOf(exportId).within
      if (within?.pageId === long.pageId) stops.push(`${within.stage}:${within.parts}`)
      last = await fx.runExport({ mode: 'export', exportId }, Date.now() - 1)
    }
    // It stopped inside the long page, in more than one of its kinds of row.
    expect(new Set(stops.map((stop) => stop.split(':')[0])).size).toBeGreaterThan(1)

    const files = archiveOf(fx, exportId)
    expect((await verifyFiles(files)).ok).toBe(true)
    sameArchive(files, straight)
    // The spool is not in the archive a sync brings home.
    expect([...files.keys()].filter((path) => path.startsWith('spool/'))).toEqual([])
    expect(page(files, long.pageId).revisions).toHaveLength(121)
    expect(page(files, long.pageId).comments).toHaveLength(110)
    await deleteToCompletion(fx, exportId)
  }, 600_000)

  it('reads the page again from the start when it was written to between two invocations', async () => {
    let last = await fx.runExport({ mode: 'export' }, Date.now() - 1)
    const exportId = last.exportId
    while (placeOf(exportId).within?.pageId !== long.pageId || placeOf(exportId).within!.parts < 1) {
      expect(last.complete).toBe(false)
      last = await fx.runExport({ mode: 'export', exportId }, Date.now() - 1)
    }
    // Part-way through the page, with rows already spooled: a new revision lands.
    long = await editPage(fx, long, { content: 'written while the export was part-way through' })

    last = await fx.runExport({ mode: 'export', exportId }, Date.now() - 1)
    // The rows spooled under the old count are dropped, and the reading begun again.
    expect(placeOf(exportId).within).toMatchObject({ pageId: long.pageId, attempt: 2 })
    await exportOnFrom(fx, exportId)

    const files = archiveOf(fx, exportId)
    expect((await verifyFiles(files)).ok).toBe(true)
    const archived = page(files, long.pageId)
    expect(archived.currentRevisionId).toBe(long.revisionId)
    expect(archived.revisions).toHaveLength(122)
    expect(archived.revisions.at(-1)!.content).toBe('written while the export was part-way through')
    await deleteToCompletion(fx, exportId)
  }, 600_000)

  /** Invocations with no time left, until the export has spooled rows of the long page and saved that place. */
  const spooledInside = async (): Promise<string> => {
    let last = await fx.runExport({ mode: 'export' }, Date.now() - 1)
    const exportId = last.exportId
    while (placeOf(exportId).within?.pageId !== long.pageId || placeOf(exportId).within!.parts < 1) {
      expect(last.complete).toBe(false)
      last = await fx.runExport({ mode: 'export', exportId }, Date.now() - 1)
    }
    return exportId
  }

  const spoolKeys = (exportId: string) =>
    fx.fake.keys().filter((key) => key.startsWith(`exports/${exportId}/spool/${long.pageId}/`))

  /** Every version and delete marker left under an export's spool. */
  const spoolVersions = (exportId: string) =>
    fx.fake
      .keys()
      .filter((key) => key.startsWith(`exports/${exportId}/spool/`))
      .reduce((n, key) => n + fx.fake.versions(key).length, 0)

  /** The structured lines the handler logged with `console.error`, while `run` ran. */
  const errorsDuring = async (run: () => Promise<unknown>) => {
    const spy = vi.spyOn(console, 'error')
    try {
      await run()
      return spy.mock.calls.flatMap(([line]) => {
        try {
          return [JSON.parse(String(line)) as Record<string, unknown>]
        } catch {
          return []
        }
      })
    } finally {
      spy.mockRestore()
    }
  }

  /** The long page as it stands, exported in one go, for the others to be compared with. */
  const uninterrupted = async () => {
    const { exportId } = await exportToCompletion(fx)
    const files = archiveOf(fx, exportId)
    await deleteToCompletion(fx, exportId)
    return files
  }

  it('keeps a finished page’s spool until the place past it is saved, so a lost save is carried on from', async () => {
    const whole = await uninterrupted()

    // 1. Out of time inside the long page, with its rows spooled.
    const exportId = await spooledInside()
    const named = placeOf(exportId).within!
    expect(spoolKeys(exportId).length).toBeGreaterThanOrEqual(named.parts)

    // 2. The next invocation finishes the page and writes its file, and the
    //    save of the place past it never lands.
    const progressKey = `exports/${exportId}/progress.json`
    fx.fake.onRequest = (event: S3Event) => {
      if (event.operation === 'put' && event.key === progressKey) throw new Error('the save timed out')
    }
    const said = await failureOf(fx.runExport({ mode: 'export', exportId }, Date.now() + 60_000))
    fx.fake.onRequest = undefined
    expect(said).not.toBe('it succeeded')
    expect(fx.fake.keys()).toContain(`exports/${exportId}/pages/${long.pageId}.json`)
    // The place still names the spool, and the spool is still there to read.
    expect(placeOf(exportId).within).toEqual(named)
    for (let part = 0; part < named.parts; part += 1) {
      const key = `exports/${exportId}/spool/${long.pageId}/${part}.json`
      expect(fx.fake.versions(key).at(-1)?.deleteMarker, key).toBe(false)
    }

    // 3. Carried on from the spool, not begun again, and finished.
    const logged = await errorsDuring(() => exportOnFrom(fx, exportId))
    expect(logged.filter((line) => line.event === 'export.spool_missing')).toEqual([])

    const files = archiveOf(fx, exportId)
    expect((await verifyFiles(files)).problems).toEqual([])
    sameArchive(files, whole)
    expect(spoolVersions(exportId)).toBe(0)
    await deleteToCompletion(fx, exportId)
  }, 600_000)

  it('reads the page again from its first row when a part of its spool is gone, without counting it as an attempt', async () => {
    const whole = await uninterrupted()
    const exportId = await spooledInside()
    const named = placeOf(exportId).within!
    // `aws s3 rm` on a spool part, as somebody tidying the bucket would.
    await fx.bytes.send(
      new DeleteObjectCommand({ Bucket: fx.bucket, Key: `exports/${exportId}/spool/${long.pageId}/0.json` }),
    )

    const logged = await errorsDuring(async () => {
      // One stretch of the page, read again from its first row: the same
      // attempt, and only what this invocation read in the spool.
      await fx.runExport({ mode: 'export', exportId }, Date.now() - 1)
      expect(placeOf(exportId).within).toMatchObject({ pageId: long.pageId, attempt: named.attempt, stage: 'revisions', parts: 1 })
      await exportOnFrom(fx, exportId)
    })
    expect(logged.filter((line) => line.event === 'export.spool_missing')).toEqual([
      expect.objectContaining({ exportId, pageId: long.pageId, part: 0, parts: named.parts, attempt: named.attempt }),
    ])
    expect(logged.filter((line) => line.event === 'export.failed' || line.event === 'export.conflict')).toEqual([])

    const files = archiveOf(fx, exportId)
    expect((await verifyFiles(files)).problems).toEqual([])
    sameArchive(files, whole)
    expect(spoolVersions(exportId)).toBe(0)
    await deleteToCompletion(fx, exportId)
  }, 600_000)

  it('sweeps a spool whose drop failed after the place moved past it, before writing the manifest', async () => {
    const exportId = await spooledInside()
    // Every plain drop of the long page's spool fails; the sweep's own deletes do not.
    let swept = false
    let refused = 0
    fx.fake.onRequest = (event: S3Event) => {
      if (event.operation === 'list' && event.prefix === `exports/${exportId}/spool/`) swept = true
      if (!swept && event.operation === 'delete' && event.key.includes(`/spool/${long.pageId}/`)) {
        refused += 1
        throw new Error('the drop failed')
      }
    }
    const logged = await errorsDuring(() => exportOnFrom(fx, exportId))
    fx.fake.onRequest = undefined
    expect(refused).toBeGreaterThan(0)
    expect(swept).toBe(true)
    expect(logged).toContainEqual(expect.objectContaining({ event: 'export.spool_drop_failed', exportId, pageId: long.pageId }))

    const files = archiveOf(fx, exportId)
    expect((await verifyFiles(files)).problems).toEqual([])
    expect([...files.keys()].filter((path) => path.startsWith('spool/'))).toEqual([])
    expect(spoolVersions(exportId)).toBe(0)
    await deleteToCompletion(fx, exportId)
  }, 600_000)
})

/**
 * Writes that land while one page is being read (#124 §7-6).
 *
 * Each is put in at a precise moment through the proxy in front of DynamoDB:
 * after the export has read the page row and before it has read some of the
 * page's children, which is the window a page read across. Without
 * `writeCount`, each of these produces a page whose parts come from different
 * moments; with it, the page is read again and the archive holds together.
 */
describe.skipIf(!available)('writes landing while a page is being read', () => {
  /** A hook on the export's own reads of one page's rows in one table, which acts once. */
  const once = (model: string, pageId: string, act: () => Promise<unknown>) => {
    let fired = false
    let error: string | undefined
    const hook = async (event: DdbEvent) => {
      if (fired || event.operation !== 'Query' || event.table !== fx.table(model)) return
      if (!JSON.stringify(event.body ?? {}).includes(pageId)) return
      fired = true
      try {
        await act()
      } catch (caught) {
        error = String(caught)
      }
    }
    return { hook, fired: () => fired, error: () => error }
  }

  const finished = async () => {
    const { exportId } = await exportToCompletion(fx)
    const files = archiveOf(fx, exportId)
    const verified = await verifyFiles(files)
    expect(verified.problems).toEqual([])
    await deleteToCompletion(fx, exportId)
    return files
  }

  it('reads again when an edit takes a comment in between the revisions and the comments', async () => {
    let target = await createPage(fx, 'Seam edit', 'R0')
    const sk = await commentOn(fx, target.pageId, 'fold this in')
    const seam = once('Comment', target.pageId, async () => {
      target = await editPage(fx, target, { content: 'R1', resolvesComments: [sk] })
    })
    fx.proxy.onRequest = seam.hook

    const files = await finished()
    expect(seam.fired()).toBe(true)
    expect(seam.error()).toBeUndefined()
    const archived = page(files, target.pageId)
    expect(archived.currentRevisionId).toBe(target.revisionId)
    expect(archived.comments[0]).toMatchObject({ status: 'inactive', resolvedRevisionId: target.revisionId })
    expect(archived.revisions.map((revision) => revision.revisionId)).toContain(target.revisionId)
  }, 120_000)

  it('reads again when a comment is hidden and shown again, which leaves the page row looking the same', async () => {
    const target = await createPage(fx, 'Seam hide', 'body')
    const sk = await commentOn(fx, target.pageId, 'hide me for a moment')
    const hide = once('Comment', target.pageId, () => setCommentStatus(fx, target.pageId, [sk], 'inactive'))
    const restore = once('PageKeyword', target.pageId, () => setCommentStatus(fx, target.pageId, [sk], 'active'))
    fx.proxy.onRequest = async (event) => {
      await hide.hook(event)
      if (hide.fired()) await restore.hook(event)
    }

    const files = await finished()
    expect(hide.fired() && restore.fired()).toBe(true)
    expect(hide.error() ?? restore.error()).toBeUndefined()
    const archived = page(files, target.pageId)
    expect(archived).toMatchObject({ commentCount: 1, activeCommentCount: 1 })
    expect(archived.comments[0]).toMatchObject({ status: 'active', restoredAt: expect.any(String) })
  }, 120_000)

  it('reads again when the status changes after the thread was read', async () => {
    const target = await createPage(fx, 'Seam status', 'body', 'issue')
    const seam = once('PageKeyword', target.pageId, () => setStatus(fx, target.pageId, 'inactive'))
    fx.proxy.onRequest = seam.hook

    const files = await finished()
    expect(seam.fired()).toBe(true)
    const archived = page(files, target.pageId)
    expect(archived.status).toBe('inactive')
    expect(archived.comments.filter((comment) => comment.kind === 'event').map((event) => event.toStatus)).toEqual(['inactive'])
  }, 120_000)

  it('fails rather than finishing an archive when writes keep landing on a page', async () => {
    const target = await createPage(fx, 'Seam busy', 'body')
    let landed = 0
    let busy = false
    fx.proxy.onRequest = async (event) => {
      if (busy || event.operation !== 'Query' || event.table !== fx.table('Comment')) return
      if (!JSON.stringify(event.body ?? {}).includes(target.pageId)) return
      busy = true
      try {
        await commentOn(fx, target.pageId, `another ${landed}`)
        landed += 1
      } finally {
        busy = false
      }
    }

    const said = await failureOf(exportToCompletion(fx))
    fx.proxy.onRequest = undefined
    const exportId = String((await workspaceRow(fx))?.transferId)
    expect(said).toMatch(new RegExp(`^export failed: page ${target.pageId} was written to during each of 5 readings in a row`))
    expect(said).toContain('writes keep landing on it. Run export again')
    expect(landed).toBe(5)
    // Stopped before the manifest, and still holding, as every failure does.
    expect(fx.fake.keys()).not.toContain(`exports/${exportId}/manifest.json`)
    expect((await workspaceRow(fx))?.transferPhase).toBe('exporting')
    await deleteToCompletion(fx, exportId)

    // Quiet again, it exports.
    await finished()
  }, 240_000)

  it('fails rather than finishing an archive whose names were changed after their page was read', async () => {
    const target = await createPage(fx, 'Seam rename', 'body')
    // Renamed once its page is in the archive and before the names are read.
    let done = false
    fx.fake.onRequest = async (event: S3Event) => {
      if (done || event.operation !== 'put' || !event.key.endsWith(`/pages/${target.pageId}.json`)) return
      done = true
      await editPage(fx, target, { title: 'Seam renamed' })
    }
    const said = await failureOf(exportToCompletion(fx))
    fx.fake.onRequest = undefined
    const exportId = String((await workspaceRow(fx))?.transferId)
    expect(said).toMatch(/^export failed: the names in this archive do not agree with its pages: t:seam rename/)
    expect(said).toContain(`{ mode: "delete", exportId: "${exportId}" }`)
    await deleteToCompletion(fx, exportId)
    await finished()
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
    // Another invocation saves the place while this one is writing a page.
    fx.fake.onRequest = async (event: S3Event) => {
      if (event.operation !== 'put' || !event.key.includes('/pages/')) return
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

describe.skipIf(!available)('two invocations of one export, and a delete beside one', () => {
  /** A page file's write held open, so that a second caller really arrives mid-write. */
  const heldWrite = () => {
    let release!: () => void
    let arrived!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const reached = new Promise<void>((resolve) => {
      arrived = resolve
    })
    fx.fake.onRequest = async (event: S3Event) => {
      if (event.operation !== 'put' || !event.key.includes('/pages/')) return
      fx.fake.onRequest = undefined
      arrived()
      await released
    }
    return { release, reached }
  }

  it('refuses the second while the first is inside a write, and writes nothing from it', async () => {
    const started = await fx.runExport({ mode: 'export' }, Date.now() - 1)
    expect(started.complete).toBe(false)
    const write = heldWrite()
    const first = fx.runExport({ mode: 'export', exportId: started.exportId }, Date.now() + 60_000)
    await write.reached

    const before = versionsUnder(fx, started.exportId)
    const said = await failureOf(fx.runExport({ mode: 'export', exportId: started.exportId }, Date.now() + 60_000))
    expect(said).toMatch(/^export refused: another invocation of export .* may still be writing its archive/)
    expect(versionsUnder(fx, started.exportId)).toBe(before)

    write.release()
    expect((await first).complete).toBe(true)
    expect((await verifyFiles(archiveOf(fx, started.exportId))).ok).toBe(true)
    await deleteToCompletion(fx, started.exportId)
  }, 120_000)

  it('refuses a delete while the lease runs, and deletes the moment it is handed back', async () => {
    const write = heldWrite()
    const running = exportToCompletion(fx)
    await write.reached

    const exportId = String((await workspaceRow(fx))?.transferId)
    const said = await failureOf(fx.runExport({ mode: 'delete', exportId }, Date.now() + 60_000))
    expect(said).toMatch(/^export refused: an invocation of export .* may still be writing its archive/)
    expect((await workspaceRow(fx))?.transferPhase).toBe('exporting')

    write.release()
    expect((await running).exportId).toBe(exportId)
    expect((await verifyFiles(archiveOf(fx, exportId))).ok).toBe(true)
    const afterwards = await workspaceRow(fx)
    expect(afterwards?.transferLeaseUntil).toBeUndefined()

    const { last } = await deleteToCompletion(fx, exportId)
    expect(last).toMatchObject({ complete: true, released: true })
    expect((await workspaceRow(fx))?.transferId).toBeUndefined()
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
    await expireLease(fx)
    const { last } = await exportOnFrom(fx, started.exportId)
    expect(last.complete).toBe(true)
    expect((await verifyFiles(archiveOf(fx, started.exportId))).ok).toBe(true)
    await deleteToCompletion(fx, started.exportId)
  }, 120_000)
})
