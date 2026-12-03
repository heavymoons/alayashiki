import { randomUUID } from 'node:crypto'

import { DynamoDBDocumentClient, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Bookmarks against a real DynamoDB (#307).
 *
 * What matters here is what a mock is free to get wrong: the transaction's
 * guards, whose row a key reaches, and that a cursor cannot leave the caller's
 * own partition.
 */
const suffix = `bkm${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Row = { pageId: string; title: string; deleted: boolean; gone: boolean }
type List = { items: Row[]; cursor: string | null }
type Handler = (event: unknown) => Promise<unknown>
let handler: Handler

const alice = 'member-alice'
const bob = 'member-bob'
const banned = 'member-banned'
const stranger = 'member-stranger'

const call = (fieldName: string, memberId: string, args: Record<string, unknown>) =>
  handler({ fieldName, arguments: args, identity: { sub: memberId } })
const set = (memberId: string, pageId: string, bookmarked: boolean) =>
  call('setPageBookmark', memberId, { pageId, bookmarked })
const list = (memberId: string, args: Record<string, unknown> = {}) =>
  call('listMyBookmarks', memberId, args) as Promise<List>

const putMember = (memberId: string, status: string) =>
  db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: { workspaceId: WORKSPACE_ID, memberId, cognitoSub: memberId, role: 'member', status },
    }),
  )

const putPage = async (title: string, extra: Record<string, unknown> = {}): Promise<string> => {
  const pageId = randomUUID()
  await db.send(
    new PutCommand({
      TableName: tableName('Page', suffix),
      Item: { workspaceId: WORKSPACE_ID, pageId, type: 'document', status: 'active', title, updatedAt: 'then', ...extra },
    }),
  )
  return pageId
}

const updatePage = (pageId: string, expression: string, values: Record<string, unknown>) =>
  db.send(
    new UpdateCommand({
      TableName: tableName('Page', suffix),
      Key: { workspaceId: WORKSPACE_ID, pageId },
      UpdateExpression: expression,
      ExpressionAttributeValues: values,
    }),
  )

/** Every page of a listing, following the cursor. */
const all = async (memberId: string, args: Record<string, unknown> = {}): Promise<Row[]> => {
  const rows: Row[] = []
  let cursor: string | null = null
  for (let page = 0; page < 50; page += 1) {
    const answer: List = await list(memberId, { ...args, ...(cursor ? { cursor } : {}) })
    rows.push(...answer.items)
    cursor = answer.cursor
    if (!cursor) return rows
  }
  throw new Error('the listing did not end')
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(env)
  ;({ handler } = (await import('./handler')) as never)
  await putMember(alice, 'active')
  await putMember(bob, 'active')
  await putMember(banned, 'banned')
})

afterAll(async () => {
  if (available) await dropTables(client, suffix)
})

describe.skipIf(!available)('bookmarks are each member’s own', () => {
  it('adds and removes, idempotently, and answers whether a page is bookmarked', async () => {
    const pageId = await putPage('Design notes')
    expect(await set(alice, pageId, true)).toBe(true)
    expect(await set(alice, pageId, true)).toBe(true)
    expect(await call('pageBookmarked', alice, { pageId })).toBe(true)
    expect((await all(alice)).filter((row) => row.pageId === pageId)).toHaveLength(1)

    expect(await set(alice, pageId, false)).toBe(false)
    expect(await set(alice, pageId, false)).toBe(false)
    expect(await call('pageBookmarked', alice, { pageId })).toBe(false)
  })

  it('never shows or touches another member’s bookmarks', async () => {
    const pageId = await putPage('Shared page')
    await set(alice, pageId, true)

    expect((await all(bob)).some((row) => row.pageId === pageId)).toBe(false)
    expect(await call('pageBookmarked', bob, { pageId })).toBe(false)
    // Bob removing "his" bookmark of the page leaves Alice's.
    await set(bob, pageId, false)
    expect(await call('pageBookmarked', alice, { pageId })).toBe(true)
  })

  it('keeps a hand-made cursor inside the caller’s own bookmarks', async () => {
    const own = await putPage('Bob only')
    await set(bob, own, true)
    const alicePage = await putPage('Alice only')
    await set(alice, alicePage, true)

    // A position far in the future, naming Alice's page: Bob still reads only Bob's rows.
    const forged = `2999-01-01T00:00:00.000Z#${alicePage}`
    const rows = (await list(bob, { cursor: forged })).items
    expect(rows.some((row) => row.pageId === alicePage)).toBe(false)
    await expect(list(bob, { cursor: 'WS#ws-default#MEMBER#member-alice' })).rejects.toThrow(/invalid/)
  })

  it('refuses a banned member and an account with no membership, and writes nothing for them', async () => {
    const pageId = await putPage('Off limits')
    for (const who of [banned, stranger]) {
      await expect(set(who, pageId, true)).rejects.toThrow(/not an active member/)
      await expect(list(who)).rejects.toThrow(/not an active member/)
      await expect(call('pageBookmarked', who, { pageId })).rejects.toThrow(/not an active member/)
    }
    await putMember(banned, 'active')
    expect(await call('pageBookmarked', banned, { pageId })).toBe(false)
    await putMember(banned, 'banned')
  })

  it('adds only a page that is there to read, and still lists and removes one that has since gone', async () => {
    const missing = randomUUID()
    await expect(set(alice, missing, true)).rejects.toThrow(/notFound/)
    const deleted = await putPage('Already deleted', { deletedAt: 'then' })
    await expect(set(alice, deleted, true)).rejects.toThrow(/notFound/)

    const doomed = await putPage('Secret title')
    await set(alice, doomed, true)
    await updatePage(doomed, 'SET deletedAt = :at', { ':at': 'now' })
    expect((await all(alice)).find((row) => row.pageId === doomed)).toMatchObject({ deleted: true, gone: false })

    // A purge empties the page's title; the bookmark never held a copy of it.
    await updatePage(doomed, 'SET purgeState = :state, title = :empty', { ':state': 'purged', ':empty': '' })
    const row = (await all(alice)).find((entry) => entry.pageId === doomed)
    expect(row).toMatchObject({ title: '', gone: true })
    expect(await set(alice, doomed, false)).toBe(false)
  })

  it('shows a page under its current title, and searches titles across pages of the listing', async () => {
    const renamed = await putPage('Old name')
    await set(alice, renamed, true)
    await updatePage(renamed, 'SET title = :title', { ':title': 'Ｒｅｎａｍｅｄ Plan' })
    expect((await all(alice)).find((row) => row.pageId === renamed)?.title).toBe('Ｒｅｎａｍｅｄ Plan')

    const many: string[] = []
    for (let i = 0; i < 7; i += 1) {
      const pageId = await putPage(i % 2 === 0 ? `Meeting ${i}` : `Other ${i}`)
      await set(alice, pageId, true)
      many.push(pageId)
    }
    // Small pages force the search to cross several of them.
    const found = await all(alice, { contains: 'meeting', limit: 2 })
    expect(found.map((entry) => entry.title).sort()).toEqual(['Meeting 0', 'Meeting 2', 'Meeting 4', 'Meeting 6'])
    // Width and case are ignored, as titles do.
    expect((await all(alice, { contains: 'renamed' })).map((entry) => entry.pageId)).toEqual([renamed])

    const everything = await all(alice, { limit: 3 })
    expect(new Set(everything.map((entry) => entry.pageId)).size).toBe(everything.length)
    for (const pageId of many) expect(everything.some((entry) => entry.pageId === pageId)).toBe(true)
  })
})
