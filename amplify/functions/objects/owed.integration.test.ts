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
import { startDdbProxy } from '../../testing/ddb'
import type { DdbEvent, DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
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
let proxy: DdbProxy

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
  /**
   * A task written without the facet row every write path creates with it.
   *
   * A strongly consistent read can still land here — it is a broken row rather
   * than a slow one — and the listing used to render it as `inbox`, which is a
   * claim about the task rather than an absence of one.
   */
  noFacet?: boolean
  /**
   * Per tag, the time `byTag` still holds for it. Absent means it agrees.
   *
   * The one thing here a write path cannot produce: a tag row whose sort key
   * disagrees with the object it names. That is what the index looks like while
   * it is catching up with a write, and DynamoDB Local updates its indexes
   * inside the call, so there is no way to catch it in the act. What a reader
   * sees through `byTag` is the same either way.
   */
  projectedAt?: Record<string, string>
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
  seed.tags.map((tag) => {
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

const at = (rank: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + rank * 1000).toISOString()

const machine = [`userId:${member}`]
const AGENT = 'context:agent'
/** Offered to agents, but on the probes, which the offer above must not reach. */
const AGENT_LIKE = 'context:agent-probe'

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

/**
 * Two probes under tags nothing else drives on: one settled, one still
 * catching up.
 *
 * Kept off `context:agent` deliberately. A lagging row under that tag would
 * make every assertion about the offer above depend on this one, and the fault
 * being pinned here is about a single listing rather than about the offer.
 */
const SETTLED = 'project:settled-probe'
const LAGGING = 'project:lagging-probe'
const FACETLESS = 'project:facetless-probe'
const projections: Seed[] = [
  {
    objectId: 'p-settled',
    kind: 'task',
    title: 'the index agrees about this one',
    updatedAt: at(200),
    status: 'next',
    tags: [SETTLED, AGENT_LIKE, ...machine],
  },
  {
    objectId: 'p-lagging',
    kind: 'task',
    title: 'the index is a write behind on this one',
    updatedAt: at(201),
    status: 'next',
    tags: [LAGGING, AGENT_LIKE, ...machine],
    // The row `byTag` still holds, written before the update the object has.
    projectedAt: { [LAGGING]: at(199) },
  },
  {
    objectId: 'p-facetless',
    kind: 'task',
    title: 'the status row is not there at all',
    updatedAt: at(202),
    status: 'next',
    noFacet: true,
    tags: [FACETLESS, AGENT_LIKE, ...machine],
  },
]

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
    ...offered,
    ...heldByOther,
    ...heldByMe,
    ...notInTheOffer,
    ...inbox,
    ...projections,
  ])
}, 180_000)

afterAll(async () => {
  if (!available) return
  await proxy.close()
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

/**
 * What happens when `byTag` is a write behind the object it names.
 *
 * The continuation this listing hands out promises no gaps and no repeats, and
 * a stale projection is how it would break both. A base read that lags shows a
 * task in the wrong status or in somebody's hands, and the row is then filtered
 * out with the cursor stepped over it; a stale row returned beside a current
 * one comes back again on the next page. So the base reads are strongly
 * consistent, and a row whose key disagrees with its object fails the whole
 * request rather than being passed by.
 */
describe.skipIf(!available)('a tag index that has not caught up', () => {
  it('answers normally when the row and the object agree', async () => {
    const answer = (await call('listTasksByTag', { tags: [SETTLED] })) as unknown as {
      items: TaskRow[]
    }
    expect(answer.items.map((task) => task.objectId)).toEqual(['p-settled'])
  })

  it('refuses rather than skipping a row the index is behind on', async () => {
    // Skipping is a gap nobody can see. Refusing is a retry the caller can make
    // with the cursor already in its hand, which is what the message says.
    await expect(call('listTasksByTag', { tags: [LAGGING] })).rejects.toThrow(
      /still catching up.*ask again with the same cursor/s,
    )
  })

  it('refuses on the unheld path too, which is the one orient continues', async () => {
    await expect(
      call('listTasksByTag', { tags: [LAGGING], status: 'next', unheld: true }),
    ).rejects.toThrow(/still catching up/)
  })

  it('asks for the base rows strongly, on the wire', async () => {
    /*
     * Asserted against the request rather than the answer, because DynamoDB
     * Local answers a consistent read and an eventually consistent one exactly
     * the same way. A test that read the rows back would pass just as happily
     * against code that had stopped asking — and asking is the whole of it,
     * since the comparison below is against an index that may lag.
     */
    const seen: DdbEvent[] = []
    proxy.onRequest = (event) => {
      seen.push(event)
    }
    try {
      await call('listTasksByTag', { tags: [SETTLED] })
    } finally {
      proxy.onRequest = undefined
    }

    const objects = seen.filter(
      (event) =>
        event.operation === 'BatchGetItem' && event.tables?.includes(tableName('Object', suffix)),
    )
    const facets = seen.filter(
      (event) =>
        event.operation === 'GetItem' && event.table === tableName('TaskFacet', suffix),
    )
    expect(objects.length).toBeGreaterThan(0)
    expect(facets.length).toBeGreaterThan(0)
    expect(objects.every((event) => event.consistentRead === true)).toBe(true)
    expect(facets.every((event) => event.consistentRead === true)).toBe(true)
  })

  it('drives on an index that cannot be read strongly, which is why the check exists', async () => {
    // Said here because it is the premise of the guard above: a GSI has no
    // consistent read to ask for, so the only defence against a lagging one is
    // to notice the disagreement and refuse.
    const seen: DdbEvent[] = []
    proxy.onRequest = (event) => {
      seen.push(event)
    }
    try {
      await call('listTasksByTag', { tags: [SETTLED] })
    } finally {
      proxy.onRequest = undefined
    }

    const queries = seen.filter((event) => event.operation === 'Query')
    expect(queries.length).toBeGreaterThan(0)
    expect(queries.every((event) => event.consistentRead !== true)).toBe(true)
  })
})

/**
 * The same rule on both paths, said once and asserted twice.
 *
 * `find_context` and this listing read the same facet table to decide the same
 * things — whether a task is `done`, what status it is in, whether it may be
 * claimed — and until now they papered over a missing one the same wrong way,
 * calling it `inbox`. One is a claim about the task; the other is the absence
 * of one, and a caller cannot tell them apart from the answer.
 */
describe.skipIf(!available)('a task with no status row', () => {
  it('is refused rather than reported as something nobody has decided', async () => {
    await expect(call('listTasksByTag', { tags: [FACETLESS] })).rejects.toThrow(
      /p-facetless has no status row/,
    )
  })

  it('is refused in the same words by find_context, so the rule reads as one rule', async () => {
    const throughContext = await call('findContext', {
      anchors: [FACETLESS],
      kinds: ['task'],
      limit: 50,
    }).catch((error: unknown) => (error as Error).message)
    const throughListing = await call('listTasksByTag', { tags: [FACETLESS] }).catch(
      (error: unknown) => (error as Error).message,
    )

    // Byte for byte. Two wordings would be two rules as far as a reader is
    // concerned, and the next edit would only bring one of them along.
    expect(throughContext).toBe(throughListing)
    expect(throughContext).toMatch(/has no status row/)
  })

  it('does not spoil an answer about tasks that have one', async () => {
    const answer = (await call('listTasksByTag', { tags: [SETTLED] })) as unknown as {
      items: TaskRow[]
    }
    expect(answer.items.map((task) => task.objectId)).toEqual(['p-settled'])
  })
})
