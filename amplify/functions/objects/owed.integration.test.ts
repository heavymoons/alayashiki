import { DynamoDBDocumentClient, BatchWriteCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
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
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * What a session is on the hook for, and whether the rest of it can be reached.
 *
 * `orient` shows the first few of each owed list and says there is more. That
 * sentence is only worth anything if the continuation it points at starts where
 * the first few stopped — which is what a cursor is for, and which the
 * tag-driven listing did not have: it handed back the *page's* end, a hundred
 * rows past the five somebody had been shown.
 *
 * These need a real DynamoDB because the fault lives in the difference between
 * a query page and a returned row, and a fake pager cannot have one.
 */
const suffix = `owed${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler

const member = 'member-1'
const other = 'member-2'
const identity = { sub: member }

const call = (fieldName: string, args: Record<string, unknown>) =>
  handler({ typeName: 'Query', fieldName, arguments: args, identity })

type TaskRow = { objectId: string; title: string; status: string; tags?: string[] }
type TaskList = { items: TaskRow[]; hasMore: boolean; cursor?: string }
type Orientation = { myTasks: TaskList; agentQueue: TaskList; inbox: TaskList }

/**
 * A row written the way the handlers write one, without going through them.
 *
 * The same builders `createObject` uses, for the same reason the context suite
 * gives: a fixture that writes a shape production does not is a test that
 * proves nothing. `updatedAt` is chosen rather than taken from a clock, because
 * "newest first" has to mean something exact.
 */
type Seed = {
  objectId: string
  kind: 'note' | 'task'
  title: string
  tags: string[]
  updatedAt: string
  status?: TaskStatus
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
  const tasks = seeds.filter((s) => s.kind === 'task')
  if (tasks.length > 0) await writeAll(tableName('TaskFacet', suffix), tasks.map(facetItem))
}

const at = (rank: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + rank * 1000).toISOString()

const machine = [`userId:${member}`]
const AGENT = 'context:agent'

/**
 * The offer, with everything a reader of it must not be handed mixed in.
 *
 * Held, not offered, not actionable and finished all sit *between* the
 * available ones in drive order rather than beside them, so a filter that ran
 * per page instead of per row would show up as a gap rather than as nothing at
 * all.
 */
const OFFERED_COUNT = 13
const offered: Seed[] = Array.from({ length: OFFERED_COUNT }, (_, i) => ({
  objectId: `q-free-${String(i).padStart(2, '0')}`,
  kind: 'task' as const,
  title: `free-${String(i).padStart(2, '0')}`,
  updatedAt: at(100 + i * 4),
  status: 'next' as TaskStatus,
  tags: [AGENT, ...machine],
}))

const heldByOther: Seed[] = Array.from({ length: 5 }, (_, i) => ({
  objectId: `q-held-${i}`,
  kind: 'task' as const,
  title: `held-${i}`,
  updatedAt: at(101 + i * 8),
  status: 'next' as TaskStatus,
  tags: [AGENT, `user:${other}`, ...machine],
}))

const heldByMe: Seed[] = [
  {
    objectId: 'q-mine',
    kind: 'task',
    title: 'mine',
    updatedAt: at(103),
    status: 'next',
    tags: [AGENT, `user:${member}`, ...machine],
  },
]

const notInTheOffer: Seed[] = [
  // Offered, and not actionable: `waiting` is on somebody's answer.
  { objectId: 'q-waiting', kind: 'task', title: 'waiting', updatedAt: at(102), status: 'waiting', tags: [AGENT, ...machine] },
  // Offered, and over.
  { objectId: 'q-done', kind: 'task', title: 'done', updatedAt: at(106), status: 'done', tags: [AGENT, ...machine] },
  // Actionable, and never offered: silence is not an invitation.
  { objectId: 'q-private', kind: 'task', title: 'private', updatedAt: at(110), status: 'next', tags: [...machine] },
  // Carries the tag and is not a task at all.
  { objectId: 'q-note', kind: 'note', title: 'a note tagged for agents', updatedAt: at(114), tags: [AGENT, 'type:research', 'status:current', ...machine] },
]

const inbox: Seed[] = [
  { objectId: 'q-inbox', kind: 'task', title: 'undecided', updatedAt: at(1), status: 'inbox', tags: [...machine] },
]

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(env)
  ;({ handler } = (await import('./handler')) as never)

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

  await seed([...offered, ...heldByOther, ...heldByMe, ...notInTheOffer, ...inbox])
}, 180_000)

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
})

/** Every free task, newest first — what the offer is, in the order it is read. */
const freeNewestFirst = [...offered]
  .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
  .map((task) => task.objectId)

describe.skipIf(!available)('what orient offers to agents', () => {
  it('shows tasks nobody holds, and no others', async () => {
    const { agentQueue } = (await call('orient', {})) as unknown as Orientation

    expect(agentQueue.items.map((task) => task.objectId)).toEqual(freeNewestFirst.slice(0, 5))
    expect(agentQueue.hasMore).toBe(true)
  })

  it('does not offer what the caller is already holding', async () => {
    const { myTasks, agentQueue } = (await call('orient', {})) as unknown as Orientation

    expect(myTasks.items.map((task) => task.objectId)).toContain('q-mine')
    const both = agentQueue.items
      .map((task) => task.objectId)
      .filter((objectId) => myTasks.items.some((mine) => mine.objectId === objectId))
    expect(both).toEqual([])
  })

  it('hands back a cursor standing at the last row it showed', async () => {
    const { agentQueue } = (await call('orient', {})) as unknown as Orientation
    expect(agentQueue.cursor).toBeTruthy()

    const next = (await call('listTasksByTag', {
      tags: [AGENT],
      status: 'next',
      unheld: true,
      cursor: agentQueue.cursor,
      limit: 1,
    })) as unknown as { items: TaskRow[] }

    // The sixth was read only to answer `hasMore` and shown to nobody. A cursor
    // sealed at the page's end, or at that sixth row, loses it.
    expect(next.items.map((task) => task.objectId)).toEqual([freeNewestFirst[5]])
  })
})

describe.skipIf(!available)('reading the rest of the offer', () => {
  /** Walks a listing to its end, the way an agent following the cursor would. */
  const walk = async (args: Record<string, unknown>, pageSize: number) => {
    const seen: string[] = []
    let cursor = args.cursor as string | undefined
    for (let page = 0; page < 20; page += 1) {
      const answer = (await call('listTasksByTag', {
        ...args,
        limit: pageSize,
        cursor,
      })) as unknown as { items: TaskRow[]; cursor?: string }
      seen.push(...answer.items.map((task) => task.objectId))
      cursor = answer.cursor ?? undefined
      if (!cursor) return seen
    }
    throw new Error('the listing did not end')
  }

  it('reaches every row of one index page, not only the first limit of them', async () => {
    // The whole offer fits in a single hundred-row query page, so the page has
    // no `LastEvaluatedKey` at all: a cursor taken from one is absent, the walk
    // stops after five, and eight tasks are silently unreachable.
    const walked = await walk({ tags: [AGENT], status: 'next', unheld: true }, 5)
    expect(walked).toEqual(freeNewestFirst)
  })

  it('continues from orient without a gap, a repeat, or anything held', async () => {
    const { agentQueue } = (await call('orient', {})) as unknown as Orientation
    const rest = await walk(
      { tags: [AGENT], status: 'next', unheld: true, cursor: agentQueue.cursor },
      3,
    )

    const all = [...agentQueue.items.map((task) => task.objectId), ...rest]
    expect(all).toEqual(freeNewestFirst)
    expect(new Set(all).size).toBe(all.length)
    for (const held of [...heldByOther, ...heldByMe]) expect(all).not.toContain(held.objectId)
  })

  it('mixes in what somebody else holds when unheld is not asked for', async () => {
    // The reason `unheld` had to exist: this is the same query without it, and
    // it is not the continuation of what orient offered.
    const walked = await walk({ tags: [AGENT], status: 'next' }, 5)
    for (const held of heldByOther) expect(walked).toContain(held.objectId)
  })
})

describe.skipIf(!available)('combinations that cannot mean anything', () => {
  it('refuses unheld beside mine rather than answering with nothing', async () => {
    await expect(call('listTasksByTag', { mine: true, unheld: true })).rejects.toThrow(
      /unheld cannot be combined with mine/,
    )
  })
})
