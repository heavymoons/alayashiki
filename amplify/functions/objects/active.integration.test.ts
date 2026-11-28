import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { ACTIVE_ORDER_FILLED, ACTIVE_ORDER_PLACE, WORKSPACE_ID } from '../../shared/constants'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * When a page was last active, and the `active` list ordered by it (#266),
 * through the objects handler against a real DynamoDB — with the sweep that
 * gives the pages from before #266 their place, run in between.
 *
 * The file is in order on purpose: until the sweep has left its mark the list
 * reads its fallback, and once it has the mark is remembered, so the cases
 * about the fallback come first and the ones about the new order after.
 */
const suffix = `act${Date.now()}`
const available = await localAvailable()
const db = DynamoDBDocumentClient.from(localClient())
const env = tableEnvironment(suffix)

type Answer = Record<string, unknown>
type Handler = (event: unknown) => Promise<Answer>
let handler: Handler
let fillActiveOrder: (now: string, deadline: number) => Promise<{ filled: number; complete: boolean; rowsFailed: number }>
let proxy: DdbProxy

const member = 'member-active'
const AGENT = { userArn: 'arn:aws:sts::111122223333:assumed-role/alayashiki-mcp/session' }

const call = (typeName: 'Query' | 'Mutation', fieldName: string, args: Record<string, unknown>) =>
  handler({
    typeName,
    fieldName,
    arguments: { ...args, actorId: member, agent: 'test-agent', withLately: false },
    identity: AGENT,
    source: null,
    request: { headers: {} },
    prev: null,
  })
const query = (field: string, args: Record<string, unknown>) => call('Query', field, args)
const mutate = (field: string, args: Record<string, unknown>) => call('Mutation', field, args)

const refusedWith = async (pending: Promise<unknown>): Promise<string> => {
  try {
    await pending
  } catch (error) {
    return String((error as Error).message).split(':')[0]!
  }
  throw new Error('it was not refused')
}

const unique = (label: string) => `${label} ${Math.random().toString(36).slice(2, 8)}`
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))

type Written = { pageId: string; revisionId: string; issueNumber?: number }
const create = async (title: string, type = 'document') =>
  (await mutate('writePage', { title, content: 'body', type })) as unknown as Written
const row = async (pageId: string) =>
  (
    await db.send(
      new GetCommand({ TableName: tableName('Page', suffix), Key: { workspaceId: WORKSPACE_ID, pageId }, ConsistentRead: true }),
    )
  ).Item!

type Listed = { pages: { pageId: string; lastActiveAt?: string; updatedAt: string }[]; cursor?: string }
/** Every page of the `active` list, walked `limit` at a time. */
const walk = async (limit: number, from?: string): Promise<{ ids: string[]; calls: number }> => {
  const ids: string[] = []
  let cursor = from
  let calls = 0
  do {
    const answer = (await query('listDerivedPages', { list: 'active', limit, ...(cursor ? { cursor } : {}) })) as unknown as Listed
    ids.push(...answer.pages.map((page) => page.pageId))
    cursor = answer.cursor
    calls += 1
  } while (cursor)
  return { ids, calls }
}
const activeIds = async () => (await walk(100)).ids

/** A page as one written before #266 left it: no `lastActiveAt`, no place in `byTypeActive`. */
const makeLegacy = (pageId: string) =>
  db.send(
    new UpdateCommand({
      TableName: tableName('Page', suffix),
      Key: { workspaceId: WORKSPACE_ID, pageId },
      UpdateExpression: 'REMOVE lastActiveAt, typeActiveSk',
    }),
  )

beforeAll(async () => {
  if (!available) return
  await createTables(localClient(), suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(env)
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  ;({ handler } = (await import('./handler')) as never)
  ;({ fillActiveOrder } = (await import('../reconcile/handler')) as never)
  await db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: { workspaceId: WORKSPACE_ID, memberId: member, role: 'member', status: 'active', createdAt: 'now', updatedAt: 'now' },
    }),
  )
  await db.send(
    new PutCommand({
      TableName: tableName('Workspace', suffix),
      Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now' },
    }),
  )
}, 120_000)

afterEach(() => {
  if (proxy) proxy.onRequest = undefined
})

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await dropTables(localClient(), suffix)
})

const legacy: string[] = []

describe.skipIf(!available)('before the sweep has placed every page', () => {
  it('lists a page from before #266 on the fallback, newest change first, so none is dropped', async () => {
    for (let n = 0; n < 3; n += 1) {
      const page = await create(unique(`legacy ${n}`))
      legacy.push(page.pageId)
      await makeLegacy(page.pageId)
      await pause(5)
    }
    const fresh = await create(unique('fresh'))
    const listed = (await query('listDerivedPages', { list: 'active', limit: 100 })) as unknown as Listed
    // byTypeStatus, newest change first: the fresh one, then the legacy ones newest first.
    expect(listed.pages.map((page) => page.pageId)).toEqual([fresh.pageId, ...[...legacy].reverse()])
    expect(listed.pages.find((page) => page.pageId === legacy[0])!.lastActiveAt).toBeUndefined()
  })

  it('pages through the fallback with every page once', async () => {
    const all = await activeIds()
    const paged = await walk(1)
    expect(paged.ids).toEqual(all)
    expect(paged.calls).toBeGreaterThan(1)
  })

  it('gives a page marked useful its place even before the sweep, and the sweep then leaves it alone', async () => {
    const marked = (await mutate('markPageUseful', { pageId: legacy[0] })) as { lastActiveAt: string }
    expect(await row(legacy[0]!)).toMatchObject({
      lastActiveAt: marked.lastActiveAt,
      typeActiveSk: `${marked.lastActiveAt}#${legacy[0]}`,
    })
  })
})

describe.skipIf(!available)('the sweep', () => {
  let cursorFromFallback: string | undefined

  it('places every page that has no place, from its updatedAt, and marks the workspace done', async () => {
    // A cursor taken on the fallback before the mark: it has to stay there.
    const first = (await query('listDerivedPages', { list: 'active', limit: 1 })) as unknown as Listed
    cursorFromFallback = first.cursor
    expect(cursorFromFallback).toBeDefined()

    const before = await Promise.all(legacy.map(row))
    const result = await fillActiveOrder(new Date().toISOString(), Date.now() + 60_000)
    // The one marked useful already had its key.
    expect(result).toMatchObject({ filled: 2, rowsFailed: 0, complete: true })
    for (const [index, pageId] of legacy.entries()) {
      const after = await row(pageId)
      if (index === 0) {
        expect(after.lastActiveAt).toBe(before[0]!.lastActiveAt)
        continue
      }
      expect(after.lastActiveAt).toBe(before[index]!.updatedAt)
      expect(after.typeActiveSk).toBe(`${String(before[index]!.updatedAt)}#${pageId}`)
      // Nothing else of the page moved, and the write is not counted.
      expect(after.updatedAt).toBe(before[index]!.updatedAt)
      expect(after.writeCount).toBe(before[index]!.writeCount)
    }
    const workspace = (
      await db.send(new GetCommand({ TableName: tableName('Workspace', suffix), Key: { workspaceId: WORKSPACE_ID } }))
    ).Item!
    expect(typeof workspace[ACTIVE_ORDER_FILLED]).toBe('string')
  })

  it('does nothing on the next run but look at its mark', async () => {
    expect(await fillActiveOrder(new Date().toISOString(), Date.now() + 60_000)).toMatchObject({ filled: 0, complete: true })
  })

  it('leaves a list begun on the fallback on the fallback, to its end, with no page twice', async () => {
    const rest = await walk(1, cursorFromFallback)
    const all = await activeIds()
    expect(new Set(rest.ids).size).toBe(rest.ids.length)
    expect(rest.ids).toHaveLength(all.length - 1)
  })
})

describe.skipIf(!available)('the active list, once every page is placed', () => {
  it('is in order of last activity: a create, an edit and a mark move a page up; a status change and a comment do not', async () => {
    const a = await create(unique('a'))
    await pause(5)
    const b = await create(unique('b'))
    await pause(5)
    const c = await create(unique('c'))
    const top = async (n: number) => (await activeIds()).slice(0, n)
    expect(await top(3)).toEqual([c.pageId, b.pageId, a.pageId])

    await pause(5)
    await mutate('writePage', { pageId: a.pageId, expectedRevisionId: a.revisionId, content: 'edited' })
    expect(await top(3)).toEqual([a.pageId, c.pageId, b.pageId])

    await pause(5)
    await mutate('commentOnPage', { pageId: b.pageId, body: 'a note' })
    await mutate('setPageStatus', { pageId: b.pageId, status: 'inactive' })
    await mutate('setPageStatus', { pageId: b.pageId, status: 'active' })
    expect(await top(3)).toEqual([a.pageId, c.pageId, b.pageId])

    await pause(5)
    const before = await row(b.pageId)
    const marked = (await mutate('markPageUseful', { pageId: b.pageId })) as { pageId: string; lastActiveAt: string }
    expect(marked.pageId).toBe(b.pageId)
    expect(await top(3)).toEqual([b.pageId, a.pageId, c.pageId])

    // Nothing but its activity moved: not its body, its feed, its status or its place in recent.
    const after = await row(b.pageId)
    for (const field of ['currentRevisionId', 'updatedAt', 'wsUpdatedSk', 'typeStatusPk', 'typeStatusSk', 'status', 'keywords', 'commentCount', 'activeCommentCount']) {
      expect({ field, value: after[field] }).toEqual({ field, value: before[field] })
    }
    expect(after.lastActiveAt).toBe(marked.lastActiveAt)
    expect(after.writeCount).toBe(Number(before.writeCount) + 1)
    const reading = (await query('listPageChanges', { since: null, limit: 100 })) as { items: { pageId: string; updatedAt: string }[] }
    expect(reading.items.filter((item) => item.pageId === b.pageId).map((item) => item.updatedAt)).toEqual([before.updatedAt])
  })

  it('is not moved by reading a page or finding it', async () => {
    const order = await activeIds()
    const last = order[order.length - 1]!
    await query('readPage', { pageId: last })
    await query('listDerivedPages', { contains: 'legacy' })
    expect(await activeIds()).toEqual(order)
  })

  it('pages in order with no page twice and none missed', async () => {
    const all = await activeIds()
    expect(all.length).toBeGreaterThan(5)
    const paged = await walk(2)
    expect(paged.ids).toEqual(all)
    expect(paged.calls).toBeGreaterThanOrEqual(Math.ceil(all.length / 2))
  })

  it('leaves out a closed document and a deleted one, and a closed one marked useful stays closed and out', async () => {
    const closed = await create(unique('closed'))
    await mutate('setPageStatus', { pageId: closed.pageId, status: 'inactive' })
    await mutate('markPageUseful', { pageId: closed.pageId })
    expect((await row(closed.pageId)).status).toBe('inactive')

    const deleted = await create(unique('deleted'))
    await mutate('deletePage', { pageId: deleted.pageId, expectedRevisionId: deleted.revisionId })
    const stripped = await row(deleted.pageId)
    expect(stripped.typeActiveSk).toBeUndefined()
    expect(typeof stripped.lastActiveAt).toBe('string')

    const ids = await activeIds()
    expect(ids).not.toContain(closed.pageId)
    expect(ids).not.toContain(deleted.pageId)
    expect(await refusedWith(mutate('markPageUseful', { pageId: deleted.pageId }))).toBe('gone')
    expect((await row(deleted.pageId)).typeActiveSk).toBeUndefined()
  })

  it('marks an issue by its number, a document by its title, and refuses what names nothing', async () => {
    const issue = await create(unique('an issue'), 'issue')
    expect(await mutate('markPageUseful', { issueNumber: issue.issueNumber })).toMatchObject({ pageId: issue.pageId })
    const title = unique('by title')
    const document = await create(title)
    expect(await mutate('markPageUseful', { title })).toMatchObject({ pageId: document.pageId })
    expect(await refusedWith(mutate('markPageUseful', { pageId: '00000000-0000-4000-8000-000000000000' }))).toBe('notFound')
    expect(await refusedWith(mutate('markPageUseful', {}))).toBe('invalid')
  })

  it('ends concurrent marks and edits on one page with its key matching its time', async () => {
    const page = await create(unique('busy'))
    let revisionId = page.revisionId
    const edits = (async () => {
      for (let n = 0; n < 3; n += 1) {
        const edited = (await mutate('writePage', { pageId: page.pageId, expectedRevisionId: revisionId, content: `v${n}` })) as unknown as Written
        revisionId = edited.revisionId
      }
    })()
    const marks = Promise.all(Array.from({ length: 4 }, () => mutate('markPageUseful', { pageId: page.pageId })))
    const [, answers] = await Promise.all([edits, marks])
    const after = await row(page.pageId)
    // Last writer wins (#266): the stored time is one of the writes', a few
    // milliseconds either way, and the key always matches it.
    expect(after.typeActiveSk).toBe(`${String(after.lastActiveAt)}#${page.pageId}`)
    expect(answers).toHaveLength(4)
    expect((await activeIds())[0]).toBe(page.pageId)
  })
})

describe.skipIf(!available)('the sweep, over more than one run', () => {
  /**
   * A workspace too large to read in one share, made small: every read of the
   * work list returns one row, and every run's share is already spent, so a
   * run reads once and stops. A sweep that began each run at the top would
   * read the same first row — already done, so filtered out — for ever.
   */
  it('goes on from where the last run stopped, and reaches the end and the mark', async () => {
    const workspaces = tableName('Workspace', suffix)
    const pages: string[] = []
    for (let n = 0; n < 3; n += 1) {
      const page = await create(unique(`late legacy ${n}`))
      pages.push(page.pageId)
      await makeLegacy(page.pageId)
    }
    // One legacy page in another partition too.
    await mutate('setPageStatus', { pageId: pages[2], status: 'inactive' })
    await makeLegacy(pages[2]!)
    await db.send(
      new UpdateCommand({
        TableName: workspaces,
        Key: { workspaceId: WORKSPACE_ID },
        UpdateExpression: 'REMOVE #filled, #place',
        ExpressionAttributeNames: { '#filled': ACTIVE_ORDER_FILLED, '#place': ACTIVE_ORDER_PLACE },
      }),
    )
    const placeOf = async () =>
      (await db.send(new GetCommand({ TableName: workspaces, Key: { workspaceId: WORKSPACE_ID }, ConsistentRead: true }))).Item!

    proxy.rewriteRequest = (event, body) =>
      event.operation === 'Query' && event.index === 'byTypeStatus' ? { ...body, Limit: 1 } : undefined
    const before = (await walk(100)).ids.length + 1
    let runs = 0
    let result = { complete: false } as { complete: boolean; filled: number; rowsFailed: number }
    let filled = 0
    const places: string[] = []
    try {
      while (!result.complete && runs < 500) {
        result = await fillActiveOrder(new Date().toISOString(), 0)
        filled += result.filled
        runs += 1
        const place = (await placeOf())[ACTIVE_ORDER_PLACE]
        if (typeof place === 'string') places.push(place)
      }
    } finally {
      proxy.rewriteRequest = undefined
    }

    expect(result).toMatchObject({ complete: true, rowsFailed: 0 })
    expect(filled).toBe(pages.length)
    // It took many runs, each going on from the last: one starting at the top
    // would read the same first row every time and never get here.
    expect(runs).toBeGreaterThan(before)
    expect(places.some((place) => JSON.parse(place).partition > 0)).toBe(true)
    for (const pageId of pages) {
      const after = await row(pageId)
      expect(after.typeActiveSk).toBe(`${String(after.lastActiveAt)}#${pageId}`)
    }
    const workspace = await placeOf()
    expect(typeof workspace[ACTIVE_ORDER_FILLED]).toBe('string')
    expect(workspace[ACTIVE_ORDER_PLACE]).toBeUndefined()
  }, 120_000)

  it('starts at the top when the place it finds cannot be read', async () => {
    const workspaces = tableName('Workspace', suffix)
    const page = await create(unique('unreadable place'))
    await makeLegacy(page.pageId)
    await db.send(
      new UpdateCommand({
        TableName: workspaces,
        Key: { workspaceId: WORKSPACE_ID },
        UpdateExpression: 'REMOVE #filled SET #place = :junk',
        ExpressionAttributeNames: { '#filled': ACTIVE_ORDER_FILLED, '#place': ACTIVE_ORDER_PLACE },
        ExpressionAttributeValues: { ':junk': 'not a place' },
      }),
    )
    expect(await fillActiveOrder(new Date().toISOString(), Date.now() + 60_000)).toMatchObject({ complete: true, filled: 1 })
    expect((await row(page.pageId)).typeActiveSk).toBeDefined()
  })
})
