import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbEvent, DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The MCP layer's clock, and whether its decision reaches the database.
 *
 * Everything else about this is pinned on one side of the boundary or the
 * other: a unit test watches the variable go out, an integration test watches
 * an argument stop the reads. Neither of those catches the failure that
 * actually happened — a decision made correctly at one end and delivered to
 * nothing at the other, because the field it travelled in does not exist in the
 * payload AppSync builds. It survived two rounds of review, and the reason is
 * that no test crossed the join.
 *
 * So this one does. `callAppSync` is replaced by a router that does what
 * AppSync does minus the VTL: read the operation name off the document, and
 * invoke the objects handler with an event of the shape the generated mapping
 * template delivers — `typeName`, `fieldName`, `arguments`, `identity`,
 * `source`, `request`, `prev`, and nothing else. What is then counted is reads
 * against a real DynamoDB, through a proxy.
 */
const suffix = `batch${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)

const member = 'member-1'
/** The credential rows the MCP handler checks before it does anything. */
const KEY_TABLE = `alayashiki-batch-keys-${suffix}`
const MEMBER_TABLE = tableName('Member', suffix)

const { callAppSync, ddbSend } = vi.hoisted(() => ({ callAppSync: vi.fn(), ddbSend: vi.fn() }))
vi.mock('./appsync', () => ({ callAppSync }))

/**
 * The MCP handler's *own* client, stubbed — and only that one.
 *
 * It reads the API key and the member row and stamps a rate window, none of
 * which is what this is about. The objects handler builds its client from the
 * same module, so the stub has to answer for both: anything it does not
 * recognise is forwarded to the real local client, which is what keeps the
 * resolver under test talking to a real database.
 */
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

let proxy: DdbProxy
let mcp: (event: unknown, context?: { getRemainingTimeInMillis?: () => number }) => Promise<{
  body?: string
}>
let objects: (event: unknown) => Promise<Record<string, unknown>>

const AGENT = { userArn: 'arn:aws:sts::111122223333:assumed-role/alayashiki-mcp/session' }

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(tableEnvironment(suffix))
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  process.env.API_KEY_TABLE = KEY_TABLE
  process.env.MEMBER_TABLE = MEMBER_TABLE

  ddbSend.mockImplementation(
    async (command: { input?: { TableName?: string } }, real: { send: (c: unknown) => Promise<unknown> }) => {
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

  /**
   * What AppSync does, minus the VTL.
   *
   * The operation name comes off the document the way the transformer's stash
   * puts it there, and the variables become `arguments` whole — which is the
   * property under test: a value the MCP layer puts in the variables is a value
   * the resolver reads out of `arguments`.
   */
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

afterEach(() => {
  proxy.onRequest = undefined
})

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await dropTables(client, suffix)
})

/** One `write_page` request, as a client sends it. Each a page of its own, so none of them collides. */
let batches = 0
const request = (id: number, batch: number) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: {
    name: 'write_page',
    arguments: { title: `written in batch ${batch}, number ${id}`, content: 'body' },
  },
})

const run = async (count: number, msLeft: () => number) => {
  const reads: DdbEvent[] = []
  const batch = (batches += 1)
  proxy.onRequest = (event) => {
    // The page block's two reads: the feed index, and the keyword vocabulary.
    if (event.operation === 'Query' && event.index === 'byWorkspaceUpdated') reads.push(event)
    if (event.operation === 'Query' && event.table === tableName('KeywordStat', suffix)) reads.push(event)
  }
  const response = await mcp(
    {
      requestContext: { http: { method: 'POST' } },
      headers: { authorization: 'Bearer alk_test' },
      body: JSON.stringify(Array.from({ length: count }, (_unused, index) => request(index + 1, batch))),
    },
    { getRemainingTimeInMillis: msLeft },
  )
  proxy.onRequest = undefined
  return { reads, answers: JSON.parse(String(response.body)) as Record<string, unknown>[] }
}

describe.skipIf(!available)("the batch's decision reaches the database", () => {
  it('reads nothing extra for the whole batch when there is no time', async () => {
    const { reads, answers } = await run(20, () => 1_000)

    // Every write answered. That is the half the timeout would have taken.
    expect(answers).toHaveLength(20)
    for (const answer of answers) {
      expect(answer).not.toHaveProperty('error')
      expect(answer).not.toHaveProperty('result.isError')
      const text = String((answer as { result?: { content?: { text?: string }[] } }).result?.content?.[0]?.text)
      // The write's confirmation, which is what the guard is for.
      const written = (JSON.parse(text) as { writePage: { pageId?: string; revisionId?: string } }).writePage
      expect(written.pageId).toEqual(expect.any(String))
      expect(written.revisionId).toEqual(expect.any(String))
      // No block, and no note in its place either: a request of a batch is
      // answered as before #150, so a note never spends room a later answer
      // in it needs.
      expect(text).not.toContain('"lately"')
      expect(text).not.toContain('"missing"')
    }
    // And not one read for the news. This is the assertion that the earlier
    // shape could not make: unselecting the field left every one of these in
    // place while the answer looked exactly like this.
    expect(reads).toHaveLength(0)
  }, 120_000)

  it('reads for it when the batch can afford it', async () => {
    const { reads, answers } = await run(2, () => 30_000)
    expect(answers).toHaveLength(2)
    for (const answer of answers) expect(answer).not.toHaveProperty('result.isError')
    // The guard is not a permanent brake: two calls in thirty seconds are
    // affordable, and the block is what the whole feature is for.
    expect(reads.length).toBeGreaterThan(0)
  }, 120_000)
})
