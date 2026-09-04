import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'

import { VIEW_RESPONSE_BUDGET_BYTES, WORKSPACE_ID } from '../../shared/constants'
import { instructionsText } from '../../shared/guidance'
import type { WorkspaceIdentity } from '../../shared/guidance'
import {
  RATE_LIMIT_PER_MINUTE,
  rateWindowOf,
  secondsUntilNextWindow,
} from '../../shared/ratelimit'
import type { RateVerdict } from '../../shared/ratelimit'
import { hashApiKey } from '../../shared/token'
import { callAppSync } from './appsync'
import { toolContent } from './content'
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
const identityFor = async (caller: Caller): Promise<WorkspaceIdentity | undefined> => {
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

type OrientationPayload = {
  orient: {
    workspaceGuide?: { title: string; content: string; truncated: boolean } | null
    personalGuide?: { title: string; content: string; truncated: boolean } | null
    identity?: WorkspaceIdentity | null
    myTasks?: { items: { title: string; status: string; dueAt?: string | null }[]; hasMore: boolean } | null
    inbox?: { items: { title: string; status: string; dueAt?: string | null }[]; hasMore: boolean } | null
    myRecent: { title: string; tags: string[]; updatedAt: string }[]
    recentElsewhere: { title: string; tags: string[]; updatedAt: string }[]
    vocabulary: { namespace: string; tags: { tag: string; count: number }[] }[]
  }
}

/**
 * The workspace's own conventions, read at connection time.
 *
 * A failure here must not stop a session: an agent with the shipped rules and
 * no local conventions is worse off than one with both, and far better off than
 * one that cannot connect.
 */
const orientation = async (caller: Caller): Promise<string> => {
  try {
    const { orient } = await callAppSync<OrientationPayload>(orientQuery, {
      limit: 10,
      actorId: caller.actorId,
    })

    const lines: string[] = ['## This workspace']
    if (orient.identity?.describedAt) {
      lines.push(
        `Label ${orient.identity.label ?? '(unnamed)'} · shared with ${orient.identity.purpose} · covers ${
          (orient.identity.projectScope ?? []).join(', ') || 'all work'
        }`,
      )
    }
    for (const [label, guide] of [
      ['Workspace guide', orient.workspaceGuide],
      ['Your guide', orient.personalGuide],
    ] as const) {
      if (!guide) continue
      lines.push(`### ${label}: ${guide.title}`)
      lines.push(guide.content + (guide.truncated ? '\n… (truncated; read it in full with get_object)' : ''))
    }

    const list = (rows: { title: string; tags: string[]; updatedAt: string }[]) =>
      rows.map((row) => `- ${row.title} [${row.tags.filter((t) => !t.startsWith('userId:')).join(' ')}]`)

    // What is owed comes before what happened. A session told only what was
    // recently written knows the news and not its own obligations.
    const owed = (rows: { title: string; status: string; dueAt?: string | null }[]) =>
      rows.map((row) => `- [${row.status}] ${row.title}${row.dueAt ? ` (due ${row.dueAt})` : ''}`)

    if (orient.myTasks && orient.myTasks.items.length > 0) {
      lines.push('### Addressed to you', ...owed(orient.myTasks.items))
      if (orient.myTasks.hasMore) {
        lines.push('- … more: list_tasks({mine: true, status: "next"}) or "waiting"')
      }
    }
    if (orient.inbox && orient.inbox.items.length > 0) {
      lines.push('### Waiting to be sorted — longest first', ...owed(orient.inbox.items))
      if (orient.inbox.hasMore) {
        lines.push('- … more: list_tasks({status: "inbox"})')
      }
    }

    if (orient.myRecent.length > 0) {
      lines.push('### What you worked on recently', ...list(orient.myRecent))
    }
    if (orient.recentElsewhere.length > 0) {
      lines.push('### What others changed recently', ...list(orient.recentElsewhere))
    }
    if (orient.vocabulary.length > 0) {
      lines.push('### Tags in use — prefer these over new ones')
      for (const group of orient.vocabulary) {
        lines.push(`- ${group.namespace}: ${group.tags.map((t) => `${t.tag} (${t.count})`).join(', ')}`)
      }
    }
    return lines.join('\n')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(JSON.stringify({ event: 'orientation.failed', message }))
    // Still connect: an agent with the shipped rules and no local conventions
    // is far better off than one that cannot connect at all. But say so in the
    // instructions rather than only in the logs — silence here looks exactly
    // like a workspace that has no conventions yet, which is why this went
    // unnoticed from the first slice until somebody called `orient` directly.
    return [
      '## This workspace',
      `Its guides, recent activity and tag vocabulary could not be read: ${message}`,
      'Work without them, and tell whoever runs this workspace.',
    ].join('\n')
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

const dispatch = async (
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
): Promise<unknown | null> => {
  const { id, method } = request

  switch (method) {
    case 'initialize': {
      const identity = await identityFor(caller)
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
        instructions: `${instructionsText(identity)}\n\n${await orientation(caller)}`,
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

      const started = Date.now()
      try {
        const value = await tool.handler(
          params.arguments ?? {},
          { actorId: caller.actorId, agent: caller.agent },
          budgetRemaining,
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
            status: 'ok',
          }),
        )
        // Bytes when the tool has them, text otherwise. Every tool answered
        // with text alone until now, which is why an agent could be handed a
        // link to a screenshot and never see the screenshot.
        return result(id, { content: toolContent(value) })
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

type FunctionUrlEvent = {
  requestContext?: { http?: { method?: string }; requestId?: string }
  headers?: Record<string, string | undefined>
  body?: string | null
  isBase64Encoded?: boolean
}

const json = (statusCode: number, body: unknown) => ({
  statusCode,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

export const handler = async (event: FunctionUrlEvent) => {
  // Carried into every log line: without it, two agents working at once are one
  // interleaved stream that nothing can be pulled apart from.
  const requestId = event.requestContext?.requestId ?? 'unknown'
  const method = event.requestContext?.http?.method ?? 'POST'
  if (method !== 'POST') {
    return json(405, { error: 'this endpoint speaks JSON-RPC over POST' })
  }

  const caller = await authenticate(event.headers?.authorization ?? event.headers?.Authorization)
  if (!caller) {
    console.log(JSON.stringify({ event: 'mcp.unauthenticated', requestId }))
    return json(401, { error: 'invalid credentials' })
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
    return json(200, failure(null, -32700, 'parse error'))
  }

  if (Array.isArray(payload)) {
    // A batch is bounded and sequential. Unbounded `Promise.all` turns one
    // request into as many concurrent writes as the caller cares to name, which
    // is the cheapest way to overwhelm a workspace from a single key.
    if (payload.length > MAX_BATCH) {
      return json(200, failure(null, -32600, `a batch may hold at most ${MAX_BATCH} requests`))
    }
    const responses: unknown[] = []
    // Every answer in a batch is gathered into one body before any of it is
    // sent, and this endpoint is a buffered Function URL with a 6MB ceiling. So
    // the room a picture may take is what the answers before it did not — a
    // per-file limit alone would let twenty files under it exceed the ceiling
    // together. Measured on what was actually serialised rather than estimated,
    // and in UTF-8 bytes, because that is what the ceiling counts.
    let spent = 0
    for (const item of payload) {
      const response = await dispatch(item, caller, requestId, VIEW_RESPONSE_BUDGET_BYTES - spent)
      if (response !== null) {
        responses.push(response)
        spent += Buffer.byteLength(JSON.stringify(response), 'utf8')
      }
    }
    return responses.length === 0 ? { statusCode: 202, body: '' } : json(200, responses)
  }

  const response = await dispatch(payload, caller, requestId, VIEW_RESPONSE_BUDGET_BYTES)
  // A notification gets an acknowledgement with no body, per JSON-RPC.
  return response === null ? { statusCode: 202, body: '' } : json(200, response)
}
