import { describe, expect, it } from 'vitest'

import {
  INLINE_CONTENT_LIMIT_BYTES,
  INVOKE_PAYLOAD_LIMIT_BYTES,
  MAX_REQUEST_ID_BYTES,
  MAX_RESPONSE_PAYLOAD_BYTES,
  VIEW_RESPONSE_BUDGET_BYTES,
} from '../../shared/constants'
import { answerWithinBody, bufferedJson, payloadBytes, payloadCost, readCapped } from './limits'

const text = (id: unknown, characters: number) => ({
  jsonrpc: '2.0',
  id,
  result: { content: [{ type: 'text', text: 'a'.repeat(characters) }] },
})

/**
 * What `get_object` on a note of backslashes actually produces.
 *
 * Not a stand-in: `toolContent` serialises the tool's value with
 * `JSON.stringify`, and that text becomes a string inside the JSON-RPC answer.
 * So one backslash in a note is two by the time it is a text block, four in the
 * body, and eight in the payload the platform weighs. The whole point of the
 * reported case is that those are four different numbers.
 */
const backslashNote = (id: unknown, backslashes: number) => ({
  jsonrpc: '2.0',
  id,
  result: {
    content: [
      { type: 'text', text: JSON.stringify({ content: '\\'.repeat(backslashes) }, null, 2) },
    ],
  },
})

const picture = (id: unknown, base64Bytes: number) => ({
  jsonrpc: '2.0',
  id,
  result: {
    content: [
      { type: 'image', data: 'A'.repeat(base64Bytes), mimeType: 'image/png' },
      { type: 'text', text: '{}' },
    ],
  },
})

const link = (id: unknown) => ({
  jsonrpc: '2.0',
  id,
  result: { content: [{ type: 'text', text: '{"reason":"response_budget"}' }] },
})

/** What the platform weighs when the handler returns these answers. */
const returned = (responses: readonly unknown[]) => payloadBytes(bufferedJson(200, responses))

/** What the old accounting measured: the inner body, before it is escaped again. */
const innerBody = (responses: readonly unknown[]) =>
  Buffer.byteLength(JSON.stringify(responses), 'utf8')

const isError = (response: unknown) => Boolean((response as { error?: unknown }).error)

const ids = (count: number) => Array.from({ length: count }, (_, at) => ({ id: at + 1 }))

const assembled = answerWithinBody

describe('what an answer costs where it is actually weighed', () => {
  it('grows faster than the body does on characters that escape', () => {
    // The body puts the answers in a string, and serialising the result escapes
    // that string again. A thousand backslashes and a thousand letters differ by
    // a thousand bytes in the body — one escape each — and by three thousand in
    // what is actually returned, because each of those two characters becomes
    // two more. That factor is set by the content, which is why a margin was
    // never going to cover it.
    const plain = text(1, 1000)
    const escaping = text(1, 0)
    escaping.result.content[0]!.text = '\\'.repeat(1000)

    expect(innerBody([escaping]) - innerBody([plain])).toBe(1000)
    expect(payloadCost(escaping) - payloadCost(plain)).toBe(3000)
  })

  it('adds up, so a running total can decide anything at all', () => {
    const answers = [text(1, 100), backslashNote(2, 50), picture(3, 200)]
    const separators = answers.length - 1
    expect(returned(answers)).toBe(
      returned([]) + answers.reduce((total, answer) => total + payloadCost(answer), 0) + separators,
    )
  })
})

describe('assembling a batch that can actually be returned', () => {
  it('passes ordinary answers through unchanged and in order', async () => {
    const answers = await assembled(ids(3), async (request) => text(request.id, 10))
    expect(answers).toEqual([text(1, 10), text(2, 10), text(3, 10)])
  })

  it('drops a notification from the payload without spending anything on it', async () => {
    const spent: number[] = []
    const answers = await assembled(ids(3), async (request, budget) => {
      spent.push(budget)
      return request.id === 2 ? null : text(request.id, 100)
    })
    expect(answers).toEqual([text(1, 100), text(3, 100)])
    // The second answer cost the payload nothing, so the third sees what the
    // second saw — and the first answer's cost, and only that, was taken.
    expect(spent[1]).toBe(spent[0]! - payloadCost(text(1, 100)))
    expect(spent[2]).toBe(spent[1])
  })

  it('tells each answer what the ones before it left, in payload bytes', async () => {
    const spent: number[] = []
    await assembled(ids(2), async (request, budget) => {
      spent.push(budget)
      return backslashNote(request.id, 1000)
    })
    expect(spent[0]).toBe(VIEW_RESPONSE_BUDGET_BYTES - returned([]))
    expect(spent[1]).toBe(spent[0]! - payloadCost(backslashNote(1, 1000)))
  })

  it('keeps the returned payload under the platform limit for text that escapes maximally', async () => {
    // The reported case. Twenty notes of backslashes, each inside the inline
    // limit the store already allows — so nothing here is larger than something
    // a person can put in this workspace today.
    const wanted = ids(20).map((request) => backslashNote(request.id, INLINE_CONTENT_LIMIT_BYTES))

    // What the old accounting saw, and why it let them through: the inner body
    // is comfortably under the ceiling while the payload is over the platform's
    // limit — a factor of two that the content decides.
    expect(innerBody(wanted)).toBeLessThan(MAX_RESPONSE_PAYLOAD_BYTES)
    expect(returned(wanted)).toBeGreaterThan(INVOKE_PAYLOAD_LIMIT_BYTES)

    const answers = await assembled(ids(20), async (request) =>
      backslashNote(request.id, INLINE_CONTENT_LIMIT_BYTES),
    )
    expect(returned(answers)).toBeLessThanOrEqual(INVOKE_PAYLOAD_LIMIT_BYTES)
    expect(answers.filter(isError).length).toBeGreaterThan(0)
    // Every request is still answered, because a caller pairs answers to
    // requests by id and cannot tell a missing one from a slow one.
    expect(answers.map((response) => (response as { id: number }).id)).toEqual(
      ids(20).map((request) => request.id),
    )
  })

  it('keeps it under the limit when a picture is followed by text that escapes', async () => {
    const answers = await assembled(ids(10), async (request, budget) =>
      request.id === 1
        ? budget >= 4_194_304
          ? picture(1, 4_194_304)
          : link(1)
        : backslashNote(request.id, INLINE_CONTENT_LIMIT_BYTES),
    )
    expect((answers[0] as { result: { content: { type: string }[] } }).result.content[0]!.type).toBe(
      'image',
    )
    expect(returned(answers)).toBeLessThanOrEqual(INVOKE_PAYLOAD_LIMIT_BYTES)
    expect(answers.filter(isError).length).toBeGreaterThan(0)
  })

  it('returns a payload under the limit whichever way round the same batch arrives', async () => {
    const answer = async (request: { id: number }, budget: number) =>
      request.id === 1
        ? budget >= 4_194_304
          ? picture(1, 4_194_304)
          : link(1)
        : backslashNote(request.id, INLINE_CONTENT_LIMIT_BYTES)

    const forwards = await assembled(ids(10), answer)
    const backwards = await assembled(
      Array.from({ length: 10 }, (_, at) => ({ id: 10 - at })),
      answer,
    )

    expect(returned(forwards)).toBeLessThanOrEqual(INVOKE_PAYLOAD_LIMIT_BYTES)
    expect(returned(backwards)).toBeLessThanOrEqual(INVOKE_PAYLOAD_LIMIT_BYTES)
    // Reversed, the picture comes last and finds the budget gone, so it
    // degrades to a link rather than to an error.
    expect(backwards[backwards.length - 1]).toEqual(link(1))
  })

  it('replaces what will not fit with an error naming the request it answers', async () => {
    const answers = await assembled([{ id: 'a' }, { id: 'b' }], async (request) =>
      text(request.id, MAX_RESPONSE_PAYLOAD_BYTES - 200),
    )
    expect(answers[0]).toEqual(text('a', MAX_RESPONSE_PAYLOAD_BYTES - 200))
    expect(answers[1]).toEqual({
      jsonrpc: '2.0',
      id: 'b',
      error: { code: -32000, message: expect.stringContaining('ask for fewer things') },
    })
  })

  it('accepts an answer that reaches the ceiling exactly and refuses one byte more', async () => {
    const padding = MAX_RESPONSE_PAYLOAD_BYTES - returned([text(1, 0)])
    const exact = await assembled([{ id: 1 }], async () => text(1, padding))
    expect(returned(exact)).toBe(MAX_RESPONSE_PAYLOAD_BYTES)
    expect(isError(exact[0])).toBe(false)

    const over = await assembled([{ id: 1 }], async () => text(1, padding + 1))
    expect(isError(over[0])).toBe(true)
  })

  it('counts the comma between two answers, not only the answers', async () => {
    const first = text(1, 1000)
    // Everything the second may take: the ceiling, less the payload the first
    // one already makes, less the comma that joins them.
    const room = MAX_RESPONSE_PAYLOAD_BYTES - returned([first]) - 1
    const padding = room - payloadCost(text(2, 0))
    const answer = (extra: number) => async (request: { id: number }) =>
      request.id === 1 ? first : text(2, padding + extra)

    const exact = await assembled(ids(2), answer(0))
    expect(returned(exact)).toBe(MAX_RESPONSE_PAYLOAD_BYTES)
    expect(isError(exact[1])).toBe(false)

    expect(isError((await assembled(ids(2), answer(1)))[1])).toBe(true)
  })

  it('charges the refusal it sent, so the total stays true for what follows', async () => {
    // A refusal occupies payload like anything else. Leaving it uncounted makes
    // every answer after it measured against a total that is short by however
    // many refusals have gone before.
    const tooBig = async (request: { id: number }, ) => text(request.id, MAX_RESPONSE_PAYLOAD_BYTES)
    const [refusal] = await assembled([{ id: 1 }], tooBig)
    expect(isError(refusal)).toBe(true)

    const room = MAX_RESPONSE_PAYLOAD_BYTES - returned([]) - payloadCost(refusal) - 1
    const padding = room - payloadCost(text(2, 0))
    const answer = (extra: number) => async (request: { id: number }) =>
      request.id === 1 ? text(1, MAX_RESPONSE_PAYLOAD_BYTES) : text(2, padding + extra)

    const exact = await assembled(ids(2), answer(0))
    expect(returned(exact)).toBe(MAX_RESPONSE_PAYLOAD_BYTES)
    expect(isError(exact[1])).toBe(false)

    expect(isError((await assembled(ids(2), answer(1)))[1])).toBe(true)
  })

  it('stays under the platform limit when every refusal carries an id at the limit', async () => {
    // The refusals are added past the ceiling, so what bounds them is the id
    // limit. Backslashes in the id, because those are the ids that cost most in
    // the payload — each one is four bytes by the time it is returned.
    const long = '\\'.repeat((MAX_REQUEST_ID_BYTES - 2) / 2)
    const requests = Array.from({ length: 20 }, () => ({ id: long }))
    const answers = await assembled(requests, async (request) =>
      text(request.id, MAX_RESPONSE_PAYLOAD_BYTES),
    )

    expect(answers.every(isError)).toBe(true)
    expect(returned(answers)).toBeLessThanOrEqual(INVOKE_PAYLOAD_LIMIT_BYTES)
  })
})

describe('an id nobody could answer with', () => {
  const huge = 'x'.repeat(70_000)

  it('answers that one element and lets the rest of the batch run', async () => {
    // The reported case, in the shape that matters: one unusable id beside an
    // ordinary request. Refusing the whole batch stopped the ordinary one from
    // running at all, and turned the reply into a single object where a caller
    // is reading an array — so it could not pair up even the answers it got.
    const dispatched: unknown[] = []
    const answers = await assembled([{ id: huge }, { id: 2 }], async (request) => {
      dispatched.push(request.id)
      return text(request.id, 10)
    })

    // An array, one entry per request, in the order they were asked.
    expect(Array.isArray(answers)).toBe(true)
    expect(answers).toHaveLength(2)
    // The valid request actually ran, and it is the only one that did.
    expect(dispatched).toEqual([2])
    expect(answers[1]).toEqual(text(2, 10))
    // And the malformed one is answered in place, naming no id: saying which
    // question it belongs to would mean sending back what was refused.
    expect(answers[0]).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: expect.stringContaining('request id') },
    })
  })

  it('still skips the notifications beside it', async () => {
    const answers = await assembled(
      [{ id: huge }, { id: 2 }, { id: 3 }],
      async (request) => (request.id === 2 ? null : text(request.id, 10)),
    )
    expect(answers).toHaveLength(2)
    expect(answers[1]).toEqual(text(3, 10))
  })

  it('takes an id at the limit and answers one byte past it as invalid', async () => {
    const atLimit = 'x'.repeat(MAX_REQUEST_ID_BYTES - 2) // the quotes count
    const ok = await assembled([{ id: atLimit }], async () => text(atLimit, 1))
    expect(ok).toEqual([text(atLimit, 1)])

    let ran = 0
    const over = await assembled([{ id: `${atLimit}x` }], async () => {
      ran += 1
      return text(1, 1)
    })
    expect(over).toEqual([
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: expect.any(String) } },
    ])
    // Nothing was dispatched for it: there is nothing to answer *with* once the
    // id is unusable, and doing the work first pays for what cannot be handed over.
    expect(ran).toBe(0)
  })

  it('leaves numbers, UUIDs and a missing id alone', async () => {
    const requests = [{ id: 1 }, { id: '3f7c1e2a-0b44-4c8e-9a1d-6f2b5c8e7d90' }, {}]
    const answers = await assembled(requests, async (request) => text(request.id, 1))
    expect(answers.every(isError)).toBe(false)
    expect(answers).toHaveLength(3)
  })

  it('stays under the platform limit when every id is unusable', async () => {
    // The bound survives because this answer costs the same whatever the id
    // was — twenty of them are twenty fixed-length errors.
    const answers = await assembled(
      Array.from({ length: 20 }, () => ({ id: huge })),
      async () => text(1, MAX_RESPONSE_PAYLOAD_BYTES),
    )
    expect(answers).toHaveLength(20)
    expect(returned(answers)).toBeLessThanOrEqual(INVOKE_PAYLOAD_LIMIT_BYTES)
  })
})

/** Emits `count` chunks of `size` bytes, and records how many were asked for. */
const chunked = (count: number, size: number) => {
  const produced = { chunks: 0 }
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (produced.chunks >= count) {
        controller.close()
        return
      }
      produced.chunks += 1
      controller.enqueue(new Uint8Array(size).fill(0x61))
    },
  })
  return { stream, produced }
}

describe('reading a body without allocating past a limit', () => {
  it('returns the whole thing when it is under the limit', async () => {
    const { stream } = chunked(4, 100)
    expect((await readCapped(stream, 1000)).length).toBe(400)
  })

  it('returns exactly the limit when the body is exactly the limit', async () => {
    const { stream } = chunked(4, 100)
    expect((await readCapped(stream, 400)).length).toBe(400)
  })

  it('stops at the limit rather than draining what would not fit', async () => {
    // The reported shape: little on the wire, a great deal after decoding. The
    // stream would give up 64MiB in 16KiB chunks; nothing may allocate that to
    // find out how big it was.
    const chunk = 16 * 1024
    const { stream, produced } = chunked(4096, chunk)
    const bytes = await readCapped(stream, 1024 * 1024)

    // At most the limit plus the one chunk that crossed it.
    expect(bytes.length).toBeGreaterThan(1024 * 1024)
    expect(bytes.length).toBeLessThanOrEqual(1024 * 1024 + chunk)
    // And the rest was never asked for.
    expect(produced.chunks).toBeLessThanOrEqual(1024 * 1024 / chunk + 1)
  })

  it('keeps the bytes in the order they arrived', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]))
        controller.enqueue(new Uint8Array([3]))
        controller.enqueue(new Uint8Array([4, 5]))
        controller.close()
      },
    })
    expect([...(await readCapped(stream, 100))]).toEqual([1, 2, 3, 4, 5])
  })

  it('answers an empty body with no bytes', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close()
      },
    })
    expect((await readCapped(stream, 100)).length).toBe(0)
  })
})
