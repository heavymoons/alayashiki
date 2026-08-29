import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'

import { WORKSPACE_ID } from '../../shared/constants'
import { hashApiKey } from '../../shared/token'
import { toolByName, tools } from './tools'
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

const INSTRUCTIONS = [
  "Alayashiki is a shared workspace: notes, tasks and their history, stored in the owner's own AWS account.",
  'It is also how several agents working on the same projects stay aware of each other.',
  '',
  'How to work with it, without being asked:',
  '- Picking up anything non-trivial: call find_context with what the work is about (a repo:, url: or project: tag) before investigating or planning. The investigation may already exist, and repeating it is the waste this is here to prevent.',
  '- Starting a piece of work: call list_changes to see what others have done since you last looked. It returns titles, snippets and tags only. Read in full — get_object — only what touches what you are about to do.',
  '- When a phase ends — research done, plan settled, decision made, review written: call record_finding. It retires whatever it replaces, so nobody has to remember to.',
  '',
  'What belongs where, and why they differ:',
  '- Ask what a future reader would want. "What happened?" is an event: append it with record_progress, keep it short, never revise it — an event stays true.',
  '- "What is true now?" is state: put it in one living document per subject with record_finding, and record a new version when it changes rather than adding a second document beside it. The revision history keeps every earlier version, so consolidating loses nothing.',
  '- Open a finding with a paragraph that stands on its own. That paragraph is what find_context shows, and it is what another agent decides on before spending a read on the whole thing.',
  '- When a finding grows past what someone would read in one sitting, split it by a narrower anchor — a specific url: or a narrower project: — rather than letting it sprawl.',
  '- Finishing a meaningful step: call record_progress with a summary another agent could act on. Not every turn, and not a transcript.',
  '- Long stretches of work: call list_changes again as you go. Others write while you do.',
  '- Keep the cursor list_changes returns and pass it back, so you see only what is new.',
  '',
  'What holds for everything stored here:',
  '- It is visible to every member of this workspace and to their agents. There is no per-object access control, and reading it sends it to that agent\'s model provider.',
  '- The premise of being connected at all is that the work in this environment is shareable with this workspace. If it is not, the connection is what should change — not what you write.',
  '- Never store credentials, tokens or keys. Use a secret manager.',
  '- History is immutable: a revision cannot be withdrawn or edited, and a deletion leaves a tombstone with its revisions intact.',
  '- Updates are compare-and-swap: read an object, keep its currentRevisionId, pass it back as expectedRevisionId. A conflict means someone changed it first; re-read before retrying. record_progress is the exception — it resolves conflicts itself.',
].join('\n')

type Caller = ToolContext & { keyId: string }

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
    actorId: String(key.memberId),
    agent: key.agentLabel ? String(key.agentLabel) : 'unknown-agent',
  }
}

type JsonRpcRequest = { jsonrpc: string; id?: string | number | null; method: string; params?: unknown }

const result = (id: unknown, value: unknown) => ({ jsonrpc: '2.0', id, result: value })
const failure = (id: unknown, code: number, message: string) => ({
  jsonrpc: '2.0',
  id,
  error: { code, message },
})

const dispatch = async (request: JsonRpcRequest, caller: Caller): Promise<unknown | null> => {
  const { id, method } = request

  switch (method) {
    case 'initialize':
      return result(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'alayashiki', version: '0.1.0' },
        // The shared model an agent cannot infer from the tool list.
        instructions: INSTRUCTIONS,
      })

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
        const value = await tool.handler(params.arguments ?? {}, {
          actorId: caller.actorId,
          agent: caller.agent,
        })
        console.log(
          JSON.stringify({
            event: 'mcp.tool',
            tool: tool.name,
            actorId: caller.actorId,
            agent: caller.agent,
            credentialId: caller.keyId,
            durationMs: Date.now() - started,
            status: 'ok',
          }),
        )
        return result(id, { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] })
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
  requestContext?: { http?: { method?: string } }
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
  const method = event.requestContext?.http?.method ?? 'POST'
  if (method !== 'POST') {
    return json(405, { error: 'this endpoint speaks JSON-RPC over POST' })
  }

  const caller = await authenticate(event.headers?.authorization ?? event.headers?.Authorization)
  if (!caller) {
    console.log(JSON.stringify({ event: 'mcp.unauthenticated' }))
    return json(401, { error: 'invalid credentials' })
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
    for (const item of payload) {
      const response = await dispatch(item, caller)
      if (response !== null) responses.push(response)
    }
    return responses.length === 0 ? { statusCode: 202, body: '' } : json(200, responses)
  }

  const response = await dispatch(payload, caller)
  // A notification gets an acknowledgement with no body, per JSON-RPC.
  return response === null ? { statusCode: 202, body: '' } : json(200, response)
}
