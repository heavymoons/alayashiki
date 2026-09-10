import { ScanCommand } from '@aws-sdk/client-dynamodb'
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  BACKFILL_COMPLETE_PHASE,
  FINDING_INDEX_COMPLETE_PHASE,
  WORKSPACE_ID,
} from '../../shared/constants'
import { blobStatePk, findingCurrentPk, tagPk, tagSk, workspaceObjectId } from '../../shared/keys'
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
type Runner = (deadline: number) => Promise<Record<string, unknown>>

let handler: Handler
let runBackfill: Runner
let runFindingIndexBackfill: Runner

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

/** Through the document client, so the nested row progress is a plain object. */
const stateOf = async (phase: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('BackfillState', suffix),
      Key: { phase },
      ConsistentRead: true,
    }),
  )
  return Item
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

const findingRow = async (objectId: string, anchor: string, type: string, subject: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('FindingCurrent', suffix),
      Key: { findingPk: findingCurrentPk(WORKSPACE_ID, anchor, type, subject), objectId },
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
  ;({ handler, runBackfill, runFindingIndexBackfill } = (await import('./handler')) as never)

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

  /*
   * Findings as they were left before anything maintained an index of them.
   *
   * Written by hand, and here that is not a shortcut but the case itself: what
   * this pass is for is rows that were laid down when nothing wrote a
   * `FindingCurrent` row, and there is no way to produce one through the
   * handlers any more. The `tags` list on the object is what the pass's own
   * condition reads, so the fixture carries it exactly as a write leaves it.
   */
  for (const note of [
    { objectId: 'note-current', tags: ['repo:one', 'repo:two', 'type:research', 'status:current', 'subject:rollout'] },
    { objectId: 'note-retired', tags: ['repo:one', 'type:research', 'status:superseded', 'subject:rollout'] },
    { objectId: 'note-unlabelled', tags: ['repo:one', 'type:decision', 'status:current'] },
    { objectId: 'note-gone', tags: [], was: ['repo:one', 'type:research', 'status:current', 'subject:rollout'] },
    // Tag rows saying current beside an object whose own list says otherwise.
    // The pass decides from the list, because the list is what its condition
    // can read — deciding from one source and checking another is how a row
    // gets written for a finding that has already been retired.
    {
      objectId: 'note-drifted',
      tags: ['repo:one', 'type:research', 'status:superseded', 'subject:drift'],
      rows: ['repo:one', 'type:research', 'status:current', 'subject:drift'],
    },
  ]) {
    await put('Object', {
      workspaceId: WORKSPACE_ID,
      objectId: note.objectId,
      kind: 'note',
      title: note.objectId,
      currentRevisionId: `${note.objectId}-rev-1`,
      tags: note.tags,
      createdAt: past,
      updatedAt: past,
      ...(note.was ? { deletedAt: past } : {}),
    })
    for (const tag of note.rows ?? note.tags) await tagRow(note.objectId, tag, past)
  }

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
    const wrote = (second.blobs as Record<string, unknown>).written as Record<string, number>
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
    // Both halves, each answering for its own flag: one repair reporting
    // nothing to do says nothing about the other.
    expect((again.blobs as Record<string, unknown>).written).toBe(0)
    expect((again.findings as Record<string, unknown>).written).toBe(0)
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
    expect(Number((result.blobs as Record<string, unknown>).missing)).toBeGreaterThan(0)
    expect(
      (await rows('BackfillState')).find((row) => row.phase === BACKFILL_COMPLETE_PHASE),
    ).toBeUndefined()
  })

  it('raises it once a clean run finds nothing missing', async () => {
    const result = await handler()

    expect(result.complete).toBe(true)
    expect(Number((result.blobs as Record<string, unknown>).missing)).toBe(0)
    expect(
      (await rows('BackfillState')).find((row) => row.phase === BACKFILL_COMPLETE_PHASE)?.finishedAt,
    ).toBeTruthy()
  })
})

describe.skipIf(!available)('a budget that keeps running out', () => {
  /** The most topic tags one object may carry, and therefore the most pairs: 780 of them. */
  const topics = Array.from({ length: 40 }, (_, i) => `topic:t${String(i).padStart(2, '0')}`)

  beforeAll(async () => {
    if (!available) return
    await put('Object', {
      workspaceId: WORKSPACE_ID,
      objectId: 'obj-wide',
      kind: 'note',
      title: 'wide',
      currentRevisionId: 'obj-wide-rev-1',
      createdAt: past,
      updatedAt: past,
    })
    for (const topic of topics) await tagRow('obj-wide', topic, '2026-08-27T00:00:00.000Z')
  })

  beforeEach(async () => {
    if (available) await forgetProgress()
  })

  it('moves on every invocation, however little time it has', async () => {
    const expired = () => Date.now() - 1

    const first = await runBackfill(expired())

    // It stops inside the very first pass, having done one row of it. A budget
    // looked at only between pages would have run that whole pass to the end —
    // the revisions fit in a single page — and then several more, spending an
    // invocation it had already been told it did not have.
    expect(first.complete).toBe(false)
    expect(first.phase).toBe('revisions')

    // A whole page before the budget is looked at was the bug: one object in
    // this fixture is up to 780 sequential writes, so a page of two hundred is
    // work no invocation can finish — and with the place saved per page rather
    // than per row, every run redid the same page and got no further.
    const stopped = (await rows('BackfillState')).find((row) => row.phase === 'revisions')
    expect(stopped?.finishedAt).toBeUndefined()
    expect(stopped?.cursor).toBeTruthy()
  })

  it('still finishes, one starved invocation at a time', async () => {
    let result: Record<string, unknown> = { complete: false }
    let invocations = 0

    // Deliberately far too small to finish anything, and repeated. Termination
    // is the property: each call completes the row it is on before looking at
    // the clock, so progress is at least one row however short the budget.
    while (!result.complete && invocations < 4000) {
      result = await runBackfill(Date.now() - 1)
      invocations += 1
    }

    expect(result.complete).toBe(true)
    // Every pair of the forty topics, counted from the one object carrying both.
    expect(Number((await pairOf('topic:t00|topic:t01'))?.count)).toBe(1)
    expect(Number((await pairOf('topic:t38|topic:t39'))?.count)).toBe(1)
    expect((await rows('TagPair')).filter((row) => String(row.pair).startsWith('topic:t'))).toHaveLength(
      (topics.length * (topics.length - 1)) / 2,
    )
  }, 120_000)
})

describe.skipIf(!available)('a tag written while the backfill is walking', () => {
  beforeEach(async () => {
    if (available) await forgetProgress()
  })

  it('keeps a row the marking pass could not have seen', async () => {
    // The marking pass finishes, and only then does an ordinary writer create a
    // tag. It writes the `ObjectTag` row and the `TagStat` row; nothing tells it
    // to leave a mark, because marks belong to a repair it knows nothing about.
    // A row at a time, stopping the moment the marking pass is done and before
    // the pass that reads its marks has seen anything.
    let seenPassed = false
    for (let i = 0; i < 500 && !seenPassed; i += 1) {
      await runBackfill(Date.now() - 1)
      seenPassed = Boolean(
        (await rows('BackfillState')).find((row) => row.phase === 'tags-seen')?.finishedAt,
      )
    }
    expect(seenPassed).toBe(true)

    await tagRow('obj-a', 'topic:latecomer', new Date().toISOString())
    await put('TagStat', {
      workspaceId: WORKSPACE_ID,
      tag: 'topic:latecomer',
      count: 1,
      lastUsedAt: new Date().toISOString(),
    })

    while (!(await handler()).complete) {
      /* to the end */
    }

    // Deleting it would take the tag out of every listing while its `ObjectTag`
    // row sat there untouched — and nothing would repair it, because once the
    // flag is up the backfill does nothing at all.
    expect(await statOf('topic:latecomer')).toBeTruthy()
    expect(Number((await statOf('topic:latecomer'))?.count)).toBe(1)
  }, 120_000)
})

describe.skipIf(!available)('a tag many objects carry', () => {
  /**
   * More carriers than one page of them, which is what it takes to see the
   * inside of a row at all. Nothing caps how many objects carry a tag, so this
   * is the shape that has no ceiling in production — the forty-tag fixture
   * fixes the *width* of one object and leaves every tag on exactly one.
   */
  const crowd = 120
  const objectIds = Array.from({ length: crowd }, (_, i) => `obj-crowd-${String(i).padStart(3, '0')}`)

  beforeAll(async () => {
    if (!available) return
    for (const objectId of objectIds) {
      await put('Object', {
        workspaceId: WORKSPACE_ID,
        objectId,
        kind: 'note',
        title: objectId,
        currentRevisionId: `${objectId}-rev-1`,
        createdAt: past,
        updatedAt: past,
      })
      await tagRow(objectId, 'topic:crowd-a', '2026-08-27T00:00:00.000Z')
      await tagRow(objectId, 'topic:crowd-b', '2026-08-27T00:00:00.000Z')
    }
  }, 120_000)

  beforeEach(async () => {
    if (available) await forgetProgress()
  })

  it('stops inside the row, carries the count across, and lands on the right number', async () => {
    const paused: string[] = []
    let result: Record<string, unknown> = { complete: false }
    let invocations = 0

    while (!result.complete && invocations < 8000) {
      result = await runBackfill(Date.now() - 1)
      invocations += 1
      const phase = String(result.phase ?? '')
      if (phase === 'tags' || phase === 'pairs') {
        const row = (await stateOf(phase))?.row as { key?: string; cursor?: unknown } | undefined
        if (row?.key && row.cursor && !paused.includes(String(row.key))) paused.push(String(row.key))
      }
    }
    expect(result.complete).toBe(true)

    // The walk over a tag's carriers reads to exhaustion or it does not. Read to
    // exhaustion, a popular enough tag never reaches the point where its place
    // could be written, and every invocation starts that row again from nothing.
    expect(paused).toContain('topic:crowd-a')
    expect(paused).toContain('topic:crowd-b')
    expect(paused).toContain('topic:crowd-a|topic:crowd-b')

    // Restarted from nothing the count would be short by every page but the
    // last; carried twice it would be long. Exactly the carriers is what says
    // the tally crossed the invocations intact.
    expect(Number((await statOf('topic:crowd-a'))?.count)).toBe(crowd)
    expect(Number((await statOf('topic:crowd-b'))?.count)).toBe(crowd)
    expect(Number((await pairOf('topic:crowd-a|topic:crowd-b'))?.count)).toBe(crowd)
  }, 300_000)
})

/**
 * The second repair: a row for every finding that is current now.
 *
 * It is a campaign of its own rather than two more phases on the first one's
 * list, and that is the property most worth pinning here. `runBackfill` does
 * nothing at all once `complete` is up, and that flag is already up wherever
 * the `ObjectBlob` repair finished — so phases appended to it would never run
 * while the flag they gate went on saying everything was done.
 */
describe.skipIf(!available)('a row for every finding that is current', () => {
  beforeEach(async () => {
    if (available) await forgetProgress()
  })

  it('writes one row per anchor for a current finding, and none for what is not one', async () => {
    const result = await runFindingIndexBackfill(Date.now() + 60_000)
    expect(result.complete).toBe(true)

    // One row per anchor: the intersection of those partitions is what decides a
    // retirement, so a finding about two things has to be in both.
    expect(await findingRow('note-current', 'repo:one', 'research', 'rollout')).toBeTruthy()
    expect(await findingRow('note-current', 'repo:two', 'research', 'rollout')).toBeTruthy()

    // Filed under the empty subject, which is how a finding written before the
    // field existed can be named back to a caller at all.
    expect(await findingRow('note-unlabelled', 'repo:one', 'decision', '')).toBeTruthy()

    // Superseded is not current, and a tombstone is not anything.
    expect(await findingRow('note-retired', 'repo:one', 'research', 'rollout')).toBeUndefined()
    expect(await findingRow('note-gone', 'repo:one', 'research', 'rollout')).toBeUndefined()
  })

  it('writes no row for a finding the object itself no longer claims', async () => {
    const result = await runFindingIndexBackfill(Date.now() + 60_000)

    // One source, and it is the one the condition on the write can read. The
    // writers are deployed before this runs, so a finding retired between the
    // walk reading it and the write landing would have had its row deleted
    // before the row existed — and nothing afterwards ever looks again.
    expect(await findingRow('note-drifted', 'repo:one', 'research', 'drift')).toBeUndefined()
    // And the re-scan agrees with the writer rather than raising `missing` on
    // a row it had itself decided not to write.
    expect(result.complete).toBe(true)
  })

  it('writes nothing the second time', async () => {
    await runFindingIndexBackfill(Date.now() + 60_000)
    const before = (await rows('FindingCurrent')).length

    await forgetProgress()
    const second = await runFindingIndexBackfill(Date.now() + 60_000)

    // A conditional put that yields to whatever is there, so a row visited twice
    // is a row written once — which is what makes running it again free.
    expect(second.complete).toBe(true)
    expect((second.written as Record<string, number>).findings).toBe(0)
    expect((await rows('FindingCurrent')).length).toBe(before)
  })

  it('refuses to raise its flag while a finding is still unindexed', async () => {
    // No rows, and a writing pass that believes it is done — which is what a
    // re-scan is for. The claim the flag stands on is about the whole of a
    // table, and the pass that writes the rows cannot make it about itself.
    for (const row of await rows('FindingCurrent')) {
      await db.send(
        new DeleteCommand({
          TableName: tableName('FindingCurrent', suffix),
          Key: { findingPk: String(row.findingPk), objectId: String(row.objectId) },
        }),
      )
    }
    await put('BackfillState', {
      phase: 'findings',
      generation: 'interrupted',
      finishedAt: past,
      updatedAt: past,
    })

    const result = await runFindingIndexBackfill(Date.now() + 60_000)
    expect(result.complete).toBe(false)
    expect(Number(result.missing)).toBeGreaterThan(0)
    expect(await stateOf(FINDING_INDEX_COMPLETE_PHASE)).toBeUndefined()

    // And the one answer an operator acts on says so too. "Invoke it until it
    // says complete" has to mean both repairs once there are two, or somebody
    // stops at the first `true` and leaves the second one half done behind a
    // gate that stays shut.
    const both = await handler()
    expect(both.complete).toBe(false)
    expect((both.blobs as Record<string, unknown>).complete).toBe(true)
    expect((both.findings as Record<string, unknown>).complete).toBe(false)
  }, 120_000)

  it('does not let one repair raise the other one\u2019s flag', async () => {
    // The whole reason for a second completion row. A deployment that finished
    // the blob repair long ago has `complete` up and would never run a phase
    // appended to that list — so this flag is raised only by the pass that
    // verified this relation, and neither answers for the other.
    await runBackfill(Date.now() + 60_000)
    expect(await stateOf(BACKFILL_COMPLETE_PHASE)).toBeTruthy()
    expect(await stateOf(FINDING_INDEX_COMPLETE_PHASE)).toBeUndefined()

    await runFindingIndexBackfill(Date.now() + 60_000)
    expect(await stateOf(FINDING_INDEX_COMPLETE_PHASE)).toBeTruthy()
    // The blob repair walks the whole of two tables, which is more than the
    // default five seconds allows for on a loaded machine.
  }, 120_000)
})
