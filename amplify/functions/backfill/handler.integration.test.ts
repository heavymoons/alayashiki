import { ScanCommand } from '@aws-sdk/client-dynamodb'
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { BACKFILL_COMPLETE_PHASE, WORKSPACE_ID } from '../../shared/constants'
import { blobStatePk, tagPk, tagSk, workspaceObjectId } from '../../shared/keys'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The one-off repair, against a real DynamoDB.
 *
 * Every claim it makes is about a whole table — that nothing is unnamed, that
 * no tag is counted wrongly — and none of them can be read off the code. What
 * matters most is what it declines to do: yield to a row already there, and
 * refuse to write the flag when anything is still missing.
 */
const suffix = `bf${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = () => Promise<Record<string, unknown>>
let handler: Handler

const past = '2020-01-01T00:00:00.000Z'
const future = '2999-01-01T00:00:00.000Z'

const put = (model: string, Item: Record<string, unknown>) =>
  db.send(new PutCommand({ TableName: tableName(model, suffix), Item }))

const blob = async (objectId: string, s3Key: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('ObjectBlob', suffix),
      Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId), s3Key },
      ConsistentRead: true,
    }),
  )
  return Item
}

const rows = async (model: string): Promise<Record<string, unknown>[]> => {
  const { Items } = await client.send(
    new ScanCommand({ TableName: tableName(model, suffix), ConsistentRead: true }),
  )
  return (Items ?? []).map((item) =>
    Object.fromEntries(
      Object.entries(item).map(([name, value]) => [
        name,
        value.S ?? (value.N !== undefined ? Number(value.N) : value.NULL ? null : value),
      ]),
    ),
  )
}

const statOf = async (tag: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('TagStat', suffix),
      Key: { workspaceId: WORKSPACE_ID, tag },
      ConsistentRead: true,
    }),
  )
  return Item
}

const pairOf = async (pair: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('TagPair', suffix),
      Key: { workspaceId: WORKSPACE_ID, pair },
      ConsistentRead: true,
    }),
  )
  return Item
}

/** Back to never having run, which is what lets each case start from the same place. */
const forgetProgress = async () => {
  for (const row of await rows('BackfillState')) {
    await db.send(
      new DeleteCommand({
        TableName: tableName('BackfillState', suffix),
        Key: { phase: String(row.phase) },
      }),
    )
  }
}

const tagRow = (objectId: string, tag: string, updatedAt: string) =>
  put('ObjectTag', {
    workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId),
    tag,
    workspaceId: WORKSPACE_ID,
    objectId,
    tagPk: tagPk(WORKSPACE_ID, tag),
    tagSk: tagSk(updatedAt, objectId),
    updatedAt,
  })

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(env)
  ;({ handler } = (await import('./handler')) as never)

  // Two files and the bytes they have named over time, in the shape they were
  // left in before any of this existed.
  for (const objectId of ['obj-a', 'obj-b']) {
    await put('Object', {
      workspaceId: WORKSPACE_ID,
      objectId,
      kind: 'file',
      title: objectId,
      currentRevisionId: `${objectId}-rev-1`,
      createdAt: past,
      updatedAt: past,
    })
  }

  await put('Artifact', {
    artifactId: 'art-committed',
    workspaceId: WORKSPACE_ID,
    objectId: 'obj-a',
    s3Key: 'committed/art-committed',
    versionId: 'v1',
    state: 'committed',
    expiresAt: past,
    createdAt: past,
  })
  await put('Artifact', {
    artifactId: 'art-lapsed',
    workspaceId: WORKSPACE_ID,
    objectId: 'obj-a',
    s3Key: 'pending/art-lapsed',
    state: 'pending',
    expiresAt: past,
    createdAt: past,
  })
  await put('Artifact', {
    artifactId: 'art-open',
    workspaceId: WORKSPACE_ID,
    objectId: 'obj-b',
    s3Key: 'pending/art-open',
    state: 'pending',
    expiresAt: future,
    createdAt: past,
  })
  await put('Artifact', {
    artifactId: 'art-claimed',
    workspaceId: WORKSPACE_ID,
    objectId: 'obj-b',
    s3Key: 'pending/art-claimed',
    state: 'pending',
    expiresAt: past,
    createdAt: past,
  })

  // A revision whose artifact row is gone, which is the case the revisions pass
  // exists for: the snapshot is the only thing left that names those bytes.
  await put('ObjectRevision', {
    workspaceObjectId: workspaceObjectId(WORKSPACE_ID, 'obj-a'),
    revisionId: 'obj-a-rev-1',
    workspaceId: WORKSPACE_ID,
    objectId: 'obj-a',
    createdAt: past,
    createdByActorId: 'member-1',
    artifactId: 'art-expired',
  })
  await put('ObjectRevision', {
    workspaceObjectId: workspaceObjectId(WORKSPACE_ID, 'obj-b'),
    revisionId: 'obj-b-rev-1',
    workspaceId: WORKSPACE_ID,
    objectId: 'obj-b',
    createdAt: past,
    createdByActorId: 'member-1',
    contentS3Key: 'content/obj-b/obj-b-rev-1',
  })

  // Somebody already claimed this key, and the artifact row would have this
  // pass call it a reservation.
  await put('ObjectBlob', {
    workspaceObjectId: workspaceObjectId(WORKSPACE_ID, 'obj-b'),
    s3Key: 'committed/art-claimed',
    workspaceId: WORKSPACE_ID,
    objectId: 'obj-b',
    state: 'live',
    createdAt: past,
  })

  await tagRow('obj-a', 'topic:alpha', '2026-08-20T00:00:00.000Z')
  await tagRow('obj-a', 'topic:beta', '2026-08-20T00:00:00.000Z')
  await tagRow('obj-a', 'project:x', '2026-08-20T00:00:00.000Z')
  await tagRow('obj-b', 'topic:alpha', '2026-08-27T00:00:00.000Z')
  await tagRow('obj-b', 'topic:beta', '2026-08-27T00:00:00.000Z')

  // What the best-effort updates left: a count that drifted, a row for a tag
  // nothing carries any more, and one that reached zero and stayed.
  await put('TagStat', { workspaceId: WORKSPACE_ID, tag: 'topic:alpha', count: 99 })
  await put('TagStat', { workspaceId: WORKSPACE_ID, tag: 'topic:gone', count: 3 })
  await put('TagStat', { workspaceId: WORKSPACE_ID, tag: 'topic:zero', count: 0 })
  await put('TagPair', { workspaceId: WORKSPACE_ID, pair: 'topic:alpha|topic:beta', count: 99 })
  await put('TagPair', { workspaceId: WORKSPACE_ID, pair: 'topic:gone|topic:zero', count: 4 })
}, 60_000)

afterAll(async () => {
  if (available) await dropTables(client, suffix)
})

describe.skipIf(!available)('naming what was written before there was anywhere to name it', () => {
  beforeEach(async () => {
    if (available) await forgetProgress()
  })

  it('reaches keys the artifacts know about and keys only the revisions do', async () => {
    const result = await handler()
    expect(result.complete).toBe(true)

    // From the artifact rows. `pending/` too, always: a commit copies out of it
    // and leaves those bytes exactly where they were, and until a row names them
    // nothing can take them away.
    expect(await blob('obj-a', 'committed/art-committed')).toMatchObject({ state: 'live' })
    expect(await blob('obj-a', 'pending/art-committed')).toMatchObject({
      state: 'reserved',
      reservedUntil: past,
    })
    expect(await blob('obj-a', 'pending/art-lapsed')).toMatchObject({ state: 'reserved' })

    // From a revision alone. Its artifact row is gone, so nothing else could
    // have said these bytes exist.
    expect(await blob('obj-a', 'committed/art-expired')).toMatchObject({ state: 'live' })
    expect(await blob('obj-b', 'content/obj-b/obj-b-rev-1')).toMatchObject({ state: 'live' })
  })

  it('keeps an upload still inside its window commitable', async () => {
    await handler()

    // The deadline is the row's own expiry, so an upload nobody has finished yet
    // keeps the window it was given — and `completeUpload` can still move this
    // row to live, which is the condition it writes.
    expect(await blob('obj-b', 'committed/art-open')).toMatchObject({
      state: 'reserved',
      reservedUntil: future,
      blobStatePk: blobStatePk(WORKSPACE_ID, 'reserved'),
    })
  })

  it('never turns a row that is already live back into a reservation', async () => {
    await handler()

    // Its artifact row still says `pending`, so this pass would have written a
    // reservation — and a reservation is a row whose whole purpose is to be
    // collected. Yielding to what is there is the only safe answer.
    expect(await blob('obj-b', 'committed/art-claimed')).toMatchObject({ state: 'live' })
  })

  it('writes nothing the second time, and says so', async () => {
    const first = await handler()
    const before = (await rows('ObjectBlob')).length

    await forgetProgress()
    const second = await handler()

    expect(first.complete).toBe(true)
    expect(second.complete).toBe(true)

    // Every write is a conditional put or a computed set, never an add of a
    // delta, so a row visited twice is a row written once.
    expect((await rows('ObjectBlob')).length).toBe(before)
    const wrote = second.written as Record<string, number>
    expect(wrote.revisions).toBe(0)
    expect(wrote.artifacts).toBe(0)
    // And the counts are recomputed rather than adjusted, so a second recount
    // lands on the same number.
    expect(Number((await statOf('topic:alpha'))?.count)).toBe(2)
    expect(Number((await pairOf('topic:alpha|topic:beta'))?.count)).toBe(2)
  })

  it('does nothing at all once the flag is up', async () => {
    await handler()
    const again = await handler()

    expect(again.complete).toBe(true)
    expect(again.written).toBe(0)
  })
})

describe.skipIf(!available)('rebuilding the vocabulary', () => {
  beforeEach(async () => {
    if (available) await forgetProgress()
  })

  it('counts what is actually carried, and removes what is not carried at all', async () => {
    await handler()

    // Two objects carry it; the row said ninety-nine.
    expect(Number((await statOf('topic:alpha'))?.count)).toBe(2)
    expect(Number((await statOf('project:x'))?.count)).toBe(1)
    // The row is rebuilt rather than corrected, so the keys derived from it move
    // with the count.
    expect((await statOf('topic:alpha'))?.lastUsedAt).toBe('2026-08-27T00:00:00.000Z')
    expect((await statOf('topic:alpha'))?.tagNamespacePk).toBe(`WS#${WORKSPACE_ID}#NS#topic`)

    // A tag nothing carries and a tag that reached zero are the same thing seen
    // from here, and the best-effort updates could remove neither.
    expect(await statOf('topic:gone')).toBeUndefined()
    expect(await statOf('topic:zero')).toBeUndefined()

    // A pair counts the objects carrying both, which is an intersection and not
    // a tally anybody kept.
    expect(Number((await pairOf('topic:alpha|topic:beta'))?.count)).toBe(2)
    expect(await pairOf('topic:gone|topic:zero')).toBeUndefined()
  })

  it('recounts under the marks of the pass that wrote them, not its own', async () => {
    await handler()

    // A recount restarted on its own would mint a fresh generation, find every
    // mark stale and delete the whole vocabulary. It has to adopt the marking
    // pass's generation instead.
    await db.send(
      new DeleteCommand({ TableName: tableName('BackfillState', suffix), Key: { phase: 'tags' } }),
    )
    await db.send(
      new DeleteCommand({
        TableName: tableName('BackfillState', suffix),
        Key: { phase: BACKFILL_COMPLETE_PHASE },
      }),
    )
    await handler()

    expect(Number((await statOf('topic:alpha'))?.count)).toBe(2)
    expect(Number((await statOf('project:x'))?.count)).toBe(1)
  })
})

describe.skipIf(!available)('the flag, and what it is worth', () => {
  beforeEach(async () => {
    if (available) await forgetProgress()
  })

  it('refuses to raise the flag while anything is still unnamed', async () => {
    // A pass that resumed past the beginning of the table, which is what a
    // cursor saved by a run that died looks like — except that here it names a
    // row nothing has written yet.
    await put('BackfillState', {
      phase: 'artifacts',
      generation: 'interrupted',
      cursor: { artifactId: 'art-committed' },
      updatedAt: past,
    })
    await db.send(
      new DeleteCommand({
        TableName: tableName('ObjectBlob', suffix),
        Key: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, 'obj-a'),
          s3Key: 'committed/art-committed',
        },
      }),
    )

    const result = await handler()

    // The verifying passes ask about the whole of two tables, which is why the
    // passes that write the rows cannot make this claim themselves.
    expect(result.complete).toBe(false)
    expect(Number(result.missing)).toBeGreaterThan(0)
    expect(
      (await rows('BackfillState')).find((row) => row.phase === BACKFILL_COMPLETE_PHASE),
    ).toBeUndefined()
  })

  it('raises it once a clean run finds nothing missing', async () => {
    const result = await handler()

    expect(result.complete).toBe(true)
    expect(Number(result.missing)).toBe(0)
    expect(
      (await rows('BackfillState')).find((row) => row.phase === BACKFILL_COMPLETE_PHASE)?.finishedAt,
    ).toBeTruthy()
  })
})
