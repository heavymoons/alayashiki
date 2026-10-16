import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'

import {
  LATELY_DEADLINE_MS,
  MCP_CALL_RESERVE_MS,
  MCP_REPLY_RESERVE_MS,
  WORKSPACE_ID,
} from '../../shared/constants'
import { utf8ByteLength } from '../../shared/content'
import { renderInstructions } from '../../shared/guidance'
import type { ContextSection, OwedSection, WorkspaceIdentity } from '../../shared/guidance'
import {
  RATE_LIMIT_PER_MINUTE,
  rateWindowOf,
  secondsUntilNextWindow,
} from '../../shared/ratelimit'
import type { RateVerdict } from '../../shared/ratelimit'
import { hashApiKey } from '../../shared/token'
import { latelyAffordable, withoutLately } from '../../shared/decisions'
import { callAppSync } from './appsync'
import { toolContent } from './content'
import { answerWithinBody, bufferedJson, payloadCost } from './limits'
import { identityQuery, orientQuery, toolByName, tools } from './tools'
import type { ToolContext } from './tools'

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}))

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

const PROTOCOL_VERSION = '2024-11-05'

/** How many requests one JSON-RPC batch may carry. */
const MAX_BATCH = 20

/**
 * What this deployment says it is.
 *
 * Read on every `initialize` rather than cached: an admin can change it, and a
 * warm container holding the old answer would hand stale instructions to
 * sessions that connected long after the change — not "effective on the next
 * connection" but effective whenever a container happens to recycle. This is
 * one query beside the orientation one already made here, once per session.
 *
 * A change still cannot reach a session that already holds its instructions;
 * `orient` returns the same identity, so a long one can notice without
 * reconnecting.
 */
const identityFor = async (caller: ToolContext): Promise<WorkspaceIdentity | undefined> => {
  try {
    const { readWorkspaceIdentity } = await callAppSync<{ readWorkspaceIdentity: WorkspaceIdentity }>(
      identityQuery,
      { actorId: caller.actorId },
    )
    return readWorkspaceIdentity
  } catch (error) {
    // An unknown identity is better than a refused connection: the shipped
    // rules still apply, and the undescribed wording is honest.
    console.error(
      JSON.stringify({
        event: 'identity.failed',
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    return undefined
  }
}

type Caller = ToolContext & { keyId: string; token: string }

/**
 * Bearer verification.
 *
 * The hash is the table's primary key, so this is a strongly consistent
 * `GetItem` with no index hop — and the `Member` row behind it decides, not the
 * key: a banned member's key authorizes nothing even before the revocation
 * sweep reaches it.
 *
 * Unknown, expired and revoked all fail the same way. Telling them apart would
 * tell an attacker which of their guesses was once real.
 */
const authenticate = async (authorization: string | undefined): Promise<Caller | null> => {
  const token = authorization?.replace(/^Bearer\s+/i, '')
  if (!token) return null

  const { Item: key } = await db.send(
    new GetCommand({
      TableName: table('API_KEY_TABLE'),
      Key: { tokenHash: hashApiKey(token) },
      ConsistentRead: true,
    }),
  )
  if (!key || key.revokedAt) return null
  if (key.expiresAt && String(key.expiresAt) < new Date().toISOString()) return null

  const { Item: member } = await db.send(
    new GetCommand({
      TableName: table('MEMBER_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, memberId: String(key.memberId) },
      ConsistentRead: true,
    }),
  )
  if (!member || member.status !== 'active') return null

  // Best effort, and deliberately not awaited into the failure path: a key that
  // works must not stop working because a usage stamp could not be written.
  db.send(
    new UpdateCommand({
      TableName: table('API_KEY_TABLE'),
      Key: { tokenHash: hashApiKey(token) },
      UpdateExpression: 'SET lastUsedAt = :now',
      ExpressionAttributeValues: { ':now': new Date().toISOString() },
    }),
  ).catch((error) => console.error(JSON.stringify({ event: 'apikey.stamp_failed', error: String(error) })))

  return {
    keyId: String(key.keyId),
    token,
    actorId: String(key.memberId),
    agent: key.agentLabel ? String(key.agentLabel) : 'unknown-agent',
  }
}

type OwedRow = {
  objectId: string
  title: string
  status: string
  dueAt?: string | null
  /** Days since the last write. See `untouchedForDays`; it is not days in this status. */
  untouchedForDays?: number | null
}
type OwedList = { items: OwedRow[]; hasMore: boolean; cursor?: string | null }

type OrientationPayload = {
  orient: {
    workspaceGuide?: { objectId: string; title: string } | null
    personalGuide?: { objectId: string; title: string } | null
    identity?: WorkspaceIdentity | null
    myTasks?: OwedList | null
    agentQueue?: OwedList | null
    inbox?: OwedList | null
    waiting?: OwedList | null
    myRecent: { title: string; tags: string[]; updatedAt: string }[]
    recentElsewhere: { title: string; tags: string[]; updatedAt: string }[]
    vocabulary: { namespace: string; tags: { tag: string; count: number }[] }[]
  }
}

/**
 * One owed list as a section, or nothing at all.
 *
 * The condition is rows *or* a way to reach them, and not rows alone. A
 * tag-driven list walks a bounded number of index pages and then stops: four
 * pages of tasks somebody else already holds come back with no rows, `hasMore`
 * true, and a cursor pointing past them. Gating the section on the row count
 * throws that cursor away, and the offer behind it is then unreachable from
 * this session for good — the same fault as a heading dropped because its page
 * of findings happened to be all superseded.
 *
 * Nothing is printed only when there is neither a row nor a continuation, which
 * is the one case where "there is none of this" is a true thing to say.
 */
const owedSection = (
  heading: string,
  list: OwedList | null | undefined,
  continuation: (cursor?: string | null) => string,
): OwedSection | undefined => {
  const items = list?.items ?? []
  const more = list?.hasMore ? continuation(list.cursor) : undefined
  if (items.length === 0 && !more) return undefined
  return { heading, lines: items.map(owedLine), continuation: more }
}

/**
 * One owed row: its state, the id that opens it, and what it is.
 *
 * The id comes before the title because a row is cut from the right when it is
 * over its budget, and the id is the actionable half — a title with no id names
 * something the reader cannot open, claim or finish.
 */
const owedLine = (row: OwedRow): string =>
  `- [${row.status}] ${row.objectId} — ${row.title}${row.dueAt ? ` (due ${row.dueAt})` : ''}` +
  // Only where it says something. On a row touched today it is noise, and on
  // every row it would cost the budget a dozen characters a line to repeat
  // "untouched 0d" — the rows that are cut when the budget runs out are the
  // ones at the end of the longest list, so a number printed where it means
  // nothing is paid for by a row nobody sees.
  (row.untouchedForDays && row.untouchedForDays > 0
    ? ` (untouched ${row.untouchedForDays}d)`
    : '')

/**
 * What is owed, and what is going on, as two sets of sections.
 *
 * Two, because they are treated differently once they are rendered: what is
 * owed is why the session was told anything at all, and what is going on is
 * what makes room for it. They are read in one query all the same — the whole
 * point of `orient` is that it costs one call.
 *
 * A failure here must not stop a session: an agent with the shipped rules and
 * no local conventions is worse off than one with both, and far better off than
 * one that cannot connect. It costs the two sections below and nothing above
 * them, which is why the workspace's own identity is read separately.
 */
const orientationParts = async (
  caller: ToolContext,
): Promise<{ owed: OwedSection[]; context: ContextSection[] }> => {
  try {
    const { orient } = await callAppSync<OrientationPayload>(orientQuery, {
      limit: 10,
      actorId: caller.actorId,
      // Not the identity: `identityFor` read it a moment ago and that is what
      // gets rendered. Asking for it again costs a strongly consistent walk of
      // the `Member` partition whose answer this function never reads.
      withIdentity: false,
    })

    // Three lists, in the order a reader should act on them: what is already
    // yours, what is anyone's to take, and what nobody has decided about.
    const owed = [
      owedSection(
        'Addressed to you',
        orient.myTasks,
        () => '- … more: list_tasks({mine: true, status: "next"}) or "waiting"',
      ),
      owedSection(
        // The one heading that invites a claim. Everything else here is owed
        // by somebody already, or is not decided enough to be owed at all.
        'Offered to agents — claim_task one of these before starting it',
        orient.agentQueue,
        // With the cursor, because without it the call named here starts at the
        // top and re-offers the rows just printed.
        (cursor) =>
          `- … more: list_tasks({tags: ["context:agent"], status: "next", unheld: true${
            cursor ? `, cursor: "${cursor}"` : ''
          }})`,
      ),
      owedSection(
        'Waiting to be sorted — longest first',
        orient.inbox,
        () => '- … more: list_tasks({status: "inbox"})',
      ),
      owedSection(
        // Said as what it is: a count of days since anybody wrote to the task,
        // which is the only such number this system can answer. Nothing checks
        // whether what each one waits for has happened — there is no credential
        // to check with and the rules forbid keeping one — so the number is the
        // whole of the prompt, and whoever reads it decides.
        'Waiting on something — days since each was last touched',
        orient.waiting,
        () => '- … more: list_tasks({status: "waiting"})',
      ),
    ].filter((section): section is OwedSection => section !== undefined)

    const list = (rows: { title: string; tags: string[]; updatedAt: string }[]) =>
      rows.map((row) => `- ${row.title} [${row.tags.filter((t) => !t.startsWith('userId:')).join(' ')}]`)

    const context: ContextSection[] = []
    for (const [label, guide] of [
      ['Workspace guide', orient.workspaceGuide],
      ['Your guide', orient.personalGuide],
    ] as const) {
      if (!guide) continue
      // Its name and its id, not its body. Two guides at four thousand
      // characters each is half the payload spent on text this session may
      // never need, and a guide is one `get_object` away from whoever does.
      context.push({ heading: `${label}: ${guide.title}`, lines: [`get_object: ${guide.objectId}`] })
    }
    if (orient.myRecent.length > 0) {
      context.push({ heading: 'What you worked on recently', lines: list(orient.myRecent) })
    }
    if (orient.recentElsewhere.length > 0) {
      context.push({ heading: 'What others changed recently', lines: list(orient.recentElsewhere) })
    }
    if (orient.vocabulary.length > 0) {
      context.push({
        heading: 'Tags in use — prefer these over new ones',
        lines: orient.vocabulary.map(
          (group) => `- ${group.namespace}: ${group.tags.map((t) => `${t.tag} (${t.count})`).join(', ')}`,
        ),
      })
    }
    return { owed, context }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(JSON.stringify({ event: 'orientation.failed', message }))
    // Still connect: an agent with the shipped rules and no local conventions
    // is far better off than one that cannot connect at all. But say so in the
    // instructions rather than only in the logs — silence here looks exactly
    // like a workspace that has no conventions yet, which is why this went
    // unnoticed from the first slice until somebody called `orient` directly.
    //
    // It is said here, in the part this call was responsible for. The identity
    // above it came from a different query and is still true.
    return {
      owed: [],
      context: [
        {
          lines: [
            `Its guides, recent activity, tag vocabulary and open tasks could not be read: ${message}`,
            'Work without them, and tell whoever runs this workspace.',
          ],
        },
      ],
    }
  }
}

/**
 * Everything a connecting session is told, and what this deployment calls
 * itself.
 *
 * One function so that the order of the two queries is one fact in one place.
 * `identityFor` is awaited first and rendered first; `orientationParts` catches
 * its own failures, so the workspace's ref, label, readers and scope reach the
 * session whether or not the second query answered. Merging them into a single
 * query would trade that away for one round trip.
 *
 * Two queries, but the identity is assembled once: the first has it, so the
 * second says `withIdentity: false` and the resolver skips the workspace row
 * and the member count rather than counting a number this function discards.
 * That is why the order above is load-bearing in a second way — the caller
 * that declines is the one that already asked.
 *
 * Exported so a test can drive both halves through the boundary they actually
 * cross — the AppSync call — rather than re-assembling them itself and proving
 * only that the assembly it wrote works.
 */
export const connectionInstructions = async (
  caller: ToolContext,
): Promise<{ identity: WorkspaceIdentity | undefined; instructions: string }> => {
  const identity = await identityFor(caller)
  const oriented = await orientationParts(caller)
  return {
    identity,
    instructions: renderInstructions({
      identity,
      owed: oriented.owed,
      context: oriented.context,
    }),
  }
}

/**
 * Counts this request against the key's window, and says whether to proceed.
 *
 * The counter lives on the `ApiKey` row, so the limit is per credential — the
 * unit a person actually revokes. A failure to count lets the request through:
 * a limiter that fails closed would turn a DynamoDB blip into an outage, and
 * the thing it protects against is a loop, not a single call.
 */
const withinRate = async (tokenHash: string, now: Date): Promise<RateVerdict> => {
  const window = rateWindowOf(now)
  try {
    await db.send(
      new UpdateCommand({
        TableName: table('API_KEY_TABLE'),
        Key: { tokenHash },
        UpdateExpression: 'SET rateWindow = :window, rateCount = :one',
        // Only when the window has moved on. The other branch handles the
        // window that is still current.
        ConditionExpression: 'attribute_not_exists(rateWindow) OR rateWindow <> :window',
        ExpressionAttributeValues: { ':window': window, ':one': 1 },
      }),
    )
    return { allowed: true }
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'ConditionalCheckFailedException') {
      console.error(
        JSON.stringify({ event: 'ratelimit.unavailable', message: String(error) }),
      )
      return { allowed: true }
    }
  }

  try {
    await db.send(
      new UpdateCommand({
        TableName: table('API_KEY_TABLE'),
        Key: { tokenHash },
        UpdateExpression: 'ADD rateCount :one',
        ConditionExpression: 'rateWindow = :window AND rateCount < :limit',
        ExpressionAttributeValues: {
          ':one': 1,
          ':window': window,
          ':limit': RATE_LIMIT_PER_MINUTE,
        },
      }),
    )
    return { allowed: true }
  } catch (error) {
    if (error instanceof Error && error.name === 'ConditionalCheckFailedException') {
      return { allowed: false, retryAfterSeconds: secondsUntilNextWindow(now) }
    }
    console.error(JSON.stringify({ event: 'ratelimit.unavailable', message: String(error) }))
    return { allowed: true }
  }
}

type JsonRpcRequest = { jsonrpc: string; id?: string | number | null; method: string; params?: unknown }

const result = (id: unknown, value: unknown) => ({ jsonrpc: '2.0', id, result: value })
const failure = (id: unknown, code: number, message: string) => ({
  jsonrpc: '2.0',
  id,
  error: { code, message },
})

/**
 * One tool's answer, with the news taken off it if that is what makes it fit.
 *
 * The block that rides on a write is worth having and is worth nothing beside
 * the write itself. So the whole answer is measured here — the real JSON-RPC
 * response, in `payloadCost`'s escaped accounting, which is the quantity the
 * batch's ceiling is kept in — and when it does not fit, the block comes off
 * and nothing else does.
 *
 * Measured here rather than in the resolver because the resolver cannot see
 * this: it does not know what else is in the batch, and it does not know what
 * its own answer weighs once escaped into a string inside a payload. An answer
 * made of quotes and newlines costs twice in the payload what it costs in the
 * body, and a resolver-side cap that ignored that would be a cap on the wrong
 * number.
 *
 * An answer still too large without the block is a large answer, which is a
 * different problem: it goes back unchanged and meets the refusal every other
 * oversized answer meets. What is guaranteed is only this, and it is the whole
 * of what was promised — the block can never cost a caller the confirmation of
 * a write that already happened.
 */
const deliverable = (id: unknown, value: unknown, ceilingRemaining: number) => {
  const lighter = withoutLately(value)
  const full = result(id, { content: toolContent(value) })
  // Asked before anything is measured, and that order is the whole of the cost
  // question. `payloadCost` stringifies twice by design, so measuring here as
  // well as in the batch is four passes over an answer that may be megabytes —
  // and the megabyte answers are `view_file` and `get_object`, which carry no
  // block and have nothing to give up. They are measured once, as they were
  // before this existed. Only an answer that really could be lightened pays for
  // the second look, and those are bounded by the block's own cap.
  if (!lighter) return full
  if (payloadCost(full) <= ceilingRemaining) return full

  const trimmed = result(id, { content: toolContent(lighter) })
  console.log(
    JSON.stringify({
      event: 'mcp.lately_dropped',
      was: payloadCost(full),
      now: payloadCost(trimmed),
      room: ceilingRemaining,
    }),
  )
  return trimmed
}

export const dispatch = async (
  request: JsonRpcRequest,
  caller: Caller,
  requestId: string,
  /**
   * How much of this response is still unspent, for a tool that answers with
   * bytes. It is passed down rather than checked here because the tool is the
   * one that knows how large its answer would be, and the only useful moment to
   * decide is before it goes and fetches them.
   */
  budgetRemaining: number,
  /**
   * How much room the hard ceiling has left for this answer, comma included.
   *
   * Read by nothing that fetches; read after the fact, to decide whether an
   * answer that carries something optional has to send it plainly instead.
   */
  ceilingRemaining = Number.POSITIVE_INFINITY,
  /**
   * Whether this invocation can still afford to wait for the news.
   *
   * Decided for the batch rather than for the call, because that is the only
   * level the danger lives at: each request waiting its own deadline is fine,
   * and twenty of them in sequence inside one Lambda spend the invocation on
   * waiting alone. Defaults to true, which is what a caller with no clock gets.
   */
  askForLately = true,
): Promise<unknown | null> => {
  const { id, method } = request

  switch (method) {
    case 'initialize': {
      const { identity, instructions } = await connectionInstructions(caller)
      return result(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        // Named so that a person with two of these connected can tell which is
        // which; every deployment answering to `alayashiki` is indistinguishable
        // in a client's own list.
        serverInfo: {
          name: `alayashiki (${identity?.label ?? 'undescribed'})`,
          version: '0.1.0',
        },
        // The shared model an agent cannot infer from the tool list, plus how
        // this particular workspace is being used. Guidance that has to be
        // asked for gets skipped; guidance that arrives unasked does not.
        instructions,
      })
    }

    case 'notifications/initialized':
      // A notification carries no id and takes no response.
      return null

    case 'ping':
      return result(id, {})

    case 'tools/list':
      return result(id, {
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: { readOnlyHint: tool.readOnly, destructiveHint: !tool.readOnly },
        })),
      })

    case 'tools/call': {
      const params = (request.params ?? {}) as { name?: string; arguments?: Record<string, unknown> }
      const tool = params.name ? toolByName.get(params.name) : undefined
      if (!tool) return failure(id, -32601, `unknown tool ${params.name}`)

      const args = params.arguments ?? {}
      // How many bytes of each text argument arrived, so a body that came in
      // short can be told apart from one lost on the way. Only the sizes: the
      // values stay out, or the log would become a second copy of workspace
      // content.
      const argumentBytes: Record<string, number> = {}
      for (const [name, value] of Object.entries(args)) {
        if (typeof value === 'string') argumentBytes[name] = utf8ByteLength(value)
      }

      const started = Date.now()
      try {
        const value = await tool.handler(
          args,
          { actorId: caller.actorId, agent: caller.agent },
          budgetRemaining,
          askForLately,
        )
        console.log(
          JSON.stringify({
            event: 'mcp.tool',
            tool: tool.name,
            actorId: caller.actorId,
            agent: caller.agent,
            credentialId: caller.keyId,
            requestId,
            durationMs: Date.now() - started,
            argumentBytes,
            status: 'ok',
          }),
        )
        // Bytes when the tool has them, text otherwise. Every tool answered
        // with text alone until now, which is why an agent could be handed a
        // link to a screenshot and never see the screenshot.
        return deliverable(id, value, ceilingRemaining)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // Logged so a failure is diagnosable, and returned as a tool error so the
        // agent can act on it — a conflict is something it should retry, not a
        // crash it should hide.
        console.error(
          JSON.stringify({
            event: 'mcp.tool',
            tool: tool.name,
            actorId: caller.actorId,
            agent: caller.agent,
            credentialId: caller.keyId,
            requestId,
            durationMs: Date.now() - started,
            argumentBytes,
            status: 'error',
            message,
          }),
        )
        return result(id, { content: [{ type: 'text', text: message }], isError: true })
      }
    }

    default:
      return failure(id, -32601, `unknown method ${method}`)
  }
}

/**
 * How much of this invocation is left, as the platform reports it.
 *
 * A function rather than a number: it is read again before every request in a
 * batch, and a value taken once at the top would say the same thing after
 * twenty seconds of waiting as it did at the start — which is the whole failure
 * being fixed.
 *
 * Absent in a test that drives the handler directly, and absent means "no
 * reason to hurry", which is the shape everything here had before this existed.
 */
type LambdaContext = { getRemainingTimeInMillis?: () => number }

const timeLeft = (context: LambdaContext | undefined): number =>
  context?.getRemainingTimeInMillis?.() ?? Number.POSITIVE_INFINITY

type FunctionUrlEvent = {
  requestContext?: { http?: { method?: string }; requestId?: string }
  headers?: Record<string, string | undefined>
  body?: string | null
  isBase64Encoded?: boolean
}

export const handler = async (event: FunctionUrlEvent, context?: LambdaContext) => {
  // Carried into every log line: without it, two agents working at once are one
  // interleaved stream that nothing can be pulled apart from.
  const requestId = event.requestContext?.requestId ?? 'unknown'
  const method = event.requestContext?.http?.method ?? 'POST'
  if (method !== 'POST') {
    return bufferedJson(405, { error: 'this endpoint speaks JSON-RPC over POST' })
  }

  const caller = await authenticate(event.headers?.authorization ?? event.headers?.Authorization)
  if (!caller) {
    console.log(JSON.stringify({ event: 'mcp.unauthenticated', requestId }))
    return bufferedJson(401, { error: 'invalid credentials' })
  }

  const verdict = await withinRate(hashApiKey(caller.token), new Date())
  if (!verdict.allowed) {
    console.log(
      JSON.stringify({ event: 'mcp.rate_limited', requestId, credentialId: caller.keyId }),
    )
    return {
      statusCode: 429,
      headers: { 'content-type': 'application/json', 'retry-after': String(verdict.retryAfterSeconds) },
      body: JSON.stringify({
        error: `this key has made more than ${RATE_LIMIT_PER_MINUTE} requests this minute`,
        retryAfterSeconds: verdict.retryAfterSeconds,
      }),
    }
  }

  const raw = event.isBase64Encoded && event.body
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : (event.body ?? '')

  let payload: JsonRpcRequest | JsonRpcRequest[]
  try {
    payload = JSON.parse(raw)
  } catch {
    return bufferedJson(200, failure(null, -32700, 'parse error'))
  }

  if (Array.isArray(payload)) {
    // A batch is bounded and sequential. Unbounded `Promise.all` turns one
    // request into as many concurrent writes as the caller cares to name, which
    // is the cheapest way to overwhelm a workspace from a single key.
    if (payload.length > MAX_BATCH) {
      return bufferedJson(200, failure(null, -32600, `a batch may hold at most ${MAX_BATCH} requests`))
    }
    // An array of answers, whatever went wrong inside it. A caller reading a
    // batch is reading an array, and a malformed element is answered in place
    // rather than replacing the whole reply with something it cannot pair up.
    /*
     * Asked once per request, against the clock as it stands then.
     *
     * `answerWithinBody` walks the batch in order and calls this once for each
     * request it dispatches, so counting here is counting requests answered.
     * The count is what makes the reserve honest: what has to be held back is
     * what the requests *still to come* need, and that shrinks as they are
     * answered — so a fast batch never stops asking, and a slow one stops as
     * soon as the arithmetic says the rest would not fit.
     */
    let answered = 0
    const responses = await answerWithinBody(payload, (item, budgetRemaining, ceilingRemaining) => {
      const callsLeft = payload.length - answered
      answered += 1
      const affordable = latelyAffordable({
        msLeft: timeLeft(context),
        callsLeft,
        deadlineMs: LATELY_DEADLINE_MS,
        perCallMs: MCP_CALL_RESERVE_MS,
        replyMs: MCP_REPLY_RESERVE_MS,
      })
      if (!affordable) {
        console.log(
          JSON.stringify({ event: 'mcp.lately_unaffordable', requestId, callsLeft }),
        )
      }
      return dispatch(item, caller, requestId, budgetRemaining, ceilingRemaining, affordable)
    })
    return responses.length === 0 ? { statusCode: 202, body: '' } : bufferedJson(200, responses)
  }

  // The same accounting for one request as for twenty. A single answer can be
  // over the ceiling on its own, and the batch path is not where that stops
  // being true.
  const [response] = await answerWithinBody([payload], (item, budgetRemaining, ceilingRemaining) =>
    dispatch(
      item,
      caller,
      requestId,
      budgetRemaining,
      ceilingRemaining,
      // The same arithmetic for one request as for twenty. A single call late
      // in a warm container's life has as little time as the last of a batch.
      latelyAffordable({
        msLeft: timeLeft(context),
        callsLeft: 1,
        deadlineMs: LATELY_DEADLINE_MS,
        perCallMs: MCP_CALL_RESERVE_MS,
        replyMs: MCP_REPLY_RESERVE_MS,
      }),
    ),
  )
  // A notification gets an acknowledgement with no body, per JSON-RPC.
  return response === undefined ? { statusCode: 202, body: '' } : bufferedJson(200, response)
}
