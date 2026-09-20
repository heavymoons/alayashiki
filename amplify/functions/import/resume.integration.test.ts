import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { DeleteCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import type { ArchiveObject, Manifest } from '../../shared/export-format'
import { blobExpiryPk, blobStatePk, workspaceObjectId } from '../../shared/keys'
import type { DdbEvent } from '../../testing/ddb'
import { localAvailable } from '../../testing/local'
import type { S3Event } from '../../testing/s3'
import {
  archiveOf,
  describeWorkspaceRow,
  directory,
  dropFile,
  expireLease,
  exportToCompletion,
  failureOf,
  fileNode,
  importToCompletion,
  json,
  note,
  placeArchive,
  scanAll,
  snapshot,
  startDeployment,
  task,
  upload,
  versionsUnder,
  workspaceRow,
} from './fixture'
import type { Deployment } from './fixture'

/**
 * An import interrupted everywhere it can be interrupted, and a deployment it
 * must not carry on into.
 *
 * The claim is one sentence: **whatever an invocation dies in the middle of, a
 * later one finishes to the same state as a run that was never interrupted.**
 * So every test here compares the whole destination — every row of every table
 * an import writes, and every key in the bucket with the hash under it —
 * against a baseline taken from an uninterrupted run of the same archive.
 *
 * The other half is the opposite claim: an existing row that is *not* what this
 * import would have written stops it, rather than being taken for its own work.
 * Those cases put such a row in first and watch the import refuse to go on.
 *
 * Failures are injected at the two sockets the handlers actually talk through —
 * the DynamoDB proxy and the fake bucket — because a failure injected into a
 * stub would be a failure of the stub.
 */
const available = await localAvailable()
const ID = 'resume'

let source: Deployment
let archive: Map<string, Buffer>
let baseline: Record<string, unknown>
const opened: Deployment[] = []

/** An archive in a deployment of its own, ready to be imported. */
const freshDestination = async (name: string): Promise<Deployment> => {
  const d = await startDeployment(name, 'member-destination')
  opened.push(d)
  await placeArchive(archive, d, ID)
  return d
}

const died = () => {
  throw new Error('the invocation died here')
}

const objectsIn = (files: ReadonlyMap<string, Buffer>): ArchiveObject[] =>
  json<Manifest>(files, 'manifest.json')
    .files.map((file) => file.path)
    .filter((path) => path.startsWith('objects/'))
    .map((path) => json<ArchiveObject>(files, path))

beforeAll(async () => {
  if (!available) return
  source = await startDeployment('rsrc', 'member-source', { backfillSettled: true })

  await note(source, 'plain', 'hello', ['topic:resume'])
  await note(source, 'long', 'あ'.repeat(25_000))
  await task(source, 'dated', { dueAt: '2026-10-01' })
  const docs = await directory(source, 'docs')
  const report = await fileNode(source, 'report.txt', docs.objectId)
  const first = await upload(source, report, 'version one')
  await upload(source, first, 'version two')
  await dropFile(source, 'temp.txt', 'temporary bytes', 'ephemeral')
  await source.runBackfill()
  await describeWorkspaceRow(source, { label: 'mine', purpose: 'personal', projectScope: ['alayashiki'] })

  const exported = await exportToCompletion(source)
  archive = archiveOf(source, exported.exportId)

  const clean = await freshDestination('rbase')
  const done = await importToCompletion(clean, ID)
  expect(done.last).toMatchObject({ complete: true, released: true })
  baseline = await snapshot(clean)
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

describe.skipIf(!available)('an import interrupted part-way through an object', () => {
  const finishes = async (d: Deployment) => {
    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
    expect(await snapshot(d)).toEqual(baseline)
    expect(versionsUnder(d, `imports/${ID}/`)).toBe(0)
  }

  it('after the reservation, before the bytes', async () => {
    const d = await freshDestination('rw1')
    d.fake.onRequest = (event: S3Event) => {
      if (event.operation === 'copy') died()
    }
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).not.toBe('it succeeded')
    d.fake.onRequest = undefined

    const blobs = await scanAll(d, 'ObjectBlob')
    expect(blobs).toHaveLength(1)
    expect(blobs[0]).toMatchObject({ state: 'reserved' })
    expect(d.fake.keys().filter((key) => /^(committed|ephemeral|content)\//.test(key))).toEqual([])

    await finishes(d)
  })

  it('after the bytes, before the row that keeps them', async () => {
    const d = await freshDestination('rw2')
    d.proxy.onRequest = (event: DdbEvent) => {
      if (event.operation === 'UpdateItem' && event.table === d.table('ObjectBlob')) died()
    }
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).not.toBe('it succeeded')
    d.proxy.onRequest = undefined

    const blobs = await scanAll(d, 'ObjectBlob')
    expect(blobs).toHaveLength(1)
    expect(blobs[0]).toMatchObject({ state: 'reserved' })
    expect(d.fake.keys().filter((key) => /^(committed|ephemeral|content)\//.test(key))).toHaveLength(1)

    await finishes(d)
  })

  it('after the artifact row and before the revision that names it', async () => {
    const d = await freshDestination('rw3a')
    let artifact = false
    d.proxy.onRequest = (event: DdbEvent) => {
      if (event.operation === 'PutItem' && event.table === d.table('Artifact')) {
        artifact = true
        return
      }
      if (artifact && event.operation === 'PutItem' && event.table === d.table('ObjectRevision')) died()
    }
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).not.toBe('it succeeded')
    d.proxy.onRequest = undefined

    // The artifact rows are there and the object they belong to is not: like the
    // bytes they describe, they are written before the revisions and are of no
    // use to a reader until one names them. All of an object's go in together,
    // so this is however many that object has.
    const rows = await scanAll(d, 'Artifact')
    expect(rows.length).toBeGreaterThan(0)
    const committed = new Set((await scanAll(d, 'Object')).map((row) => String(row.objectId)))
    for (const row of rows) {
      expect(row).toMatchObject({ state: 'committed' })
      expect(committed.has(String(row.objectId)), String(row.artifactId)).toBe(false)
    }

    await finishes(d)
  })

  it('after the bytes are live, before the revision that names them', async () => {
    const d = await freshDestination('rw3')
    let live = false
    d.proxy.onRequest = (event: DdbEvent) => {
      if (event.operation === 'UpdateItem' && event.table === d.table('ObjectBlob')) {
        live = true
        return
      }
      if (live && event.operation === 'PutItem' && event.table === d.table('ObjectRevision')) died()
    }
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).not.toBe('it succeeded')
    d.proxy.onRequest = undefined
    expect((await scanAll(d, 'ObjectBlob'))[0]).toMatchObject({ state: 'live' })

    await finishes(d)
  })

  it('after one revision of a chain and before the next', async () => {
    const d = await freshDestination('rw4')
    // Counted within one object — the count resets at each commit — so this
    // lands between two revisions of the same chain rather than between two
    // objects.
    let within = 0
    d.proxy.onRequest = (event: DdbEvent) => {
      if (event.operation === 'TransactWriteItems') {
        within = 0
        return
      }
      if (event.operation !== 'PutItem' || event.table !== d.table('ObjectRevision')) return
      within += 1
      if (within >= 2) died()
    }
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).not.toBe('it succeeded')
    d.proxy.onRequest = undefined

    // One revision written for an object that has no row yet: the commit is an
    // object's completion point, and nothing before it counts.
    const committed = new Set((await scanAll(d, 'Object')).map((row) => String(row.objectId)))
    const orphans = (await scanAll(d, 'ObjectRevision')).filter((row) => !committed.has(String(row.objectId)))
    expect(orphans).toHaveLength(1)

    await finishes(d)
  })

  it('after an object is committed and before the place is saved', async () => {
    const d = await freshDestination('rw5')
    let committed = false
    d.proxy.onRequest = (event: DdbEvent) => {
      if (event.operation === 'TransactWriteItems') committed = true
    }
    d.fake.onRequest = (event: S3Event) => {
      if (committed && event.operation === 'put' && event.key.endsWith(`/import-progress.json`)) died()
    }
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).not.toBe('it succeeded')
    d.proxy.onRequest = undefined
    d.fake.onRequest = undefined

    expect(await scanAll(d, 'Object')).toHaveLength(2)
    // The place still says nothing was done, which is exactly the case the
    // replay rules have to answer for.
    const saved = json<{ at: number }>(
      new Map([['p', d.fake.versions(`imports/${ID}/import-progress.json`).at(-1)!.body]]),
      'p',
    )
    expect(saved.at).toBe(0)

    await finishes(d)
  })

  it('after the place is saved and before the next object begins', async () => {
    const d = await freshDestination('rw6')
    let committed = false
    let armed = false
    const guard = () => {
      if (armed) died()
    }
    d.proxy.onRequest = (event: DdbEvent) => {
      guard()
      if (event.operation === 'TransactWriteItems') committed = true
    }
    d.fake.onRequest = (event: S3Event) => {
      guard()
      if (committed && event.operation === 'put' && event.key.endsWith(`/import-progress.json`)) armed = true
    }
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).not.toBe('it succeeded')
    d.proxy.onRequest = undefined
    d.fake.onRequest = undefined
    expect(await scanAll(d, 'Object')).toHaveLength(2)

    // This one's fault catches every request after the place was saved — the
    // hand-back of the lease included — so it stands for an invocation that was
    // killed, and the next one waits the window out rather than being let
    // straight in.
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).toMatch(
      /^import refused: another invocation of import .* may still be writing/,
    )
    await expireLease(d)

    await finishes(d)
  })

  it('advances on every invocation when there is no time at all', async () => {
    const d = await freshDestination('rw7')
    const done = await importToCompletion(d, ID, () => Date.now() - 1)
    expect(done.invocations).toBeGreaterThan(objectsIn(archive).length)
    expect(await snapshot(d)).toEqual(baseline)
  }, 120_000)
})

describe.skipIf(!available)('an import restarted after its reservation window closed', () => {
  /** Stopped with one reservation made and no bytes under it. */
  const reserved = async (name: string): Promise<Deployment> => {
    const d = await freshDestination(name)
    d.fake.onRequest = (event: S3Event) => {
      if (event.operation === 'copy') died()
    }
    await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    d.fake.onRequest = undefined
    const [blob] = await scanAll(d, 'ObjectBlob')
    expect(blob).toMatchObject({ state: 'reserved' })
    return d
  }

  const lapse = async (d: Deployment) => {
    const [blob] = await scanAll(d, 'ObjectBlob')
    await d.db.send(
      new UpdateCommand({
        TableName: d.table('ObjectBlob'),
        Key: { workspaceObjectId: String(blob!.workspaceObjectId), s3Key: String(blob!.s3Key) },
        UpdateExpression: 'SET reservedUntil = :past',
        ExpressionAttributeValues: { ':past': '2020-01-01T00:00:00.000Z' },
      }),
    )
    return blob!
  }

  it('extends its own reservation and carries on', async () => {
    const d = await reserved('rlapse')
    await lapse(d)
    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
    expect(await snapshot(d)).toEqual(baseline)
  })

  it('waits, by name, when the collector claimed the lapsed reservation first', async () => {
    const d = await reserved('rreap')
    const blob = await lapse(d)
    // The sweep's own claim: `reserved` to `reaping`, before it touches bytes.
    await d.db.send(
      new UpdateCommand({
        TableName: d.table('ObjectBlob'),
        Key: { workspaceObjectId: String(blob.workspaceObjectId), s3Key: String(blob.s3Key) },
        UpdateExpression: 'SET #state = :reaping, blobStatePk = :pk',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: { ':reaping': 'reaping', ':pk': blobStatePk(WORKSPACE_ID, 'reaping') },
      }),
    )

    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(said).toMatch(/^import conflict: .*being collected \(state reaping\)/)
    expect(await workspaceRow(d)).toMatchObject({ transferId: ID, transferPhase: 'importing' })

    // The collection finishes, which is the row going away, and the import
    // reserves the key afresh on its next invocation.
    await d.db.send(
      new DeleteCommand({
        TableName: d.table('ObjectBlob'),
        Key: { workspaceObjectId: String(blob.workspaceObjectId), s3Key: String(blob.s3Key) },
      }),
    )

    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
    expect(await snapshot(d)).toEqual(baseline)
  })
})

describe.skipIf(!available)('an import that finds something it did not write', () => {
  /** The first object in the archive that has an artifact, and that artifact. */
  const withArtifact = () => {
    for (const object of objectsIn(archive)) {
      const revision = object.revisions.find((one) => one.artifact && one.artifact.s3Key.startsWith('committed/'))
      if (revision) return { object, artifact: revision.artifact!, revision }
    }
    throw new Error('the archive carries no committed artifact')
  }

  const ephemeral = () => {
    for (const object of objectsIn(archive)) {
      const revision = object.revisions.find((one) => one.artifact?.s3Key.startsWith('ephemeral/'))
      if (revision) return { object, artifact: revision.artifact! }
    }
    throw new Error('the archive carries no ephemeral artifact')
  }

  /** Stops where it is, and a second invocation stops in the same place having written nothing more. */
  const stops = async (d: Deployment, pattern: RegExp) => {
    const said = await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))
    expect(said).toMatch(pattern)
    const after = await snapshot(d)
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).toMatch(pattern)
    expect(await snapshot(d)).toEqual(after)
    expect(await workspaceRow(d)).toMatchObject({ transferId: ID, transferPhase: 'importing' })
    expect(after).not.toEqual(baseline)
  }

  it('stops on a revision of the same id holding something else', async () => {
    const d = await freshDestination('rc1')
    const [object] = objectsIn(archive)
    const revision = object!.revisions[0]!
    await d.db.send(
      new PutCommand({
        TableName: d.table('ObjectRevision'),
        Item: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, object!.objectId),
          revisionId: revision.revisionId,
          content: 'not what the archive says',
        },
      }),
    )
    await stops(d, /^import conflict: revision .* is already there and is not what this import would write/)
  })

  it('stops on a destination key already holding different bytes', async () => {
    const d = await freshDestination('rc2')
    const { artifact } = withArtifact()
    await d.bytes.send(
      new PutObjectCommand({ Bucket: d.bucket, Key: artifact.s3Key, Body: 'somebody else’s bytes' }),
    )
    await stops(d, /^import conflict: .* already holds bytes that hash to/)
  })

  const blobCases = [
    {
      name: 'a live row naming another artifact',
      row: () => {
        const { object, artifact } = withArtifact()
        return { object, s3Key: artifact.s3Key, extra: { artifactId: 'somebody-else' } }
      },
    },
    {
      name: 'a live row carrying both an artifactId and a revisionId',
      row: () => {
        const { object, artifact, revision } = withArtifact()
        return {
          object,
          s3Key: artifact.s3Key,
          extra: { artifactId: artifact.artifactId, revisionId: revision.revisionId },
        }
      },
    },
    {
      name: 'a permanent key whose row carries a deadline',
      row: () => {
        const { object, artifact } = withArtifact()
        return {
          object,
          s3Key: artifact.s3Key,
          extra: {
            artifactId: artifact.artifactId,
            expiresAt: '2030-01-01T00:00:00.000Z',
            blobExpiryPk: blobExpiryPk(WORKSPACE_ID),
          },
        }
      },
    },
    {
      name: 'an ephemeral key whose row carries a different deadline',
      row: () => {
        const { object, artifact } = ephemeral()
        return {
          object,
          s3Key: artifact.s3Key,
          extra: {
            artifactId: artifact.artifactId,
            expiresAt: '2030-01-01T00:00:00.000Z',
            blobExpiryPk: blobExpiryPk(WORKSPACE_ID),
          },
        }
      },
    },
  ]

  blobCases.forEach((one, at) => {
    it(`stops on ${one.name}`, async () => {
      const d = await freshDestination(`rcb${at}`)
      const { object, s3Key, extra } = one.row()
      await d.db.send(
        new PutCommand({
          TableName: d.table('ObjectBlob'),
          Item: {
            workspaceObjectId: workspaceObjectId(WORKSPACE_ID, object.objectId),
            s3Key,
            workspaceId: WORKSPACE_ID,
            objectId: object.objectId,
            state: 'live',
            createdAt: '2026-01-01T00:00:00.000Z',
            __typename: 'ObjectBlob',
            ...extra,
          },
        }),
      )
      await stops(d, /^import conflict: the ObjectBlob for .* is neither the reservation nor the live row/)
    })
  })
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
    expect(said).toContain('Put the same archive back')
    expect(await workspaceRow(d)).toMatchObject({ transferId: ID, transferPhase: 'importing' })
    expect(await snapshot(d)).toEqual(before)

    // Put back, and it carries on from where it was without writing anything twice.
    await placeArchive(archive, d, ID)
    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true })
    expect(await snapshot(d)).toEqual(baseline)
    expect(versionsUnder(d, `imports/${ID}/`)).toBe(0)
  }, 120_000)

  it('finishes a cleanup interrupted at each of its three points', async () => {
    const d = await freshDestination('rp2')

    // 1. Interrupted the moment cleanup was recorded and before anything was listed.
    d.fake.onRequest = (event: S3Event) => {
      if (event.operation === 'list') died()
    }
    expect(await failureOf(d.runImport({ importId: ID }, Date.now() + 60_000))).not.toBe('it succeeded')
    d.fake.onRequest = undefined
    expect(await workspaceRow(d)).toMatchObject({ transferId: ID, transferPhase: 'cleanup' })
    const whole = versionsUnder(d, `imports/${ID}/`)
    expect(whole).toBeGreaterThan(0)

    // 2. Interrupted part-way through the versions.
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
    expect(await workspaceRow(d)).toMatchObject({ transferPhase: 'cleanup' })

    // 3. Interrupted once the prefix was empty and before the hold was let go.
    // The first update to the `Workspace` row is this invocation taking the
    // lease; everything after it is the release.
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
    // The hand-back was one of the updates that died, so this one stands for a
    // killed invocation too.
    await expireLease(d)

    const done = await importToCompletion(d, ID)
    expect(done.last).toMatchObject({ complete: true, released: true, versionsDeleted: 0 })
    expect(await workspaceRow(d)).not.toHaveProperty('transferId')
    expect(await snapshot(d)).toEqual(baseline)
  }, 120_000)

  it('refuses an id it would never have read an archive from', async () => {
    const d = await freshDestination('rp3')
    expect(await failureOf(d.runImport({ importId: '' }, Date.now()))).toMatch(/^import refused: importId must be/)
    expect(await failureOf(d.runImport({ importId: '../exports' }, Date.now()))).toMatch(
      /^import refused: importId must be/,
    )
    expect(await failureOf(d.runImport({ mode: 'delete', importId: ID }, Date.now()))).toMatch(
      /^import refused: mode must be import/,
    )
    expect(await workspaceRow(d)).not.toHaveProperty('transferId')
    expect(await scanAll(d, 'Object')).toHaveLength(1)
  })

  it('refuses to carry on an import the workspace is not holding for it', async () => {
    const d = await freshDestination('rp4')
    await d.runImport({ importId: ID }, Date.now() - 1)
    expect(await failureOf(d.runImport({ importId: 'another' }, Date.now() + 60_000))).toMatch(
      /^import refused: the workspace is held by import .* not by import another/,
    )
  })
})
