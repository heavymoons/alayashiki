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

const { dispatch } = await import('./handler')
const { answerWithinBody, payloadCost } = await import('./limits')

const caller = { keyId: 'key-1', token: 'alk_x', actorId: 'member-1', agent: 'test' }

/** One row of news, made of whatever the test needs it to be made of. */
const lately = (filler: string) => ({
  readWith: 'read one in full with get_object',
  recent: [
    {
      objectId: 'object-1',
      kind: 'note',
      title: 'what somebody else wrote',
      snippet: filler,
      tags: ['topic:x'],
      updatedAt: '2026-09-10T00:00:00.000Z',
    },
  ],
  vocabulary: [{ namespace: 'topic', tags: [{ tag: 'topic:x', count: 3 }] }],
})

const written = (filler: string) => ({
  objectId: 'object-9',
  revisionId: 'revision-9',
  updatedAt: '2026-09-10T00:00:01.000Z',
  lately: lately(filler),
})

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

const createObject = { kind: 'note', title: 't', content: 'c' }

describe('the block comes off before the confirmation of a write does', () => {
  it('is there when the payload has room for it', async () => {
    callAppSync.mockResolvedValue(written('an ordinary snippet'))
    const response = await dispatch(call(1, 'create_object', createObject), caller, 'r-1', 0, 1_000_000)
    expect(answered(response)).toHaveProperty('lately')
    expect(answered(response).objectId).toBe('object-9')
  })

  it('comes off, and the revision id stays, when it does not', async () => {
    callAppSync.mockResolvedValue(written('x'.repeat(20_000)))
    const full = await dispatch(call(1, 'create_object', createObject), caller, 'r-1', 0, 10 ** 9)
    const room = payloadCost(full) - 1

    const response = await dispatch(call(1, 'create_object', createObject), caller, 'r-1', 0, room)
    const value = answered(response)
    expect(value).not.toHaveProperty('lately')
    // The half that mattered. This is a write that happened; the caller cannot
    // be left without the token that names it.
    expect(value).toMatchObject({ objectId: 'object-9', revisionId: 'revision-9' })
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
    const full = await dispatch(call(1, 'create_object', createObject), caller, 'r-1', 0, 10 ** 9)

    const body = Buffer.byteLength(JSON.stringify(full), 'utf8')
    const payload = payloadCost(full)
    // The premise: this content really does cost meaningfully more escaped.
    expect(payload).toBeGreaterThan(body * 1.2)

    // Room by the body's reckoning, and not by the payload's.
    const response = await dispatch(call(1, 'create_object', createObject), caller, 'r-1', 0, body)
    expect(answered(response)).not.toHaveProperty('lately')
    expect(answered(response).objectId).toBe('object-9')
  })

  it('leaves an answer that never carried one exactly as it was', async () => {
    callAppSync.mockResolvedValue({ objectId: 'object-9', content: 'z'.repeat(1_000) })
    const response = await dispatch(call(1, 'get_object', { objectId: 'object-9' }), caller, 'r-1', 0, 10)
    // Nothing to give way, so nothing does: this is an answer that is large on
    // its own, which is a different problem with an answer of its own below.
    expect(answered(response).content).toHaveLength(1_000)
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
      if (String(query).includes('readObject')) {
        return { objectId: 'object-1', content: 'z'.repeat(MAX_RESPONSE_PAYLOAD_BYTES - 400_000) }
      }
      return written('"\n'.repeat(fillerBytes))
    })

    return answerWithinBody(
      [call(1, 'get_object', { objectId: 'object-1' }), call(2, 'create_object', createObject)],
      (request, budgetRemaining, ceilingRemaining) =>
        dispatch(request, caller, 'r-1', budgetRemaining, ceilingRemaining),
    )
  }

  it('drops the block and keeps the write, and stays inside the ceiling', async () => {
    const responses = await overBudget(150_000)
    expect(responses).toHaveLength(2)

    const write = answered(responses[1])
    expect(write).toMatchObject({ objectId: 'object-9', revisionId: 'revision-9' })
    expect(write).not.toHaveProperty('lately')
    // Not a refusal. That is the outcome this whole mechanism exists to avoid.
    expect(responses[1]).not.toHaveProperty('error')

    const total = responses.reduce<number>((sum, response) => sum + payloadCost(response) + 1, 0)
    expect(total).toBeLessThanOrEqual(MAX_RESPONSE_PAYLOAD_BYTES)
  })

  it('keeps the block when what came before it left room', async () => {
    callAppSync.mockImplementation(async (query: string) => {
      if (String(query).includes('readObject')) return { objectId: 'object-1', content: 'small' }
      return written('an ordinary snippet')
    })

    const responses = await answerWithinBody(
      [call(1, 'get_object', { objectId: 'object-1' }), call(2, 'create_object', createObject)],
      (request, budgetRemaining, ceilingRemaining) =>
        dispatch(request, caller, 'r-1', budgetRemaining, ceilingRemaining),
    )
    expect(answered(responses[1])).toHaveProperty('lately')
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
      if (String(query).includes('readObject')) {
        return { objectId: 'object-1', content: 'z'.repeat(MAX_RESPONSE_PAYLOAD_BYTES - 400_000) }
      }
      return { objectId: 'object-2', content: 'z'.repeat(MAX_RESPONSE_PAYLOAD_BYTES - 400_000) }
    })

    const responses = await answerWithinBody(
      [call(1, 'get_object', { objectId: 'object-1' }), call(2, 'get_object', { objectId: 'object-2' })],
      (request, budgetRemaining, ceilingRemaining) =>
        dispatch(request, caller, 'r-1', budgetRemaining, ceilingRemaining),
    )
    expect(responses[1]).toMatchObject({ id: 2, error: { code: -32000 } })
  })
})
