import { DynamoDBDocumentClient, BatchWriteCommand, GetCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import {
  DRIVE_PAGE_SIZE,
  MAX_CONTEXT_ANCHORS,
  MAX_DRIVE_PAGES,
  OPEN_TASKS_SHOWN,
  WORKSPACE_ID,
} from '../../shared/constants'
import type { TaskStatus } from '../../shared/constants'
import { workLogTag } from '../../shared/decisions'
import {
  kindTitlePk,
  kindUpdatedPk,
  kindUpdatedSk,
  normalizeName,
  statusDuePk,
  statusDueSk,
  tagPk,
  tagSk,
  workspaceObjectId,
  wsUpdatedPk,
  wsUpdatedSk,
} from '../../shared/keys'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * What a write that ends a phase says about the tasks it did not close.
 *
 * The whole point is that finishing stops being a second act nobody performs,
 * so the properties worth pinning are the ones an agent would be misled by:
 * that an anchor set is a union rather than an intersection, that the three
 * shown are the newest three of everything rather than the newest three of
 * whatever survived one stream, and that "there is nothing more" is only ever
 * said after something was actually read to its end.
 *
 * Against a real DynamoDB because every one of those lives in the difference
 * between an index page and a returned row.
 */
const suffix = `open${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler
let proxy: DdbProxy

const member = 'member-1'
const identity = { sub: member }

type OpenTask = { objectId: string; title: string; status: string }
type Written = { objectId: string; openTasks?: OpenTask[]; moreOpenTasks?: boolean }

const write = (fieldName: string, args: Record<string, unknown>) =>
  handler({ typeName: 'Mutation', fieldName, arguments: args, identity }) as unknown as Promise<Written>

const ids = (result: Written) => (result.openTasks ?? []).map((task) => task.objectId)

/**
 * What a fixture really holds, read back rather than assumed.
 *
 * The hazard of a hand-seeded row is that it is not the row the test thinks it
 * is: a status typed wrong or an anchor misspelt turns "nothing came back
 * because the budget ran out" into "nothing came back because there was nothing
 * there", and the assertion cannot tell those apart. So the tests that rest on
 * a fixture holding something check that it does.
 */
const seeded = async (objectId: string) => {
  const object = await db.send(
    new GetCommand({
      TableName: tableName('Object', suffix),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  const facet = await db.send(
    new GetCommand({
      TableName: tableName('TaskFacet', suffix),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  return {
    kind: object.Item?.kind as string | undefined,
    tags: (object.Item?.tags ?? []) as string[],
    status: facet.Item?.status as string | undefined,
  }
}

/**
 * A row written the way the handlers write one, without going through them.
 *
 * The same builders `createObject` uses — the probe below compares a seeded row
 * against a really created one attribute by attribute, because a fixture that
 * writes a shape production does not is a test that proves nothing.
 *
 * `updatedAt` is chosen rather than taken from a clock. Ordering is the whole
 * subject here, and two objects created in the same millisecond sort by a
 * random id, which is a test that fails on a fast machine.
 */
type Seed = {
  objectId: string
  kind: 'note' | 'task'
  title: string
  tags: string[]
  updatedAt: string
  status?: TaskStatus
  deleted?: boolean
  /** A task written without the status row every write path creates with it. */
  noFacet?: boolean
}

const objectItem = (seed: Seed) => ({
  workspaceId: WORKSPACE_ID,
  objectId: seed.objectId,
  kind: seed.kind,
  title: seed.title,
  normalizedTitle: normalizeName(seed.title),
  currentRevisionId: `${seed.objectId}-initial`,
  snippet: seed.title,
  createdByActorId: member,
  lastEditedByActorId: member,
  tags: seed.tags,
  createdAt: seed.updatedAt,
  updatedAt: seed.updatedAt,
  ...(seed.deleted ? { deletedAt: seed.updatedAt } : {}),
  wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID),
  wsUpdatedSk: wsUpdatedSk(seed.updatedAt, seed.objectId),
  kindUpdatedPk: kindUpdatedPk(WORKSPACE_ID, seed.kind),
  kindUpdatedSk: kindUpdatedSk(seed.updatedAt, seed.objectId),
  kindTitlePk: kindTitlePk(WORKSPACE_ID, seed.kind),
  __typename: 'Object',
})

const tagItems = (seed: Seed) =>
  seed.tags.map((tag) => ({
    workspaceObjectId: workspaceObjectId(WORKSPACE_ID, seed.objectId),
    tag,
    workspaceId: WORKSPACE_ID,
    objectId: seed.objectId,
    tagPk: tagPk(WORKSPACE_ID, tag),
    tagSk: tagSk(seed.updatedAt, seed.objectId),
    updatedAt: seed.updatedAt,
    __typename: 'ObjectTag',
  }))

const facetItem = (seed: Seed) => ({
  workspaceId: WORKSPACE_ID,
  objectId: seed.objectId,
  status: seed.status,
  statusDuePk: statusDuePk(WORKSPACE_ID, seed.status as TaskStatus),
  statusDueSk: statusDueSk(undefined, seed.updatedAt, 0, seed.objectId),
  __typename: 'TaskFacet',
})

const writeAll = async (table: string, items: Record<string, unknown>[]) => {
  for (let i = 0; i < items.length; i += 25) {
    await db.send(
      new BatchWriteCommand({
        RequestItems: { [table]: items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) },
      }),
    )
  }
}

const seed = async (seeds: readonly Seed[]) => {
  await writeAll(tableName('Object', suffix), seeds.map(objectItem))
  await writeAll(tableName('ObjectTag', suffix), seeds.flatMap(tagItems))
  const tasks = seeds.filter((s) => s.kind === 'task' && !s.noFacet)
  if (tasks.length > 0) await writeAll(tableName('TaskFacet', suffix), tasks.map(facetItem))
}

/** Real instants a second apart, so that "newest first" sorts as text the way it reads. */
const at = (rank: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + rank * 1000).toISOString()

const machine = [`userId:${member}`]

// --- Fixture: two anchors, and a task under only one of them -----------------

/**
 * The case an intersection loses.
 *
 * A finding filed under a repo and a pull request sits beside a task carrying
 * only the repo tag. That is the ordinary shape of the work, not a corner of
 * it, and requiring every anchor drops exactly the task most likely to be the
 * one the finding finished.
 */
const OR_A = 'repo:or-a'
const OR_B = 'url:https://example.invalid/or-b'
const union: Seed[] = [
  { objectId: 'or-both', kind: 'task', title: 'under both', updatedAt: at(11), status: 'waiting', tags: [OR_A, OR_B, ...machine] },
  { objectId: 'or-only-a', kind: 'task', title: 'under a alone', updatedAt: at(10), status: 'next', tags: [OR_A, 'context:agent', ...machine] },
  { objectId: 'or-only-b', kind: 'task', title: 'under b alone', updatedAt: at(9), status: 'inbox', tags: [OR_B, ...machine] },
  // Below the three, and each excluded for a reason of its own: nothing here
  // may turn "there are exactly three" into "there might be more".
  { objectId: 'or-note', kind: 'note', title: 'a finding', updatedAt: at(8), tags: [OR_A, 'type:research', 'status:current', ...machine] },
  { objectId: 'or-gone', kind: 'task', title: 'deleted', updatedAt: at(7), status: 'next', deleted: true, tags: [OR_A, ...machine] },
  { objectId: 'or-done', kind: 'task', title: 'finished', updatedAt: at(6), status: 'done', tags: [OR_B, ...machine] },
]

// --- Fixture: the newest three are not the newest three of one stream --------

/**
 * One anchor whose newest rows are notes, beside one whose are tasks.
 *
 * Cutting each stream to three *driving rows* and filtering afterwards throws
 * away this anchor's tasks entirely, and the answer becomes the second
 * anchor's three — which is a list that looks right and is missing the newest
 * task in the workspace.
 */
const MRG_A = 'repo:mrg-a'
const MRG_B = 'repo:mrg-b'
const merged: Seed[] = [
  { objectId: 'mrg-a-n0', kind: 'note', title: 'a-n0', updatedAt: at(60), tags: [MRG_A, ...machine] },
  { objectId: 'mrg-a-n1', kind: 'note', title: 'a-n1', updatedAt: at(59), tags: [MRG_A, ...machine] },
  { objectId: 'mrg-a-n2', kind: 'note', title: 'a-n2', updatedAt: at(58), tags: [MRG_A, ...machine] },
  { objectId: 'mrg-a-t0', kind: 'task', title: 'a-t0', updatedAt: at(57), status: 'next', tags: [MRG_A, ...machine] },
  { objectId: 'mrg-b-t0', kind: 'task', title: 'b-t0', updatedAt: at(56), status: 'next', tags: [MRG_B, ...machine] },
  { objectId: 'mrg-b-t1', kind: 'task', title: 'b-t1', updatedAt: at(55), status: 'waiting', tags: [MRG_B, ...machine] },
  { objectId: 'mrg-b-t2', kind: 'task', title: 'b-t2', updatedAt: at(54), status: 'next', tags: [MRG_B, ...machine] },
  { objectId: 'mrg-b-t3', kind: 'task', title: 'b-t3', updatedAt: at(53), status: 'someday', tags: [MRG_B, ...machine] },
  { objectId: 'mrg-a-t1', kind: 'task', title: 'a-t1', updatedAt: at(52), status: 'next', tags: [MRG_A, ...machine] },
]

// --- Fixture: nothing matches before the page budget runs out ----------------

const DEEP = 'repo:deep-open'
const deep: Seed[] = [
  ...Array.from({ length: MAX_DRIVE_PAGES * DRIVE_PAGE_SIZE + 50 }, (_, i) => ({
    objectId: `deep-note-${String(i).padStart(4, '0')}`,
    kind: 'note' as const,
    title: `deep-note-${i}`,
    updatedAt: at(1000 + i),
    tags: [DEEP, ...machine],
  })),
  { objectId: 'deep-task', kind: 'task', title: 'past the budget', updatedAt: at(1), status: 'next', tags: [DEEP, ...machine] },
]

// --- Fixture: an anchor with nothing open under it --------------------------

const QUIET = 'repo:quiet'
const quiet: Seed[] = [
  { objectId: 'quiet-note', kind: 'note', title: 'only a finding', updatedAt: at(20), tags: [QUIET, 'type:research', 'status:current', ...machine] },
  { objectId: 'quiet-done', kind: 'task', title: 'closed already', updatedAt: at(19), status: 'done', tags: [QUIET, ...machine] },
]

// --- Fixture: an anchor as a person types it, beside the tag it is stored as -

/**
 * A pull request URL with the owner's name capitalised, which is how GitHub
 * prints it and how a caller passes it.
 *
 * Every tag reaches storage case-folded, so the row is the lowercase one. An
 * anchor driven raw reads a partition that has never existed — and an empty
 * partition ends at once, so the merge reports itself exhausted and the answer
 * becomes "nothing is open here", stated as a fact.
 */
const TYPED = 'url:https://github.com/HeavyMoons/alayashiki/pull/39'
const STORED = 'url:https://github.com/heavymoons/alayashiki/pull/39'
const cased: Seed[] = [
  { objectId: 'cased-task', kind: 'task', title: 'open under the stored form', updatedAt: at(35), status: 'next', tags: [STORED, ...machine] },
]

// --- Fixture: a task whose status row is not there ---------------------------

const BROKEN = 'repo:broken'
const broken: Seed[] = [
  { objectId: 'broken-task', kind: 'task', title: 'no status row', updatedAt: at(30), status: 'next', noFacet: true, tags: [BROKEN, ...machine] },
]

// --- What a project-only record_progress should reach ------------------------

const PROJECT = 'opentasks-project'

/**
 * A project name the two project-tag functions disagree about.
 *
 * `workLogTag` folds the whole string, so the space after the colon becomes a
 * hyphen and the tag is `repo:-foo-bar`. `captureProjectTag` splits on the
 * first colon and trims, so `capture` files the line under `repo:foo-bar`. An
 * ordinary name hides the difference; this one does not, which is the point of
 * choosing it.
 */
const CAPTURED_PROJECT = 'Repo: Foo Bar'

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(env)
  // The handler builds its client at import, so the proxy has to be the
  // endpoint before that. `db` above talks to the real one, so the fixtures are
  // never counted as the handler's reads.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  ;({ handler } = (await import('./handler')) as never)

  await db.send(
    new BatchWriteCommand({
      RequestItems: {
        [tableName('Member', suffix)]: [
          {
            PutRequest: {
              Item: {
                workspaceId: WORKSPACE_ID,
                memberId: member,
                role: 'admin',
                status: 'active',
                createdAt: at(0),
                updatedAt: at(0),
              },
            },
          },
        ],
        [tableName('Workspace', suffix)]: [
          {
            PutRequest: {
              Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now' },
            },
          },
        ],
      },
    }),
  )

  await seed([...union, ...merged, ...deep, ...quiet, ...cased, ...broken])
}, 300_000)

afterEach(() => {
  proxy.onRequest = undefined
})

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await dropTables(client, suffix)
})

const finding = (anchors: string[], subject: string) =>
  write('recordFinding', {
    anchors,
    type: 'research',
    title: `about ${subject}`,
    content: 'what was concluded',
    holds: 'here',
    subject,
  })

describe.skipIf(!available)('the fixtures are the shape the handlers write', () => {
  it('seeds an object row with the attributes a real write puts on one', async () => {
    // If `createObject` grows a key and these do not, every assertion below is
    // made against a shape production does not have — and it would pass.
    const created = await write('createObject', {
      kind: 'note',
      title: 'shape probe',
      content: 'x',
      tags: ['repo:shape'],
    })
    const real = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: created.objectId },
        ConsistentRead: true,
      }),
    )
    const seeded = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: 'or-both' },
        ConsistentRead: true,
      }),
    )
    expect(Object.keys(seeded.Item ?? {}).sort()).toEqual(Object.keys(real.Item ?? {}).sort())
  })

  it('seeds a status row a task write would leave behind', async () => {
    const created = await write('createObject', {
      kind: 'task',
      title: 'facet probe',
      content: 'x',
      tags: ['repo:shape'],
      status: 'next',
    })
    const real = await db.send(
      new GetCommand({
        TableName: tableName('TaskFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: created.objectId },
        ConsistentRead: true,
      }),
    )
    const seeded = await db.send(
      new GetCommand({
        TableName: tableName('TaskFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: 'or-only-a' },
        ConsistentRead: true,
      }),
    )
    expect(Object.keys(seeded.Item ?? {}).sort()).toEqual(Object.keys(real.Item ?? {}).sort())
  })
})

describe.skipIf(!available)('the anchors a phase was filed under', () => {
  it('answers with a task carrying only one of them', async () => {
    const result = await finding([OR_A, OR_B], 'the union')
    // Under an intersection `or-only-a` and `or-only-b` both disappear and this
    // reads as one task, which is the answer the old tag drive would give.
    expect(ids(result)).toEqual(['or-both', 'or-only-a', 'or-only-b'])
  })

  it('counts a task under both anchors once', async () => {
    const result = await finding([OR_A, OR_B], 'the dedupe')
    expect(ids(result).filter((id) => id === 'or-both')).toHaveLength(1)
  })

  it('leaves out what is finished, deleted, or not a task at all', async () => {
    const result = await finding([OR_A, OR_B], 'the exclusions')
    expect(ids(result)).not.toContain('or-done')
    expect(ids(result)).not.toContain('or-gone')
    expect(ids(result)).not.toContain('or-note')
  })

  it('says there is nothing more when the streams ended without a fourth', async () => {
    const result = await finding([OR_A, OR_B], 'the end of it')
    // A note and a tombstone below the three are read and rejected, and neither
    // is an open task — so the answer really is all of them.
    expect(result.moreOpenTasks).toBe(false)
  })

  it('cuts to the newest three of everything, not the newest three of one stream', async () => {
    const result = await finding([MRG_A, MRG_B], 'the merge')
    // `mrg-a-t0` is the newest open task in the workspace and it sits under
    // three notes. A stream cut to three driving rows before filtering never
    // reaches it, and the answer becomes b-t0, b-t1, b-t2.
    expect(ids(result)).toEqual(['mrg-a-t0', 'mrg-b-t0', 'mrg-b-t1'])
    expect(result.openTasks).toHaveLength(OPEN_TASKS_SHOWN)
  })

  it('says there is more when a fourth open task was actually met', async () => {
    const result = await finding([MRG_A, MRG_B], 'the fourth')
    expect(result.moreOpenTasks).toBe(true)
  })

  it('says there is more when the page budget ran out first', async () => {
    // The fixture has to really hold an open task under this anchor, below the
    // ten pages the merge may read. Without this the assertion below would pass
    // just as happily against an anchor holding nothing at all.
    const buried = await seeded('deep-task')
    expect({ kind: buried.kind, status: buried.status, anchored: buried.tags.includes(DEEP) }).toEqual({
      kind: 'task',
      status: 'next',
      anchored: true,
    })

    const result = await finding([DEEP], 'the budget')
    // Nothing matched in ten pages, and the task below them was never reached.
    // "None found" and "none there" are different statements, and only the
    // second one may be made here.
    expect(result.openTasks).toBeUndefined()
    expect(result.moreOpenTasks).toBe(true)
  })

  it('leaves the fields out entirely when nothing is open', async () => {
    // And the anchor really has tasks under it — closed ones. An empty answer
    // from a misspelt anchor would look identical.
    const closed = await seeded('quiet-done')
    expect({ kind: closed.kind, status: closed.status, anchored: closed.tags.includes(QUIET) }).toEqual({
      kind: 'task',
      status: 'done',
      anchored: true,
    })

    const result = await finding([QUIET], 'the quiet anchor')
    // An empty list under a heading is a thing to read past. Absence is not.
    expect(result.openTasks).toBeUndefined()
    expect(result.moreOpenTasks).toBeUndefined()
  })

  it('counts a task whose status row is missing as one it could not rule out', async () => {
    // The object is there and the status row is not, which is exactly the state
    // this is about — a broken row rather than an absent one.
    const half = await seeded('broken-task')
    expect({ kind: half.kind, anchored: half.tags.includes(BROKEN), status: half.status }).toEqual({
      kind: 'task',
      anchored: true,
      status: undefined,
    })

    const result = await finding([BROKEN], 'the broken row')
    // `find_context` refuses the whole answer here. This one cannot — the write
    // it is replying to has already happened — so the row is left out of the
    // list and kept out of the claim that there is nothing more.
    expect(result.openTasks).toBeUndefined()
    expect(result.moreOpenTasks).toBe(true)
  })

  it('drives on the form the tags are stored in, not the form they were typed in', async () => {
    // The fixture holds the stored, folded form — which is the only form a
    // write can produce.
    const row = await seeded('cased-task')
    expect({ status: row.status, tags: row.tags.includes(STORED) }).toEqual({ status: 'next', tags: true })

    const result = await finding([TYPED], 'the typed anchor')
    // Driven raw, this reads an empty partition, ends at once, and answers
    // `moreOpenTasks: false` — "nothing is open under this anchor", said about
    // an anchor it never looked under.
    expect(ids(result)).toEqual(['cased-task'])
  })

  it('cannot rule out anchors it was given but had no head for', async () => {
    const extra = Array.from({ length: MAX_CONTEXT_ANCHORS }, (_, i) => `repo:extra-${i}`)
    // Through the log rather than through a finding. `record_finding` now
    // refuses more than `MAX_CONTEXT_ANCHORS` outright — retirement reads one
    // partition per anchor and writes one row per anchor, so the cap it always
    // showed for reading now bounds writing too — and this property is about
    // `openTasksUnder`, which is reached by both.
    const result = (await write('recordProgress', {
      project: PROJECT,
      summary: 'the overflow',
      anchors: [OR_A, OR_B, ...extra],
    })) as Written
    // Past the cap the merge cannot hold a head for every stream, so the
    // anchors beyond it are not read — and an unread anchor is not an empty one.
    expect(result.moreOpenTasks).toBe(true)
  })
})

describe.skipIf(!available)('a log entry, and what is still open on it', () => {
  it('takes anchors of its own', async () => {
    const result = await write('recordProgress', {
      project: PROJECT,
      summary: 'did a thing',
      anchors: [OR_A, OR_B],
    })
    expect(ids(result)).toEqual(['or-both', 'or-only-a', 'or-only-b'])
  })

  it('does not store them on the log, which is appended to forever', async () => {
    await write('recordProgress', {
      project: PROJECT,
      summary: 'again',
      anchors: [MRG_A, MRG_B],
    })
    const { Item } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: `log-${normalizeName(PROJECT)}` },
        ConsistentRead: true,
      }),
    )
    // A tag per call reaches the forty-tag cap and then every write fails.
    const tags = (Item?.tags ?? []) as string[]
    expect(tags).not.toContain(MRG_A)
    expect(tags).not.toContain(OR_A)
    expect(tags).toContain(workLogTag(PROJECT))
  })

  it('falls back to the tag capture files under, not the one the log is filed under', async () => {
    // Through the real `capture`, because the claim is that the two agree —
    // and a fixture built with either function would be the test agreeing with
    // itself. `Repo: Foo Bar` is a name they disagree about, so a fallback
    // built with `workLogTag` looks under `repo:-foo-bar` and finds nothing.
    const captured = (await handler({
      typeName: 'Mutation',
      fieldName: 'capture',
      arguments: { items: ['left over from the same project'], project: CAPTURED_PROJECT },
      identity,
    })) as unknown as { items: { objectId: string; title: string }[] }
    const line = captured.items[0]!

    const result = await write('recordProgress', { project: CAPTURED_PROJECT, summary: 'no anchors' })
    // The call every session hook installed so far makes. It reaches the lines
    // those same sessions captured against the project, and nothing else would.
    expect(ids(result)).toContain(line.objectId)
  })

  it('still writes the entry when the listing behind the reply fails', async () => {
    const before = await write('recordProgress', { project: PROJECT, summary: 'before the break' })

    proxy.onRequest = (event) => {
      // Only the driving index. The log's own reads and writes go by primary
      // key, so breaking those would prove nothing about the reply.
      if (event.operation === 'Query' && event.index === 'byTag') {
        throw new Error('byTag is refused for this call')
      }
    }
    const during = await write('recordProgress', { project: PROJECT, summary: 'during the break' })
    proxy.onRequest = undefined

    // The entry is the thing that must survive: a reply lost to a failed
    // listing has the caller write the same entry a second time.
    expect(during.objectId).toBe(before.objectId)
    expect(during.openTasks).toBeUndefined()
    // And the conservative half of the contract — something may be open, and
    // find_context is where to look.
    expect(during.moreOpenTasks).toBe(true)
  })
})
