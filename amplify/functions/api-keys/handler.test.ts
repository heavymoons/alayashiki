import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The read-only flag on an API key (#322): chosen when it is issued, stored on
 * the row, and absent on rows written before it — which read as read-and-write.
 *
 * The DynamoDB client is stubbed: what is asserted is the row written and the
 * summary listed, which is all this resolver decides.
 */
const { send } = vi.hoisted(() => ({ send: vi.fn() }))
vi.mock('@aws-sdk/lib-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/lib-dynamodb')>()
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send }) } }
})

process.env.API_KEY_TABLE = 'api-keys'
process.env.MEMBER_TABLE = 'members'

const { handler } = await import('./handler')

const event = (fieldName: string, args: Record<string, unknown> = {}) =>
  ({ fieldName, arguments: args, identity: { sub: 'member-1' } }) as never

/** What was put into the key table, by the last `PutCommand`. */
const putItem = () => {
  const put = send.mock.calls.map(([command]) => command).find((command) => command.constructor.name === 'PutCommand')
  return put?.input.Item as Record<string, unknown>
}

let listed: Record<string, unknown>[] = []

beforeEach(() => {
  send.mockReset()
  listed = []
  vi.spyOn(console, 'log').mockImplementation(() => {})
  send.mockImplementation(async (command: { constructor: { name: string }; input: { TableName?: string } }) => {
    if (command.constructor.name === 'GetCommand') return { Item: { status: 'active' } }
    if (command.constructor.name === 'QueryCommand') return { Items: listed }
    return {}
  })
})

describe('issuing a key', () => {
  it('issues a read-and-write key when nothing is chosen, as before', async () => {
    const issued = (await handler(event('createApiKey', { agentLabel: 'laptop' }))) as { readOnly: boolean }
    expect(issued.readOnly).toBe(false)
    expect(putItem().readOnly).toBe(false)
  })

  it('stores a read-only key when one is asked for', async () => {
    const issued = (await handler(event('createApiKey', { agentLabel: 'reader', readOnly: true }))) as { readOnly: boolean }
    expect(issued.readOnly).toBe(true)
    expect(putItem().readOnly).toBe(true)
  })

  it('takes only an explicit true as read-only', async () => {
    await handler(event('createApiKey', { agentLabel: 'x', readOnly: null }))
    expect(putItem().readOnly).toBe(false)
  })
})

describe('listing keys', () => {
  it('says which are read-only, and a row from before the flag is read-and-write', async () => {
    listed = [
      { keyId: 'k-new', agentLabel: 'reader', createdAt: '2026-12-01T00:00:00.000Z', readOnly: true },
      { keyId: 'k-old', agentLabel: 'legacy', createdAt: '2026-01-01T00:00:00.000Z' },
    ]
    const { items } = (await handler(event('listApiKeys'))) as { items: { keyId: string; readOnly: boolean }[] }
    expect(items.map((item) => [item.keyId, item.readOnly])).toEqual([
      ['k-new', true],
      ['k-old', false],
    ])
  })
})
