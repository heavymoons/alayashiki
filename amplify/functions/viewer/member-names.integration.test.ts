import { BatchWriteCommand, DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Every member's name, as any active member may read it (#157), against a real
 * DynamoDB.
 *
 * What a mock could not show: that the projection really leaves the address,
 * role and status unread, that a banned member's row is still in the answer,
 * and that a partition larger than one Query page is followed to the end.
 */
const suffix = `names${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<unknown>
let viewer: Handler

const admin = 'member-admin'
const named = 'member-named'
const unnamed = 'member-unnamed'
const banned = 'member-banned'
const stranger = 'member-stranger'

type Names = { names: Record<string, unknown>[] }
const listNames = (memberId?: string) =>
  viewer({ fieldName: 'listMemberNames', identity: memberId ? { sub: memberId } : null }) as Promise<Names>

const put = (memberId: string, role: string, status: string, extra: Record<string, unknown> = {}) =>
  db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        memberId,
        cognitoSub: memberId,
        role,
        status,
        email: `${memberId}@example.test`,
        locale: 'ja',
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
  ;({ handler: viewer } = (await import('./handler')) as never)

  await put(admin, 'admin', 'active', { displayName: 'The Admin' })
  await put(named, 'member', 'active', { displayName: '佐藤' })
  await put(unnamed, 'member', 'active')
  await put(banned, 'member', 'banned', { displayName: 'Gone' })
})

afterAll(async () => {
  if (available) await dropTables(client, suffix)
})

describe.skipIf(!available)('listMemberNames', () => {
  it('answers an active member with every member, banned included', async () => {
    const { names } = await listNames(unnamed)
    const byId = new Map(names.map((name) => [name.memberId, name.displayName]))
    expect(byId).toEqual(
      new Map<string, unknown>([
        [admin, 'The Admin'],
        [named, '佐藤'],
        [unnamed, undefined],
        [banned, 'Gone'],
      ]),
    )
  })

  it('carries nothing but the id and the name — no address, role, status or language', async () => {
    const { names } = await listNames(named)
    expect(names.length).toBeGreaterThan(0)
    for (const name of names) {
      expect(Object.keys(name).every((key) => key === 'memberId' || key === 'displayName')).toBe(true)
    }
    expect(JSON.stringify(names)).not.toContain('example.test')
  })

  it('refuses a banned caller', async () => {
    await expect(listNames(banned)).rejects.toThrow(/not an active member/)
  })

  it('refuses an account with no membership, and one with no identity', async () => {
    await expect(listNames(stranger)).rejects.toThrow(/not an active member/)
    await expect(listNames()).rejects.toThrow(/not an active member/)
  })

  it('still answers getViewer through the same function', async () => {
    const answer = (await viewer({ fieldName: 'getViewer', identity: { sub: named } })) as Record<string, unknown>
    expect(answer).toMatchObject({ memberId: named, role: 'member', status: 'active', displayName: '佐藤' })
    await expect(viewer({ fieldName: 'getViewer', identity: { sub: banned } })).resolves.toBeNull()
  })

  it('follows a partition larger than one Query page to the end', async () => {
    // A Query page stops at 1 MB read, counted before the projection. 300 rows
    // of 4 KB each is about 1.2 MB, so the read takes at least two pages.
    const padding = 'x'.repeat(4_000)
    const extra = Array.from({ length: 300 }, (_, i) => `member-bulk-${String(i).padStart(3, '0')}`)
    for (let i = 0; i < extra.length; i += 25) {
      await db.send(
        new BatchWriteCommand({
          RequestItems: {
            [tableName('Member', suffix)]: extra.slice(i, i + 25).map((memberId) => ({
              PutRequest: {
                Item: {
                  workspaceId: WORKSPACE_ID,
                  memberId,
                  cognitoSub: memberId,
                  role: 'member',
                  status: 'active',
                  displayName: `bulk ${memberId.slice(-3)}`,
                  padding,
                  createdAt: 'then',
                  updatedAt: 'then',
                },
              },
            })),
          },
        }),
      )
    }

    const log = vi.spyOn(console, 'log')
    try {
      const { names } = await listNames(admin)
      expect(names).toHaveLength(4 + extra.length)
      expect(new Set(names.map((name) => name.memberId)).size).toBe(4 + extra.length)
      expect(names.find((name) => name.memberId === 'member-bulk-299')?.displayName).toBe('bulk 299')
      expect(JSON.stringify(names)).not.toContain(padding)

      const line = log.mock.calls
        .map(([first]) => (typeof first === 'string' ? (JSON.parse(first) as Record<string, unknown>) : {}))
        .find((entry) => entry.event === 'viewer.member-names')
      expect(line).toMatchObject({ count: 4 + extra.length })
      expect(line?.pages as number).toBeGreaterThan(1)
    } finally {
      log.mockRestore()
    }
  })
})
