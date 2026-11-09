import { DeleteCommand, DynamoDBDocumentClient, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { MEMBER_COUNT_MAX_PAGES, WORKSPACE_ID } from '../../shared/constants'
import { renderInstructions } from '../../shared/guidance'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The member count, against a database, on the three paths that answer with it.
 *
 * Nothing stores this number: it is counted from the `Member` partition at the
 * moment somebody reads the workspace's identity. Every way that can go wrong
 * is a property of the walk rather than of the arithmetic — a filtered page
 * that matched nothing, a walk that ran out of patience, a query that failed —
 * and none of them can be reached by handing a function a list. So the pages
 * are made small on the wire and the rows are real.
 *
 * Three paths because there are three. `readWorkspaceIdentity` and
 * `describeWorkspace` share `identityOf`; `orient` is a different Lambda that
 * assembles the same fields again from its own reads. They are asked the same
 * question here, about the same workspace, and held to the same answer.
 */
const suffix = `mcount${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let workspace: Handler
let objects: Handler
let proxy: DdbProxy

const admin = 'aaa-admin'
const memberTable = tableName('Member', suffix)

type MemberCount = { count: number; complete: boolean } | null | undefined
type Identity = { label?: string; purpose?: string; members?: MemberCount } & Record<string, unknown>

const asAdmin = (handler: Handler, typeName: string, fieldName: string, args = {}) =>
  handler({ typeName, fieldName, arguments: args, identity: { sub: admin } }) as Promise<Identity>

/** The workspace's identity, by each of the three routes that carries one. */
const read = () => asAdmin(workspace, 'Query', 'readWorkspaceIdentity')
const describeIt = () =>
  asAdmin(workspace, 'Mutation', 'describeWorkspace', {
    label: 'acme',
    purpose: 'organization',
    projectScope: [],
  })
const oriented = async (): Promise<Identity> =>
  ((await asAdmin(objects, 'Query', 'orient')) as { identity: Identity }).identity

/** `orient`, whichever way the caller asked about the identity. */
const orientAsking = (args: Record<string, unknown>) =>
  asAdmin(objects, 'Query', 'orient', args) as Promise<{ identity?: Identity | null }>

/**
 * The counts sent while something runs, and nothing else the handler reads.
 *
 * `Select: 'COUNT'` rather than the table alone: `requireMember` resolves the
 * caller out of the same partition, and a hook that matched on `Member` would
 * count that too — so "no count was sent" would be answered by a read that has
 * nothing to do with counting.
 */
const countsDuring = async (run: () => Promise<unknown>): Promise<number> => {
  let counts = 0
  proxy.onRequest = (event) => {
    if (event.operation === 'Query' && event.table === memberTable && event.select === 'COUNT') {
      counts += 1
    }
  }
  try {
    await run()
  } finally {
    proxy.onRequest = undefined
  }
  return counts
}

const put = (memberId: string, status: 'active' | 'banned', role = 'member') =>
  db.send(
    new PutCommand({
      TableName: memberTable,
      Item: {
        workspaceId: WORKSPACE_ID,
        memberId,
        role,
        status,
        createdAt: 'now',
        updatedAt: 'now',
      },
    }),
  )

const wipeMembers = async () => {
  const { Items } = await db.send(new ScanCommand({ TableName: memberTable }))
  for (const item of Items ?? []) {
    await db.send(
      new DeleteCommand({
        TableName: memberTable,
        Key: { workspaceId: item.workspaceId, memberId: item.memberId },
      }),
    )
  }
}

/**
 * One row per page, for the whole of the count's walk.
 *
 * The ceiling and the empty-page case are both about what happens across
 * pages, and a handful of rows fits in one page however they are written. The
 * `Limit` goes on the wire rather than into the handler so that the code being
 * exercised is the code that runs in production, unparameterised.
 *
 * Only the count's own query is touched: it is the one `Query` this handler
 * sends to `Member`, and `requireMember` resolves the caller with a `GetItem`.
 */
const onePageAtATime = () => {
  proxy.rewriteRequest = (event, body) => {
    if (event.operation !== 'Query' || event.table !== memberTable) return undefined
    return { ...body, Limit: 1 }
  }
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(tableEnvironment(suffix))
  // Before the imports, and left in place: the SDK reads it when it sends, so
  // restoring it afterwards would send every request straight past the proxy.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  ;({ handler: workspace } = (await import('./handler')) as never)
  ;({ handler: objects } = (await import('../objects/handler')) as never)
}, 180_000)

afterAll(async () => {
  if (!available) return
  proxy.onRequest = undefined
  proxy.rewriteRequest = undefined
  await proxy.close()
  await dropTables(client, suffix)
})

beforeEach(async () => {
  if (!available) return
  proxy.onRequest = undefined
  proxy.rewriteRequest = undefined
  await wipeMembers()
  await put(admin, 'active', 'admin')
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe.skipIf(!available)('counting the people in a workspace', () => {
  it('counts the active ones and leaves out the banned', async () => {
    await put('bbb', 'active')
    await put('ccc', 'active')
    await put('ddd', 'banned')
    await put('eee', 'banned')

    // Three: the admin and the two active members. A banned member reads
    // nothing and writes nothing, so counting them would say this workspace is
    // shared with people who were shown the door.
    expect((await read()).members).toEqual({ count: 3, complete: true })
  })

  it('asks for the count strongly, because a ban a moment old is the interesting case', async () => {
    const consistency: (boolean | undefined)[] = []
    proxy.onRequest = (event) => {
      if (event.operation === 'Query' && event.table === memberTable) {
        consistency.push(event.consistentRead)
      }
    }
    await read()

    // Asserted on the wire: DynamoDB Local answers the same either way, so an
    // assertion on the answer would pass against a read that never asked.
    expect(consistency).not.toEqual([])
    expect(consistency.every(Boolean)).toBe(true)
  })

  it('does not report nobody when the first page matched nothing', async () => {
    // Sorted so the banned rows come first: `Select: 'COUNT'` counts the
    // matches on a page, so the first page answers `Count = 0` with the active
    // members still to come. A walk that took that as the end would report an
    // empty workspace, and a `personal` one would raise no warning at all.
    await put('000-banned', 'banned')
    await put('001-banned', 'banned')
    await put('yyy', 'active')
    await put('zzz', 'active')
    onePageAtATime()
    const pages: number[] = []
    proxy.onRequest = (event) => {
      if (event.operation === 'Query' && event.table === memberTable) pages.push(1)
    }

    const members = (await read()).members
    // Three: the admin, `yyy` and `zzz`. The two banned rows are the first two
    // pages, and there are deliberately not two of them either — a number that
    // happened to equal the banned rows would be reached by counting the wrong
    // ones just as well.
    expect(members).toEqual({ count: 3, complete: true })
    // And it really did page. Without this the case is indistinguishable from
    // one query that read all four rows at once and never met an empty page —
    // which is what it would be if the `Limit` stopped being applied.
    expect(pages.length).toBeGreaterThan(2)
  })

  it('stops at the ceiling and says the number is a floor', async () => {
    for (let i = 0; i < MEMBER_COUNT_MAX_PAGES + 2; i += 1) {
      await put(`m${String(i).padStart(3, '0')}`, 'active')
    }
    onePageAtATime()

    const identity = await read()
    expect(identity.members).toEqual({ count: MEMBER_COUNT_MAX_PAGES, complete: false })

    // And what an agent is handed says so. A floor printed as a total is the
    // whole reason this field is a pair.
    await describeIt()
    const instructions = renderInstructions({
      identity: { ...(await read()), projectScope: [] },
      issues: { rows: [] },
      home: { missing: true },
    })
    expect(instructions).toContain(`at least ${MEMBER_COUNT_MAX_PAGES} people`)
    expect(instructions).not.toContain(`— ${MEMBER_COUNT_MAX_PAGES} people`)
  })

  it('answers with the number unknown when the count fails, and answers', async () => {
    await put('bbb', 'active')
    await describeIt()
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    proxy.onRequest = (event) => {
      if (event.operation !== 'Query' || event.table !== memberTable) return
      // A refusal rather than a crash: 400 is not retried, so the failure
      // arrives once and the test does not wait out three backoffs.
      return {
        status: 400,
        type: 'com.amazon.coral.validate#ValidationException',
        message: 'the count was refused',
      }
    }

    const identity = await read()
    // The identity is worth answering with the count missing. Refusing the
    // whole answer would be an agent unable to connect over a line of prose.
    expect(identity.label).toBe('acme')
    expect(identity.members ?? undefined).toBeUndefined()

    // Recoverable, and logged anyway: nothing else will ever notice it.
    expect(logged.mock.calls.map(([line]) => String(line)).join('\n')).toContain(
      'members.count.failed',
    )

    const keptFor = renderInstructions({
      identity: { ...identity, projectScope: [] },
      issues: { rows: [] },
      home: { missing: true },
    })
      .split('\n')
      .find((line) => line.startsWith('Kept for:'))
    // Unknown is not zero and not one, so the line says nothing about people.
    expect(keptFor).toBe('Kept for:     an organization (organization)')
  })

  /*
   * What the MCP connection declines, measured rather than asserted about.
   *
   * A connecting session reads `readWorkspaceIdentity` first and renders that,
   * then calls `orient` for what is owed. Both counted the members, and the
   * second number was walked — strongly consistent, up to twenty pages — and
   * then thrown away, so every connection paid for the count twice.
   *
   * Both halves, because "zero" on its own would pass just as happily against
   * a build that had stopped counting altogether.
   */
  it('sends no count when the caller says it already has the identity', async () => {
    await put('bbb', 'active')

    let answer: { identity?: Identity | null } | undefined
    const counts = await countsDuring(async () => {
      answer = await orientAsking({ withIdentity: false })
    })

    expect(counts).toBe(0)
    expect(answer?.identity ?? undefined).toBeUndefined()
  })

  it('sends exactly one when nobody said otherwise', async () => {
    await put('bbb', 'active')

    let answer: { identity?: Identity | null } | undefined
    const counts = await countsDuring(async () => {
      answer = await orientAsking({})
    })

    // One walk, not none and not two. Absent means yes, so the web UI and every
    // client that predates the argument keep the identity they had.
    expect(counts).toBe(1)
    expect(answer?.identity?.members).toEqual({ count: 2, complete: true })
  })

  it('answers the same on all three paths, which share no code between two of them', async () => {
    await put('bbb', 'active')
    await put('ccc', 'active')
    await put('ddd', 'banned')

    const fromRead = (await read()).members
    const fromDescribe = (await describeIt()).members
    const fromOrient = (await oriented()).members

    expect(fromRead).toEqual({ count: 3, complete: true })
    // `orient` is the one that gets forgotten: it is a different Lambda and it
    // builds this block itself rather than through `identityOf`.
    expect(fromOrient).toEqual(fromRead)
    expect(fromDescribe).toEqual(fromRead)
  })
})
