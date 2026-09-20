import { PutObjectCommand } from '@aws-sdk/client-s3'
import { DeleteCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { MANIFEST_PATH, objectPath } from '../../shared/export-format'
import type { Manifest } from '../../shared/export-format'
import { acquireTransferHold, transferLeaseUntil } from '../shared/transfer'
import { wsUpdatedPk } from '../../shared/keys'
import type { DdbEvent } from '../../testing/ddb'
import { localAvailable } from '../../testing/local'
import {
  archiveOf,
  describeWorkspaceRow,
  directory,
  dropFile,
  exportToCompletion,
  failureOf,
  fileNode,
  filesUnder,
  importToCompletion,
  json,
  note,
  placeArchive,
  scanAll,
  startDeployment,
  upload,
  workspaceRow,
} from './fixture'
import type { Deployment } from './fixture'

/**
 * What an import will not do, and what it leaves behind when it will not.
 *
 * Two promises are being kept here, and they pull in opposite directions. An
 * import that refuses must leave **nothing** — no hold on the workspace, not a
 * row in the deployment, and not a byte of the archive touched, because the
 * archive is the owner's only copy of their workspace and a refusal is not a
 * reason to destroy it. But an import that has *begun* must keep its hold even
 * when it cannot go on, because a part-restored deployment is one a purge must
 * not run in.
 *
 * The two conditions that can only be asked once nobody else can write — one
 * active member, nothing but the root — are asked again after the hold is
 * taken, and the refusal there is the one with a hold to give back. That path
 * is forced by making the deployment non-empty in between.
 */
const available = await localAvailable()
const ID = 'refused'

let source: Deployment
let archive: Map<string, Buffer>
const opened: Deployment[] = []

const freshDestination = async (
  name: string,
  options: { backfillSettled?: boolean } = {},
): Promise<Deployment> => {
  const d = await startDeployment(name, 'member-destination', options)
  opened.push(d)
  await placeArchive(archive, d, ID)
  return d
}

/** Nothing taken and nothing written: the hold, the deployment and the archive all as they were. */
const untouched = async (d: Deployment) => {
  expect(await workspaceRow(d)).not.toHaveProperty('transferId')
  expect((await scanAll(d, 'Object')).map((row) => String(row.objectId))).toEqual(['root'])
  expect(await scanAll(d, 'ObjectRevision')).toEqual([])
  expect(await scanAll(d, 'ObjectBlob')).toEqual([])
  const there = filesUnder(d, `imports/${ID}/`)
  expect([...there.keys()].sort()).toEqual([...archive.keys()].sort())
}

beforeAll(async () => {
  if (!available) return
  source = await startDeployment('fsrc', 'member-source', { backfillSettled: true })
  await note(source, 'plain', 'hello', ['topic:refusal'])
  const docs = await directory(source, 'docs')
  const report = await fileNode(source, 'report.txt', docs.objectId)
  await upload(source, report, 'version one')
  await dropFile(source, 'copy.txt', 'more bytes')
  await source.runBackfill()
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

describe.skipIf(!available)('an import refused before it takes the hold', () => {
  it('refuses when there is no archive under the prefix it was given', async () => {
    const d = await freshDestination('fr1')
    const said = await failureOf(d.runImport({ importId: 'nothing-here' }, Date.now() + 60_000))
    expect(said).toMatch(/^import refused: there is no archive at imports\/nothing-here\/manifest\.json/)
    expect(said).toContain('aws s3 sync')
    await untouched(d)
  })

  it('refuses a format version it does not know, without reading the rest', async () => {
    const d = await freshDestination('fr2')
    const manifest = { ...json<Manifest>(archive, MANIFEST_PATH), formatVersion: 99 }
    await d.bytes.send(
      new PutObjectCommand({
        Bucket: d.bucket,
        Key: `imports/${ID}/${MANIFEST_PATH}`,
        Body: `${JSON.stringify(manifest, null, 2)}\n`,
      }),
    )
    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(said).toMatch(/^import refused: the archive's formatVersion is 99, which this deployment does not know/)
    expect(await workspaceRow(d)).not.toHaveProperty('transferId')
    expect((await scanAll(d, 'Object')).map((row) => String(row.objectId))).toEqual(['root'])
  })

  it('refuses an archive with a byte changed in it, naming the file', async () => {
    const d = await freshDestination('fr3')
    const target = objectPath(
      json<Manifest>(archive, MANIFEST_PATH)
        .files.map((file) => file.path)
        .filter((path) => path.startsWith('objects/'))
        .map((path) => path.slice('objects/'.length, -'.json'.length))[0]!,
    )
    const tampered = Buffer.from(archive.get(target)!)
    tampered[tampered.length - 3] = tampered[tampered.length - 3]! ^ 1
    await d.bytes.send(
      new PutObjectCommand({ Bucket: d.bucket, Key: `imports/${ID}/${target}`, Body: tampered }),
    )

    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(said).toMatch(/^import refused: the archive at imports\/refused\/ does not verify/)
    expect(said).toContain(`${target}: sha256 is`)
    expect(await workspaceRow(d)).not.toHaveProperty('transferId')
    expect((await scanAll(d, 'Object')).map((row) => String(row.objectId))).toEqual(['root'])
  })

  it('refuses a deployment that already holds something', async () => {
    const d = await freshDestination('fr4')
    await note(d, 'already here', 'written before the import')
    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(said).toMatch(/^import refused: this deployment is not empty: object .* is already here/)
    expect(await workspaceRow(d)).not.toHaveProperty('transferId')
    // Its own object is untouched, and the archive is still whole.
    expect(await scanAll(d, 'Object')).toHaveLength(2)
    expect([...filesUnder(d, `imports/${ID}/`).keys()].sort()).toEqual([...archive.keys()].sort())
  })

  it('refuses a deployment with two people in it, naming both', async () => {
    const d = await freshDestination('fr5')
    const now = new Date().toISOString()
    await d.db.send(
      new PutCommand({
        TableName: d.table('Member'),
        Item: {
          workspaceId: WORKSPACE_ID,
          memberId: 'member-second',
          cognitoSub: 'member-second',
          role: 'member',
          status: 'active',
          createdAt: now,
          updatedAt: now,
        },
      }),
    )
    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(said).toMatch(/^import refused: an import writes every actor in the archive as this deployment's owner/)
    expect(said).toContain('member-destination, member-second')
    await untouched(d)
  })
})

describe.skipIf(!available)('an import refused after it takes the hold', () => {
  it('gives the hold back without touching the archive', async () => {
    const d = await freshDestination('fr6')
    /*
     * Something written in the window the hold exists to close: between the
     * first reading of the deployment and the moment nobody else can write.
     * The hook fires on the update that takes the hold and writes straight to
     * the database, past the proxy, so it cannot re-enter itself.
     */
    let taken = false
    d.proxy.onRequest = async (event: DdbEvent) => {
      if (taken || event.operation !== 'UpdateItem' || event.table !== d.table('Workspace')) return
      taken = true
      const now = new Date().toISOString()
      await d.db.send(
        new PutCommand({
          TableName: d.table('Object'),
          Item: {
            workspaceId: WORKSPACE_ID,
            objectId: 'slipped-in',
            kind: 'note',
            title: 'written while the hold was being taken',
            currentRevisionId: 'r1',
            createdAt: now,
            updatedAt: now,
            wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID),
          },
        }),
      )
    }

    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(taken).toBe(true)
    expect(said).toMatch(/^import refused: this deployment is not empty: object slipped-in is already here/)
    d.proxy.onRequest = undefined

    // The hold is gone, the archive is whole, and nothing of the import was written.
    expect(await workspaceRow(d)).not.toHaveProperty('transferId')
    expect([...filesUnder(d, `imports/${ID}/`).keys()].sort()).toEqual([...archive.keys()].sort())
    expect((await scanAll(d, 'Object')).map((row) => String(row.objectId)).sort()).toEqual([
      'root',
      'slipped-in',
    ])
    expect(await scanAll(d, 'ObjectRevision')).toEqual([])
    expect(await scanAll(d, 'ObjectBlob')).toEqual([])
  })
})

describe.skipIf(!available)('ordinary writes while an import holds the workspace', () => {
  /** Stopped part-way in, holding the workspace in `importing`. */
  const writable = async (d: Deployment) =>
    (await scanAll(d, 'Object')).find((row) => row.kind === 'note' || row.kind === 'task')

  const partway = async (name: string): Promise<Deployment> => {
    const d = await freshDestination(name)
    // Far enough in that a note is committed, so that a write aimed at one is
    // refused by the fence rather than by the row not being there yet — or, for
    // a directory, by the kind.
    for (let round = 0; round < 200 && !(await writable(d)); round += 1) {
      const step = await d.runImport({ importId: ID }, Date.now() - 1)
      expect(step.complete).toBe(false)
    }
    expect(await workspaceRow(d)).toMatchObject({ transferKind: 'import', transferPhase: 'importing' })
    return d
  }

  it('refuses every way of writing, naming the import to wait for', async () => {
    const d = await partway('fw1')
    const held = /^an import is restoring this workspace: import refused is in phase importing/

    // The four that ask at the door, because their transactions are full.
    expect(await failureOf(d.call('createObject', { kind: 'note', title: 'no', content: 'no' }))).toMatch(held)
    expect(await failureOf(d.call('capture', { items: ['no'] }))).toMatch(held)
    // An object the import has already committed, so that what refuses these
    // two is the fence rather than the row not being there yet.
    const committed = (await writable(d))!
    const already = {
      objectId: String(committed.objectId),
      expectedRevisionId: String(committed.currentRevisionId),
    }
    expect(await failureOf(d.call('updateObject', { ...already, content: 'no' }))).toMatch(held)
    expect(await failureOf(d.call('deleteObject', already))).toMatch(held)

    // And one that asks inside its own transaction, on the row the import holds.
    expect(await failureOf(d.call('createNode', { kind: 'directory', parentObjectId: 'root', title: 'no' }))).toMatch(
      held,
    )
    expect(
      await failureOf(
        d.call('putFile', {
          name: 'no.txt',
          contentBase64: Buffer.from('no').toString('base64'),
          declaredMimeType: 'text/plain',
        }),
      ),
    ).toMatch(held)

    // Every refusal says which import and how to be rid of it.
    expect(await failureOf(d.call('createObject', { kind: 'note', title: 'no', content: 'no' }))).toContain(
      `{ "importId": "${ID}" }`,
    )

    // Nothing of any of them landed.
    const written = (await scanAll(d, 'Object')).filter((row) => String(row.title).includes('no'))
    expect(written).toEqual([])

    // And the import goes on to finish.
    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
  }, 120_000)

  it('lets a write through while an export holds it, which is the whole difference', async () => {
    const d = await freshDestination('fw2')
    // An export's hold, taken exactly as the export Lambda takes it. An export
    // does not stop writes — it reads each object whole and the archive's
    // snapshot boundary is per object — so this must not be fenced.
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
    expect(await workspaceRow(d)).toMatchObject({ transferKind: 'export', transferPhase: 'exporting' })

    const written = (await d.call('createObject', {
      kind: 'note',
      title: 'written during an export',
      content: 'and that is allowed',
    })) as unknown as { objectId: string }
    expect(written.objectId).toEqual(expect.any(String))
    // The structural path too, which is fenced inside its own transaction.
    await d.call('createNode', { kind: 'directory', parentObjectId: 'root', title: 'during an export' })
    expect((await scanAll(d, 'Object')).length).toBe(3)
  })
})

describe.skipIf(!available)('something written into the deployment after the second look', () => {
  it('stops the import short of cleanup, naming it, with the hold and the archive intact', async () => {
    const d = await freshDestination('fw3')

    // Right up to the last step, which is where the question is asked.
    let step = await d.runImport({ importId: ID }, Date.now() - 1)
    for (let round = 0; round < 400 && step.step !== 'finish'; round += 1) {
      step = await d.runImport({ importId: ID }, Date.now() - 1)
    }
    expect(step.step).toBe('finish')

    // Written straight to the table, past the fence: this stands for a writer
    // the fence does not cover, which is the case the check exists for.
    const now = new Date().toISOString()
    await d.db.send(
      new PutCommand({
        TableName: d.table('Object'),
        Item: {
          workspaceId: WORKSPACE_ID,
          objectId: 'not-in-the-archive',
          kind: 'note',
          title: 'nobody exported this',
          currentRevisionId: 'r1',
          createdAt: now,
          updatedAt: now,
          wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID),
        },
      }),
    )

    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(said).toMatch(/^import conflict: this deployment holds 1 object\(s\) the archive does not carry/)
    expect(said).toContain('not-in-the-archive')
    expect(said).toContain('The hold and the archive both stay')

    // And they do: the hold is still `importing` and the archive is still whole.
    expect(await workspaceRow(d)).toMatchObject({ transferId: ID, transferPhase: 'importing' })
    expect([...filesUnder(d, `imports/${ID}/`).keys()].sort()).toEqual(
      [...archive.keys(), 'import-progress.json'].sort(),
    )

    // Taken away again, it finishes.
    await d.db.send(
      new DeleteCommand({
        TableName: d.table('Object'),
        Key: { workspaceId: WORKSPACE_ID, objectId: 'not-in-the-archive' },
      }),
    )
    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
  }, 300_000)
})

describe.skipIf(!available)('a purge asked for while an import holds the workspace', () => {
  it('is refused as held by the transfer, and changes nothing', async () => {
    const d = await freshDestination('fr7', { backfillSettled: true })

    // Part-way in, by invoking with no time at all until a live file has been
    // committed — which is the state a purge needs something to purge in.
    let file: Record<string, unknown> | undefined
    for (let round = 0; round < 200 && !file; round += 1) {
      const step = await d.runImport({ importId: ID }, Date.now() - 1)
      expect(step.complete).toBe(false)
      file = (await scanAll(d, 'Object')).find((row) => row.kind === 'file' && !row.deletedAt)
    }
    expect(file).toBeDefined()
    expect(await workspaceRow(d)).toMatchObject({ transferKind: 'import', transferPhase: 'importing' })

    const objectId = String(file!.objectId)
    const said = await failureOf(d.call('purgeObject', { objectId }))
    expect(said).toMatch(/^purge is held by a workspace transfer: import refused \(phase importing\)/)
    expect(said).toContain('let import refused run to completion')

    // Nothing of the purge happened: no fence on the object, no job, no audit row.
    const after = (await scanAll(d, 'Object')).find((row) => String(row.objectId) === objectId)
    expect(after).not.toHaveProperty('purgeState')
    expect(after!.title).toBe(file!.title)
    expect(await scanAll(d, 'CleanupJob')).toEqual([])
    expect(await scanAll(d, 'AuditEvent')).toEqual([])

    // And the import goes on to finish, which is what releases the hold.
    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
    expect(await workspaceRow(d)).not.toHaveProperty('transferId')
  }, 120_000)
})
