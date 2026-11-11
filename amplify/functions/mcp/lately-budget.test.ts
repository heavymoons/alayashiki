import { describe, expect, it, vi } from 'vitest'

import { MAX_RESPONSE_PAYLOAD_BYTES } from '../../shared/constants'

/**
 * What happens to the news when the payload cannot carry it.
 *
 * The block rides on answers that were already going out, and it is worth
 * having. It is worth nothing at all beside the answer it rides on: a caller
 * whose write committed and who is then handed `-32000` instead of the revision
 * id has lost the only copy of what just happened, and will write it again.
 *
 * So this holds one property, in the place that can actually hold it. The
 * resolver assembles under a fixed cap and cannot see this — it does not know
 * what else is in the batch, and it does not know what its own answer weighs
 * once escaped into a string inside a payload. Here, the whole JSON-RPC
 * response is measured in the same accounting the ceiling is kept in, and the
 * block is the only thing that gives way.
 */
const { callAppSync } = vi.hoisted(() => ({ callAppSync: vi.fn() }))
vi.mock('./appsync', () => ({ callAppSync }))

/**
 * The credential check, stubbed, because it is not what any of this is about.
 *
 * The batch test below drives the real Function URL handler — the only place
 * the whole-invocation clock is consulted — and that handler authenticates
 * first. These two rows carry exactly the fields `authenticate` reads and
 * nothing else; the rate limiter's write is answered with an empty object,
 * which is the "window moved on" branch and lets the request through.
 *
 * Named as a stub rather than dressed up as a fixture: the shapes that matter
 * to this file are the answer shapes, and those come from `callAppSync`'s own
 * contract.
 */
const { ddbSend } = vi.hoisted(() => ({ ddbSend: vi.fn() }))
vi.mock('@aws-sdk/lib-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/lib-dynamodb')>()
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: ddbSend }) } }
})

process.env.API_KEY_TABLE = 'api-keys'
process.env.MEMBER_TABLE = 'members'
ddbSend.mockImplementation(async (command: { input?: { TableName?: string } }) => {
  if (command.input?.TableName === 'api-keys') {
    return { Item: { keyId: 'key-1', memberId: 'member-1', agentLabel: 'test' } }
  }
  if (command.input?.TableName === 'members') return { Item: { status: 'active', role: 'member' } }
  return {}
})

const { dispatch, handler } = await import('./handler')
const { answerWithinBody, payloadCost } = await import('./limits')
const { toolContent } = await import('./content')
const {
  LATELY_MISSING_NO_TIME,
  LATELY_MISSING_NOT_READ,
  LATELY_MISSING_READ_WITH,
  LATELY_MISSING_SIZE,
  withoutLately,
} = await import('../../shared/decisions')

/** What an agent is handed where the block should have been (#150). */
const missing = (reason: string) => ({ missing: reason, readWith: LATELY_MISSING_READ_WITH })

const caller = { keyId: 'key-1', token: 'alk_x', actorId: 'member-1', agent: 'test' }

/** One row of news, made of whatever the test needs it to be made of. */
const lately = (filler: string) => ({
  readWith: 'read one in full with read_page',
  cutShort: false,
  recent: [
    {
      pageId: 'page-1',
      type: 'document',
      title: 'what somebody else wrote',
      status: 'active',
      snippet: filler,
      updatedAt: '2026-09-10T00:00:00.000Z',
    },
  ],
  vocabulary: [{ keyword: 'topic:x', count: 3 }],
})

/**
 * What a tool actually hands back, which is not what this file used to pretend.
 *
 * `callAppSync` returns `payload.data`, and a tool returns that unchanged — so
 * the value is `{ writePage: { pageId, revisionId, lately } }`, with the block
 * **inside** the root field rather than beside it. An earlier fixture here was
 * flat, which is a shape production never writes, and every assertion below
 * passed against it while the rule it was checking found nothing to drop on a
 * single real answer.
 *
 * That is the eleventh time in this repository's recent history that a test has
 * agreed with the code by being handed the shape the code was looking for. The
 * lesson is not "be careful": it is that a fixture has to come from the path
 * that builds the value, and where it cannot, it has to be written from the
 * function that builds it — here, `callAppSync`'s own return.
 */
const written = (filler: string) => ({
  writePage: {
    pageId: 'page-9',
    revisionId: 'revision-9',
    updatedAt: '2026-09-10T00:00:01.000Z',
    indexed: true,
    created: true,
    lately: lately(filler),
  },
})

/**
 * Inside the one root field, which is where a GraphQL answer puts everything.
 *
 * Written as "the single key" rather than as the name of one, because that is
 * the property the shape actually has — a document here names one root field —
 * and naming `writePage` would have let the `read_page` case below quietly
 * read the wrapper instead of the answer.
 */
const root = (value: Record<string, unknown>) => {
  const keys = Object.keys(value)
  return (keys.length === 1 ? value[keys[0]!] : value) as Record<string, unknown>
}

const call = (id: number, name: string, args: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
})

/** The value an answer carries, read back out of the text block it became. */
const answered = (response: unknown): Record<string, unknown> => {
  const result = (response as { result?: { content?: { text?: string }[] } }).result
  return JSON.parse(String(result?.content?.[0]?.text)) as Record<string, unknown>
}

const writePage = { title: 't', content: 'c' }

describe('the block comes off before the confirmation of a write does', () => {
  it('is there when the payload has room for it', async () => {
    callAppSync.mockResolvedValue(written('an ordinary snippet'))
    const response = await dispatch(call(1, 'write_page', writePage), caller, 'r-1', 0, 1_000_000)
    expect(root(answered(response))).toHaveProperty('lately')
    expect(root(answered(response)).pageId).toBe('page-9')
  })

  it('comes off, and the revision id stays, when it does not', async () => {
    callAppSync.mockResolvedValue(written('x'.repeat(20_000)))
    const full = await dispatch(call(1, 'write_page', writePage), caller, 'r-1', 0, 10 ** 9)
    const room = payloadCost(full) - 1

    const response = await dispatch(call(1, 'write_page', writePage), caller, 'r-1', 0, room)
    const value = root(answered(response))
    // Not the block, and not silence either (#150): the agent is told it was
    // dropped and where the same news is, so it does not read a quiet workspace.
    expect(value.lately).toEqual(missing(LATELY_MISSING_SIZE))
    // The half that mattered. This is a write that happened; the caller cannot
    // be left without the token that names it.
    expect(value).toMatchObject({ pageId: 'page-9', revisionId: 'revision-9' })
    expect(payloadCost(response)).toBeLessThanOrEqual(room)
  })

  /**
   * The accounting is the escaped one, and that is not a detail.
   *
   * The answers are serialised into `body`, and `body` is a string inside the
   * invoke result, so every quote and every newline in them is escaped a second
   * time on the way out. A block made of those costs twice in the payload what
   * it costs in the body — so a check written against the body would say this
   * one fits, send it, and put the payload over the ceiling that exists to keep
   * the whole batch deliverable.
   */
  it('measures the payload rather than the body, for content made of quotes and newlines', async () => {
    callAppSync.mockResolvedValue(written('"\n'.repeat(10_000)))
    const full = await dispatch(call(1, 'write_page', writePage), caller, 'r-1', 0, 10 ** 9)

    const body = Buffer.byteLength(JSON.stringify(full), 'utf8')
    const payload = payloadCost(full)
    // The premise: this content really does cost meaningfully more escaped.
    expect(payload).toBeGreaterThan(body * 1.2)

    // Room by the body's reckoning, and not by the payload's.
    const response = await dispatch(call(1, 'write_page', writePage), caller, 'r-1', 0, body)
    expect(root(answered(response)).lately).toEqual(missing(LATELY_MISSING_SIZE))
    expect(root(answered(response)).pageId).toBe('page-9')
  })

  it('leaves an answer that never carried one exactly as it was', async () => {
    const value = { readPage: { pageId: 'page-9', content: 'z'.repeat(1_000) } }
    callAppSync.mockResolvedValue(value)
    const response = await dispatch(call(1, 'read_page', { pageId: 'page-9' }), caller, 'r-1', 0, 10)
    // Nothing to give way, so nothing does: this is an answer that is large on
    // its own, which is a different problem with an answer of its own below.
    expect(root(answered(response)).content).toHaveLength(1_000)
    // And no note about a block it was never going to carry (#150): byte for
    // byte what it was before there was such a note.
    expect(JSON.stringify(response)).toBe(
      JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: toolContent(value) } }),
    )
  })

  /**
   * The note costs bytes too, and the confirmation still comes first.
   *
   * Room for the answer without the block and not a byte more: the note does
   * not fit, so it is left off — logged, not sent — and the write's
   * confirmation goes out as it did before there was a note.
   */
  it('leaves the note off too when the note itself would not fit', async () => {
    const value = written('x'.repeat(20_000))
    callAppSync.mockResolvedValue(value)
    const trimmed = { jsonrpc: '2.0', id: 1, result: { content: toolContent(withoutLately(value)) } }
    const room = payloadCost(trimmed)

    const response = await dispatch(call(1, 'write_page', writePage), caller, 'r-1', 0, room)
    const answer = root(answered(response))
    expect(answer).not.toHaveProperty('lately')
    expect(answer).toMatchObject({ pageId: 'page-9', revisionId: 'revision-9' })
    expect(payloadCost(response)).toBeLessThanOrEqual(room)
  })
})

/**
 * A block the resolver did not send is said to be missing, not left as a null
 * an agent reads as "nothing new" (#150).
 *
 * The MCP layer knows one reason for certain — it did not ask, because the
 * batch had no time — and cannot tell the resolver's others apart, so the note
 * says which of those two it is and no more.
 */
describe('a block that did not arrive is said to be missing', () => {
  const nulled = () => ({
    writePage: { pageId: 'page-9', revisionId: 'revision-9', created: true, lately: null },
  })

  it('says the server did not send it, when the resolver answered null', async () => {
    callAppSync.mockResolvedValue(nulled())
    const response = await dispatch(call(1, 'write_page', writePage), caller, 'r-1', 0, 1_000_000)
    const value = root(answered(response))
    expect(value.lately).toEqual(missing(LATELY_MISSING_NOT_READ))
    expect(value).toMatchObject({ pageId: 'page-9', revisionId: 'revision-9' })
  })

  it('says there was no time, when this batch did not ask for it', async () => {
    callAppSync.mockResolvedValue(nulled())
    const response = await dispatch(
      call(1, 'write_page', writePage),
      caller,
      'r-1',
      0,
      1_000_000,
      false,
    )
    expect(root(answered(response)).lately).toEqual(missing(LATELY_MISSING_NO_TIME))
  })

  it('sends the answer as it came when the note would not fit', async () => {
    const value = nulled()
    callAppSync.mockResolvedValue(value)
    const plain = { jsonrpc: '2.0', id: 1, result: { content: toolContent(value) } }
    const room = payloadCost(plain)

    const response = await dispatch(call(1, 'write_page', writePage), caller, 'r-1', 0, room)
    expect(JSON.stringify(response)).toBe(JSON.stringify(plain))
  })
})

/**
 * The same, over a batch, where the room left is what the answers before it have
 * not already spent.
 *
 * One answer measured against the whole ceiling proves nothing about the fifth
 * answer in a batch of twenty, and the fifth is where this actually bites: the
 * ceiling is a running total, and a write arriving behind a large read has
 * whatever is left rather than the whole of it.
 */
describe('across a batch, the news is what gives way', () => {
  const overBudget = async (fillerBytes: number) => {
    // A large read first, then a write. The read is not degradable — it is what
    // the caller asked for — so by the time the write is answered the room is
    // nearly gone.
    callAppSync.mockImplementation(async (query: string) => {
      if (String(query).includes('readPage(')) {
        return {
          readPage: { pageId: 'page-1', content: 'z'.repeat(MAX_RESPONSE_PAYLOAD_BYTES - 400_000) },
        }
      }
      return written('"\n'.repeat(fillerBytes))
    })

    return answerWithinBody(
      [call(1, 'read_page', { pageId: 'page-1' }), call(2, 'write_page', writePage)],
      (request, budgetRemaining, ceilingRemaining) =>
        dispatch(request, caller, 'r-1', budgetRemaining, ceilingRemaining, true, false),
    )
  }

  it('drops the block and keeps the write, and stays inside the ceiling', async () => {
    const responses = await overBudget(150_000)
    expect(responses).toHaveLength(2)

    const write = root(answered(responses[1]))
    expect(write).toMatchObject({ pageId: 'page-9', revisionId: 'revision-9' })
    // In a batch the block comes off with no note in its place: a note would be
    // room the answers after it may need (#150).
    expect(write).not.toHaveProperty('lately')
    // Not a refusal. That is the outcome this whole mechanism exists to avoid.
    expect(responses[1]).not.toHaveProperty('error')

    const total = responses.reduce<number>((sum, response) => sum + payloadCost(response) + 1, 0)
    expect(total).toBeLessThanOrEqual(MAX_RESPONSE_PAYLOAD_BYTES)
  })

  it('keeps the block when what came before it left room', async () => {
    callAppSync.mockImplementation(async (query: string) => {
      if (String(query).includes('readPage(')) return { readPage: { pageId: 'page-1', content: 'small' } }
      return written('an ordinary snippet')
    })

    const responses = await answerWithinBody(
      [call(1, 'read_page', { pageId: 'page-1' }), call(2, 'write_page', writePage)],
      (request, budgetRemaining, ceilingRemaining) =>
        dispatch(request, caller, 'r-1', budgetRemaining, ceilingRemaining, true, false),
    )
    expect(root(answered(responses[1]))).toHaveProperty('lately')
  })

  /**
   * The refusal is still there, for the answer that is too large on its own.
   *
   * Dropping the block is not a way out of that and was never meant to be: an
   * answer over the ceiling without one is a large answer, and the caller is
   * told so rather than handed a truncated version of what it asked for.
   */
  it('still refuses an answer that does not fit even without one', async () => {
    callAppSync.mockImplementation(async (query: string) => {
      if (String(query).includes('readPage(')) {
        return {
          readPage: { pageId: 'page-1', content: 'z'.repeat(MAX_RESPONSE_PAYLOAD_BYTES - 400_000) },
        }
      }
      return { readPage: { pageId: 'page-2', content: 'z'.repeat(MAX_RESPONSE_PAYLOAD_BYTES - 400_000) } }
    })

    const responses = await answerWithinBody(
      [call(1, 'read_page', { pageId: 'page-1' }), call(2, 'read_page', { pageId: 'page-2' })],
      (request, budgetRemaining, ceilingRemaining) =>
        dispatch(request, caller, 'r-1', budgetRemaining, ceilingRemaining, true, false),
    )
    expect(responses[1]).toMatchObject({ id: 2, error: { code: -32000 } })
  })
})

/**
 * The waiting, across a whole batch rather than one call.
 *
 * Twenty requests answered in sequence inside one thirty-second Lambda, each
 * waiting its own deadline for the news, spend the invocation on waiting alone.
 * Every write commits, every block is correctly omitted, and the batch never
 * returns — which is the same loss the per-call deadline exists to prevent,
 * arriving by a route the per-call deadline cannot see. Nothing about a single
 * call shows it, so this is walked over twenty.
 *
 * The clock is simulated. `getRemainingTimeInMillis` is a function returning a
 * number and the code reads nothing else from it, so charging it what each call
 * really costs is the same arithmetic the platform would do — and it lets the
 * property be checked in two seconds rather than thirty. What is asserted is
 * what actually happens: which documents were sent, and what the clock says at
 * the end.
 */
describe('a batch stops asking for the news before the waiting spends it', () => {
  /** How long one call takes, by whether it went and fetched the news. */
  const FETCH_MS = 1_900
  const PLAIN_MS = 60

  const runBatch = async (count: number, startMs: number) => {
    let msLeft = startMs
    const documents: string[] = []

    callAppSync.mockImplementation(async (_query: string, variables: Record<string, unknown>) => {
      // Read off the **variable**, not the document. The document always
      // selects the block; what decides whether the resolver goes and fetches
      // one is the argument, because the argument is what reaches it.
      const asked = variables.withLately !== false
      documents.push(asked ? 'with' : 'without')
      // The resolver's own deadline caps the fetch; a call that did not ask for
      // it pays only for the write.
      msLeft -= asked ? FETCH_MS : PLAIN_MS
      return written('an ordinary snippet')
    })

    const requests = Array.from({ length: count }, (_unused, index) =>
      call(index + 1, 'write_page', writePage),
    )
    const response = await handler(
      {
        requestContext: { http: { method: 'POST' } },
        headers: { authorization: 'Bearer alk_test' },
        body: JSON.stringify(requests),
      },
      { getRemainingTimeInMillis: () => msLeft },
    )
    return { documents, msLeft, response }
  }

  it('answers every request, and does not run the clock out doing it', async () => {
    const { documents, msLeft, response } = await runBatch(20, 30_000)

    const answers = JSON.parse(String((response as { body?: string }).body)) as unknown[]
    // All twenty answered. This is the half that used to be lost: a batch that
    // never returns loses every confirmation in it, not the last one.
    expect(answers).toHaveLength(20)
    for (const answer of answers) {
      expect(root(answered(answer))).toMatchObject({ pageId: 'page-9' })
    }

    // Some asked, and then it stopped asking. Both halves matter: never asking
    // would be the feature switched off, and always asking is the failure.
    expect(documents).toContain('with')
    expect(documents).toContain('without')
    expect(documents.filter((d) => d === 'with').length).toBeLessThan(20)

    // And there is time left for the reply, which is what the reserve is for.
    expect(msLeft).toBeGreaterThan(0)
  })

  it('asks on every call when the batch is small enough to afford it', async () => {
    // The guard must not be a permanent brake. Three calls in thirty seconds
    // can pay for three fetches with room to spare.
    const { documents } = await runBatch(3, 30_000)
    expect(documents).toEqual(['with', 'with', 'with'])
  })

  it('does not ask at all when the invocation is nearly over', async () => {
    const { documents } = await runBatch(20, 4_000)
    expect(documents.every((d) => d === 'without')).toBe(true)
  })
})

/**
 * Through the endpoint itself: a request sent alone is told when the news did
 * not come, and the requests of a batch are not (#150).
 *
 * In a batch a note would be room a later answer may need to confirm a write
 * that already ran, and the later answers' sizes cannot be known in advance —
 * so a batch is answered as it was before, and that silence is the stated
 * limit of this change.
 */
describe('only a request sent alone is told the news is missing', () => {
  const nulled = () => ({
    writePage: { pageId: 'page-9', revisionId: 'revision-9', created: true, lately: null },
  })
  const send = async (body: unknown, msLeft = 30_000) => {
    callAppSync.mockResolvedValue(nulled())
    const response = await handler(
      {
        requestContext: { http: { method: 'POST' } },
        headers: { authorization: 'Bearer alk_test' },
        body: JSON.stringify(body),
      },
      { getRemainingTimeInMillis: () => msLeft },
    )
    return JSON.parse(String((response as { body?: string }).body)) as unknown
  }

  it('notes it on a single call', async () => {
    const answer = await send(call(1, 'write_page', writePage))
    expect(root(answered(answer)).lately).toEqual(missing(LATELY_MISSING_NOT_READ))
  })

  it('notes that there was no time, on a single call made late in the invocation', async () => {
    const answer = await send(call(1, 'write_page', writePage), 1_000)
    expect(root(answered(answer)).lately).toEqual(missing(LATELY_MISSING_NO_TIME))
  })

  it('adds nothing to the answers of a batch, and confirms every write', async () => {
    const answers = (await send([call(1, 'write_page', writePage), call(2, 'write_page', writePage)])) as unknown[]
    expect(answers).toHaveLength(2)
    for (const answer of answers) {
      expect(root(answered(answer))).toMatchObject({ pageId: 'page-9', revisionId: 'revision-9', lately: null })
    }
  })
})
