import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'

import { version as releaseVersion } from '../../../package.json'
import {
  LATELY_DEADLINE_MS,
  MCP_CALL_RESERVE_MS,
  MCP_REPLY_RESERVE_MS,
  OPEN_ISSUES_SHOWN,
  SKILL_PREFIX,
  SKILLS_SHOWN,
  WORKSPACE_ID,
  REORGANISE_HINT_CALL_MS,
} from '../../shared/constants'
import { oneLine, utf8ByteLength } from '../../shared/content'
import { MAX_LABEL_BYTES, renderInstructions, reorganisationHint } from '../../shared/guidance'
import type { HintSurvey, HomePart, IssuesPart, SkillsPart, WorkspaceIdentity } from '../../shared/guidance'
import {
  RATE_LIMIT_PER_MINUTE,
  rateWindowOf,
  secondsUntilNextWindow,
} from '../../shared/ratelimit'
import type { RateVerdict } from '../../shared/ratelimit'
import { hashApiKey } from '../../shared/token'
import {
  LATELY_MISSING_NO_TIME,
  LATELY_MISSING_NOT_READ,
  LATELY_MISSING_SIZE,
  latelyAffordable,
  withLatelyMissing,
  withoutLately,
} from '../../shared/decisions'
import { callAppSync } from './appsync'
import { toolContent } from './content'
import { answerWithinBody, bufferedJson, payloadCost } from './limits'
import { refusalCodeOf } from './refusals'
import { unknownToolMessage } from './retired'
import { homeQuery, identityQuery, openIssuesQuery, seedPagesQuery, skillsQuery, surveyHintQuery, toolByName, tools } from './tools'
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
 * one query beside the issues and Home read here, once per session.
 *
 * A change still cannot reach a session that already holds its instructions;
 * it reaches the next one.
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

/** Why a read failed, as one string for a log line and for the instructions. */
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * Puts the seed pages in place, and never stops a connection over them.
 *
 * Called on every `initialize`, first, so that the `Home` read after it finds
 * the page on a workspace's first connection (#123 §4). Once seeding has
 * finished it is one read of the `seeds` row. A failure is logged and passed
 * over: a session with the shipped rules and no Home is worse off than one with
 * both, and far better off than one that cannot connect.
 */
const seed = async (caller: ToolContext): Promise<void> => {
  try {
    const { seedPages } = await callAppSync<{
      seedPages: { complete: boolean; failed: { title?: string | null; reason: string }[] }
    }>(seedPagesQuery, { actorId: caller.actorId, agent: caller.agent })
    if (seedPages.failed.length > 0) {
      // The resolver logs each failure itself; this says which connection met it.
      console.error(
        JSON.stringify({ event: 'mcp.seed_incomplete', failed: seedPages.failed.length, complete: seedPages.complete }),
      )
    }
  } catch (error) {
    console.error(JSON.stringify({ event: 'mcp.seed_failed', message: messageOf(error) }))
  }
}

type IssueSummary = { issueNumber?: number | null; title: string; updatedAt: string }

/** The open issues, newest activity first, or why they could not be read. */
const openIssuesFor = async (caller: ToolContext): Promise<IssuesPart> => {
  try {
    const { listDerivedPages } = await callAppSync<{
      listDerivedPages: { pages: IssueSummary[]; cursor?: string | null }
    }>(openIssuesQuery, { list: 'open_issues', limit: OPEN_ISSUES_SHOWN, actorId: caller.actorId })
    return { rows: listDerivedPages.pages, cursor: listDerivedPages.cursor }
  } catch (error) {
    console.error(JSON.stringify({ event: 'mcp.issues_failed', message: messageOf(error) }))
    return { failed: messageOf(error) }
  }
}

type SkillSummary = { pageId: string; title: string; status: string; snippet?: string | null }

/**
 * The shared skills (#213): `Skill:` documents by title, from the title index,
 * each with the snippet the index row already carries — no body is read here.
 *
 * Retired ones are left out of the lines but not out of the count of what was
 * read, so the cursor still leads on. A failure is logged and said in one line,
 * with the listing that reaches the same pages.
 */
const skillsFor = async (caller: ToolContext): Promise<SkillsPart> => {
  try {
    const { listDerivedPages } = await callAppSync<{
      listDerivedPages: { pages: SkillSummary[]; cursor?: string | null }
    }>(skillsQuery, { prefix: SKILL_PREFIX, limit: SKILLS_SHOWN, actorId: caller.actorId })
    return {
      rows: listDerivedPages.pages.filter((page) => page.status === 'active'),
      cursor: listDerivedPages.cursor,
    }
  } catch (error) {
    console.error(JSON.stringify({ event: 'mcp.skills_failed', message: messageOf(error) }))
    return { failed: messageOf(error) }
  }
}

/**
 * `Home`'s body, or that there is none, or why it could not be read: the
 * instructions carry as much of it as fits (#218), and say what they leave out.
 *
 * None is an answer, not a failure: the person running the workspace may have
 * deleted it, and the resolver says so as `notFound:`. Anything else is a read
 * that did not happen, and is said as one.
 */
const homeFor = async (caller: ToolContext): Promise<HomePart> => {
  try {
    const { readPage } = await callAppSync<{ readPage: { content: string } }>(homeQuery, {
      title: 'Home',
      actorId: caller.actorId,
    })
    return { content: readPage.content }
  } catch (error) {
    const message = messageOf(error)
    if (message.startsWith('notFound:')) return { missing: true }
    console.error(JSON.stringify({ event: 'mcp.home_failed', message }))
    return { failed: message }
  }
}

/**
 * Whether to offer a reorganisation (#187), and in what words: the two survey
 * steps it rests on, read beside the other connection reads. A failure is
 * logged and the instructions go without it — an offer is the first thing to
 * give way, never a reason a session starts worse off.
 */
const hintFor = async (caller: ToolContext, callMs = REORGANISE_HINT_CALL_MS): Promise<string | undefined> => {
  // Its own deadline over the whole call (#188 review): the resolver bounds its
  // reads, but not the request to it, its signing, or the retries around it.
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(new Error(`the hint took longer than ${callMs} ms`)), callMs)
  try {
    const answer = callAppSync<{ surveyWiki: HintSurvey & { notMeasured: { name: string; why: string }[] } }>(
      surveyHintQuery,
      { actorId: caller.actorId, hint: true },
      { signal: abort.signal },
    )
    // Raced as well, so a call that ignores its signal still cannot hold the connection.
    const abandoned = new Promise<never>((_, reject) => {
      abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true })
    })
    const { surveyWiki } = await Promise.race([answer, abandoned])
    if (surveyWiki.notMeasured.length > 0) {
      console.log(JSON.stringify({ event: 'mcp.hint_unmeasured', notMeasured: surveyWiki.notMeasured.map((gap) => gap.name) }))
    }
    return reorganisationHint(surveyWiki, new Date())
  } catch (error) {
    console.error(
      JSON.stringify({ event: 'mcp.hint_failed', abandoned: abort.signal.aborted, message: messageOf(error) }),
    )
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Everything a connecting session is told, and what this deployment calls
 * itself.
 *
 * Seeding first, and awaited, because the `Home` read depends on it; then the
 * other reads side by side, each catching its own failure so that the others
 * still reach the session. `renderInstructions` puts them in their order —
 * identity, what the server does and what that asks, open issues, shared
 * skills, the offer to reorganise when there is one, Home —
 * inside what a client keeps (#216), and says in one line whatever could not
 * be read. Nothing about how to use the workspace: that is Home's (#221).
 *
 * Exported so a test can drive all of it through the boundary it actually
 * crosses — the AppSync call — rather than re-assembling the parts itself and
 * proving only that the assembly it wrote works.
 */
export const connectionInstructions = async (
  caller: ToolContext,
): Promise<{ identity: WorkspaceIdentity | undefined; instructions: string }> => {
  await seed(caller)
  const [identity, issues, home, hint, skills] = await Promise.all([
    identityFor(caller),
    openIssuesFor(caller),
    homeFor(caller),
    hintFor(caller),
    skillsFor(caller),
  ])
  return {
    identity,
    instructions: renderInstructions({ identity, issues, home, skills, ...(hint ? { hint } : {}) }),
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
 *
 * Nor is it dropped silently when the request came alone (#150). Where a block
 * should have been and is not — taken off here, not asked for because there was
 * no time, or left null by the resolver — the answer says so, and says where
 * the news is read instead. The note gives way exactly as the block does: one
 * that would not fit is left off and logged, because the confirmation comes
 * first. In a batch there is no note at all: it would spend room a later
 * answer may need, and the later answers' sizes are not known here.
 */
const deliverable = (
  id: unknown,
  value: unknown,
  ceilingRemaining: number,
  askForLately: boolean,
  alone: boolean,
) => {
  const lighter = withoutLately(value)
  const full = result(id, { content: toolContent(value) })
  // Asked before anything is measured, and that order is the whole of the cost
  // question. `payloadCost` stringifies twice by design, so measuring here as
  // well as in the batch is four passes over an answer that may be megabytes —
  // and the megabyte answers are `read_page` and `page_history`, which carry no
  // block and have nothing to give up. They are measured once, as they were
  // before this existed. Only an answer that really could be lightened pays for
  // the second look, and those are bounded by the block's own cap.
  if (!lighter) {
    // No block arrived. `withLatelyMissing` answers nothing for a field that
    // never carries one, which is what keeps `read_page` on the path above:
    // unchanged and unmeasured. What is measured is a write's answer with a
    // two-sentence note on it.
    if (!alone) return full
    const reason = askForLately ? LATELY_MISSING_NOT_READ : LATELY_MISSING_NO_TIME
    const noted = withLatelyMissing(value, reason)
    if (!noted) return full
    const withNote = result(id, { content: toolContent(noted) })
    if (payloadCost(withNote) <= ceilingRemaining) return withNote
    console.log(
      JSON.stringify({
        event: 'mcp.lately_unnoted',
        reason,
        was: payloadCost(full),
        noted: payloadCost(withNote),
        room: ceilingRemaining,
      }),
    )
    return full
  }
  if (payloadCost(full) <= ceilingRemaining) return full

  const trimmed = result(id, { content: toolContent(lighter) })
  const noted = alone ? withLatelyMissing(lighter, LATELY_MISSING_SIZE) : undefined
  const withNote = noted ? result(id, { content: toolContent(noted) }) : undefined
  const answer = withNote && payloadCost(withNote) <= ceilingRemaining ? withNote : trimmed
  console.log(
    JSON.stringify({
      event: 'mcp.lately_dropped',
      was: payloadCost(full),
      now: payloadCost(answer),
      room: ceilingRemaining,
      // Whether the agent was told. False is a block dropped silently, which is
      // what #150 exists to make rare and visible.
      noted: answer === withNote,
    }),
  )
  return answer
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
  /**
   * Whether this request is the whole of what was sent, rather than one of a
   * batch. Only then does a missing block get a note (#150): in a batch, a note
   * on one answer is room a later answer may need to confirm a write that
   * already ran, and nothing here can know how large the later answers are.
   */
  alone = true,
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
          // Folded: a client prints this, and an old row may hold a line break (#113).
          name: `alayashiki (${identity?.label ? oneLine(identity.label, MAX_LABEL_BYTES) : 'undescribed'})`,
          version: releaseVersion,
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
      if (!tool) return failure(id, -32601, unknownToolMessage(params.name))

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
          // The key's hash, to the tools whose resolvers hold the key in their
          // own transactions (#231), and to no other. Never in a log line: those
          // name the key by `keyId`.
          tool.takesCredential ? hashApiKey(caller.token) : undefined,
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
        return deliverable(id, value, ceilingRemaining, askForLately, alone)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // A refusal's words may quote a title the caller sent (#231): logged by
        // its code alone, and told to the agent whole.
        const code = refusalCodeOf(message)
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
            ...(code === undefined ? { message } : { code }),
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
      return dispatch(item, caller, requestId, budgetRemaining, ceilingRemaining, affordable, false)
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
