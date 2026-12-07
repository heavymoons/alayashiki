import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The JSON HTTP API beside MCP (#322), and read-only keys on both surfaces.
 *
 * Driven through the real Function URL handler, with the key and member rows
 * stubbed at the DynamoDB client and the data API stubbed at `callAppSync` —
 * the two boundaries the handler crosses. What is asserted is what a caller
 * sees (status and JSON) and what reached the data API (which documents, with
 * which variables), since that is where a write would land.
 */
const { callAppSync } = vi.hoisted(() => ({ callAppSync: vi.fn() }))
vi.mock('./appsync', () => ({ callAppSync }))

const { ddbSend } = vi.hoisted(() => ({ ddbSend: vi.fn() }))
vi.mock('@aws-sdk/lib-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/lib-dynamodb')>()
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: ddbSend }) } }
})

process.env.API_KEY_TABLE = 'api-keys'
process.env.MEMBER_TABLE = 'members'

/** The stored key row's `readOnly`: absent is a key issued before the flag existed. */
let keyReadOnly: boolean | undefined

beforeEach(() => {
  keyReadOnly = undefined
  ddbSend.mockImplementation(async (command: { input?: { TableName?: string } }) => {
    if (command.input?.TableName === 'api-keys') {
      const item: Record<string, unknown> = { keyId: 'key-1', memberId: 'member-1', agentLabel: 'test' }
      if (keyReadOnly !== undefined) item.readOnly = keyReadOnly
      return { Item: item }
    }
    if (command.input?.TableName === 'members') return { Item: { status: 'active', role: 'member' } }
    return {}
  })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  callAppSync.mockReset()
  ddbSend.mockReset()
})

const { handler } = await import('./handler')
const { tools } = await import('./tools')

const http = (method: string, path: string, body?: string, headers: Record<string, string> = {}) =>
  handler({
    rawPath: path,
    requestContext: { http: { method, path }, requestId: 'req-1' },
    headers: { authorization: 'Bearer alk_test', ...headers },
    body: body ?? null,
  }) as Promise<{ statusCode: number; headers?: Record<string, string>; body: string }>

const json = (response: { body: string }) => JSON.parse(response.body) as Record<string, unknown>

const rpc = (body: unknown) =>
  handler({
    rawPath: '/',
    requestContext: { http: { method: 'POST', path: '/' }, requestId: 'req-1' },
    headers: { authorization: 'Bearer alk_test' },
    body: JSON.stringify(body),
  }) as Promise<{ statusCode: number; body: string }>

/** The data API fields the stubbed `callAppSync` was asked for, in order. */
const fieldsSent = () =>
  callAppSync.mock.calls.map(([document]) => /\{\s*(\w+)\(/.exec(String(document))?.[1])

const READ_TOOLS = tools.filter((tool) => tool.keyAccess === 'read').map((tool) => tool.name).sort()
const WRITE_TOOLS = tools.filter((tool) => tool.keyAccess === 'write').map((tool) => tool.name)

describe('GET /api/v1/tools', () => {
  it('lists every tool for a key issued before read-only keys existed', async () => {
    const response = await http('GET', '/api/v1/tools')
    expect(response.statusCode).toBe(200)
    const listed = (json(response).result as { tools: { name: string; readOnly: boolean; inputSchema: unknown }[] }).tools
    expect(listed.map((tool) => tool.name).sort()).toEqual(tools.map((tool) => tool.name).sort())
    expect(listed.find((tool) => tool.name === 'read_page')).toMatchObject({ readOnly: true })
    expect(listed.every((tool) => typeof tool.inputSchema === 'object')).toBe(true)
  })

  it('lists only the tools a read-only key may call', async () => {
    keyReadOnly = true
    const response = await http('GET', '/api/v1/tools')
    const listed = (json(response).result as { tools: { name: string }[] }).tools
    expect(listed.map((tool) => tool.name).sort()).toEqual(READ_TOOLS)
  })

  it('needs a key', async () => {
    ddbSend.mockImplementation(async () => ({}))
    const response = await http('GET', '/api/v1/tools')
    expect(response.statusCode).toBe(401)
    expect(json(response)).toEqual({ error: { code: 'unauthenticated', message: expect.any(String) } })
  })

  it('refuses another method, saying which one it takes', async () => {
    const response = await http('POST', '/api/v1/tools')
    expect(response.statusCode).toBe(405)
    expect(response.headers?.allow).toBe('GET')
    expect(json(response).error).toMatchObject({ code: 'methodNotAllowed' })
  })
})

describe('POST /api/v1/tools/{name}', () => {
  it('reads a comment named by a webhook with a read-only key', async () => {
    keyReadOnly = true
    const args = { pageId: 'p-1', commentId: 'c-1' }
    const readComments = { pageId: 'p-1', comments: [{ commentId: 'c-1', body: 'hello' }] }
    callAppSync.mockResolvedValue({ readComments })

    const response = await http('POST', '/api/v1/tools/read_comments', JSON.stringify(args))

    expect(response.statusCode).toBe(200)
    expect(json(response)).toEqual({ result: { readComments } })
    expect(fieldsSent()).toEqual(['readComments'])
    expect(callAppSync.mock.calls[0]?.[1]).toMatchObject({ ...args, actorId: 'member-1' })
  })

  it('runs the tool with the bare JSON object as its arguments, and answers with its value', async () => {
    callAppSync.mockResolvedValue({ readPage: { pageId: 'p-1', title: 'Home', content: 'hello' } })
    const response = await http('POST', '/api/v1/tools/read_page', JSON.stringify({ title: 'Home' }))
    expect(response.statusCode).toBe(200)
    expect(json(response)).toEqual({ result: { readPage: { pageId: 'p-1', title: 'Home', content: 'hello' } } })
    const [, variables] = callAppSync.mock.calls[0] as [string, Record<string, unknown>]
    expect(variables).toMatchObject({ title: 'Home', actorId: 'member-1' })
  })

  it('takes an empty body as no arguments', async () => {
    callAppSync.mockResolvedValue({ listKeywords: { which: 'vocabulary', keywords: [] } })
    const response = await http('POST', '/api/v1/tools/list_keywords')
    expect(response.statusCode).toBe(200)
  })

  it('carries no lately block, neither asking for one nor passing one on', async () => {
    callAppSync.mockResolvedValue({
      writePage: { pageId: 'p-1', revisionId: 'r-1', lately: { readWith: 'x', cutShort: false, recent: [], vocabulary: [] } },
    })
    const response = await http('POST', '/api/v1/tools/write_page', JSON.stringify({ title: 't', content: 'c' }))
    expect(response.statusCode).toBe(200)
    expect(json(response)).toEqual({ result: { writePage: { pageId: 'p-1', revisionId: 'r-1' } } })
    const [, variables] = callAppSync.mock.calls[0] as [string, Record<string, unknown>]
    expect(variables.withLately).toBe(false)
  })

  it('takes off a null lately too', async () => {
    callAppSync.mockResolvedValue({ pagesLinking: { keyword: 'k', pages: [], lately: null } })
    const response = await http('POST', '/api/v1/tools/pages_linking', JSON.stringify({ keyword: 'k' }))
    expect(json(response)).toEqual({ result: { pagesLinking: { keyword: 'k', pages: [] } } })
  })

  it.each([
    ['invalid: a page needs a title', 400, 'invalid'],
    ['forbidden: for an administrator only', 403, 'forbidden'],
    ['notFound: no document is titled "x"', 404, 'notFound'],
    ['conflict: somebody wrote first', 409, 'conflict'],
    ['nameTaken: a document titled "x" already exists', 409, 'nameTaken'],
    ['importing: an import holds the workspace', 409, 'importing'],
    ['gone: the page was deleted', 410, 'gone'],
  ])('answers a tool that throws %j with %i and code %s', async (message, status, code) => {
    callAppSync.mockRejectedValue(new Error(message))
    const response = await http('POST', '/api/v1/tools/read_page', JSON.stringify({ title: 'x' }))
    expect(response.statusCode).toBe(status)
    expect(json(response)).toEqual({ error: { code, message } })
  })

  it('refuses a body that is not JSON, or not an object, before any tool runs', async () => {
    for (const body of ['{', '[]', '"text"', 'null', '3']) {
      const response = await http('POST', '/api/v1/tools/read_page', body)
      expect(response.statusCode).toBe(400)
    }
    expect(callAppSync).not.toHaveBeenCalled()
  })

  it.each(['{}', '{"keyword":4}'])('rejects invalid tool arguments (%s) before AppSync', async (body) => {
    const response = await http('POST', '/api/v1/tools/pages_linking', body)
    expect(response.statusCode).toBe(400)
    expect(json(response).error).toMatchObject({ code: 'invalid' })
    expect(callAppSync).not.toHaveBeenCalled()
  })

  it('returns JSON if the authentication store is unavailable', async () => {
    ddbSend.mockRejectedValue(new Error('storage unavailable'))
    const response = await http('GET', '/api/v1/tools')
    expect(response.statusCode).toBe(500)
    expect(json(response).error).toMatchObject({ code: 'internal' })
  })

  it('answers a tool it does not offer with 404', async () => {
    const response = await http('POST', '/api/v1/tools/no_such_tool', '{}')
    expect(response.statusCode).toBe(404)
    expect(json(response).error).toMatchObject({ code: 'unknownTool' })
  })

  it('answers a path it does not know with 404, and another method with 405', async () => {
    expect((await http('GET', '/api/v2/tools')).statusCode).toBe(404)
    expect((await http('GET', '/api')).statusCode).toBe(404)
    const wrongMethod = await http('GET', '/api/v1/tools/read_page')
    expect(wrongMethod.statusCode).toBe(405)
    expect(wrongMethod.headers?.allow).toBe('POST')
  })

  it('is held to the same rate limit as MCP', async () => {
    ddbSend.mockImplementation(async (command: { input?: { TableName?: string; UpdateExpression?: string } }) => {
      if (command.input?.UpdateExpression?.includes('rate')) {
        const error = new Error('limit')
        error.name = 'ConditionalCheckFailedException'
        throw error
      }
      if (command.input?.TableName === 'api-keys') return { Item: { keyId: 'key-1', memberId: 'member-1' } }
      if (command.input?.TableName === 'members') return { Item: { status: 'active' } }
      return {}
    })
    const response = await http('POST', '/api/v1/tools/read_page', '{}')
    expect(response.statusCode).toBe(429)
    expect(response.headers?.['retry-after']).toBeDefined()
    expect(json(response).error).toMatchObject({ code: 'rateLimited' })
    expect(callAppSync).not.toHaveBeenCalled()
  })

  it('hands the key to the tools that check it, as MCP does', async () => {
    callAppSync.mockResolvedValue({ purgePage: { pageId: 'p-1' } })
    await http('POST', '/api/v1/tools/purge_page', JSON.stringify({ pageId: 'p-1', credential: 'forged' }))
    const [, variables] = callAppSync.mock.calls[0] as [string, Record<string, unknown>]
    expect(variables.credential).not.toBe('forged')
    expect(typeof variables.credential).toBe('string')
  })
})

describe('a read-only key', () => {
  beforeEach(() => {
    keyReadOnly = true
  })

  it.each(WRITE_TOOLS)('is refused %s over HTTP with 403, before anything reaches the data API', async (name) => {
    const response = await http('POST', `/api/v1/tools/${name}`, JSON.stringify({ pageId: 'p-1' }))
    expect(response.statusCode).toBe(403)
    expect(json(response).error).toMatchObject({ code: 'forbidden' })
    expect(callAppSync).not.toHaveBeenCalled()
  })

  it.each(WRITE_TOOLS)('is refused %s over MCP as a tool error, before anything reaches the data API', async (name) => {
    const response = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { pageId: 'p-1' } } })
    const answer = json(response) as { result: { isError: boolean; content: { text: string }[] } }
    expect(answer.result.isError).toBe(true)
    expect(answer.result.content[0]!.text).toMatch(/^forbidden: this API key is read-only/)
    expect(callAppSync).not.toHaveBeenCalled()
  })

  it.each(READ_TOOLS)('may call %s, and nothing it sends is a write', async (name) => {
    callAppSync.mockResolvedValue({ readWorkspaceIdentity: null })
    const args = name === 'pages_linking' ? { keyword: 'k' } : name === 'file_url' ? { fileId: 'f-1' } : {}
    const response = await http('POST', `/api/v1/tools/${name}`, JSON.stringify(args))
    expect(response.statusCode).toBe(200)
    expect(fieldsSent().every((field) => field === undefined || !WRITE_FIELDS.has(field))).toBe(true)
  })

  it('reads a file without asking the field to confirm an upload', async () => {
    callAppSync.mockResolvedValue({ fileUrl: { fileId: 'f-1', url: 'https://example.invalid/x' } })
    await http('POST', '/api/v1/tools/file_url', JSON.stringify({ fileId: 'f-1', confirmUpload: true }))
    const [, variables] = callAppSync.mock.calls[0] as [string, Record<string, unknown>]
    expect(variables.confirmUpload).toBe(false)
  })

  it('is offered over MCP only the tools it may call', async () => {
    const response = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const listed = (json(response) as { result: { tools: { name: string }[] } }).result.tools
    expect(listed.map((tool) => tool.name).sort()).toEqual(READ_TOOLS)
  })

  it('connects over MCP without seeding pages', async () => {
    callAppSync.mockResolvedValue({})
    await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    expect(fieldsSent()).not.toContain('seedPages')
    expect(fieldsSent()).toContain('readPage')
  })
})

describe('a key issued before read-only keys existed, over MCP', () => {
  it('still seeds on connecting, is offered every tool and may write', async () => {
    callAppSync.mockResolvedValue({ seedPages: { complete: true, failed: [] } })
    await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    expect(fieldsSent()).toContain('seedPages')

    const listed = (json(await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })) as {
      result: { tools: { name: string }[] }
    }).result.tools
    expect(listed).toHaveLength(tools.length)

    callAppSync.mockReset()
    callAppSync.mockResolvedValue({ writePage: { pageId: 'p-1', revisionId: 'r-1' } })
    const answer = json(
      await rpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'write_page', arguments: { title: 't', content: 'c' } },
      }),
    ) as { result: { isError?: boolean } }
    expect(answer.result.isError).toBeUndefined()
    expect(fieldsSent()).toEqual(['writePage'])
  })
})

/** The data API mutations a tool can send; `fileUrl` is a query, held apart above. */
const WRITE_FIELDS = new Set([
  'writePage',
  'commentOnPage',
  'setPageStatus',
  'markPageUseful',
  'setCommentStatus',
  'deletePage',
  'redactPageHistory',
  'requestFileUpload',
  'purgePageFile',
  'purgePage',
  'seedPages',
])
