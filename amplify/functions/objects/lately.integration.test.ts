import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { LATELY_DEADLINE_MS, WORKSPACE_ID } from '../../shared/constants'
import { withoutLately } from '../../shared/decisions'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbEvent, DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The block of news that rides on the page answers an agent was already reading.
 *
 * Which fields carry it, and that a person or a caller who declines it is not
 * sent one, is held in `pages.integration.test.ts`. What is held here is the
 * part that could take something away rather than add to it: the block must
 * never, by being slow or by failing, cost a caller the confirmation of a write
 * that has already committed — so slow, refused and half-refused are all
 * injected against a real index rather than reasoned about.
 *
 * It was written against the object block first. The object fields stopped
 * carrying one when the MCP tools moved onto pages (#127 §7-5), and the same
 * properties are held for the block that is left.
 */
const suffix = `lately${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (
  event: unknown,
  context?: { getRemainingTimeInMillis?: () => number },
) => Promise<Record<string, unknown>>
let handler: Handler
let proxy: DdbProxy

const member = 'member-1'
const AGENT = { userArn: 'arn:aws:sts::111122223333:assumed-role/alayashiki-mcp/session' }

type Lately = {
  readWith: string
  cutShort: boolean
  recent: { pageId: string; title: string }[]
  vocabulary?: { keyword: string; count: number }[]
}
type Answer = { pageId?: string; revisionId?: string; lately?: Lately }

const call = (fieldName: string, args: Record<string, unknown>, how: { msLeft?: number } = {}) =>
  handler(
    {
      typeName: 'Mutation',
      fieldName,
      arguments: { ...args, actorId: member, agent: 'test-agent' },
      identity: AGENT,
      source: null,
      request: { headers: {} },
      prev: null,
    },
    how.msLeft === undefined ? undefined : { getRemainingTimeInMillis: () => how.msLeft! },
  ) as unknown as Promise<Answer>

/** A write whose only purpose is to be answered — every test needs one. */
let written = 0
const write = (title = `a page ${(written += 1)} ${suffix}`) =>
  call('writePage', { title, content: `about [[topic:${suffix}]]` })

/** The reads the block makes: the page feed index, and the keyword vocabulary. */
const pageIndexRead = (event: DdbEvent) => event.operation === 'Query' && event.index === 'byWorkspaceUpdated'
const vocabularyRead = (event: DdbEvent) =>
  event.operation === 'Query' && event.table === tableName('KeywordStat', suffix)

const THROTTLED = {
  status: 400,
  type: 'com.amazonaws.dynamodb.v20120810#ProvisionedThroughputExceededException',
  message: 'the level of configured provisioned throughput was exceeded',
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(env)
  // The handler builds its client at import, so the proxy has to be the
  // endpoint before that: these tests inject into the reads the block makes.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  ;({ handler } = (await import('./handler')) as never)

  await db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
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
}, 120_000)

afterEach(() => {
  if (proxy) proxy.onRequest = undefined
})

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await dropTables(client, suffix)
})

describe.skipIf(!available)('what the block is made of', () => {
  it('carries the pageId that opens a row, and the keywords in use', async () => {
    const first = await write()
    const answer = await write()
    expect(answer.lately).toBeDefined()
    expect(answer.lately!.recent.map((row) => row.pageId)).toContain(first.pageId)
    expect(answer.lately!.vocabulary?.map((use) => use.keyword)).toContain(`topic:${suffix}`)
  })

  it('does not answer with a page somebody deleted', async () => {
    const gone = await write()
    await call('deletePage', { pageId: gone.pageId, expectedRevisionId: gone.revisionId })
    const answer = await write()
    expect(answer.lately!.recent.map((row) => row.pageId)).not.toContain(gone.pageId)
  })
})

/**
 * The block as the MCP layer meets it.
 *
 * The rule that lightens an answer has to find the block where the resolver
 * puts it — inside the root field — and take nothing else with it.
 */
describe.skipIf(!available)('the block can actually be taken off a real answer', () => {
  it('is inside the root field, and the drop rule finds it there', async () => {
    const answer = await write()
    expect(answer.lately).toBeDefined()

    const lighter = withoutLately({ writePage: answer }) as { writePage?: Record<string, unknown> }
    expect(lighter).toBeDefined()
    expect(lighter.writePage).not.toHaveProperty('lately')
    expect(lighter.writePage).toMatchObject({ pageId: answer.pageId, revisionId: answer.revisionId })
  })
})

/**
 * The deadline is the smaller of the constant and the time there really is.
 *
 * A resolver reached near the end of an invocation has less than the constant
 * assumes. This is the second guard: the first is the MCP layer's, which stops
 * asking at all when a batch cannot afford twenty of these.
 */
describe.skipIf(!available)('a resolver near the end of its invocation', () => {
  it('does not go looking when there is no time left to look', async () => {
    const reads: DdbEvent[] = []
    proxy.onRequest = (event) => {
      if (pageIndexRead(event) || vocabularyRead(event)) reads.push(event)
    }
    const logged = vi.spyOn(console, 'log')
    const answer = await call('writePage', { title: `written with the clock nearly out ${suffix}` }, { msLeft: 200 })
    proxy.onRequest = undefined
    const lines = logged.mock.calls.map(([line]) => String(line))
    logged.mockRestore()

    expect(answer).toMatchObject({ pageId: expect.any(String), revisionId: expect.any(String) })
    expect(answer.lately).toBeUndefined()
    // Skipped, and said so in the log (#150): the agent is told the block did
    // not come, and this is where the reason is kept.
    const skipped = lines
      .filter((line) => line.includes('"lately.no_time"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(skipped).toEqual([expect.objectContaining({ where: 'writePage', msLeft: 200 })])
    // No deadline at all rather than a short one: the remaining time belongs to
    // the reply, and the write has already committed.
    expect(reads).toHaveLength(0)
  })

  it('still asks when there is plenty', async () => {
    const logged = vi.spyOn(console, 'log')
    const answer = await call('writePage', { title: `written with time to spare ${suffix}` }, { msLeft: 30_000 })
    const lines = logged.mock.calls.map(([line]) => String(line))
    logged.mockRestore()
    expect(answer.lately).toBeDefined()
    expect(lines.some((line) => line.includes('"lately.no_time"'))).toBe(false)
  })
})

/**
 * What happens when the reads behind it do not go well.
 *
 * The write has committed by the time any of this runs. A `try`/`catch` covers
 * the read that fails and does nothing about the read that is merely slow — and
 * slow is the one that costs something, because the objects Lambda has thirty
 * seconds for the whole invocation.
 */
describe.skipIf(!available)('a fetch that is slow, refused, or half refused', () => {
  it('answers without it when the read outlasts its deadline', async () => {
    proxy.onRequest = async (event) => {
      if (!pageIndexRead(event)) return
      await new Promise((resolve) => setTimeout(resolve, LATELY_DEADLINE_MS + 400))
    }
    const answer = await write()
    expect(answer).toMatchObject({ pageId: expect.any(String), revisionId: expect.any(String) })
    expect(answer.lately).toBeUndefined()
  }, 30_000)

  it('answers without it when the index says no', async () => {
    proxy.onRequest = (event) => (pageIndexRead(event) ? THROTTLED : undefined)
    const answer = await write()
    expect(answer).toMatchObject({ pageId: expect.any(String), revisionId: expect.any(String) })
    expect(answer.lately).toBeUndefined()
  }, 30_000)

  /**
   * One half refused, and the block goes rather than half of it: rows with no
   * keywords would read as a workspace that links nothing.
   */
  it('answers without it when only the vocabulary read is refused', async () => {
    proxy.onRequest = (event) => (vocabularyRead(event) ? THROTTLED : undefined)
    const answer = await write()
    expect(answer).toMatchObject({ pageId: expect.any(String), revisionId: expect.any(String) })
    expect(answer.lately).toBeUndefined()
  }, 30_000)

  it('still carries it once the reads answer again', async () => {
    const answer = await write()
    expect(answer.lately).toBeDefined()
  })
})
