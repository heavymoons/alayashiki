import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Saving your own language, against a real DynamoDB.
 *
 * What is worth checking here is the condition, and a condition is exactly what
 * a mock is free to get wrong. The write is an `UpdateItem`, which is an upsert:
 * without `attribute_exists` a caller who was never admitted creates a row
 * holding a key and a language, and every reader of `Member` inherits the
 * problem. None of that is visible in the handler's shape.
 */
const suffix = `prefs${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<unknown>
let setMyLocale: Handler
let getViewer: Handler

const active = 'member-active'
const banned = 'member-banned'
const bystander = 'member-bystander'
const stranger = 'member-stranger'

const call = (handler: Handler, memberId: string, args: Record<string, unknown>) =>
  handler({ fieldName: 'setMyLocale', arguments: args, identity: { sub: memberId } })

const member = async (memberId: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('Member', suffix),
      Key: { workspaceId: WORKSPACE_ID, memberId },
      ConsistentRead: true,
    }),
  )
  return Item
}

const put = (memberId: string, status: string) =>
  db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        memberId,
        cognitoSub: memberId,
        role: 'member',
        status,
        email: `${memberId}@example.test`,
        createdAt: 'then',
        updatedAt: 'then',
      },
    }),
  )

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(env)
  ;({ handler: setMyLocale } = (await import('./handler')) as never)
  ;({ handler: getViewer } = (await import('../viewer/handler')) as never)

  await put(active, 'active')
  await put(banned, 'banned')
  await put(bystander, 'active')
}, 60_000)

afterAll(async () => {
  if (available) await dropTables(client, suffix)
}, 60_000)

describe.skipIf(!available)('setMyLocale writes one row, the callers own', () => {
  it('saves the language and stamps the row', async () => {
    const before = await member(active)
    await call(setMyLocale, active, { locale: 'ja' })
    const after = await member(active)

    expect(after?.locale).toBe('ja')
    expect(after?.updatedAt).not.toBe(before?.updatedAt)
  })

  it('changes nothing else on the row', async () => {
    await call(setMyLocale, active, { locale: 'en' })
    const after = await member(active)

    // Role and status especially: this handler must not be a way to edit them.
    expect(after?.role).toBe('member')
    expect(after?.status).toBe('active')
    expect(after?.email).toBe(`${active}@example.test`)
    expect(after?.createdAt).toBe('then')
    expect(after?.locale).toBe('en')
  })

  it('leaves other members alone', async () => {
    await call(setMyLocale, active, { locale: 'ja' })
    expect((await member(bystander))?.locale).toBeUndefined()
  })

  it('refuses a banned member', async () => {
    await expect(call(setMyLocale, banned, { locale: 'ja' })).rejects.toThrow(/not an active member/)
    expect((await member(banned))?.locale).toBeUndefined()
  })

  it('refuses an account with no membership, and creates no row for it', async () => {
    // The upsert this guards against: a valid token whose membership never
    // existed, writing a row that is a key and a language and nothing else.
    await expect(call(setMyLocale, stranger, { locale: 'ja' })).rejects.toThrow(
      /not an active member/,
    )
    expect(await member(stranger)).toBeUndefined()
  })

  it('refuses a language it does not have', async () => {
    await expect(call(setMyLocale, active, { locale: 'fr' })).rejects.toThrow(/locale/)
  })

  it('refuses a caller with no identity at all', async () => {
    await expect(setMyLocale({ fieldName: 'setMyLocale', arguments: { locale: 'ja' } })).rejects.toThrow(
      /unauthenticated/,
    )
  })
})

describe.skipIf(!available)('getViewer hands the saved language back', () => {
  it('returns what was stored, so the server can render in it', async () => {
    await call(setMyLocale, active, { locale: 'ja' })
    const viewer = (await getViewer({
      fieldName: 'getViewer',
      identity: { sub: active },
    })) as { locale?: string }

    expect(viewer.locale).toBe('ja')
  })

  it('leaves it absent for somebody who never chose', async () => {
    const viewer = (await getViewer({
      fieldName: 'getViewer',
      identity: { sub: bystander },
    })) as { locale?: string }

    expect(viewer.locale).toBeUndefined()
  })
})
