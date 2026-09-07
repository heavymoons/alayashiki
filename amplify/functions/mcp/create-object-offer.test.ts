import { describe, expect, it, vi } from 'vitest'

import { OFFER_EXITS, offerNeedsCriteria } from '../../shared/decisions'

/**
 * An offered task is refused the same way whichever door it arrives at.
 *
 * `update_object` drops a task's status and dueAt in the MCP layer, because
 * those duplicate tools that carry their own guards and the web screen still
 * needs the generic mutation. This is not that: "anything somebody else may
 * take has to say what would finish it" is a property of the task, not a
 * question of which of two overlapping tools was used, so it belongs at the
 * resolver — where GraphQL callers meet it too.
 *
 * Which makes the MCP layer's job to get out of the way, and that is what is
 * asserted here: driven through `dispatch` (the function `tools/call` runs),
 * `create_object` hands `status` and `tags` to AppSync exactly as they came,
 * and the resolver's refusal comes back to the agent as the tool's error text.
 * `callAppSync` is mocked so neither case needs a live endpoint.
 */
const { callAppSync } = vi.hoisted(() => ({ callAppSync: vi.fn() }))
vi.mock('./appsync', () => ({ callAppSync }))

const { dispatch } = await import('./handler')

const caller = { actorId: 'member-1', agent: 'test', keyId: 'key-1', token: 'tok' }

const call = (args: Record<string, unknown>) =>
  dispatch(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_object', arguments: args } },
    caller,
    'req-1',
    0,
  ) as Promise<{ result?: { content: Array<{ type: string; text: string }>; isError?: boolean } }>

const OFFERED = { kind: 'task', title: 'somebody else may take this', tags: ['context:agent'] }

describe('create_object leaves the offer for the resolver to judge', () => {
  it('forwards status and tags to AppSync exactly as they arrived', async () => {
    callAppSync.mockClear()
    callAppSync.mockResolvedValue({
      createObject: { objectId: 'task-1', revisionId: 'rev-1', updatedAt: 'now' },
    })

    await call({ ...OFFERED, status: 'next' })

    // Stripped or rewritten here, the guard would hold only for callers who
    // came through MCP, and a raw GraphQL mutation would walk past it.
    expect(callAppSync).toHaveBeenCalledTimes(1)
    expect(callAppSync.mock.calls[0]?.[1]).toMatchObject({
      status: 'next',
      tags: ['context:agent'],
    })
  })

  it('hands the resolver refusal back to the agent, word for word', async () => {
    const refusal = offerNeedsCriteria(
      { status: 'next', tags: ['context:agent'], body: '' },
      OFFER_EXITS.creating,
    )
    const reason = refusal.ok ? '' : refusal.reason
    expect(reason).not.toBe('')

    callAppSync.mockClear()
    callAppSync.mockRejectedValue(new Error(reason))

    const response = await call({ ...OFFERED, status: 'next' })
    expect(response.result?.isError).toBe(true)
    // The whole message, not a summary of it: what the agent has to act on is
    // the route it names, and a truncated version names nothing.
    expect(response.result?.content[0]?.text).toBe(reason)
  })
})
