import { DeleteCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { MANIFEST_PATH, PRE_WIKI_REFUSAL, pagePath, serialise, sha256Hex } from '../../shared/export-format'
import type { ArchiveName, ArchivePage, ArchiveSequence, Manifest } from '../../shared/export-format'
import { SEED_PAGES } from '../../shared/seeds'
import { wsUpdatedPk } from '../../shared/keys'
import { acquireTransferHold, transferLeaseUntil } from '../shared/transfer'
import type { DdbEvent } from '../../testing/ddb'
import { localAvailable } from '../../testing/local'
import {
  archiveOf,
  createPage,
  describeWorkspaceRow,
  editPage,
  exportToCompletion,
  failureOf,
  filesUnder,
  importToCompletion,
  json,
  placeArchive,
  scanAll,
  startDeployment,
  workspaceRow,
} from './fixture'
import type { Deployment, Written } from './fixture'

/**
 * What an import will not do, and what it leaves behind when it will not.
 *
 * Two promises are being kept here, and they pull in opposite directions. An
 * import that refuses must leave **nothing** — no hold on the workspace, not a
 * row in the deployment, and not a byte of the archive touched, because the
 * archive is the owner's only copy of their workspace and a refusal is not a
 * reason to destroy it. But an import that has *begun* must keep its hold even
 * when it cannot go on, because a part-restored deployment is one nobody may
 * write into.
 */
const available = await localAvailable()
const ID = 'refused'

let source: Deployment
let archive: Map<string, Buffer>
let document: Written
let issue: Written
const opened: Deployment[] = []

const freshDestination = async (name: string, files: Map<string, Buffer> = archive): Promise<Deployment> => {
  const d = await startDeployment(name, 'member-destination')
  opened.push(d)
  await placeArchive(files, d, ID)
  return d
}

const PAGE_TABLES = ['Page', 'PageName', 'PageRevision', 'PageKeyword', 'Comment', 'KeywordStat', 'Sequence']

/** Nothing taken and nothing written: the hold, the deployment and the archive all as they were. */
const untouched = async (d: Deployment, files: Map<string, Buffer> = archive) => {
  expect(await workspaceRow(d)).not.toHaveProperty('transferId')
  for (const model of PAGE_TABLES) expect(await scanAll(d, model), model).toEqual([])
  const there = filesUnder(d, `imports/${ID}/`)
  expect([...there.keys()].sort()).toEqual([...files.keys()].sort())
}

/** The archive with one file changed, and the manifest made to describe it, so that only the meaning is wrong. */
const rewritten = (path: string, change: (value: unknown) => unknown): Map<string, Buffer> => {
  const files = new Map(archive)
  const data = Buffer.from(serialise(change(json<unknown>(archive, path))))
  files.set(path, data)
  const manifest = json<Manifest>(archive, MANIFEST_PATH)
  manifest.files = manifest.files.map((file) =>
    file.path === path ? { path, size: data.length, sha256: sha256Hex(data) } : file,
  )
  files.set(MANIFEST_PATH, Buffer.from(serialise(manifest)))
  return files
}

beforeAll(async () => {
  if (!available) return
  source = await startDeployment('fsrc', 'member-source')
  // The five seed titles, written by hand: there is no `seeds` row, so a
  // seeding run during the import would find them all and write one.
  for (const seed of SEED_PAGES) await createPage(source, seed.title, seed.content)
  document = await createPage(source, 'A document', 'about [[Home]]')
  issue = await createPage(source, 'An issue', 'something to do', 'issue')
  await describeWorkspaceRow(source, { label: 'mine', purpose: 'personal', projectScope: ['alayashiki'] })
  const exported = await exportToCompletion(source)
  archive = archiveOf(source, exported.exportId)
}, 300_000)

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

describe.skipIf(!available)('an archive an import will not read', () => {
  it('refuses a version-1 archive as the model before the wiki, before reading the rest', async () => {
    const v1 = new Map(archive)
    v1.set(MANIFEST_PATH, Buffer.from(serialise({ ...json<Manifest>(archive, MANIFEST_PATH), formatVersion: 1 })))
    const d = await freshDestination('fv1', v1)
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).toBe(`import refused: ${PRE_WIKI_REFUSAL}`)
    await untouched(d, v1)
  })

  it('refuses an archive with a byte changed in it, naming the file', async () => {
    const files = new Map(archive)
    const path = pagePath(document.pageId)
    const changed = Buffer.from(files.get(path)!)
    changed[20] = changed[20]! ^ 1
    files.set(path, changed)
    const d = await freshDestination('fcorrupt', files)
    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(said).toMatch(/^import refused: the archive at imports\/refused\/ does not verify, so nothing was written\./)
    expect(said).toContain(`${path}: sha256 is`)
    await untouched(d, files)
  })

  it('refuses names that do not agree with the pages', async () => {
    const files = rewritten('names.json', (names) =>
      (names as ArchiveName[]).map((row) => (row.name === 't:a document' ? { ...row, name: 't:another document' } : row)),
    )
    const d = await freshDestination('fnames', files)
    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(said).toContain('names.json: t:a document: page')
    expect(said).toContain('names.json: t:another document: names page')
    await untouched(d, files)
  })

  it('refuses an issue counter below the issues it carries', async () => {
    const files = rewritten('sequence.json', () => [{ name: 'issue', value: 0 }] satisfies ArchiveSequence[])
    const d = await freshDestination('fseq', files)
    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(said).toContain('sequence.json: issue has value 0')
    expect(said).toContain('below issue #1 in the archive')
    await untouched(d, files)
  })

  it('refuses a page whose comment is resolved by a revision it does not carry', async () => {
    const files = rewritten(pagePath(document.pageId), (page) => {
      const value = page as ArchivePage
      return {
        ...value,
        commentCount: 1,
        activeCommentCount: 0,
        comments: [
          { commentId: 'c1', kind: 'comment', body: 'x', status: 'inactive', resolvedRevisionId: 'r-missing', createdAt: value.createdAt, createdByActorId: 'a' },
        ],
      }
    })
    const d = await freshDestination('fdangle', files)
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).toContain(
      'names resolvedRevisionId r-missing, which is not one of its revisions',
    )
    await untouched(d, files)
  })
})

describe.skipIf(!available)('an archive missing a field the import builds rows from', () => {
  /*
   * The case PR #126's review found: an issue's name is its number, so neither
   * the name check nor anything else noticed the title was gone, and the import
   * took the hold, wrote the revision, and threw building the page row —
   * leaving a deployment half-written under a hold no re-run could get past.
   */
  it('refuses an issue with no title before taking the hold or writing a row, and again on a second try', async () => {
    const path = pagePath(issue.pageId)
    const files = rewritten(path, (page) => {
      const rest: Partial<ArchivePage> = { ...(page as ArchivePage) }
      delete rest.title
      return rest
    })
    const d = await freshDestination('fnotitle', files)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
      expect(said).toMatch(/^import refused: the archive at imports\/refused\/ does not verify, so nothing was written\./)
      expect(said).toContain(`${path}: title is missing`)
      await untouched(d, files)
    }
  })

  it('refuses an issue whose title is empty, which the byTitle key could not take, before the hold or any row', async () => {
    const path = pagePath(issue.pageId)
    const files = rewritten(path, (page) => ({ ...(page as ArchivePage), title: '' }))
    const d = await freshDestination('femptytitle', files)
    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(said).toMatch(/^import refused: the archive at imports\/refused\/ does not verify, so nothing was written\./)
    expect(said).toContain(`${path}: title: a page needs a title`)
    await untouched(d, files)
  })

  it('refuses a revision whose createdAt is not a time, because it would be spliced into a sort key', async () => {
    const path = pagePath(issue.pageId)
    const files = rewritten(path, (page) => {
      const value = page as ArchivePage
      return { ...value, revisions: value.revisions.map((revision) => ({ ...revision, createdAt: 'yesterday' })) }
    })
    const d = await freshDestination('fbadtime', files)
    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(said).toMatch(/^import refused: /)
    expect(said).toContain(`${path}: revision ${issue.revisionId}: createdAt is "yesterday", not an ISO 8601 time`)
    await untouched(d, files)
  })
})

describe.skipIf(!available)('a deployment an import will not write into', () => {
  it('refuses one that already holds a page, and touches neither it nor the archive', async () => {
    const d = await freshDestination('fpage')
    await createPage(d, 'Already here', 'written before the import')
    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(said).toMatch(/^import refused: this deployment is not empty: a Page row is already here/)
    expect(said).toContain('before the seed pages are put in place')
    expect(await workspaceRow(d)).not.toHaveProperty('transferId')
    expect(await scanAll(d, 'Page')).toHaveLength(1)
    expect([...filesUnder(d, `imports/${ID}/`).keys()].sort()).toEqual([...archive.keys()].sort())
  })

  it('refuses one whose only row is a revision, which only a scan of its table can see', async () => {
    const d = await freshDestination('frevision')
    await d.db.send(
      new PutCommand({
        TableName: d.table('PageRevision'),
        Item: { workspacePageId: `${WORKSPACE_ID}#stray`, revisionId: 'r1', workspaceId: WORKSPACE_ID, pageId: 'stray', createdAt: 't', createdByActorId: 'a' },
      }),
    )
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).toMatch(
      /^import refused: this deployment is not empty: a PageRevision row is already here/,
    )
    expect(await workspaceRow(d)).not.toHaveProperty('transferId')
  })

  it('refuses one that holds only an object of the old model', async () => {
    const d = await freshDestination('fobject')
    await d.call('createObject', { kind: 'note', title: 'already here', content: 'from before the wiki' })
    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(said).toMatch(/^import refused: this deployment is not empty: object .* is already here/)
    await untouched(d)
  })

  it('refuses one that has been seeded', async () => {
    const d = await freshDestination('fseeded')
    await d.call('seedPages', {})
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).toMatch(
      /^import refused: this deployment is not empty: a Page row is already here/,
    )
  })

  it('refuses a deployment with two people in it, naming both', async () => {
    const d = await freshDestination('ftwo')
    const now = new Date().toISOString()
    await d.db.send(
      new PutCommand({
        TableName: d.table('Member'),
        Item: { workspaceId: WORKSPACE_ID, memberId: 'member-second', cognitoSub: 'member-second', role: 'member', status: 'active', createdAt: now, updatedAt: now },
      }),
    )
    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(said).toMatch(/^import refused: an import writes every actor in the archive as this deployment's owner/)
    expect(said).toContain('member-destination, member-second')
    await untouched(d)
  })

  it('gives the hold back without touching the archive, when something lands as the hold is taken', async () => {
    const d = await freshDestination('fslip')
    let taken = false
    d.proxy.onRequest = async (event: DdbEvent) => {
      if (taken || event.operation !== 'UpdateItem' || event.table !== d.table('Workspace')) return
      taken = true
      await d.db.send(
        new PutCommand({
          TableName: d.table('Sequence'),
          Item: { workspaceId: WORKSPACE_ID, name: 'issue', value: 1, __typename: 'Sequence' },
        }),
      )
    }
    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(taken).toBe(true)
    expect(said).toMatch(/^import refused: this deployment is not empty: a Sequence row is already here/)
    expect(await workspaceRow(d)).not.toHaveProperty('transferId')
    expect([...filesUnder(d, `imports/${ID}/`).keys()].sort()).toEqual([...archive.keys()].sort())
    expect(await scanAll(d, 'Page')).toEqual([])
  })
})

describe.skipIf(!available)('writes while an import holds the workspace', () => {
  /** Stopped part-way in, holding the workspace in `importing`, until `ready` says so. */
  const partway = async (name: string, ready: (d: Deployment) => Promise<boolean>): Promise<Deployment> => {
    const d = await freshDestination(name)
    for (let round = 0; round < 1000 && !(await ready(d)); round += 1) {
      const step = await d.runImport({ importId: ID }, Date.now() - 1)
      expect(step.complete).toBe(false)
    }
    expect(await ready(d)).toBe(true)
    expect(await workspaceRow(d)).toMatchObject({ transferKind: 'import', transferPhase: 'importing' })
    return d
  }

  const held = /^importing: an import is restoring this workspace: import refused is in phase importing/

  it('refuses every page write and leaves the issue counter and the seeding row exactly as they were', async () => {
    // Far enough in that the counter has been restored and every page and name
    // is there — so a seeding run finds all five titles and reaches its row.
    const d = await partway('fhold', async (at) => (await scanAll(at, 'Sequence')).length > 0)
    const before = JSON.stringify(await scanAll(d, 'Sequence'))
    const sequenceWrites: string[] = []
    d.proxy.onRequest = (event: DdbEvent) => {
      if (event.table === d.table('Sequence') && event.operation !== 'GetItem' && event.operation !== 'Query') {
        sequenceWrites.push(event.operation)
      }
    }

    expect(await failureOf(createPage(d, 'A new issue', 'no', 'issue'))).toMatch(held)
    expect(await failureOf(createPage(d, 'A new document', 'no'))).toMatch(held)
    const imported = (await scanAll(d, 'Page')).find((row) => row.pageId === document.pageId)!
    expect(
      await failureOf(editPage(d, { pageId: document.pageId, revisionId: String(imported.currentRevisionId) }, { type: 'issue' })),
    ).toMatch(held)
    const seeded = (await d.call('seedPages', {})) as { complete: boolean; failed: { reason: string }[] }
    expect(seeded.complete).toBe(false)
    expect(seeded.failed.map((failure) => failure.reason)).toEqual([
      expect.stringMatching(/^PageRefusal: an import is restoring this workspace/),
    ])

    expect(sequenceWrites).toEqual([])
    expect(JSON.stringify(await scanAll(d, 'Sequence'))).toBe(before)

    // The objects of the old model are fenced too, until they go.
    expect(await failureOf(d.call('createObject', { kind: 'note', title: 'no', content: 'no' }))).toMatch(
      /^an import is restoring this workspace: import refused is in phase importing/,
    )

    // And the import goes on to finish, with nothing it did not write.
    d.proxy.onRequest = undefined
    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
    expect(await scanAll(d, 'Sequence')).toEqual([
      expect.objectContaining({ name: 'issue', value: 1 }),
    ])
  }, 300_000)

  it('lets a write through while an export holds it, which is the whole difference', async () => {
    const d = await freshDestination('fexport')
    await d.db.send(
      new UpdateCommand(
        acquireTransferHold({
          kind: 'export',
          transferId: 'an-export',
          since: new Date().toISOString(),
          leaseUntil: transferLeaseUntil(new Date()),
          leaseOwner: 'some-invocation',
        }),
      ),
    )
    const written = await createPage(d, 'Written during an export', 'and that is allowed', 'issue')
    expect(written.issueNumber).toBe(1)
  })
})

describe.skipIf(!available)('something written into the deployment after the second look', () => {
  it('stops the import short of cleanup, naming it, with the hold and the archive intact', async () => {
    const d = await freshDestination('fafter')
    let step = await d.runImport({ importId: ID }, Date.now() - 1)
    for (let round = 0; round < 1000 && step.step !== 'finish'; round += 1) {
      step = await d.runImport({ importId: ID }, Date.now() - 1)
    }
    expect(step.step).toBe('finish')

    // Written straight to the tables, past the gate: this stands for a writer
    // the gate did not stop, which is the case the check exists for.
    const now = new Date().toISOString()
    await d.db.send(
      new PutCommand({
        TableName: d.table('Page'),
        Item: { workspaceId: WORKSPACE_ID, pageId: 'not-in-the-archive', type: 'document', status: 'active', title: 'x', createdAt: now, updatedAt: now, writeCount: 1 },
      }),
    )
    await d.db.send(
      new UpdateCommand({
        TableName: d.table('Page'),
        Key: { workspaceId: WORKSPACE_ID, pageId: document.pageId },
        UpdateExpression: 'ADD writeCount :one',
        ExpressionAttributeValues: { ':one': 1 },
      }),
    )
    await d.db.send(
      new PutCommand({
        TableName: d.table('Object'),
        Item: { workspaceId: WORKSPACE_ID, objectId: 'an-object', kind: 'note', title: 'x', currentRevisionId: 'r1', createdAt: now, updatedAt: now, wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID) },
      }),
    )

    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(said).toMatch(/^import conflict: this deployment holds 3 thing\(s\) the archive does not carry/)
    expect(said).toContain('page not-in-the-archive, which the archive does not carry')
    expect(said).toContain(`page ${document.pageId}, written to since this import restored it`)
    expect(said).toContain('object an-object')
    expect(said).toContain('The hold and the archive both stay')
    expect(await workspaceRow(d)).toMatchObject({ transferId: ID, transferPhase: 'importing' })

    // Taken away again, it finishes.
    await d.db.send(new DeleteCommand({ TableName: d.table('Page'), Key: { workspaceId: WORKSPACE_ID, pageId: 'not-in-the-archive' } }))
    await d.db.send(
      new UpdateCommand({
        TableName: d.table('Page'),
        Key: { workspaceId: WORKSPACE_ID, pageId: document.pageId },
        UpdateExpression: 'REMOVE writeCount',
      }),
    )
    await d.db.send(new DeleteCommand({ TableName: d.table('Object'), Key: { workspaceId: WORKSPACE_ID, objectId: 'an-object' } }))
    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
  }, 300_000)
})
