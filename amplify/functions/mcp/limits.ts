/**
 * The two ceilings this endpoint answers within, and what happens at each.
 *
 * One is what it may return: a Function URL with no `InvokeMode` answers
 * BUFFERED, and the invoke result it returns has a size limit. The other is what
 * it may read: the number of bytes on the wire is not the number of bytes that
 * end up in memory, and something has to stop the difference before it is
 * allocated.
 *
 * Both live here rather than inline in the handler because both are arithmetic
 * with a boundary, and arithmetic with a boundary is worth a test.
 */
import {
  MAX_REQUEST_ID_BYTES,
  MAX_RESPONSE_PAYLOAD_BYTES,
  VIEW_RESPONSE_BUDGET_BYTES,
} from '../../shared/constants'

/**
 * The object the handler returns, and the only shape the limit is measured on.
 *
 * It lives beside the accounting rather than in the handler because the
 * accounting is *about* it: what the platform weighs is this whole object once
 * serialised, and a measurement taken against something else — the inner body,
 * say — measures a smaller number than the one that matters.
 */
export const bufferedJson = (statusCode: number, value: unknown) => ({
  statusCode,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(value),
})

/** What the platform actually weighs: the whole invoke result, serialised. */
export const payloadBytes = (result: unknown): number =>
  Buffer.byteLength(JSON.stringify(result), 'utf8')

/**
 * What one answer costs in that payload — which is not what it costs in the body.
 *
 * The answers are serialised into `body`, and `body` is a *string* inside the
 * result, so serialising the result escapes every quote and backslash in it a
 * second time. An answer made of quotes costs twice in the payload what it costs
 * in the body, and that factor is set by the content: sixty-four kilobytes of
 * backslashes, which the existing inline limit allows, is a hundred and
 * twenty-eight in the payload. Measuring the body and calling it the payload was
 * therefore not a margin that was too thin. It was the wrong quantity.
 *
 * Escaping is per character, so this is additive: the escaped length of the body
 * is the sum of the escaped lengths of the answers in it, plus its brackets and
 * commas. That is what lets a running total decide anything.
 *
 * Stringifying twice rather than counting the escapes by hand costs a second
 * pass and a temporary string. It is worth it: hand-counting which characters
 * JSON escapes is a rule with corners — the control characters below 0x20 do not
 * all escape to the same length — and getting it subtly wrong here would put the
 * limit back to measuring the wrong thing, quietly.
 */
export const payloadCost = (response: unknown): number =>
  // Less the quotes that `JSON.stringify` puts around the string; the payload
  // has one pair for the whole body, not one per answer.
  Buffer.byteLength(JSON.stringify(JSON.stringify(response)), 'utf8') - 2

/** What the payload weighs before a single answer is in it. */
const EMPTY_PAYLOAD_BYTES = payloadBytes(bufferedJson(200, []))

/**
 * The answer that replaces one the payload cannot carry.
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
      `this answer is ${bytes} bytes of payload and the answers before it have used the room ` +
      'for it; ask for fewer things in one batch, or ask for this one on its own',
  },
})

/**
 * Whether an id is small enough that answering the request can be bounded.
 *
 * This limit exists because of what a refusal is. A refusal copies the id of the
 * request it answers — it has to, or the caller cannot tell which question it
 * belongs to — and the id is whatever the caller wrote. So "a refusal is a few
 * hundred bytes" was an assumption about the caller, and requests with enormous
 * ids turn the mechanism that keeps the payload deliverable into the thing that
 * makes it undeliverable.
 *
 * Of the ways to close that, a limit is the one that makes the bound a fact
 * rather than an estimate, and it is the only one that holds for a reason of its
 * own: a JSON-RPC id is a correlation handle, not a place to put data. Reserving
 * room for every possible refusal instead would still leave a batch whose ids
 * alone cannot fit, with nothing to answer it with.
 */
const oversizedId = (id: unknown): boolean =>
  id !== undefined && Buffer.byteLength(JSON.stringify(id) ?? '', 'utf8') > MAX_REQUEST_ID_BYTES

/**
 * The answer to a request whose id cannot be used.
 *
 * `id: null` is what JSON-RPC says to answer with when the id cannot be
 * determined, and it is the honest thing here: this answer does not claim to
 * belong to a particular question, because saying which one would mean copying
 * back the very thing that was refused.
 *
 * This is not the same as truncating the id, which would be worse than useless —
 * a shortened id looks like a correlation handle and is not one, so a caller
 * would match this answer to the wrong question. Declining to name it says
 * plainly that this one cannot be paired up.
 *
 * It costs the same however large the id was, which is what keeps the payload
 * bounded without the whole batch having to be thrown away for it.
 */
const invalidRequestId = () => ({
  jsonrpc: '2.0',
  id: null,
  error: {
    code: -32600,
    message:
      `a request id may be at most ${MAX_REQUEST_ID_BYTES} bytes; it identifies an answer ` +
      'rather than carrying anything, and every answer has to repeat it. This answer names no ' +
      'id, because naming it would mean sending back what was refused',
  },
})

/**
 * Answers a batch, and keeps the result something the endpoint can actually return.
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
 * behind one accepted image would sail past it, and the whole payload would then
 * be undeliverable rather than merely large. Checking each answer before it is
 * added is what makes the assembled payload bounded no matter what order the
 * requests arrived in.
 *
 * What order still decides is *which* answer degrades, and that is inherent:
 * a payload with a ceiling cannot hold everything, and something has to be first.
 *
 * A malformed request is answered rather than allowed to condemn the batch. One
 * bad id used to refuse the whole thing, which stopped requests beside it from
 * running at all and turned a batch's answer into a single object where a caller
 * is reading an array — leaving it unable to pair up even the answers it did
 * get. Every element stands or falls on its own here.
 */
export const answerWithinBody = async <Request extends { id?: unknown }>(
  requests: readonly Request[],
  answer: (
    request: Request,
    budgetRemaining: number,
    ceilingRemaining: number,
  ) => Promise<unknown | null>,
): Promise<unknown[]> => {
  const responses: unknown[] = []
  let spent = EMPTY_PAYLOAD_BYTES

  /**
   * The comma that joins one more answer to the last, and nothing when it is
   * the first. Asked before the answer is added, since that is what decides it.
   *
   * Its own function because two things read it: what an answer costs, below,
   * and how much room an answer is told it has. Written out twice, those two
   * disagree by a byte at exactly the boundary where the disagreement decides
   * something, and nothing observable happens anywhere else — so the second
   * copy would be wrong in the one case it is ever consulted about.
   */
  const joining = () => (responses.length === 0 ? 0 : 1)

  /** What one more answer costs, including that comma. */
  const cost = (response: unknown) => payloadCost(response) + joining()

  /** Adds an answer that is not subject to the ceiling, and charges for it. */
  const send = (response: unknown) => {
    spent += cost(response)
    responses.push(response)
  }

  for (const request of requests) {
    if (oversizedId(request.id)) {
      // Answered without being dispatched. There is nothing to answer *with*
      // once the id is unusable, and doing the work first would be paying for
      // something nobody can be handed. The requests beside it are unaffected:
      // one malformed element is not a reason to abandon the rest.
      send(invalidRequestId())
      continue
    }

    // Never negative: a tool reading this is asking "how much room is there",
    // and the answer to that is none, not a debt.
    const response = await answer(
      request,
      Math.max(0, VIEW_RESPONSE_BUDGET_BYTES - spent),
      // What is left of the hard ceiling, comma included, measured the way the
      // check below measures — so an answer that carries something optional can
      // ask "will this fit" and get the same arithmetic that decides. Without
      // it the only way to find out is to be refused, and a refusal replaces
      // the answer rather than trimming it.
      Math.max(0, MAX_RESPONSE_PAYLOAD_BYTES - spent - joining()),
    )
    // A notification takes no answer, so it costs the payload nothing.
    if (response === null) continue

    const bytes = cost(response)
    if (spent + bytes <= MAX_RESPONSE_PAYLOAD_BYTES) {
      responses.push(response)
      spent += bytes
      continue
    }

    // The refusal is added without being checked against the ceiling itself, or
    // there would be nothing left to say. What makes that safe is the id limit
    // above: both this and the invalid-id answer are bounded things, a whole
    // batch of them fits in the margin between this ceiling and what the
    // platform will carry, and a test holds that arithmetic to the real payload.
    send(tooLargeToSend(request.id, bytes))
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
