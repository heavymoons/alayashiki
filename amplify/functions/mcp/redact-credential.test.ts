import { afterEach, describe, expect, it, vi } from 'vitest'

import { hashApiKey } from '../../shared/token'

/**
 * The key a redaction is checked against (#231), threaded from the request's
 * own authentication and nowhere else.
 *
 * The redaction's resolver holds the API key unrevoked, unexpired and the
 * actor's inside its own transaction, and the key's primary key is its
 * `tokenHash` — so the MCP handler has to send it. What has to stay true
 * around that: it reaches the redaction's document and no other, an agent
 * cannot put a key of its choosing in its place, and no log line carries it.
 *
 * Driven through `dispatch`, what `tools/call` runs, with `callAppSync`
 * mocked: the variables it is handed are the only evidence of what was sent.
 */
const { callAppSync } = vi.hoisted(() => ({ callAppSync: vi.fn() }))
vi.mock('./appsync', () => ({ callAppSync }))

const { dispatch } = await import('./handler')
const { toolByName, tools } = await import('./tools')

const token = 'alk_redaction-test-token'
const hash = hashApiKey(token)
const caller = { actorId: 'member-1', agent: 'test', keyId: 'key-1', token }

const call = (name: string, args: Record<string, unknown>) =>
  dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, caller, 'req-1', 0)

const logged = (...spies: { mock: { calls: unknown[][] } }[]): string =>
  spies.flatMap((spy) => spy.mock.calls.map((args) => args.map(String).join(' '))).join('\n')

afterEach(() => {
  vi.restoreAllMocks()
  callAppSync.mockReset()
})

describe('the key a redaction is checked against', () => {
  it('is the hash of the key the request authenticated with, sent as credential', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    callAppSync.mockResolvedValue({ redactPageHistory: { pageId: 'p-1' } })

    await call('redact_page_history', { pageId: 'p-1', revisionIds: ['r-1'] })

    const [document, variables] = callAppSync.mock.calls[0] as [string, Record<string, unknown>]
    expect(document).toContain('redactPageHistory(')
    expect(variables).toEqual({
      pageId: 'p-1',
      revisionIds: ['r-1'],
      commentSks: undefined,
      actorId: 'member-1',
      agent: 'test',
      credential: hash,
    })
  })

  it('cannot be replaced by an argument the agent passes', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    callAppSync.mockResolvedValue({ redactPageHistory: { pageId: 'p-1' } })

    await call('redact_page_history', { pageId: 'p-1', commentSks: ['c-1'], credential: 'somebody-elses', actorId: 'x' })

    const [, variables] = callAppSync.mock.calls[0] as [string, Record<string, unknown>]
    expect(variables.credential).toBe(hash)
    expect(variables.actorId).toBe('member-1')
  })

  it('is not an argument the tool offers', () => {
    const schema = toolByName.get('redact_page_history')!.inputSchema as { properties: Record<string, unknown> }
    expect(Object.keys(schema.properties).sort()).toEqual(['commentSks', 'pageId', 'revisionIds'])
  })

  it('is handed to that tool and to the two purges alone', () => {
    expect(tools.filter((tool) => tool.takesCredential).map((tool) => tool.name).sort()).toEqual([
      'purge_file',
      'purge_page',
      'redact_page_history',
    ])
  })

  it("reaches a deleted page's purge the same way, and an argument cannot replace it", async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    callAppSync.mockResolvedValue({ purgePage: { pageId: 'p-1', revisionsPurged: 1 } })

    await call('purge_page', { pageId: 'p-1', credential: 'somebody-elses', actorId: 'x' })

    const [document, variables] = callAppSync.mock.calls[0] as [string, Record<string, unknown>]
    expect(document).toContain('purgePage(')
    expect(variables).toEqual({ pageId: 'p-1', actorId: 'member-1', agent: 'test', credential: hash })
    const schema = toolByName.get('purge_page')!.inputSchema as { properties: Record<string, unknown> }
    expect(Object.keys(schema.properties)).toEqual(['pageId'])
  })

  it('reaches a file purge the same way, and an argument cannot replace it', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    callAppSync.mockResolvedValue({ purgePageFile: { fileId: 'f-1', pageId: 'p-1', versionsDeleted: 1 } })

    await call('purge_file', { fileId: 'f-1', credential: 'somebody-elses', actorId: 'x' })

    const [document, variables] = callAppSync.mock.calls[0] as [string, Record<string, unknown>]
    expect(document).toContain('purgePageFile(')
    expect(variables).toEqual({ fileId: 'f-1', actorId: 'member-1', agent: 'test', credential: hash })
    const schema = toolByName.get('purge_file')!.inputSchema as { properties: Record<string, unknown> }
    expect(Object.keys(schema.properties)).toEqual(['fileId'])
  })

  it('reaches no other document', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    callAppSync.mockResolvedValue({ writePage: { pageId: 'p-1', revisionId: 'r-2', updatedAt: 'now', indexed: true, created: false } })

    await call('write_page', { pageId: 'p-1', expectedRevisionId: 'r-1', content: 'x' })

    const [, variables] = callAppSync.mock.calls[0] as [string, Record<string, unknown>]
    expect(variables).not.toHaveProperty('credential')
    expect(JSON.stringify(variables)).not.toContain(hash)
  })

  it('is in no log line, when the call succeeds or when it is refused', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    callAppSync.mockResolvedValueOnce({ redactPageHistory: { pageId: 'p-1' } })
    callAppSync.mockRejectedValueOnce(new Error('forbidden: the API key is no longer valid'))

    await call('redact_page_history', { pageId: 'p-1', revisionIds: ['r-1'] })
    const refused = (await call('redact_page_history', { pageId: 'p-1', revisionIds: ['r-1'] })) as {
      result: { content: { text: string }[]; isError?: boolean }
    }

    expect(refused.result.isError).toBe(true)
    expect(JSON.stringify(refused)).not.toContain(hash)
    const lines = logged(log, error)
    expect(lines).toContain('"tool":"redact_page_history"')
    expect(lines).not.toContain(hash)
    expect(lines).not.toContain(token)
  })

  it("logs a refusal by its code alone, and tells the agent all of it (#231)", async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    callAppSync.mockRejectedValueOnce(new Error('notFound: no document is titled "a title that was purged"'))
    callAppSync.mockRejectedValueOnce(new Error('the table did not answer'))

    const refused = (await call('read_page', { title: 'a title that was purged' })) as {
      result: { content: { text: string }[]; isError?: boolean }
    }
    await call('read_page', { title: 'another' })

    expect(refused.result.content[0]!.text).toContain('a title that was purged')
    const lines = logged(error)
    expect(lines).not.toContain('a title that was purged')
    expect(lines).toContain('"code":"notFound"')
    // Not a refusal: logged whole, because nobody decided it.
    expect(lines).toContain('the table did not answer')
  })
})
