import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { startDdbProxy } from '../../testing/ddb'
import type { DdbEvent, DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The sweep as a whole: two passes, and a failure in either belongs to it.
 *
 * What each pass does is pinned beside the library it drives, in
 * `shared/pages.integration.test.ts`. These are about the handler around them —
 * that it runs both, says which failed, and lets neither stop the other.
 */
const suffix = `rec${Date.now()}`
const available = await localAvailable()
const client = localClient()
const env = tableEnvironment(suffix)

type Handler = () => Promise<Record<string, unknown>>

let handler: Handler
let proxy: DdbProxy

/**
 * A response a request can never get past: not a throttle, which the SDK
 * retries, but a refusal it hands straight back.
 */
const REFUSED = {
  status: 400,
  type: 'com.amazon.coral.validate#ValidationException',
  message: 'injected: this request will never succeed',
} as const

/** Refuses every request a predicate picks out, for as long as it is installed. */
const refuse = (match: (event: DdbEvent) => boolean) => {
  proxy.onRequest = (event) => (match(event) ? REFUSED : undefined)
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(env)
  // The handler builds its client at import, so the proxy has to be the
  // endpoint before that. It forwards everything until a test hooks it.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  ;({ handler } = (await import('./handler')) as never)
})

afterEach(() => {
  proxy.onRequest = undefined
})

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await dropTables(client, suffix)
})

describe.skipIf(!available)('the hourly sweep', () => {
  it('runs both passes and reports each, on a workspace with nothing to do', async () => {
    const result = await handler()
    expect(result.failedPasses).toEqual([])
    expect(result).toMatchObject({
      pagesIndexed: 0,
      pagesDrained: true,
      keywordsExamined: 0,
      keywordsDrained: true,
    })
  })

  it('the catch-up failing does not stop the recount behind it', async () => {
    refuse(
      (event) =>
        event.operation === 'Query' &&
        event.table === tableName('Page', suffix) &&
        event.index === 'byIndexPending',
    )
    const result = await handler()
    expect(result.failedPasses).toEqual(['pages'])
    expect(result.pagesDrained).toBe(false)
    expect(result.keywordsDrained).toBe(true)
  })

  it('the recount failing is reported as its own, after the catch-up ran', async () => {
    refuse(
      (event) => event.operation === 'Query' && event.table === tableName('KeywordStat', suffix),
    )
    const result = await handler()
    expect(result.failedPasses).toEqual(['keywords'])
    expect(result.pagesDrained).toBe(true)
    expect(result.keywordsDrained).toBe(false)
  })
})
