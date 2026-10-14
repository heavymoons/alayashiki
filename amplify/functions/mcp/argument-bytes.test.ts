import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * The `mcp.tool` log line says how many bytes of each text argument arrived.
 *
 * A note once turned up with its body ending mid-word, and nothing recorded
 * whether it had been sent that short or lost on the way. The sizes answer
 * that; the values stay out of the log, because a log line carrying them would
 * be a second copy of workspace content.
 *
 * Driven through `dispatch` (what `tools/call` runs) with `callAppSync` mocked,
 * on both the success path and the error path, since a failed call is the one
 * somebody goes looking for.
 */
const { callAppSync } = vi.hoisted(() => ({ callAppSync: vi.fn() }))
vi.mock('./appsync', () => ({ callAppSync }))

const { dispatch } = await import('./handler')

const caller = { actorId: 'member-1', agent: 'test', keyId: 'key-1', token: 'tok' }

const content = '日本語の本文です。マルチバイト文字は一文字が三バイトになります。'
const args = {
  anchors: ['repo:example'],
  type: 'review',
  title: '日本語のタイトル',
  content,
  holds: 'here',
  subject: 'subject',
}

const call = () =>
  dispatch(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'record_finding', arguments: args } },
    caller,
    'req-1',
    0,
  )

const toolLine = (spy: { mock: { calls: unknown[][] } }): string => {
  const line = spy.mock.calls
    .map((c) => String(c[0]))
    .find((text) => text.includes('"event":"mcp.tool"'))
  expect(line).toBeDefined()
  return line as string
}

afterEach(() => {
  vi.restoreAllMocks()
  callAppSync.mockReset()
})

describe('mcp.tool log carries argumentBytes', () => {
  it('counts the UTF-8 bytes of string arguments and leaves the values out', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    callAppSync.mockResolvedValue({
      recordFinding: { objectId: 'note-1', revisionId: 'rev-1', updatedAt: 'now' },
    })

    await call()

    const line = toolLine(log)
    const entry = JSON.parse(line)
    expect(entry.status).toBe('ok')
    expect(entry.argumentBytes.content).toBe(Buffer.byteLength(content))
    expect(entry.argumentBytes.title).toBe(Buffer.byteLength(args.title))
    expect(entry.argumentBytes).not.toHaveProperty('anchors')
    expect(line).not.toContain(content)
  })

  it('carries it on the error line too', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    callAppSync.mockRejectedValue(new Error('boom'))

    await call()

    const line = toolLine(error)
    const entry = JSON.parse(line)
    expect(entry.status).toBe('error')
    expect(entry.argumentBytes.content).toBe(Buffer.byteLength(content))
    expect(line).not.toContain(content)
  })
})
