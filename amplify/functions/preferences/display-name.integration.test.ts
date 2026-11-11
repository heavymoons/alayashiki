import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Saving your own display name, against a real DynamoDB (#157).
 *
 * As with the language, the condition is what is worth checking: the write is
 * an `UpdateItem`, which is an upsert, and only `attribute_exists` and the
 * status keep it to an active member's own existing row.
 */
const suffix = `dname${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<unknown>
let preferences: Handler

const active = 'member-active'
const banned = 'member-banned'
const bystander = 'member-bystander'
const stranger = 'member-stranger'

const setName = (memberId: string, displayName: unknown) =>
  preferences({ fieldName: 'setMyDisplayName', arguments: { displayName }, identity: { sub: memberId } })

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

const put = (memberId: string, status: string, extra: Record<string, unknown> = {}) =>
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
        ...extra,
      },
    }),
  )

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(env)
  ;({ handler: preferences } = (await import('./handler')) as never)

  await put(active, 'active', { locale: 'ja' })
  await put(banned, 'banned')
  await put(bystander, 'active', { displayName: 'Bystander' })
})

afterAll(async () => {
  if (available) await dropTables(client, suffix)
})

describe.skipIf(!available)('setMyDisplayName writes one row, the callers own', () => {
  it('saves the name trimmed, returns it, and stamps the row', async () => {
    await expect(setName(active, '  石野  ')).resolves.toBe('石野')
    const after = await member(active)
    expect(after?.displayName).toBe('石野')
    expect(after?.updatedAt).not.toBe('then')
  })

  it('changes nothing else on the row, and nothing on anybody else’s', async () => {
    await setName(active, 'Ishinao')
    const after = await member(active)
    expect(after).toMatchObject({
      role: 'member',
      status: 'active',
      email: `${active}@example.test`,
      createdAt: 'then',
      locale: 'ja',
      displayName: 'Ishinao',
    })

    const other = await member(bystander)
    expect(other?.displayName).toBe('Bystander')
    expect(other?.updatedAt).toBe('then')
  })

  it('removes the attribute when the name is empty or only spaces, and returns null', async () => {
    await setName(active, 'Ishinao')
    await expect(setName(active, '   ')).resolves.toBeNull()
    const after = await member(active)
    expect(after).not.toHaveProperty('displayName')
    expect(after?.status).toBe('active')

    await setName(active, 'Ishinao')
    await expect(setName(active, '')).resolves.toBeNull()
    expect(await member(active)).not.toHaveProperty('displayName')
  })

  it('refuses a banned member and leaves the row alone', async () => {
    await expect(setName(banned, 'Banned')).rejects.toThrow(/not an active member/)
    const after = await member(banned)
    expect(after).not.toHaveProperty('displayName')
    expect(after?.updatedAt).toBe('then')
  })

  it('refuses an account with no membership, and creates no row for it', async () => {
    await expect(setName(stranger, 'Stranger')).rejects.toThrow(/not an active member/)
    expect(await member(stranger)).toBeUndefined()
  })

  it('refuses a name that breaks a line or is too long, and keeps the one before', async () => {
    await setName(active, 'Kept')
    await expect(setName(active, 'two\nlines')).rejects.toThrow(/invalid display name/)
    await expect(setName(active, 'a'.repeat(65))).rejects.toThrow(/invalid display name: at most 64 characters/)
    await expect(setName(active, 'あ'.repeat(43))).rejects.toThrow(/invalid display name: at most 128 bytes/)
    expect((await member(active))?.displayName).toBe('Kept')
  })

  it('refuses a caller with no identity at all', async () => {
    await expect(
      preferences({ fieldName: 'setMyDisplayName', arguments: { displayName: 'x' } }),
    ).rejects.toThrow(/unauthenticated/)
  })

  it('still sets the language through the same function', async () => {
    await expect(
      preferences({ fieldName: 'setMyLocale', arguments: { locale: 'en' }, identity: { sub: active } }),
    ).resolves.toBe('en')
    const after = await member(active)
    expect(after?.locale).toBe('en')
    expect(after?.displayName).toBe('Kept')
  })

  it('refuses a field it does not answer', async () => {
    await expect(preferences({ fieldName: 'setMyRole', arguments: {}, identity: { sub: active } })).rejects.toThrow(
      /cannot answer setMyRole/,
    )
  })
})
