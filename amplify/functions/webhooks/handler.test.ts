import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The webhook destination fields (#323): an active administrator's alone,
 * and the signing secret shown once — in the answer that registers it — and
 * never in a listing or a log line.
 *
 * The DynamoDB client is stubbed, as the API key fields' tests stub it: what
 * is asserted is who is refused, what is written, what is read back and what
 * is answered.
 */
const { send } = vi.hoisted(() => ({ send: vi.fn() }))
vi.mock('@aws-sdk/lib-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/lib-dynamodb')>()
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send }) } }
})

process.env.WEBHOOK_DESTINATION_TABLE = 'webhook-destinations'
process.env.MEMBER_TABLE = 'members'

const { handler } = await import('./handler')

type Command = { constructor: { name: string }; input: Record<string, unknown> }

let member: Record<string, unknown> | undefined
let stored: Record<string, unknown>[]
const logged: string[] = []

const commands = (name: string) =>
  send.mock.calls.map(([command]) => command as Command).filter((command) => command.constructor.name === name)

const cancellation = (...codes: string[]) => Object.assign(new Error('transaction cancelled'), {
  name: 'TransactionCanceledException',
  CancellationReasons: codes.map((Code) => ({ Code })),
})

beforeEach(() => {
  send.mockReset()
  logged.length = 0
  member = { role: 'admin', status: 'active' }
  stored = []
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => void logged.push(String(line)))
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => void logged.push(String(line)))
  send.mockImplementation(async (command: Command) => {
    if (command.constructor.name === 'GetCommand') return { Item: member }
    // The table answers whatever it holds; the projection is the caller's to ask for.
    if (command.constructor.name === 'QueryCommand') return { Items: stored }
    return {}
  })
})

const asAdmin = (fieldName: string, args: Record<string, unknown> = {}) =>
  ({ fieldName, arguments: args, identity: { sub: 'admin-1' } }) as never

describe('who may manage webhooks', () => {
  it.each([
    ['listWebhookDestinations', {}],
    ['createWebhookDestination', { url: 'https://hooks.example.com/' }],
    ['setWebhookDestinationEnabled', { destinationId: 'd', enabled: false }],
    ['removeWebhookDestination', { destinationId: 'd' }],
  ])('refuses %s to a member who is not an administrator, writing nothing', async (fieldName, args) => {
    member = { role: 'member', status: 'active' }
    await expect(handler(asAdmin(fieldName, args))).rejects.toThrow(/^forbidden: /)
    expect(send.mock.calls.map(([command]) => (command as Command).constructor.name)).toEqual(['GetCommand'])
  })

  it('refuses a banned administrator and somebody with no Member row', async () => {
    member = { role: 'admin', status: 'banned' }
    await expect(handler(asAdmin('listWebhookDestinations'))).rejects.toThrow(/^forbidden: /)
    member = undefined
    await expect(handler(asAdmin('listWebhookDestinations'))).rejects.toThrow(/^forbidden: /)
  })

  it('refuses an IAM caller — an agent through the MCP role — before reading anything', async () => {
    const iam = {
      fieldName: 'createWebhookDestination',
      arguments: { url: 'https://hooks.example.com/' },
      identity: { userArn: 'arn:aws:sts::123456789012:assumed-role/mcp/fn' },
    } as never
    await expect(handler(iam)).rejects.toThrow(/^forbidden: /)
    expect(send).not.toHaveBeenCalled()
  })

  it('refuses a caller with no identity at all', async () => {
    await expect(handler({ fieldName: 'listWebhookDestinations', arguments: {}, identity: null } as never)).rejects.toThrow(/^forbidden: /)
    expect(send).not.toHaveBeenCalled()
  })
})

describe('registering a destination', () => {
  it('stores a fresh secret, answers with it once, and never logs it', async () => {
    const created = (await handler(asAdmin('createWebhookDestination', { url: 'https://hooks.example.com/in', description: ' CI  bridge ' }))) as {
      destinationId: string
      signingSecret: string
      url: string
      description?: string
      enabled: boolean
    }
    expect(created.signingSecret).toMatch(/^whsec_/)
    expect(created).toMatchObject({ url: 'https://hooks.example.com/in', description: 'CI bridge', enabled: true })
    const [transaction] = commands('TransactWriteCommand')
    const [put, counter] = transaction!.input.TransactItems as [{ Put: { Item: Record<string, unknown> } }, { Update: object }]
    expect(put.Put.Item.signingSecret).toBe(created.signingSecret)
    expect(put.Put.Item.enabled).toBe(true)
    expect(counter.Update).toMatchObject({ ConditionExpression: 'attribute_not_exists(#count) OR #count < :max' })
    expect(logged.join('\n')).not.toContain(created.signingSecret)
  })

  it('draws a different secret for each destination', async () => {
    const first = (await handler(asAdmin('createWebhookDestination', { url: 'https://a.example.com/' }))) as { signingSecret: string }
    const second = (await handler(asAdmin('createWebhookDestination', { url: 'https://b.example.com/' }))) as { signingSecret: string }
    expect(first.signingSecret).not.toBe(second.signingSecret)
  })

  it.each([['http://hooks.example.com/'], ['https://10.0.0.1/'], ['https://localhost/'], ['https://hooks.example.com:8080/']])(
    'refuses %s as invalid: and writes nothing',
    async (url) => {
      await expect(handler(asAdmin('createWebhookDestination', { url }))).rejects.toThrow(/^invalid: /)
      expect(commands('TransactWriteCommand')).toHaveLength(0)
    },
  )

  it('refuses an eleventh destination', async () => {
    send.mockImplementation(async (command: Command) => {
      if (command.constructor.name === 'GetCommand') return { Item: member }
      throw cancellation('None', 'ConditionalCheckFailed')
    })
    await expect(handler(asAdmin('createWebhookDestination', { url: 'https://hooks.example.com/' }))).rejects.toThrow(/at most 10/)
    expect(commands('TransactWriteCommand')).toHaveLength(1)
  })
})

describe('listing destinations', () => {
  it('asks only for the attributes that are not the secret, and answers without it', async () => {
    stored = [
      {
        workspaceId: 'ws-default',
        destinationId: 'd1',
        url: 'https://hooks.example.com/',
        enabled: false,
        createdAt: '2026-12-01T00:00:00.000Z',
        createdBy: 'admin-1',
        // As if the table had handed it back regardless: the answer still leaves it out.
        signingSecret: 'whsec_should-not-appear',
      },
    ]
    const { items } = (await handler(asAdmin('listWebhookDestinations'))) as { items: Record<string, unknown>[] }
    expect(items).toEqual([
      {
        destinationId: 'd1',
        url: 'https://hooks.example.com/',
        description: undefined,
        enabled: false,
        createdAt: '2026-12-01T00:00:00.000Z',
        createdBy: 'admin-1',
        updatedAt: undefined,
      },
    ])
    expect(JSON.stringify(items)).not.toContain('whsec_')
    const [query] = commands('QueryCommand')
    expect(query!.input.Select).toBe('SPECIFIC_ATTRIBUTES')
    expect(Object.values(query!.input.ExpressionAttributeNames as Record<string, string>)).not.toContain('signingSecret')
    expect(String(query!.input.ProjectionExpression)).not.toContain('signingSecret')
  })
})

describe('disabling and removing', () => {
  it('disables a destination by setting enabled and nothing that would hand values back', async () => {
    const answer = await handler(asAdmin('setWebhookDestinationEnabled', { destinationId: 'd1', enabled: false }))
    expect(answer).toMatchObject({ destinationId: 'd1', enabled: false })
    const [update] = commands('UpdateCommand')
    expect(update!.input.ReturnValues).toBe('NONE')
    expect(Object.values(update!.input.ExpressionAttributeNames as Record<string, string>).sort()).toEqual(['destinationId', 'enabled', 'updatedAt'])
  })

  it('removes a destination, and says notFound: for one that is not there', async () => {
    expect(await handler(asAdmin('removeWebhookDestination', { destinationId: 'd1' }))).toEqual({ destinationId: 'd1', removed: true })
    send.mockImplementation(async (command: Command) => {
      if (command.constructor.name === 'GetCommand') return { Item: member }
      if (command.constructor.name === 'TransactWriteCommand') throw cancellation('ConditionalCheckFailed', 'None')
      throw Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' })
    })
    await expect(handler(asAdmin('removeWebhookDestination', { destinationId: 'gone' }))).rejects.toThrow(/^notFound: /)
    await expect(handler(asAdmin('setWebhookDestinationEnabled', { destinationId: 'gone', enabled: true }))).rejects.toThrow(/^notFound: /)
  })
})
