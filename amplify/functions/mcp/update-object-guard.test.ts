import { describe, expect, it, vi } from 'vitest'

/**
 * `update_object` cannot be used to move a task through status or dueAt.
 *
 * Removing the two fields from the schema is not enough on its own:
 * `tools/call` hands `params.arguments` to the tool's handler exactly as the
 * caller sent them (see `dispatch` in `./handler`), so a client that never
 * looked at the schema — or an agent copying an older call — would otherwise
 * still reach the resolver and silently move a task's status, skipping the
 * holder check that `claim_task`, `complete_task`, `block_task` and
 * `clarify_task` each make before they allow it.
 *
 * Driven through `dispatch`, the same function `tools/call` runs, rather than
 * by calling the tool's handler directly — a direct call would only prove the
 * handler rejects the fields when handed them, not that the dispatcher hands
 * them over unexamined in the first place. `callAppSync` is mocked so a
 * passing case does not need a live AppSync endpoint, and asserting it is
 * never called is how a rejected call is told apart from one that happened to
 * fail after reaching the resolver.
 */
const { callAppSync } = vi.hoisted(() => ({ callAppSync: vi.fn() }))
vi.mock('./appsync', () => ({ callAppSync }))

const { dispatch } = await import('./handler')

const caller = { actorId: 'member-1', agent: 'test', keyId: 'key-1', token: 'tok' }

const call = (args: Record<string, unknown>) =>
  dispatch(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'update_object', arguments: args } },
    caller,
    'req-1',
    0,
  ) as Promise<{ result?: { content: Array<{ type: string; text: string }>; isError?: boolean } }>

const BASE = { objectId: 'task-1', expectedRevisionId: 'rev-1' }

describe('update_object refuses status and dueAt from a raw tools/call', () => {
  it('errors on status without ever reaching AppSync', async () => {
    callAppSync.mockClear()
    const response = await call({ ...BASE, status: 'done' })
    expect(response.result?.isError).toBe(true)
    expect(response.result?.content[0]?.text).toMatch(/does not take status/)
    expect(response.result?.content[0]?.text).toMatch(/complete_task/)
    expect(callAppSync).not.toHaveBeenCalled()
  })

  it('errors on dueAt without ever reaching AppSync', async () => {
    callAppSync.mockClear()
    const response = await call({ ...BASE, dueAt: '2026-09-10' })
    expect(response.result?.isError).toBe(true)
    expect(response.result?.content[0]?.text).toMatch(/does not take dueAt/)
    expect(response.result?.content[0]?.text).toMatch(/clarify_task/)
    expect(callAppSync).not.toHaveBeenCalled()
  })

  it('still calls through to AppSync when neither field is present', async () => {
    callAppSync.mockClear()
    callAppSync.mockResolvedValue({ updateObject: { objectId: 'task-1', revisionId: 'rev-2', updatedAt: 'now' } })
    const response = await call({ ...BASE, title: 'renamed' })
    expect(response.result?.isError).toBeUndefined()
    expect(callAppSync).toHaveBeenCalledTimes(1)
  })
})
