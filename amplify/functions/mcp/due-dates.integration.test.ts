import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The two doors an agent can write a due date through, across the join.
 *
 * `create_object` and `clarify_task` are the whole list — `update_object`
 * stopped taking one — and both are described in the MCP layer while the
 * refusal lives in the resolver. Testing each side alone proves nothing about
 * that arrangement: a description asking for a day and a resolver refusing an
 * instant both pass while the argument travels in a field the payload does not
 * carry. That failure has happened here, survived two rounds of review, and is
 * why this test exists in this shape.
 *
 * So `callAppSync` is replaced by what AppSync does minus the VTL: the
 * operation name off the document, and the objects handler invoked with an
 * event of exactly the seven fields the generated mapping template delivers.
 * What is then asserted is what a real DynamoDB holds afterwards.
 */
const suffix = `mcpdue${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)

const member = 'member-1'
const KEY_TABLE = `alayashiki-mcpdue-keys-${suffix}`
const MEMBER_TABLE = tableName('Member', suffix)

const { callAppSync, ddbSend } = vi.hoisted(() => ({ callAppSync: vi.fn(), ddbSend: vi.fn() }))
vi.mock('./appsync', () => ({ callAppSync }))

/** The MCP handler's own client, stubbed only for the credential it reads. */
vi.mock('@aws-sdk/lib-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/lib-dynamodb')>()
  return {
    ...actual,
    DynamoDBDocumentClient: {
      ...actual.DynamoDBDocumentClient,
      from: (base: never) => {
        const real = actual.DynamoDBDocumentClient.from(base)
        return {
          send: (command: { input?: { TableName?: string } }) =>
            ddbSend(command, real) as Promise<unknown>,
        }
      },
    },
  }
})

let mcp: (event: unknown, context?: { getRemainingTimeInMillis?: () => number }) => Promise<{
  body?: string
}>
let objects: (event: unknown) => Promise<Record<string, unknown>>

const AGENT = { userArn: 'arn:aws:sts::111122223333:assumed-role/alayashiki-mcp/session' }

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(tableEnvironment(suffix))
  process.env.AWS_ENDPOINT_URL_DYNAMODB = LOCAL_ENDPOINT
  process.env.API_KEY_TABLE = KEY_TABLE
  process.env.MEMBER_TABLE = MEMBER_TABLE

  ddbSend.mockImplementation(
    async (
      command: { input?: { TableName?: string } },
      real: { send: (c: unknown) => Promise<unknown> },
    ) => {
      if (command.input?.TableName === KEY_TABLE) {
        return { Item: { keyId: 'key-1', memberId: member, agentLabel: 'test' } }
      }
      return real.send(command)
    },
  )
  ;({ handler: objects } = (await import('../objects/handler')) as never)
  ;({ handler: mcp } = (await import('./handler')) as never)

  await db.send(
    new PutCommand({
      TableName: MEMBER_TABLE,
      Item: {
        workspaceId: WORKSPACE_ID,
        memberId: member,
        role: 'admin',
        status: 'active',
        createdAt: 'now',
        updatedAt: 'now',
      },
    }),
  )
  await db.send(
    new PutCommand({
      TableName: tableName('Workspace', suffix),
      Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now' },
    }),
  )

  callAppSync.mockImplementation(async (document: string, variables: Record<string, unknown>) => {
    const match = /\{\s*(\w+)\(/.exec(document)
    const fieldName = match?.[1] ?? ''
    const typeName = document.trimStart().startsWith('query') ? 'Query' : 'Mutation'
    const answer = await objects({
      typeName,
      fieldName,
      arguments: variables,
      identity: AGENT,
      source: null,
      request: { headers: {} },
      prev: null,
    })
    return { [fieldName]: answer }
  })
}, 120_000)

afterAll(async () => {
  if (available) await dropTables(client, suffix)
}, 60_000)

type ToolAnswer = {
  result?: { content?: { text?: string }[]; isError?: boolean }
  error?: { message?: string }
}

const callTool = async (name: string, args: Record<string, unknown>): Promise<ToolAnswer> => {
  const response = await mcp(
    {
      requestContext: { http: { method: 'POST' } },
      headers: { authorization: 'Bearer alk_test' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    },
    { getRemainingTimeInMillis: () => 60_000 },
  )
  return JSON.parse(String(response.body)) as ToolAnswer
}

const said = (answer: ToolAnswer): string => answer.result?.content?.[0]?.text ?? ''

const facetOf = async (objectId: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('TaskFacet', suffix),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  return Item
}

/** The objectId out of whatever shape the tool answered with. */
const createdId = (answer: ToolAnswer): string => {
  const text = said(answer)
  const match = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.exec(text)
  expect(match).toBeTruthy()
  return String(match?.[0])
}

describe.skipIf(!available)('a due date an agent sends, from the tool to the table', () => {
  it('stores the day create_object was given, as the day', async () => {
    const answer = await callTool('create_object', {
      kind: 'task',
      title: 'a task an agent dated',
      dueAt: '2026-09-02',
    })
    expect(answer.result?.isError).toBeFalsy()

    const facet = await facetOf(createdId(answer))
    expect(facet?.dueAt).toBe('2026-09-02')
    expect(String(facet?.statusDueSk).startsWith('2026-09-02#')).toBe(true)
  }, 60_000)

  it('refuses a day that does not exist at create_object', async () => {
    const answer = await callTool('create_object', {
      kind: 'task',
      title: 'the thirtieth of February',
      dueAt: '2026-02-30',
    })
    expect(answer.result?.isError).toBe(true)
    expect(said(answer)).toContain('no such day as 2026-02-30')
  }, 60_000)

  it('refuses an instant at create_object, which its description used to ask for', async () => {
    const answer = await callTool('create_object', {
      kind: 'task',
      title: 'an instant',
      dueAt: '2026-09-02T00:00:00.000Z',
    })
    expect(answer.result?.isError).toBe(true)
    expect(said(answer)).toContain('YYYY-MM-DD')
  }, 60_000)

  it('refuses a day that does not exist at clarify_task, and takes one that does', async () => {
    const created = await callTool('create_object', { kind: 'task', title: 'to be scheduled' })
    const objectId = createdId(created)

    const refused = await callTool('clarify_task', {
      objectId,
      status: 'scheduled',
      criteria: 'the invoice is sent',
      dueAt: '2026-02-30',
    })
    expect(refused.result?.isError).toBe(true)
    expect(said(refused)).toContain('no such day as 2026-02-30')
    expect((await facetOf(objectId))?.status).toBe('inbox')

    const taken = await callTool('clarify_task', {
      objectId,
      status: 'scheduled',
      criteria: 'the invoice is sent',
      dueAt: '2026-09-30',
    })
    expect(taken.result?.isError).toBeFalsy()

    const facet = await facetOf(objectId)
    expect(facet?.dueAt).toBe('2026-09-30')
    expect(String(facet?.statusDueSk).startsWith('2026-09-30#')).toBe(true)
  }, 60_000)
})
