/**
 * A pass-through in front of DynamoDB Local, so a test can act between two of a
 * handler's reads.
 *
 * The same trick `s3.ts` plays on the bucket, and for the same reason: what is
 * worth testing about a read pair is whether anything can change between them,
 * and that cannot be observed from outside. Asserting afterwards passes just as
 * happily against code that read the two separately, because afterwards the
 * rows agree either way.
 *
 * It forwards every request untouched unless a hook says otherwise. DynamoDB
 * Local does not verify signatures, so a request signed for one host arrives
 * here and goes on to the real endpoint unchanged — which is what keeps this a
 * proxy rather than a second implementation with opinions of its own, and what
 * lets `rewriteRequest` change a request without having to sign it again.
 */
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'

export type DdbEvent = {
  /** The operation, as `X-Amz-Target` names it: GetItem, Query, TransactGetItems, … */
  operation: string
  /** The table, where the request names one at the top level. Absent on transactions. */
  table?: string
  /**
   * The tables a `BatchGetItem` names, which it names inside `RequestItems`
   * rather than at the top level.
   */
  tables?: string[]
  /**
   * Whether the request asked for a strongly consistent read.
   *
   * On the wire, because that is the only place it shows: DynamoDB Local
   * answers the same either way, so a test that asserted on the *answer* would
   * pass just as happily against a read that had not asked for consistency —
   * and consistency is exactly what a comparison against an index depends on.
   */
  consistentRead?: boolean
  /**
   * The secondary index a query drives on, where it names one.
   *
   * What separates a listing from the reads around it: a handler that queries
   * `byTag` also queries the same table by primary key, and a hook that could
   * not tell them apart would have to break both to break either.
   */
  index?: string
  /**
   * What a query asked to be given back: `COUNT`, `ALL_ATTRIBUTES`, and so on.
   *
   * What separates a count from the reads beside it. A handler that counts a
   * partition also reads rows out of it, and a test that only matched on the
   * table would count both — so an assertion that a count was *not* sent would
   * be answered by whichever other read happened to go to the same table.
   */
  select?: string
  /**
   * The tables a transaction writes, in the order its actions arrive.
   *
   * A transaction names its tables per action rather than at the top level, so
   * without this a hook sees `TransactWriteItems` and nothing about what is in
   * it. What that hides is exactly the property several rules here rest on:
   * that two rows are written together. Asserting it afterwards cannot tell
   * one transaction from two that both succeeded.
   */
  transactTables?: string[]
  /**
   * The request as it arrived, parsed.
   *
   * Everything above it is a field a hook can match on without reading the
   * body, and for ordering and injection at the level of a table or an index
   * that is enough. It is not enough to fail **one row**: which row a request
   * is about is inside the request and nowhere else, and a hook matching on the
   * table instead would fail every row of the pass — which is the opposite of
   * what a test about one poisoned row among several is asking.
   *
   * It is the same object `rewriteRequest` receives, and it is handed over
   * rather than copied: a hook that changes it changes what is forwarded.
   */
  body?: Record<string, unknown>
}

/**
 * An answer given in the service's own terms, instead of forwarding.
 *
 * Throwing from a hook makes the request fail, and everything fails the same
 * way: an internal error, which the SDK retries three times and then reports.
 * That is the right injection for a crash and the wrong one for a throttle —
 * throttling has its own status, its own error name and its own backoff, and a
 * test that stood in an internal error for it would be checking what happens
 * when DynamoDB breaks rather than when it says no.
 */
export type DdbAnswer = { status: number; type: string; message: string }

export type DdbProxy = {
  endpoint: string
  /**
   * Runs before the request is forwarded. Throwing from it fails that request,
   * and returning a `DdbAnswer` answers it without one ever being made.
   *
   * A hook that issues its own calls has to clear itself first, or it re-enters
   * on the very requests it makes.
   */
  onRequest:
    | ((event: DdbEvent) => Promise<void | DdbAnswer> | void | DdbAnswer)
    | undefined
  /**
   * Changes a request on its way past, for the properties that only show up at
   * a size no test wants to build.
   *
   * Paging is the one: a walk that stops after twenty pages cannot be reached
   * with a handful of rows unless something makes the pages small, and the
   * alternatives are both worse than this. A page size threaded through the
   * production code as a parameter would mean the tested walk is not the walk
   * that runs, and thousands of rows would mean a suite nobody waits for.
   *
   * It receives the parsed body and returns what to send instead; returning
   * nothing forwards the original bytes untouched, which is what every request
   * no hook is interested in does.
   */
  rewriteRequest:
    | ((event: DdbEvent, body: Record<string, unknown>) => Record<string, unknown> | undefined)
    | undefined
  close: () => Promise<void>
}

const readBody = async (request: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

export const startDdbProxy = async (upstream: string): Promise<DdbProxy> => {
  const hooks: { onRequest: DdbProxy['onRequest']; rewriteRequest: DdbProxy['rewriteRequest'] } = {
    onRequest: undefined,
    rewriteRequest: undefined,
  }

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const body = await readBody(request)
    const target = String(request.headers['x-amz-target'] ?? '')
    let table: string | undefined
    let tables: string[] | undefined
    let consistentRead: boolean | undefined
    let index: string | undefined
    let select: string | undefined
    let transactTables: string[] | undefined
    let parsed: Record<string, unknown> | undefined
    try {
      parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>
      const fields = parsed as {
        TableName?: string
        ConsistentRead?: boolean
        IndexName?: string
        Select?: string
        RequestItems?: Record<string, { ConsistentRead?: boolean }>
        TransactItems?: Record<string, { TableName?: string }>[]
      }
      table = fields.TableName
      index = fields.IndexName
      select = fields.Select
      consistentRead = fields.ConsistentRead
      if (fields.TransactItems) {
        transactTables = fields.TransactItems.flatMap((action) =>
          Object.values(action)
            .map((operation) => operation?.TableName)
            .filter((name): name is string => Boolean(name)),
        )
      }
      if (fields.RequestItems) {
        tables = Object.keys(fields.RequestItems)
        // A batch asks per table. Every table in one request is asked the same
        // way by the code that builds these, so the first answers for it.
        consistentRead = Object.values(fields.RequestItems)[0]?.ConsistentRead
      }
    } catch {
      // A body that is not JSON is not something to hook on; forward it anyway.
    }

    const event: DdbEvent = {
      operation: target.split('.').pop() ?? '',
      table,
      tables,
      consistentRead,
      index,
      select,
      transactTables,
      body: parsed,
    }

    const injected = await hooks.onRequest?.(event)

    if (injected) {
      response.writeHead(injected.status, { 'content-type': 'application/x-amz-json-1.0' })
      response.end(JSON.stringify({ __type: injected.type, message: injected.message }))
      return
    }

    // Rewritten only when a hook says so, and only then re-serialised: every
    // other request goes on as the bytes that arrived.
    const rewritten = parsed ? hooks.rewriteRequest?.(event, parsed) : undefined
    const forwarded = rewritten ? Buffer.from(JSON.stringify(rewritten), 'utf8') : body

    const upstreamResponse = await fetch(upstream, {
      method: 'POST',
      // Host and length belong to this hop, not the next one.
      headers: Object.fromEntries(
        Object.entries(request.headers)
          .filter(([name]) => !['host', 'connection', 'content-length'].includes(name))
          .map(([name, value]) => [name, Array.isArray(value) ? value.join(',') : String(value)]),
      ),
      // A view rather than the Buffer itself: `fetch` types accept the former.
      body: new Uint8Array(forwarded),
    })

    const answer = Buffer.from(await upstreamResponse.arrayBuffer())
    response.writeHead(upstreamResponse.status, {
      'content-type': upstreamResponse.headers.get('content-type') ?? 'application/x-amz-json-1.0',
    })
    response.end(answer)
  }

  const server: Server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      // Shaped as DynamoDB shapes an error, so the SDK reports the message
      // rather than a parse failure on top of it.
      response.writeHead(500, { 'content-type': 'application/x-amz-json-1.0' })
      response.end(
        JSON.stringify({
          __type: 'com.amazon.coral.service#InternalServerError',
          message: error instanceof Error ? error.message : String(error),
        }),
      )
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('the proxy did not bind')

  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    get onRequest() {
      return hooks.onRequest
    },
    set onRequest(handler: DdbProxy['onRequest']) {
      hooks.onRequest = handler
    },
    get rewriteRequest() {
      return hooks.rewriteRequest
    },
    set rewriteRequest(handler: DdbProxy['rewriteRequest']) {
      hooks.rewriteRequest = handler
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
