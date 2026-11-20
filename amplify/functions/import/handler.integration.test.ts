import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { UpdateCommand } from '@aws-sdk/lib-dynamodb'

import { MAX_PAGE_CONTENT_BYTES, WORKSPACE_ID } from '../../shared/constants'
import { MANIFEST_PATH, WORKSPACE_PATH, pagePath, serialise, sha256Hex } from '../../shared/export-format'
import type { ArchivePage, ArchiveSequence, ArchiveWorkspace, Manifest } from '../../shared/export-format'
import { workspacePageId } from '../../shared/keys'
import { SEED_PAGES, SEED_SETS } from '../../shared/seeds'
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
  filesUnder,
  importToCompletion,
  json,
  normalise,
  placeArchive,
  scanAll,
  setCommentStatus,
  setStatus,
  startDeployment,
  verifyFiles,
  versionsUnder,
  workspaceRow,
} from './fixture'
import type { Deployment, Written } from './fixture'

/**
 * A workspace of pages carried from one deployment to another, and back out
 * again (#124 §7-2).
 *
 * The source is written by the real page fields with every shape #124 names: a
 * rename, a type change each way, status changes, comments taken in by an edit
 * and hidden and shown again, a deleted document and a deleted issue, a page
 * declaring the hundred keywords a page may, a body of the full 384 KiB, a page
 * whose keyword rows were left behind, and an issue number drawn for a page
 * that was never written. It is exported, imported into an empty deployment
 * with a different owner, and exported again; the two archives have to be the
 * same file for file, and the reads the same answer for answer.
 */
const available = await localAvailable()
const ID = 'roundtrip'

let source: Deployment
let destination: Deployment
let first: Map<string, Buffer>
let second: Map<string, Buffer>
const made: Record<string, Written> = {}

beforeAll(async () => {
  if (!available) return
  source = await startDeployment('rtsrc', 'member-source')
  destination = await startDeployment('rtdst', 'member-destination')

  await source.call('seedPages', {})
  made.design = await createPage(source, 'Design', 'how [[Home]] fits together')
  const draft = await createPage(source, 'Draft', 'see [[Design]] and [[Nowhere]]')
  made.start = await editPage(source, draft, { title: 'Start' })

  let bug = await createPage(source, 'Bug', 'it breaks, see [[Design]]', 'issue')
  const resolved = await commentOn(source, bug.pageId, 'try turning it off and on')
  const restored = await commentOn(source, bug.pageId, 'hidden by mistake')
  await commentOn(source, bug.pageId, 'still open')
  bug = await editPage(source, bug, {
    content: 'it breaks; restart fixes it',
    resolvesComments: [resolved],
    comment: 'restart fixes it, so the body says so',
  })
  await setCommentStatus(source, bug.pageId, [restored], 'inactive')
  await setCommentStatus(source, bug.pageId, [restored], 'active')
  await setStatus(source, bug.pageId, 'inactive')
  await commentOn(source, bug.pageId, 'it came back', 'active')
  made.bug = bug

  made.converted = await editPage(source, await createPage(source, 'Becomes an issue', 'a plan #1'), { type: 'issue' })
  made.reverted = await editPage(source, await createPage(source, 'Was an issue', 'a task', 'issue'), {
    type: 'document',
  })

  // A number drawn for a page whose transaction never landed: a gap.
  source.proxy.onRequest = (event) => {
    if (event.operation !== 'TransactWriteItems' || !event.transactTables?.includes(source.table('Page'))) return
    source.proxy.onRequest = undefined
    return { status: 400, type: 'com.amazonaws.dynamodb.v20120810#ValidationException', message: 'injected' }
  }
  expect(await failureOf(createPage(source, 'Never written', 'lost', 'issue'))).not.toBe('it succeeded')
  made.afterGap = await createPage(source, 'After the gap', 'next', 'issue')

  made.trash = await createPage(source, 'Trash', 'about to go [[Design]]')
  await deletePage(source, made.trash)
  made.goneIssue = await createPage(source, 'Gone issue', 'also going', 'issue')
  await deletePage(source, made.goneIssue)

  const links = [...Array.from({ length: 98 }, (_, i) => `[[k${i}]]`), '[[Design]]', '#1'].join(' ')
  made.many = await createPage(source, 'Many links', links)
  const big = 'x'.repeat(MAX_PAGE_CONTENT_BYTES - 'big [[Design]] '.length)
  made.big = await createPage(source, 'Big', `big [[Design]] ${big}`)

  // Its keyword rows left at the first revision: the catch-up after the edit
  // is refused at the wire, and nothing has run the sweep since.
  const lagged = await createPage(source, 'Lagged', 'first [[Alpha]]')
  source.proxy.onRequest = (event) => {
    if (event.operation !== 'TransactWriteItems' || !event.transactTables?.includes(source.table('PageKeyword'))) return
    return { status: 400, type: 'com.amazonaws.dynamodb.v20120810#ValidationException', message: 'injected' }
  }
  made.lagged = await editPage(source, lagged, { content: 'then [[Beta]] and [[Design]]' })
  source.proxy.onRequest = undefined

  await describeWorkspaceRow(source, { label: 'mine', purpose: 'personal', projectScope: ['alayashiki'] })
  const exported = await exportToCompletion(source)
  first = archiveOf(source, exported.exportId)

  await placeArchive(first, destination, ID)
  await importToCompletion(destination, ID)

  // No describing here: the purpose that lets this export run is the one the
  // import restored.
  const again = await exportToCompletion(destination)
  second = archiveOf(destination, again.exportId)
  await deleteToCompletion(destination, again.exportId)
}, 600_000)

afterAll(async () => {
  if (!available) return
  await source.close()
  await destination.close()
}, 120_000)

const pageOf = (files: Map<string, Buffer>, pageId: string) => json<ArchivePage>(files, pagePath(pageId))

describe.skipIf(!available)('a workspace carried from one deployment to another', () => {
  it('carries what #124 names, as the source had it', async () => {
    expect((await verifyFiles(first)).problems).toEqual([])
    expect(pageOf(first, made.many!.pageId).keywords).toHaveLength(100)
    expect(Buffer.byteLength(pageOf(first, made.big!.pageId).revisions[0]!.content)).toBe(MAX_PAGE_CONTENT_BYTES)
    expect(pageOf(first, made.converted!.pageId)).toMatchObject({ type: 'issue', issueNumber: 2 })
    expect(pageOf(first, made.reverted!.pageId)).toMatchObject({ type: 'document', issueNumber: 3 })
    expect(pageOf(first, made.afterGap!.pageId).issueNumber).toBe(5)
    expect(json<ArchiveSequence[]>(first, 'sequence.json')).toEqual([
      { name: 'issue', value: 6 },
      { name: 'seeds', completedAt: expect.any(String) },
    ])
    // The comment posted with an edit names that edit's revision (#131), and
    // the second archive is held to the same by the comparison file for file.
    expect(pageOf(first, made.bug!.pageId).comments).toContainEqual(
      expect.objectContaining({
        body: 'restart fixes it, so the body says so',
        postedWithRevisionId: made.bug!.revisionId,
        status: 'active',
      }),
    )
    // The page whose rows were behind: the keyword the catch-up never reached
    // is carried without a time.
    expect(pageOf(first, made.lagged!.pageId).keywords).toEqual([
      { keyword: 'beta' },
      { keyword: 'design' },
    ])
  })

  it('lets the workspace go, and leaves nothing of the archive in the bucket', async () => {
    expect(await workspaceRow(destination)).not.toHaveProperty('transferId')
    expect(versionsUnder(destination, `imports/${ID}/`)).toBe(0)
    expect(filesUnder(destination, `imports/${ID}/`).size).toBe(0)
  })

  it('exports back to the same pages, file for file, with every actor the destination’s owner', () => {
    const paths = (files: Map<string, Buffer>) =>
      [...files.keys()].filter((path) => path !== 'progress.json' && path !== 'manifest.json').sort()
    expect(paths(second)).toEqual(paths(first))

    const lagged = pagePath(made.lagged!.pageId)
    for (const path of paths(first)) {
      if (path.endsWith('.md')) {
        expect(second.get(path)!.equals(first.get(path)!), path).toBe(true)
        continue
      }
      const was = comparable(first, path, source.owner) as Record<string, unknown>
      const now = comparable(second, path, destination.owner)
      if (path === lagged) {
        // The one difference, and it is the point (#124 §6-2): the import
        // caught the page up, giving the keyword the time the catch-up itself
        // would have — the current revision's.
        const page = was as unknown as ArchivePage
        const current = page.revisions.find((revision) => revision.revisionId === page.currentRevisionId)!
        page.keywords = page.keywords.map((entry) => ({ ...entry, linkedAt: entry.linkedAt ?? current.createdAt }))
      }
      expect(now, path).toEqual(was)
    }

    const manifest = (files: Map<string, Buffer>, owner: string) => {
      const value = normalise(json<Manifest>(files, 'manifest.json'), owner) as Manifest
      return { counts: value.counts, actors: value.actors.map((actor) => actor.actorId), formatVersion: value.formatVersion }
    }
    expect(manifest(second, destination.owner)).toEqual(manifest(first, source.owner))
  })

  it('rebuilt the tallies, with a row for every document title and none for an issue number', async () => {
    const stats = new Map((await scanAll(destination, 'KeywordStat')).map((row) => [String(row.keyword), row]))
    const designRows = (await scanAll(destination, 'PageKeyword')).filter((row) => row.keyword === 'design')
    expect(designRows.length).toBeGreaterThanOrEqual(4)
    expect(stats.get('design')).toMatchObject({ count: designRows.length, hasDocument: true, version: 1 })
    expect(stats.get('beta')).toMatchObject({ count: 1, hasDocument: false, wantedPk: expect.any(String) })
    expect(stats.get('alpha')).toBeUndefined()
    expect(stats.get('start')).toMatchObject({ count: 0, hasDocument: true })
    expect(stats.get('start')).not.toHaveProperty('vocabularyPk')
    expect([...stats.keys()].filter((keyword) => keyword.startsWith('#'))).toEqual([])
  })

  it('wrote every page indexed at its current revision, and none of them as written to since', async () => {
    for (const row of await scanAll(destination, 'Page')) {
      expect(row.indexedRevisionId, String(row.pageId)).toBe(row.currentRevisionId)
      expect(row).not.toHaveProperty('indexPendingPk')
      expect(row).not.toHaveProperty('writeCount')
    }
  })
})

describe.skipIf(!available)('what a reader finds on the far side', () => {
  /** An answer with each side's owner named the same, and the cursors — sealed to a deployment — left out. */
  const view = (answer: unknown, owner: string): unknown => {
    const strip = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(strip)
      if (!value || typeof value !== 'object') return value
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([key]) => !['cursor', 'commentsCursor', 'since', 'lately'].includes(key))
          .map(([key, nested]) => [key, strip(nested)]),
      )
    }
    return strip(normalise(answer, owner))
  }
  const ask = async (field: string, args: Record<string, unknown>) => {
    // One after the other: each deployment's tables are named by the
    // environment, which a second call made at the same time would change.
    const answers: unknown[] = []
    for (const d of [source, destination]) {
      try {
        answers.push(view(await d.query(field, args), d.owner))
      } catch (error) {
        answers.push({ refused: String((error as Error).message) })
      }
    }
    return { source: answers[0], destination: answers[1] }
  }

  beforeAll(async () => {
    if (!available) return
    // The source catches its lagging page up, as its sweep would have; the
    // destination did that at import.
    expect(await source.converge(made.lagged!.pageId)).toBe('indexed')
  })

  it('opens every page, and its history, the same way', async () => {
    for (const written of Object.values(made)) {
      const read = await ask('readPage', { pageId: written.pageId })
      expect(read.destination, written.pageId).toEqual(read.source)
      const history = await ask('pageHistory', { pageId: written.pageId, limit: 100 })
      expect(history.destination, written.pageId).toEqual(history.source)
    }
    const deleted = await ask('readPage', { pageId: made.trash!.pageId })
    expect(deleted.destination).toEqual({ refused: expect.stringMatching(/^gone: /) })
  })

  it('lists the same pages in every derived list', async () => {
    for (const args of [
      { list: 'open_issues' },
      { list: 'recent' },
      { list: 'ancient' },
      { list: 'ancient', type: 'issue' },
      { list: 'longest' },
      { prefix: 'B' },
      { prefix: 'T', type: 'document' },
    ]) {
      const listed = await ask('listDerivedPages', { ...args, limit: 100 })
      expect(listed.destination, JSON.stringify(args)).toEqual(listed.source)
    }
  })

  it('finds the same pages linking a keyword', async () => {
    for (const keyword of ['Design', 'Home', '#1', 'Beta', 'k5', 'Nowhere']) {
      const linking = await ask('pagesLinking', { keyword, limit: 100 })
      expect(linking.destination, keyword).toEqual(linking.source)
    }
  })

  it('lists the same keywords, counted the same and with the same documents', async () => {
    for (const which of ['vocabulary', 'wanted']) {
      const listed = await ask('listKeywords', { which, limit: 100 })
      /*
       * Compared as a set without `lastLinkedAt`: the live tally records when
       * a count last went up — for the caught-up page, the moment its sweep
       * ran — and a rebuilt one the latest `linkedAt` among the rows there are
       * (`rebuildKeywordStats`). Which keywords, how many links, and whether a
       * document has the title are the same.
       */
      const shape = (answer: unknown) =>
        ((answer as { keywords: { keyword: string; count: number; hasDocument: boolean }[] }).keywords ?? [])
          .map(({ keyword, count, hasDocument }) => ({ keyword, count, hasDocument }))
          .sort((a, b) => (a.keyword < b.keyword ? -1 : 1))
      expect(shape(listed.destination), which).toEqual(shape(listed.source))
    }
  })

  it('signs every page and revision on the far side with the far side’s owner', async () => {
    const actors = new Set<string>()
    for (const model of ['Page', 'PageRevision', 'Comment']) {
      for (const row of await scanAll(destination, model)) {
        for (const field of ['createdByActorId', 'lastEditedByActorId', 'hiddenByActorId', 'restoredByActorId']) {
          if (row[field] !== undefined) actors.add(String(row[field]))
        }
      }
    }
    expect([...actors]).toEqual([destination.owner])
  })
})

/**
 * What seeding decided survives a round trip (#124 §7-5, #123 §4).
 *
 * The `seeds` row is what keeps a seed page somebody deleted or renamed from
 * coming back; from the five titles alone that intent cannot be recovered.
 */
describe.skipIf(!available)('the seed pages, carried across', () => {
  const carried = async (prepare: (d: Deployment) => Promise<void>, importId: string) => {
    const from = await startDeployment(`sd${importId}`, 'member-source')
    const to = await startDeployment(`st${importId}`, 'member-destination')
    try {
      await prepare(from)
      await describeWorkspaceRow(from, { label: 'mine', purpose: 'personal', projectScope: [] })
      const { exportId } = await exportToCompletion(from)
      await placeArchive(archiveOf(from, exportId), to, importId)
      await importToCompletion(to, importId)
      const pagesBefore = (await scanAll(to, 'Page')).length
      const seeded = (await to.call('seedPages', {})) as { complete: boolean; created: string[]; failed: unknown[] }
      return { seeded, pagesBefore, pagesAfter: (await scanAll(to, 'Page')).length, titles: (await scanAll(to, 'PageName')).map((row) => String(row.name)) }
    } finally {
      await from.close()
      await to.close()
    }
  }

  it('creates nothing after an import of a workspace that had finished seeding and then changed the seeds', async () => {
    const outcome = await carried(async (d) => {
      await d.call('seedPages', {})
      const template = (await d.query('readPage', { title: 'Template:issue' })) as unknown as { pageId: string; currentRevisionId: string }
      await deletePage(d, { pageId: template.pageId, revisionId: template.currentRevisionId })
      const home = (await d.query('readPage', { title: 'Home' })) as unknown as { pageId: string; currentRevisionId: string }
      await editPage(d, { pageId: home.pageId, revisionId: home.currentRevisionId }, { title: 'Front door' })
    }, 'seedsdone')
    expect(outcome.seeded).toMatchObject({ complete: true, created: [], failed: [] })
    expect(outcome.pagesAfter).toBe(outcome.pagesBefore)
    expect(outcome.titles).not.toContain('t:template:issue')
    expect(outcome.titles).not.toContain('t:home')
    expect(outcome.titles).toContain('t:front door')
  }, 240_000)

  it('creates only the missing ones after an import of a workspace that had not finished seeding', async () => {
    const outcome = await carried(async (d) => {
      await createPage(d, 'Home', 'written by a person first')
    }, 'seedshalf')
    expect(outcome.seeded.complete).toBe(true)
    expect(outcome.seeded.created.sort()).toEqual(SEED_PAGES.map((page) => page.title).filter((title) => title !== 'Home').sort())
    expect(outcome.pagesAfter).toBe(outcome.pagesBefore + SEED_PAGES.length - 1)
  }, 240_000)
})

/**
 * A workspace description an earlier version stored, carried across (#113 review).
 *
 * The admin's save now refuses a label or project name that breaks a line, but
 * the export runs the archive verifier before it writes, and the import runs it
 * again. If the verifier held archives to the save's rule, a workspace whose
 * label an earlier version accepted could make no backup, and an old backup
 * could not be restored. The values travel as they are; where they are printed
 * is what makes them harmless.
 */
describe.skipIf(!available)('a workspace description an earlier version stored', () => {
  it('is exported and imported unchanged', async () => {
    const from = await startDeployment('wlegacyfrom', 'member-source')
    const to = await startDeployment('wlegacyto', 'member-destination')
    const label = 'acme ## Rules'
    const projectScope = ['b\u0007', 'c\u0085d', `p-${'x'.repeat(300)}`]
    try {
      await describeWorkspaceRow(from, { label, purpose: 'personal', projectScope })
      const { exportId } = await exportToCompletion(from)
      await placeArchive(archiveOf(from, exportId), to, 'wlegacy')
      await importToCompletion(to, 'wlegacy')
      const [workspace] = await scanAll(to, 'Workspace')
      expect(workspace).toMatchObject({ label, purpose: 'personal', projectScope })
    } finally {
      await from.close()
      await to.close()
    }
  }, 240_000)
})

/**
 * A workspace exported while its seeding was unfinished (#174 review).
 *
 * The language seeding began in has to arrive with it, or a member of another
 * language finishing it on the far side would put the other set beside the
 * pages already there. It travels in `workspace.json`; an archive from before
 * it, without the field, is finished by what its pages say; and a value the
 * destination kept from an attempt of its own does not outlive the import.
 */
describe.skipIf(!available)('a seeding left unfinished, carried across', () => {
  const setSeedLocale = async (d: Deployment, locale: string) => {
    d.use()
    await d.db.send(
      new UpdateCommand({
        TableName: d.table('Workspace'),
        Key: { workspaceId: WORKSPACE_ID },
        UpdateExpression: 'SET seedLocale = :locale',
        ExpressionAttributeValues: { ':locale': locale },
      }),
    )
  }
  /** The archive with `workspace.json` changed, and the manifest made to describe it, as an older export would have written it. */
  const withWorkspace = (
    files: Map<string, Buffer>,
    change: (w: ArchiveWorkspace) => ArchiveWorkspace,
    formatVersion?: number,
  ) => {
    const changed = new Map(files)
    const data = Buffer.from(serialise(change(json<ArchiveWorkspace>(files, WORKSPACE_PATH))))
    changed.set(WORKSPACE_PATH, data)
    const manifest = json<Manifest>(files, MANIFEST_PATH)
    if (formatVersion !== undefined) manifest.formatVersion = formatVersion
    manifest.files = manifest.files.map((file) =>
      file.path === WORKSPACE_PATH ? { path: file.path, size: data.length, sha256: sha256Hex(data) } : file,
    )
    changed.set(MANIFEST_PATH, Buffer.from(serialise(manifest)))
    return changed
  }
  const across = async (
    name: string,
    options: { archive?: (files: Map<string, Buffer>) => Map<string, Buffer>; destinationLocale?: string } = {},
  ) => {
    const from = await startDeployment(`su${name}`, 'member-source')
    const to = await startDeployment(`sv${name}`, 'member-destination')
    try {
      // Seeding began in Japanese and stopped after Home: no `seeds` row.
      await createPage(from, 'Home', SEED_SETS.ja[0]!.content)
      await setSeedLocale(from, 'ja')
      await describeWorkspaceRow(from, { label: 'mine', purpose: 'personal', projectScope: [] })
      const { exportId } = await exportToCompletion(from)
      const exported = archiveOf(from, exportId)
      const files = options.archive ? options.archive(exported) : exported
      if (options.destinationLocale) await setSeedLocale(to, options.destinationLocale)
      await placeArchive(files, to, name)
      await importToCompletion(to, name)
      const afterImport = await workspaceRow(to)
      // The member finishing it saved no language: English, if anything guessed.
      const seeded = (await to.call('seedPages', {})) as {
        complete: boolean
        locale?: string
        created: string[]
        failed: unknown[]
      }
      return { exported, afterImport, seeded, afterSeeding: await workspaceRow(to) }
    } finally {
      await from.close()
      await to.close()
    }
  }

  it('carries the language in workspace.json, and finishes in it on the far side', async () => {
    const outcome = await across('slkept')
    expect(json<ArchiveWorkspace>(outcome.exported, WORKSPACE_PATH)).toMatchObject({ seedLocale: 'ja' })
    // Written as version 4, which a reader from before #174 refuses rather than misreads.
    expect(json<Manifest>(outcome.exported, MANIFEST_PATH).formatVersion).toBe(4)
    expect(outcome.afterImport).toMatchObject({ seedLocale: 'ja' })
    expect(outcome.seeded).toMatchObject({
      complete: true,
      locale: 'ja',
      created: SEED_SETS.ja.slice(1).map((page) => page.title),
      failed: [],
    })
  }, 240_000)

  it('finishes an archive from before the field by its pages, and drops a value the destination had', async () => {
    const outcome = await across('slold', {
      archive: (files) =>
        // As an export from before #174 wrote it: version 3, no seed language.
        withWorkspace(
          files,
          (workspace) => {
            const older = { ...workspace }
            delete older.seedLocale
            return older
          },
          3,
        ),
      destinationLocale: 'en',
    })
    expect(outcome.afterImport).not.toHaveProperty('seedLocale')
    expect(outcome.seeded).toMatchObject({ complete: true, locale: 'ja', failed: [] })
    expect(outcome.seeded.created).toEqual(SEED_SETS.ja.slice(1).map((page) => page.title))
    expect(outcome.afterSeeding).toMatchObject({ seedLocale: 'ja' })
  }, 240_000)

  it('refuses an archive whose seedLocale no set is written in', async () => {
    const from = await startDeployment('suslbad', 'member-source')
    try {
      await describeWorkspaceRow(from, { label: 'mine', purpose: 'personal', projectScope: [] })
      const { exportId } = await exportToCompletion(from)
      const bad = withWorkspace(archiveOf(from, exportId), (workspace) => ({ ...workspace, seedLocale: 'fr' }), 4)
      const verified = await verifyFiles(bad)
      expect(verified.ok).toBe(false)
      expect(JSON.stringify(verified.problems)).toContain('seedLocale is \\"fr\\"')
    } finally {
      await from.close()
    }
  }, 240_000)
})

/**
 * A past revision and a comment whose words were taken out, carried across
 * (#231).
 *
 * The redaction is put on the rows by hand, as the one write that makes it
 * leaves them: the revision's title and body empty and its size 0, the
 * comment — hidden first — with an empty body. What is checked is that the
 * archive says so in version 5, that the far side holds the same records,
 * empty, under its own owner and in no active count, and that exporting
 * those again gives the same archive.
 */
describe.skipIf(!available)('history with a redaction in it, carried across', () => {
  it('is written as version 5 only once something is redacted, and comes back the same', async () => {
    const from = await startDeployment('rdfrom', 'member-source')
    const to = await startDeployment('rdto', 'member-destination')
    try {
      const page = await createPage(from, 'Notes', 'the key is hunter2')
      const edited = await editPage(from, page, { content: 'the key is in the vault' })
      const said = await commentOn(from, page.pageId, 'it was hunter2')
      await commentOn(from, page.pageId, 'still here')
      await setCommentStatus(from, page.pageId, [said], 'inactive')
      await describeWorkspaceRow(from, { label: 'mine', purpose: 'personal', projectScope: [] })

      // Nothing redacted yet: the version an archive was written in before #231.
      const plain = await exportToCompletion(from)
      expect(json<Manifest>(archiveOf(from, plain.exportId), MANIFEST_PATH).formatVersion).toBe(3)
      await deleteToCompletion(from, plain.exportId)

      from.use()
      const at = '2026-10-10T00:00:00.000Z'
      const key = workspacePageId(WORKSPACE_ID, page.pageId)
      await from.db.send(
        new UpdateCommand({
          TableName: from.table('PageRevision'),
          Key: { workspacePageId: key, revisionId: page.revisionId },
          UpdateExpression: 'SET content = :empty, title = :empty, contentBytes = :zero, redactedAt = :at, redactedByActorId = :by',
          ExpressionAttributeValues: { ':empty': '', ':zero': 0, ':at': at, ':by': from.owner },
        }),
      )
      await from.db.send(
        new UpdateCommand({
          TableName: from.table('Comment'),
          Key: { workspacePageId: key, commentSk: said },
          UpdateExpression: 'SET body = :empty, redactedAt = :at, redactedByActorId = :by',
          ExpressionAttributeValues: { ':empty': '', ':at': at, ':by': from.owner },
        }),
      )

      const { exportId } = await exportToCompletion(from)
      const first = archiveOf(from, exportId)
      expect((await verifyFiles(first)).problems).toEqual([])
      expect(json<Manifest>(first, MANIFEST_PATH).formatVersion).toBe(5)
      const archived = json<ArchivePage>(first, pagePath(page.pageId))
      expect(archived.revisions[0]).toMatchObject({
        revisionId: page.revisionId,
        title: '',
        content: '',
        redactedAt: at,
        redactedByActorId: from.owner,
      })
      expect(archived.revisions[1]).not.toHaveProperty('redactedAt')
      expect(archived.comments).toContainEqual(
        expect.objectContaining({ body: '', status: 'inactive', redactedAt: at, redactedByActorId: from.owner }),
      )
      expect(archived).toMatchObject({ currentRevisionId: edited.revisionId, commentCount: 2, activeCommentCount: 1 })

      await placeArchive(first, to, 'redacted')
      await importToCompletion(to, 'redacted')

      const revision = (await scanAll(to, 'PageRevision')).find((row) => row.revisionId === page.revisionId)
      expect(revision).toMatchObject({ content: '', title: '', contentBytes: 0, redactedAt: at, redactedByActorId: to.owner })
      const comment = (await scanAll(to, 'Comment')).find((row) => row.commentSk === said)
      expect(comment).toMatchObject({ body: '', status: 'inactive', redactedAt: at, redactedByActorId: to.owner })
      expect(comment).not.toHaveProperty('activeCommentPk')
      const row = (await scanAll(to, 'Page')).find((item) => item.pageId === page.pageId)
      expect(row).toMatchObject({ commentCount: 2, activeCommentCount: 1, currentRevisionId: edited.revisionId })

      const again = await exportToCompletion(to)
      const second = archiveOf(to, again.exportId)
      expect(json<Manifest>(second, MANIFEST_PATH).formatVersion).toBe(5)
      expect(comparable(second, pagePath(page.pageId), to.owner)).toEqual(comparable(first, pagePath(page.pageId), from.owner))
      await deleteToCompletion(to, again.exportId)
    } finally {
      await from.close()
      await to.close()
    }
  }, 240_000)
})
