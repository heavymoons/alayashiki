import { DynamoDBDocumentClient, BatchWriteCommand, GetCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  CONTEXT_DEFAULT_INCLUDES_TASKS,
  MAX_CONTEXT_ANCHORS,
  MAX_DRIVE_PAGES,
  WORKSPACE_ID,
} from '../../shared/constants'
import type { TaskStatus } from '../../shared/constants'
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
 * What an anchor answers with, against a real DynamoDB.
 *
 * Two things brought this into its own file. One is the proxy: how many pages
 * of the driving index a request reads is the property that bounds it, and it
 * cannot be seen in the answer. The other is the size of the fixtures — the
 * rules worth pinning here are the ones that only bite past a hundred rows,
 * and a suite that shares tables with them would be reading them by accident.
 */
const suffix = `ctx${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler
let findingCandidates: (args: {
  anchors: readonly string[]
  types: readonly string[]
  limit: number
}) => Promise<{ objectId: string; title: string }[]>
let proxy: DdbProxy

const member = 'member-1'
const other = 'member-2'
const identity = { sub: member }

const call = (fieldName: string, args: Record<string, unknown>) =>
  handler({ typeName: 'Query', fieldName, arguments: args, identity })

type ContextResult = {
  items: {
    objectId: string
    kind: string
    title: string
    status: string
    dueAt?: string
    holders?: string[]
    availability?: string
  }[]
  cursor?: string
}

const find = (args: Record<string, unknown>) =>
  call('findContext', args) as unknown as Promise<ContextResult>

/**
 * A row written the way the handlers write one, without going through them.
 *
 * The fixtures below need a hundred and forty objects in a known order, and a
 * known order means choosing `updatedAt` rather than taking whatever clock the
 * writes happened to land on — two objects created in the same millisecond sort
 * by a random id, which is a test that fails on a fast machine.
 *
 * The hazard of a fixture is that it writes a shape production does not, so
 * every key here comes from the same builders `createObject` uses, and a test
 * below compares a seeded row against a really created one attribute by
 * attribute.
 */
type Seed = {
  objectId: string
  kind: 'note' | 'task'
  title: string
  tags: string[]
  updatedAt: string
  status?: TaskStatus
  dueAt?: string
  deleted?: boolean
  /** Per tag, the time the index still holds for it. Absent means it agrees. */
  projectedAt?: Record<string, string>
  /**
   * A task written without the facet row every write path creates with it.
   *
   * The state a strongly consistent read can still land in — a broken row
   * rather than a slow one — and the one the answer used to render as `inbox`,
   * which is a claim about the task rather than an absence of one.
   */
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
  seed.tags.map((tag) => {
    // `projectedAt` is the one thing here that a write path cannot produce: a
    // tag row whose sort key disagrees with the object it names. That is what
    // `byTag` looks like while it is still catching up with a write, and
    // DynamoDB Local updates its indexes inside the call, so there is no way to
    // catch it in the act. What a reader sees through `byTag` is the same
    // either way, which is what this is standing in for.
    const projected = seed.projectedAt?.[tag] ?? seed.updatedAt
    return {
      workspaceObjectId: workspaceObjectId(WORKSPACE_ID, seed.objectId),
      tag,
      workspaceId: WORKSPACE_ID,
      objectId: seed.objectId,
      tagPk: tagPk(WORKSPACE_ID, tag),
      tagSk: tagSk(projected, seed.objectId),
      updatedAt: projected,
      __typename: 'ObjectTag',
    }
  })

const facetItem = (seed: Seed) => ({
  workspaceId: WORKSPACE_ID,
  objectId: seed.objectId,
  status: seed.status,
  dueAt: seed.dueAt,
  statusDuePk: statusDuePk(WORKSPACE_ID, seed.status as TaskStatus),
  statusDueSk: statusDueSk(seed.dueAt, seed.updatedAt, 0, seed.objectId),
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

/**
 * Timestamps a test chooses, so that "newest first" means something exact.
 *
 * Real instants a second apart rather than a number pushed into a string: the
 * index sorts these as text, and a hand-built `00:00:200` sorts below
 * `00:00:99` — which silently rearranges a fixture into one that proves
 * something else.
 */
const at = (rank: number) =>
  new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + rank * 1000).toISOString()

const machine = [`userId:${member}`]

// --- Fixture: two anchors, some objects under both ---------------------------

const OVERLAP_A = 'repo:overlap-a'
const OVERLAP_B = 'repo:overlap-b'
const overlap: Seed[] = [
  // Under both anchors, and the ones a union must not return twice.
  { objectId: 'ov-both-old', kind: 'note', title: 'both-old', updatedAt: at(10), tags: [OVERLAP_A, OVERLAP_B, 'type:research', 'status:current', ...machine] },
  { objectId: 'ov-both-new', kind: 'note', title: 'both-new', updatedAt: at(40), tags: [OVERLAP_A, OVERLAP_B, 'type:research', 'status:current', ...machine] },
  { objectId: 'ov-a', kind: 'note', title: 'a-only', updatedAt: at(30), tags: [OVERLAP_A, 'type:research', 'status:current', ...machine] },
  { objectId: 'ov-b', kind: 'note', title: 'b-only', updatedAt: at(20), tags: [OVERLAP_B, 'type:research', 'status:superseded', ...machine] },
  // Reached by the anchors and excluded for reasons the filter owns.
  { objectId: 'ov-wrong-type', kind: 'note', title: 'wrong-type', updatedAt: at(50), tags: [OVERLAP_A, OVERLAP_B, 'type:plan', 'status:current', ...machine] },
  { objectId: 'ov-deleted', kind: 'note', title: 'deleted', updatedAt: at(45), deleted: true, tags: [OVERLAP_A, 'type:research', 'status:current', ...machine] },
]

// --- Fixture: more matching candidates than one finding may retire -----------

const FIFTY = 'repo:fifty'
const fifty: Seed[] = Array.from({ length: 55 }, (_, i) => ({
  objectId: `fifty-${String(i).padStart(2, '0')}`,
  kind: 'note' as const,
  title: `fifty-${String(i).padStart(2, '0')}`,
  updatedAt: at(i),
  tags: [FIFTY, 'type:research', 'status:current', ...machine],
}))

// --- Fixture: duplicates must not spend the hundred --------------------------

/**
 * Forty objects under both anchors, newer than a hundred under one of them.
 *
 * The first anchor's page is those forty. The second anchor's page is the same
 * forty followed by sixty of the hundred. Counting the flattened rows would
 * spend forty of the hundred slots on objects already in hand, and forty of the
 * matching objects would never be looked at.
 */
const DUP_A = 'repo:dup-a'
const DUP_B = 'repo:dup-b'
const dup: Seed[] = [
  ...Array.from({ length: 100 }, (_, i) => ({
    objectId: `dup-want-${String(i).padStart(3, '0')}`,
    kind: 'note' as const,
    title: `want-${String(i).padStart(3, '0')}`,
    updatedAt: at(i),
    tags: [DUP_B, 'type:research', 'status:current', ...machine],
  })),
  ...Array.from({ length: 40 }, (_, i) => ({
    objectId: `dup-noise-${String(i).padStart(3, '0')}`,
    kind: 'note' as const,
    title: `noise-${String(i).padStart(3, '0')}`,
    updatedAt: at(200 + i),
    tags: [DUP_A, DUP_B, 'type:plan', 'status:current', ...machine],
  })),
]

// --- Fixture: tasks, in every state a reader can meet ------------------------

const TASKS = 'repo:tasks'
const tasks: Seed[] = [
  { objectId: 'tk-available', kind: 'task', title: 'available', updatedAt: at(60), status: 'next', dueAt: '2026-03-01T00:00:00.000Z', tags: [TASKS, 'context:agent', ...machine] },
  { objectId: 'tk-held-self', kind: 'task', title: 'held-self', updatedAt: at(59), status: 'next', tags: [TASKS, 'context:agent', `user:${member}`, ...machine] },
  { objectId: 'tk-held-other', kind: 'task', title: 'held-other', updatedAt: at(58), status: 'next', tags: [TASKS, 'context:agent', `user:${other}`, ...machine] },
  { objectId: 'tk-not-offered', kind: 'task', title: 'not-offered', updatedAt: at(57), status: 'next', tags: [TASKS, ...machine] },
  { objectId: 'tk-not-now', kind: 'task', title: 'not-now', updatedAt: at(56), status: 'waiting', tags: [TASKS, 'context:agent', ...machine] },
  { objectId: 'tk-inbox', kind: 'task', title: 'inbox', updatedAt: at(55), status: 'inbox', tags: [TASKS, ...machine] },
  { objectId: 'tk-done', kind: 'task', title: 'done', updatedAt: at(54), status: 'done', tags: [TASKS, 'context:agent', ...machine] },
  { objectId: 'tk-finding', kind: 'note', title: 'a finding here', updatedAt: at(53), tags: [TASKS, 'type:research', 'status:current', ...machine] },
]

// --- Fixture: a task whose status row is not there ---------------------------

const FACETLESS = 'repo:facetless'
const facetless: Seed[] = [
  { objectId: 'fl-note', kind: 'note', title: 'a finding beside it', updatedAt: at(71), tags: [FACETLESS, 'type:research', 'status:current', ...machine] },
  { objectId: 'fl-task', kind: 'task', title: 'no status row', updatedAt: at(70), status: 'next', noFacet: true, tags: [FACETLESS, 'context:agent', ...machine] },
]

// --- Fixture: nothing matches for ten pages ---------------------------------

const DEEP = 'repo:deep'
const deep: Seed[] = [
  { objectId: 'deep-wanted', kind: 'note', title: 'wanted', updatedAt: at(0), tags: [DEEP, 'type:research', 'status:current', ...machine] },
  ...Array.from({ length: MAX_DRIVE_PAGES * 100 }, (_, i) => ({
    objectId: `deep-noise-${String(i).padStart(4, '0')}`,
    kind: 'note' as const,
    title: `deep-noise-${i}`,
    updatedAt: at(100 + i),
    tags: [DEEP, 'type:plan', 'status:current', ...machine],
  })),
]

// --- Fixture: one anchor's row for an object is still catching up ------------

/**
 * The same object under two anchors, seen at two different times.
 *
 * Every tag row is rewritten with its object and carries the object's own
 * update time, so in a settled workspace the two rows sit at the same key and
 * the merge sees one row twice. While `byTag` is catching up they do not, and
 * a cursor drawn between the current row and the stale one hands the object
 * back a second time on the next call.
 */
const SKEW_A = 'repo:skew-a'
const SKEW_B = 'repo:skew-b'
const skew: Seed[] = [
  {
    objectId: 'skew-shared',
    kind: 'note',
    title: 'skew-shared',
    updatedAt: at(80),
    tags: [SKEW_A, SKEW_B, 'type:research', 'status:current', ...machine],
    projectedAt: { [SKEW_B]: at(79) },
  },
  {
    objectId: 'skew-behind',
    kind: 'note',
    title: 'skew-behind',
    updatedAt: at(78),
    tags: [SKEW_B, 'type:research', 'status:current', ...machine],
  },
]

/**
 * The harder half of the same moment: no anchor has the current row yet.
 *
 * Reading one anchor while its row is behind, there is nothing to notice it
 * against — the object says one time and the only row in the index says an
 * earlier one. Passing it by would put the cursor below the old key while the
 * new key, when it lands, sorts above it, and a descending continuation cannot
 * reach back up to it.
 */
const LAG = 'repo:lag'
const lag: Seed[] = [
  {
    objectId: 'lag-only',
    kind: 'note',
    title: 'lag-only',
    updatedAt: at(95),
    tags: [LAG, 'type:research', 'status:current', ...machine],
    projectedAt: { [LAG]: at(94) },
  },
]

// --- Fixture: five anchors, each with more than one page ---------------------

const WIDE = Array.from({ length: MAX_CONTEXT_ANCHORS }, (_, i) => `repo:wide-${i}`)
const wide: Seed[] = WIDE.flatMap((anchor, a) =>
  Array.from({ length: 150 }, (_, i) => ({
    objectId: `wide-${a}-${String(i).padStart(3, '0')}`,
    kind: 'note' as const,
    title: `wide-${a}-${i}`,
    updatedAt: at(300 + i),
    tags: [anchor, 'type:research', 'status:current', ...machine],
  })),
)

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(env)
  // The handler builds its client at import, so the proxy has to be the
  // endpoint before that. `db` above talks to the real one, so the fixtures are
  // never counted as the handler's reads.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  ;({ handler, findingCandidates } = (await import('./handler')) as never)

  await db.send(
    new BatchWriteCommand({
      RequestItems: {
        [tableName('Member', suffix)]: [member, other].map((memberId) => ({
          PutRequest: {
            Item: {
              workspaceId: WORKSPACE_ID,
              memberId,
              role: 'admin',
              status: 'active',
              createdAt: at(0),
              updatedAt: at(0),
            },
          },
        })),
      },
    }),
  )
  await db.send(
    new BatchWriteCommand({
      RequestItems: {
        [tableName('Workspace', suffix)]: [
          {
            PutRequest: {
              Item: { workspaceId: WORKSPACE_ID, adminCount: 2, treeVersion: 0, createdAt: 'now' },
            },
          },
        ],
      },
    }),
  )

  await seed([
    ...overlap,
    ...fifty,
    ...dup,
    ...tasks,
    ...deep,
    ...wide,
    ...skew,
    ...lag,
    ...facetless,
  ])
}, 180_000)

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await dropTables(client, suffix)
})

describe.skipIf(!available)('the fixtures are the shape the handlers write', () => {
  it('seeds an object row with the attributes a real write puts on one', async () => {
    // The one hazard of writing rows directly. If `createObject` grows a key
    // and these do not, every assertion below is made against a shape
    // production does not have — and it would pass.
    const created = await handler({
      typeName: 'Mutation',
      fieldName: 'createObject',
      arguments: { kind: 'note', title: 'shape probe', content: 'x', tags: ['repo:shape'] },
      identity,
    })

    const { Item: real } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: created.objectId },
        ConsistentRead: true,
      }),
    )
    const { Item: seeded } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: 'ov-both-new' },
        ConsistentRead: true,
      }),
    )

    expect(Object.keys(seeded ?? {}).sort()).toEqual(Object.keys(real ?? {}).sort())
  })

  it('seeds a tag row the driving index can be read from', async () => {
    const { Item: seeded } = await db.send(
      new GetCommand({
        TableName: tableName('ObjectTag', suffix),
        Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, 'ov-both-new'), tag: OVERLAP_A },
        ConsistentRead: true,
      }),
    )
    expect(seeded?.tagPk).toBe(tagPk(WORKSPACE_ID, OVERLAP_A))
    expect(seeded?.tagSk).toBe(tagSk(at(40), 'ov-both-new'))
  })
})

describe.skipIf(!available)('what record_finding decides retirement from', () => {
  /**
   * These expectations are the old `findContext`'s answers, taken from it
   * before it was replaced: the same fixtures were run against the previous
   * implementation and the ordered titles recorded here. They are what makes
   * the split a split rather than a rewrite.
   */
  const titles = (rows: { title: string }[]) => rows.map((row) => row.title)

  it('unions the anchors, counts a shared object once, and orders newest first', async () => {
    const rows = await findingCandidates({
      anchors: [OVERLAP_A, OVERLAP_B],
      types: ['research'],
      limit: 50,
    })

    expect(titles(rows)).toEqual(['both-new', 'a-only', 'b-only', 'both-old'])
  })

  it('leaves out what the type filter and the tombstone rule leave out', async () => {
    const rows = await findingCandidates({
      anchors: [OVERLAP_A, OVERLAP_B],
      types: ['research'],
      limit: 50,
    })
    // `wrong-type` is newer than everything and carries both anchors; `deleted`
    // is a tombstone the driving index still holds a row for.
    expect(titles(rows)).not.toContain('wrong-type')
    expect(titles(rows)).not.toContain('deleted')
  })

  it('keeps the newest fifty when more than fifty match', async () => {
    const rows = await findingCandidates({ anchors: [FIFTY], types: ['research'], limit: 50 })

    expect(rows).toHaveLength(50)
    // Newest first, and the cut takes the oldest five — which is what decides
    // whether a finding somebody wrote long ago is retired or left current.
    expect(titles(rows).slice(0, 2)).toEqual(['fifty-54', 'fifty-53'])
    expect(titles(rows).at(-1)).toBe('fifty-05')
  })

  it('does not let an object under two anchors spend the hundred twice', async () => {
    const rows = await findingCandidates({ anchors: [DUP_A, DUP_B], types: ['research'], limit: 50 })

    // Counting the flattened rows leaves twenty of these; deduping first leaves
    // fifty. The difference is thirty findings that would stay marked current
    // beside the one that replaced them.
    expect(rows).toHaveLength(50)
    expect(titles(rows)[0]).toBe('want-099')
    expect(titles(rows).at(-1)).toBe('want-050')
  })

  it('is not moved by what find_context does', async () => {
    const before = await findingCandidates({ anchors: [DUP_A, DUP_B], types: ['research'], limit: 50 })

    // The search reads the same anchors with a different order, a different
    // reach and a cursor. None of it reaches here: the two share no code that
    // decides what is in the window.
    const page = await find({ anchors: [DUP_A, DUP_B], limit: 5 })
    await find({ anchors: [DUP_A, DUP_B], limit: 5, cursor: page.cursor })
    await find({ anchors: [DUP_B, DUP_A], kinds: ['note', 'task'], limit: 100 })

    const after = await findingCandidates({ anchors: [DUP_A, DUP_B], types: ['research'], limit: 50 })
    expect(titles(after)).toEqual(titles(before))
  })
})

describe.skipIf(!available)('find_context answers about tasks', () => {
  const byTitle = (result: ContextResult) => result.items.map((item) => item.title).sort()

  const everythingOpen = [
    'a finding here',
    'available',
    'held-other',
    'held-self',
    'inbox',
    'not-now',
    'not-offered',
  ]

  it('returns the open tasks carrying an anchor, and the findings, together', async () => {
    const found = await find({ anchors: [TASKS], kinds: ['note', 'task'], limit: 50 })

    expect(byTitle(found)).toEqual(everythingOpen)
  })

  it('answers a caller that named neither with whatever the default is today', async () => {
    const found = await find({ anchors: [TASKS], limit: 50 })

    // Read from the constant rather than written out, so this keeps saying
    // something true through the transition instead of having to be remembered
    // on the day it flips. Notes alone while hooks written before tasks were
    // answerable are still installed; both once that is over.
    expect(byTitle(found)).toEqual(
      CONTEXT_DEFAULT_INCLUDES_TASKS ? everythingOpen : ['a finding here'],
    )
  })

  it('leaves out what is finished and keeps what nobody has decided', async () => {
    const found = await find({ anchors: [TASKS], kinds: ['task'], limit: 50 })
    const states = new Map(found.items.map((item) => [item.title, item.availability]))

    // `done` is not context. `inbox` is: dropping it would hide exactly the
    // lines an agent captured against this anchor for a person to decide on.
    expect(states.has('done')).toBe(false)
    expect(states.get('inbox')).toBe('needsClarification')
  })

  it('says what may be done with each task rather than leaving it to be derived', async () => {
    const found = await find({ anchors: [TASKS], kinds: ['task'], limit: 50 })
    const states = new Map(found.items.map((item) => [item.title, item.availability]))

    expect(states.get('available')).toBe('available')
    expect(states.get('held-self')).toBe('heldBySelf')
    // The state no other surface can show: orient reads what is addressed to
    // the caller, and this is addressed to somebody else.
    expect(states.get('held-other')).toBe('heldByOther')
    expect(states.get('not-offered')).toBe('notOffered')
    expect(states.get('not-now')).toBe('notNow')
  })

  it('carries the status, the due date and the holders off the facet and the tags', async () => {
    const found = await find({ anchors: [TASKS], kinds: ['task'], limit: 50 })
    const held = found.items.find((item) => item.title === 'held-other')
    const dated = found.items.find((item) => item.title === 'available')

    expect(held?.holders).toEqual([other])
    expect(dated?.dueAt).toBe('2026-03-01T00:00:00.000Z')
    expect(dated?.status).toBe('next')
  })

  it('does not mix tasks into a call that named types and not kinds', async () => {
    // The compatibility case, and the only thing promised to those callers: the
    // order and the paging changed deliberately.
    const found = await find({ anchors: [TASKS], types: ['research'], limit: 50 })

    expect(byTitle(found)).toEqual(['a finding here'])
  })

  it('returns tasks for kinds:[task] whether or not types were given', async () => {
    const withTypes = await find({ anchors: [TASKS], kinds: ['task'], types: ['research'], limit: 50 })
    const without = await find({ anchors: [TASKS], kinds: ['task'], limit: 50 })

    // A task has no `type:` tag, so a filter applied to both kinds would have
    // made this empty.
    expect(byTitle(withTypes)).toEqual(byTitle(without))
    expect(withTypes.items).not.toHaveLength(0)
    expect(withTypes.items.every((item) => item.kind === 'task')).toBe(true)
  })
})

describe.skipIf(!available)('what find_context will read to answer', () => {
  it('refuses more anchors than it can hold heads for', async () => {
    await expect(
      find({ anchors: [...WIDE, 'repo:one-too-many'], limit: 5 }),
    ).rejects.toThrow(/at most 5 anchors/)
  })

  it('reads no more of the driving index than the budget, whatever the anchor count', async () => {
    const queries: string[] = []
    proxy.onRequest = (event) => {
      if (event.operation === 'Query' && event.table === tableName('ObjectTag', suffix)) {
        queries.push(event.table)
      }
    }
    // Five anchors, each holding more than a page, so nothing here ends on its
    // own. The budget is what stops it. That it is counted across the streams
    // rather than per stream is pinned where the counting lives, in
    // `anchors.test.ts`; what this checks is that the real query path is the
    // one being counted.
    await find({ anchors: WIDE, limit: 100 })
    proxy.onRequest = undefined

    expect(queries.length).toBeGreaterThanOrEqual(WIDE.length)
    expect(queries.length).toBeLessThanOrEqual(MAX_DRIVE_PAGES)
  })

  it('hands back a cursor when ten pages went by without a match, and reads on from it', async () => {
    const first = await find({ anchors: [DEEP], types: ['research'], limit: 10 })

    // A thousand rows of the wrong type. Returning no cursor would leave the
    // caller to start again at the top and read the same thousand.
    expect(first.items).toEqual([])
    expect(first.cursor).toBeTruthy()

    const second = await find({
      anchors: [DEEP],
      types: ['research'],
      limit: 10,
      cursor: first.cursor,
    })
    expect(second.items.map((item) => item.title)).toEqual(['wanted'])
  })

  it('pages through an anchor without a gap or a repeat', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let page = 0; page < 10; page += 1) {
      const answer: ContextResult = await find({
        anchors: [OVERLAP_A, OVERLAP_B],
        types: ['research'],
        limit: 2,
        cursor,
      })
      seen.push(...answer.items.map((item) => item.title))
      cursor = answer.cursor
      if (!cursor) break
    }

    // The same four the retirement helper sees, in the same order, arrived two
    // at a time. A cursor that moved only past matches would have repeated the
    // rows it filtered out.
    expect(seen).toEqual(['both-new', 'a-only', 'b-only', 'both-old'])
  })

  it('stops offering a cursor once the anchors have been read to the end', async () => {
    const answer = await find({ anchors: [OVERLAP_A, OVERLAP_B], types: ['research'], limit: 50 })
    expect(answer.cursor).toBeUndefined()
  })

  it('takes the same anchor twice as the one anchor it is', async () => {
    // Nothing says an array's elements are distinct, so this is a real input.
    // It used to die inside the merge: two passes of the loop, one buffer, and
    // the second pass reading a head the first had already taken.
    const twice = await find({ anchors: [OVERLAP_A, OVERLAP_A], types: ['research'], limit: 50 })
    const once = await find({ anchors: [OVERLAP_A], types: ['research'], limit: 50 })

    expect(twice.items.map((item) => item.title)).toEqual(once.items.map((item) => item.title))
  })

  it('counts the anchors it was given after uniquing them', async () => {
    // Five distinct anchors written six times is still five streams to merge,
    // and refusing it would be refusing a question that has an answer.
    await expect(find({ anchors: [...WIDE, WIDE[0]!], limit: 5 })).resolves.toBeTruthy()
  })

  it('refuses rather than answering across an index that is behind', async () => {
    const first = await find({ anchors: [SKEW_A, SKEW_B], types: ['research'], limit: 1 })
    expect(first.items.map((item) => item.title)).toEqual(['skew-shared'])
    expect(first.cursor).toBeTruthy()

    // The second anchor's row for `skew-shared` is still at the older key, so
    // it is below the cursor and offered again. Answering with it would hand
    // the caller the same object twice; passing it by would leave the cursor
    // below a key that is about to move above it. Neither, then — the caller
    // still holds the cursor it asked with.
    await expect(
      find({ anchors: [SKEW_A, SKEW_B], types: ['research'], limit: 10, cursor: first.cursor }),
    ).rejects.toThrow(/still catching up/)
  })

  it('refuses when the only row it can see is the one that is behind', async () => {
    // Nothing here is a duplicate: there is one anchor and one row. What makes
    // it dangerous is the cursor it would otherwise hand back, pointing below a
    // key the index is about to write above.
    await expect(find({ anchors: [LAG], types: ['research'], limit: 10 })).rejects.toThrow(
      /still catching up/,
    )
  })

  it('fetches the facets of a page of tasks in one request', async () => {
    const batches: number[] = []
    proxy.onRequest = (event) => {
      if (event.operation === 'BatchGetItem') batches.push(1)
    }
    await find({ anchors: [TASKS], kinds: ['task'], limit: 50 })
    proxy.onRequest = undefined

    // One hydrate and one facet read for the page — not one `GetItem` per task,
    // which is what the tag-driven task listing still does.
    expect(batches.length).toBeLessThanOrEqual(2)
  })

  it('reads the objects it compares against the index consistently', async () => {
    const reads: (boolean | undefined)[] = []
    proxy.onRequest = (event) => {
      if (event.operation === 'BatchGetItem' && event.tables?.includes(tableName('Object', suffix))) {
        reads.push(event.consistentRead)
      }
    }
    await find({ anchors: [TASKS], limit: 50 })
    proxy.onRequest = undefined

    // Asserted on the wire because that is where it shows. DynamoDB Local
    // answers the same either way, so the answer cannot tell these apart — and
    // the check this hydrate feeds is a comparison against a *different* read,
    // which means nothing if this one may be the stale half of it.
    expect(reads.length).toBeGreaterThan(0)
    expect(reads.every((consistent) => consistent === true)).toBe(true)
  })

  it('leaves the retirement helper reading as cheaply as it did', async () => {
    const reads: (boolean | undefined)[] = []
    proxy.onRequest = (event) => {
      if (event.operation === 'BatchGetItem' && event.tables?.includes(tableName('Object', suffix))) {
        reads.push(event.consistentRead)
      }
    }
    await findingCandidates({ anchors: [OVERLAP_A], types: ['research'], limit: 50 })
    proxy.onRequest = undefined

    // It compares nothing against the index, so it pays for nothing. This is
    // the same read it made before the split, which is the whole contract.
    expect(reads).toEqual([false])
  })
})


/**
 * The half of the lagging-projection contract that this path was missing.
 *
 * `find_context` refuses a tag row the index has not caught up with. It read
 * the facet beside it eventually consistently and, when that read came back
 * with nothing, called the task `inbox` — so a task waiting on somebody was
 * offered as one to triage, and a read that landed on `done` dropped the row
 * and moved the cursor past it, out of that continuation's reach for good.
 */
describe.skipIf(!available)('the status row a task answer depends on', () => {
  it('is read strongly, on the wire', () => {
    // The assertion has to be about the request. DynamoDB Local answers a
    // consistent read and an eventually consistent one identically, so reading
    // the rows back would pass just as happily against code that had stopped
    // asking — which is the mistake this file's neighbour already documents for
    // the object hydrate.
    return (async () => {
      const reads: (boolean | undefined)[] = []
      proxy.onRequest = (event) => {
        if (
          event.operation === 'BatchGetItem' &&
          event.tables?.includes(tableName('TaskFacet', suffix))
        ) {
          reads.push(event.consistentRead)
        }
      }
      await find({ anchors: [TASKS], kinds: ['task'], limit: 50 })
      proxy.onRequest = undefined

      expect(reads.length).toBeGreaterThan(0)
      expect(reads.every((consistent) => consistent === true)).toBe(true)
    })()
  })

  it('refuses the whole answer when a task has none, rather than calling it inbox', async () => {
    await expect(find({ anchors: [FACETLESS], kinds: ['task'], limit: 50 })).rejects.toThrow(
      /fl-task has no status row/,
    )
  })

  it('refuses a mixed answer too, rather than returning the findings without it', async () => {
    // Half an answer is the same fault one step smaller: the caller cannot tell
    // that a task was left out of it. Kinds named, because a caller that names
    // none is still being answered about notes alone.
    await expect(find({ anchors: [FACETLESS], kinds: ['note', 'task'], limit: 50 })).rejects.toThrow(
      /has no status row/,
    )
  })

  it('answers about the findings on that anchor when no task was asked for', async () => {
    // The refusal is scoped to what it is actually about. A notes-only caller
    // never reads a facet, so nothing here is its problem.
    const found = await find({ anchors: [FACETLESS], kinds: ['note'], limit: 50 })
    expect(found.items.map((item) => item.title)).toEqual(['a finding beside it'])
  })
})
