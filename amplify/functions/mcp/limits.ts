/**
 * The two ceilings this endpoint answers within, and what happens at each.
 *
 * One is the body it may send: a Function URL with no `InvokeMode` answers
 * BUFFERED and may not exceed 6MB, and a JSON-RPC batch gathers every answer
 * into that one body. The other is what it may read: the number of bytes on the
 * wire is not the number of bytes that end up in memory, and something has to
 * stop the difference before it is allocated.
 *
 * Both live here rather than inline in the handler because both are arithmetic
 * with a boundary, and arithmetic with a boundary is worth a test.
 */
import { MAX_RESPONSE_BODY_BYTES, VIEW_RESPONSE_BUDGET_BYTES } from '../../shared/constants'

/** What one JSON-RPC answer costs in the body that carries it. */
export const responseBytes = (response: unknown): number =>
  Buffer.byteLength(JSON.stringify(response), 'utf8')

/**
 * The answer that replaces one the body cannot carry.
 *
 * A batch cannot simply drop an entry: JSON-RPC pairs answers to requests by id,
 * and a caller that asked twenty things and got nineteen answers has no way to
 * tell which one went missing. So the answer becomes an error naming the reason,
 * which is deliverable and which says what to do instead.
 */
const tooLargeToSend = (id: unknown, bytes: number) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: {
    code: -32000,
    message:
      `this answer is ${bytes} bytes and the answers before it have used the room for it; ` +
      'ask for fewer things in one batch, or ask for this one on its own',
  },
})

/**
 * Answers a batch, and keeps the result something the endpoint can actually send.
 *
 * Two limits, applied to different things and for different reasons.
 *
 * The budget handed to each answer is the softer one, and only a tool that
 * carries bytes reads it: an image told there is no room comes back as a link
 * and metadata, which is a useful answer. That degradation is why the budget
 * sits below the ceiling rather than at it.
 *
 * The ceiling is the hard one, and it applies to every answer whatever it is
 * made of. Without it the budget bounds only the pictures — twenty large notes
 * behind one accepted image would sail past it, and the whole batch would then
 * be undeliverable rather than merely large. Checking each answer before it is
 * added is what makes the assembled body bounded no matter what order the
 * requests arrived in.
 *
 * What order still decides is *which* answer degrades, and that is inherent:
 * a body with a ceiling cannot hold everything, and something has to be first.
 */
export const answerWithinBody = async <Request extends { id?: unknown }>(
  requests: readonly Request[],
  answer: (request: Request, budgetRemaining: number) => Promise<unknown | null>,
): Promise<unknown[]> => {
  const responses: unknown[] = []
  let spent = 0

  for (const request of requests) {
    // Never negative: a tool reading this is asking "how much room is there",
    // and the answer to that is none, not a debt.
    const response = await answer(request, Math.max(0, VIEW_RESPONSE_BUDGET_BYTES - spent))
    // A notification takes no answer, so it costs the body nothing.
    if (response === null) continue

    const bytes = responseBytes(response)
    if (spent + bytes <= MAX_RESPONSE_BODY_BYTES) {
      responses.push(response)
      spent += bytes
      continue
    }

    // The refusal is added without being checked against the ceiling itself, or
    // there would be nothing left to say. It is a few hundred bytes, and the
    // margin between the ceiling and the 6MB the endpoint may send is far more
    // than a whole batch of them.
    const refusal = tooLargeToSend(request.id, bytes)
    responses.push(refusal)
    spent += responseBytes(refusal)
  }

  return responses
}

/**
 * Reads a response body, and stops rather than allocating past a limit.
 *
 * The size that was checked before the request went out is the size S3 has
 * stored, and a `Range` header bounds what crosses the wire — neither of them
 * bounds this. `fetch` decodes a `Content-Encoding` transparently, so bytes that
 * arrive compressed arrive small and land large, and a few kilobytes can become
 * as many megabytes as whoever wrote them arranged. The commit path now refuses
 * to store a `Content-Encoding` at all; this is the half of it that holds for
 * bytes stored before it did, and for anything else that makes what arrives
 * differ from what was recorded.
 *
 * Stopping means cancelling the stream, not draining it and measuring
 * afterwards: measuring afterwards is the allocation this exists to prevent.
 * What is kept is at most the limit plus whatever chunk crossed it — the
 * decoder emits in chunks of tens of kilobytes, so that overshoot is small and
 * bounded, where the thing without this is not bounded at all.
 *
 * The caller gets those bytes rather than an error, and refuses them by length
 * through the same limit every other oversized file meets.
 */
export const readCapped = async (
  stream: ReadableStream<Uint8Array>,
  cap: number,
): Promise<Uint8Array> => {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.length === 0) continue
      chunks.push(value)
      total += value.length
      if (total > cap) break
    }
  } finally {
    // Releases the connection whether the read ended at the cap or at an error.
    await reader.cancel().catch(() => {})
  }

  const bytes = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.length
  }
  return bytes
}
