import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { FILES_PATH, pageMarkdownPath, pagePath } from '../../shared/export-format'
import type { ArchivePage, ArchivePageFile, Manifest } from '../../shared/export-format'
import { localAvailable } from '../../testing/local'
import {
  archiveOf,
  commentOn,
  comparable,
  createPage,
  deletePage,
  deleteToCompletion,
  describeWorkspaceRow,
  editPage,
  exportToCompletion,
  failureOf,
  importToCompletion,
  json,
  placeArchive,
  scanAll,
  startDeployment,
  uploadFile,
  verifyFiles,
} from '../import/fixture'
import type { Deployment, Written } from '../import/fixture'

/**
 * A purged page and an export (#231), and the archive carried to an empty
 * deployment and back.
 *
 * Marked first: an export begun afterwards writes the page emptied — no
 * title, every revision and comment redacted, no keyword, no file — and the
 * archive verifies. Nothing of what the page said is anywhere in the archive's
 * bytes; the link it shared with another page is only in that page's files.
 * Held first: the mark is refused for as long as the export holds the
 * workspace. Imported into an empty deployment, the page is purged there too:
 * unreadable, contributing no keyword tally, and exported again the same.
 */
const available = await localAvailable()

let source: Deployment
let destination: Deployment
const tag = Math.random().toString(36).slice(2, 8)
const marker = `zqxmark${tag}`
const shared = `shared-x-${tag}`
const unique = `${marker}-unique`
let other: Written
let purged: Written
let kept: Written
let exportId: string
let first: Map<string, Buffer>

const everything = (files: ReadonlyMap<string, Buffer>, except: (path: string) => boolean = () => false) =>
  [...files.entries()]
    .filter(([path]) => !except(path))
    .map(([, data]) => data.toString('latin1'))
    .join('\n')
    .toLowerCase()

beforeAll(async () => {
  if (!available) return
  source = await startDeployment('xppurge', 'member-source')
  destination = await startDeployment('xppurgedst', 'member-destination')
  await describeWorkspaceRow(source, { label: 'mine', purpose: 'personal', projectScope: ['alayashiki'] })

  other = await createPage(source, `Other ${tag}`, `links [[${shared}]]`)
  const page = await createPage(source, `${marker} Title`, `${marker} first [[${unique}]] [[${shared}]]`)
  const edited = await editPage(source, page, { content: `${marker} second [[${shared}]]` })
  await commentOn(source, page.pageId, `${marker} comment`)
  await uploadFile(source, page.pageId, `${marker}.txt`, Buffer.from(`${marker} bytes`))
  await deletePage(source, edited)
  await source.call('purgePage', { pageId: page.pageId })
  purged = page

  // One deleted page left unpurged, to be refused its purge while the export holds the workspace.
  kept = await createPage(source, `Kept ${tag}`, 'deleted, not purged')
  await deletePage(source, kept)

  const done = await exportToCompletion(source)
  exportId = done.exportId
  first = archiveOf(source, exportId)
}, 300_000)

afterAll(async () => {
  if (!available) return
  await source.close()
  await destination.close()
}, 120_000)

describe.skipIf(!available)('a purged page and an export', () => {
  it('writes the page emptied, carries none of its files, and verifies', async () => {
    const page = json<ArchivePage>(first, pagePath(purged.pageId))
    expect(page).toMatchObject({ title: '', keywords: [], activeCommentCount: 0 })
    expect(page.purgedAt).toEqual(expect.any(String))
    expect(page.deletedAt).toEqual(expect.any(String))
    for (const revision of page.revisions) {
      expect(revision).toMatchObject({ title: '', content: '', redactedAt: expect.any(String) })
    }
    for (const comment of page.comments.filter((entry) => entry.kind === 'comment')) {
      expect(comment).toMatchObject({ body: '', status: 'inactive', redactedAt: expect.any(String) })
    }
    expect(json<ArchivePageFile[]>(first, FILES_PATH).filter((row) => row.pageId === purged.pageId)).toEqual([])
    expect(json<Manifest>(first, 'manifest.json').formatVersion).toBe(5)
    expect((await verifyFiles(first)).problems).toEqual([])
  })

  it('holds nothing the page said, and the shared link only in the page that still has it', () => {
    expect(everything(first)).not.toContain(marker)
    const theirs = (path: string) => path === pagePath(other.pageId) || path === pageMarkdownPath(other.pageId)
    expect(everything(first, theirs)).not.toContain(shared)
    expect(everything(first)).toContain(shared)
  })

  it("refuses another page's purge while the export holds the workspace", async () => {
    expect(await failureOf(source.call('purgePage', { pageId: kept.pageId }))).toMatch(
      new RegExp(`^conflict: export ${exportId} holds this workspace`),
    )
    await deleteToCompletion(source, exportId)
    expect(((await source.call('purgePage', { pageId: kept.pageId })) as { revisionsPurged: number }).revisionsPurged).toBe(2)
  }, 240_000)
})

describe.skipIf(!available)('a purged page carried to an empty deployment', () => {
  let second: Map<string, Buffer>

  beforeAll(async () => {
    if (!available) return
    await placeArchive(first, destination, 'xppurge')
    await importToCompletion(destination, 'xppurge')
    const again = await exportToCompletion(destination)
    second = archiveOf(destination, again.exportId)
    await deleteToCompletion(destination, again.exportId)
  }, 300_000)

  it('is purged there: unreadable, and with no tally of its own words', async () => {
    destination.use()
    const row = (await scanAll(destination, 'Page')).find((item) => item.pageId === purged.pageId)!
    expect(row).toMatchObject({ purgeState: 'purged', title: '' })
    expect(row.purgedAt).toEqual(expect.any(String))
    expect(row.normalizedTitle).toBeUndefined()
    expect(await failureOf(destination.query('readPage', { pageId: purged.pageId }))).toMatch(/^gone: this page was purged/)
    expect(await failureOf(destination.query('pageHistory', { pageId: purged.pageId }))).toMatch(/^gone: this page was purged/)

    const stats = await scanAll(destination, 'KeywordStat')
    expect(stats.find((stat) => stat.workspaceId === WORKSPACE_ID && stat.keyword === unique)).toBeUndefined()
    expect(stats.find((stat) => stat.keyword === `${marker} title`)).toBeUndefined()
    expect(stats.find((stat) => stat.keyword === shared)).toMatchObject({ count: 1 })
    for (const model of ['Page', 'PageName', 'PageRevision', 'PageKeyword', 'Comment', 'KeywordStat', 'PageFile']) {
      expect(JSON.stringify(await scanAll(destination, model)).toLowerCase(), model).not.toContain(marker)
    }
  })

  it('exports again to the same page record', () => {
    expect(comparable(second, pagePath(purged.pageId), destination.owner)).toEqual(
      comparable(first, pagePath(purged.pageId), source.owner),
    )
    expect(everything(second)).not.toContain(marker)
  })
})
