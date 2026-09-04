import { describe, expect, it } from 'vitest'

import { MAX_RESPONSE_BODY_BYTES, VIEW_RESPONSE_BUDGET_BYTES } from '../../shared/constants'
import { answerWithinBody, readCapped, responseBytes } from './limits'

/** What the endpoint may actually send, and what everything here stays under. */
const BUFFERED_CEILING = 6 * 1024 * 1024

const text = (id: number, characters: number) => ({
  jsonrpc: '2.0',
  id,
  result: { content: [{ type: 'text', text: 'a'.repeat(characters) }] },
})

const picture = (id: number, base64Bytes: number) => ({
  jsonrpc: '2.0',
  id,
  result: {
    content: [
      { type: 'image', data: 'A'.repeat(base64Bytes), mimeType: 'image/png' },
      { type: 'text', text: '{}' },
    ],
  },
})

const link = (id: number) => ({
  jsonrpc: '2.0',
  id,
  result: { content: [{ type: 'text', text: '{"reason":"response_budget"}' }] },
})

/** The body the endpoint would send for these answers. */
const bodyBytes = (responses: readonly unknown[]) => Buffer.byteLength(JSON.stringify(responses), 'utf8')

const isError = (response: unknown) => Boolean((response as { error?: unknown }).error)

describe('assembling a batch that can actually be sent', () => {
  it('passes ordinary answers through unchanged and in order', async () => {
    const requests = [{ id: 1 }, { id: 2 }, { id: 3 }]
    const answers = await answerWithinBody(requests, async (request) => text(request.id, 10))
    expect(answers).toEqual([text(1, 10), text(2, 10), text(3, 10)])
  })

  it('drops a notification from the body without spending anything on it', async () => {
    const spent: number[] = []
    const answers = await answerWithinBody([{ id: 1 }, { id: 2 }, { id: 3 }], async (request, budget) => {
      spent.push(budget)
      return request.id === 2 ? null : text(request.id, 100)
    })
    expect(answers).toEqual([text(1, 100), text(3, 100)])
    // The second answer cost the body nothing, so the third sees what the
    // second saw — and the first answer's cost, and only that, was taken.
    expect(spent[1]).toBe(VIEW_RESPONSE_BUDGET_BYTES - responseBytes(text(1, 100)))
    expect(spent[2]).toBe(spent[1])
  })

  it('tells each answer what the ones before it left', async () => {
    const spent: number[] = []
    await answerWithinBody([{ id: 1 }, { id: 2 }], async (request, budget) => {
      spent.push(budget)
      return text(request.id, 1000)
    })
    expect(spent[0]).toBe(VIEW_RESPONSE_BUDGET_BYTES)
    expect(spent[1]).toBe(VIEW_RESPONSE_BUDGET_BYTES - responseBytes(text(1, 1000)))
  })

  it('holds the body under the ceiling when the answers are all text', async () => {
    // This is the reported case with the picture taken out: nothing here reads
    // the budget, so before the ceiling existed these simply stacked up.
    const requests = Array.from({ length: 12 }, (_, at) => ({ id: at + 1 }))
    const answers = await answerWithinBody(requests, async (request) => text(request.id, 900_000))

    expect(bodyBytes(answers)).toBeLessThan(BUFFERED_CEILING)
    expect(answers.filter(isError).length).toBeGreaterThan(0)
    // Every request is still answered, because a caller pairs answers to
    // requests by id and cannot tell a missing one from a slow one.
    expect(answers.map((response) => (response as { id: number }).id)).toEqual(
      requests.map((request) => request.id),
    )
  })

  it('holds the body under the ceiling when a picture comes first and text follows', async () => {
    // The reported case exactly: a 3MiB image is about 4.19MiB of base64, which
    // fits the picture budget. Everything behind it used to ignore the total.
    const requests = Array.from({ length: 10 }, (_, at) => ({ id: at + 1 }))
    const answers = await answerWithinBody(requests, async (request, budget) =>
      request.id === 1
        ? budget >= 4_194_304
          ? picture(1, 4_194_304)
          : link(1)
        : text(request.id, 500_000),
    )

    expect((answers[0] as { result: { content: { type: string }[] } }).result.content[0]!.type).toBe(
      'image',
    )
    expect(bodyBytes(answers)).toBeLessThan(BUFFERED_CEILING)
    expect(answers.filter(isError).length).toBeGreaterThan(0)
  })

  it('sends a body under the ceiling whichever way round the same batch arrives', async () => {
    // Order decides which answer degrades — that much is inherent to a body with
    // a ceiling. What it must not decide is whether the body can be sent.
    const answer = async (request: { id: number }, budget: number) =>
      request.id === 1
        ? budget >= 4_194_304
          ? picture(1, 4_194_304)
          : link(1)
        : text(request.id, 500_000)

    const forwards = await answerWithinBody(
      Array.from({ length: 10 }, (_, at) => ({ id: at + 1 })),
      answer,
    )
    const backwards = await answerWithinBody(
      Array.from({ length: 10 }, (_, at) => ({ id: 10 - at })),
      answer,
    )

    expect(bodyBytes(forwards)).toBeLessThan(BUFFERED_CEILING)
    expect(bodyBytes(backwards)).toBeLessThan(BUFFERED_CEILING)
    // Reversed, the picture comes last and finds the budget gone, so it
    // degrades to a link rather than to an error.
    expect(backwards[backwards.length - 1]).toEqual(link(1))
  })

  it('replaces what will not fit with an error naming the request it answers', async () => {
    const answers = await answerWithinBody([{ id: 'a' }, { id: 'b' }], async (request) =>
      text(request.id as unknown as number, MAX_RESPONSE_BODY_BYTES - 200),
    )
    expect(answers[0]).toEqual(text('a' as unknown as number, MAX_RESPONSE_BODY_BYTES - 200))
    expect(answers[1]).toEqual({
      jsonrpc: '2.0',
      id: 'b',
      error: { code: -32000, message: expect.stringContaining('ask for fewer things') },
    })
  })

  it('accepts an answer that reaches the ceiling exactly and refuses one byte more', async () => {
    const padding = MAX_RESPONSE_BODY_BYTES - responseBytes(text(1, 0))
    const exact = await answerWithinBody([{ id: 1 }], async () => text(1, padding))
    expect(responseBytes(exact[0])).toBe(MAX_RESPONSE_BODY_BYTES)
    expect(isError(exact[0])).toBe(false)

    const over = await answerWithinBody([{ id: 1 }], async () => text(1, padding + 1))
    expect(isError(over[0])).toBe(true)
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
