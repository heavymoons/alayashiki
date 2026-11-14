import { describe, expect, it, vi } from 'vitest'

import { RETIRED_TOOLS, unknownToolMessage } from './retired'

/**
 * What a call to a tool of the object model is told (#66).
 *
 * The names are the ones `tools.ts` offered before 5f6eb37 replaced them with
 * the page tools, written out here so that the list cannot drift from what was
 * actually retired — `get_updates` is the one name that survived.
 */
const OBJECT_MODEL_TOOLS = [
  'block_task', 'capture', 'claim_task', 'clarify_task', 'complete_task', 'complete_upload', 'create_node',
  'create_object', 'delete_node', 'delete_object', 'describe_file', 'find_context', 'get_download_url',
  'get_object', 'get_updates', 'initiate_upload', 'list_directory', 'list_objects', 'list_revisions',
  'list_tasks', 'move_node', 'orient', 'put_file', 'record_finding', 'record_progress', 'rename_node',
  'retag', 'review_vocabulary', 'search_titles', 'suggest_tags', 'update_object', 'view_file',
]

const { callAppSync } = vi.hoisted(() => ({ callAppSync: vi.fn() }))
vi.mock('./appsync', () => ({ callAppSync }))

const { dispatch } = await import('./handler')
const { tools } = await import('./tools')
const offered = new Set(tools.map((tool) => tool.name))

const caller = { actorId: 'member-1', agent: 'test', keyId: 'key-1', token: 'tok' }
const call = (name: string) =>
  dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }, caller, 'req-1', 0) as Promise<{
    error?: { code: number; message: string }
  }>

describe('the tools the object model offered', () => {
  it('are every one of them but the one still offered, and none that is offered now', () => {
    const retired = OBJECT_MODEL_TOOLS.filter((name) => !offered.has(name))
    expect(retired).toContain('find_context')
    expect(retired).not.toContain('get_updates')
    expect([...RETIRED_TOOLS.keys()].sort()).toEqual(retired.sort())
    for (const name of RETIRED_TOOLS.keys()) expect(offered.has(name), name).toBe(false)
  })

  it('point only at tools that are offered now', () => {
    // The one snake_case word in a replacement that is not a tool: a list of list_pages.
    const notTools = new Set(['open_issues'])
    for (const [name, instead] of RETIRED_TOOLS) {
      const named = (instead.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []).filter((word) => !notTools.has(word))
      expect(offered.has(instead.split(/[ ,]/)[0]!), `${name} leads with a tool`).toBe(true)
      for (const tool of named) expect(offered.has(tool), `${name} → ${tool}`).toBe(true)
    }
  })
})

describe('calling one', () => {
  it('is refused as an unknown tool, and says what to use and how to bring the caller up to date', async () => {
    const answer = await call('find_context')
    expect(answer.error?.code).toBe(-32601)
    expect(answer.error?.message).toMatch(/^unknown tool find_context: it was retired/)
    expect(answer.error?.message).toContain('use pages_linking')
    expect(answer.error?.message).toContain('docs/agents-block.md')
    expect(callAppSync).not.toHaveBeenCalled()
  })

  it('tells an instruction to update itself, and names the hook command only for the hook, in a trusted checkout (#204 review)', () => {
    const message = unknownToolMessage('find_context')
    const instruction = message.indexOf('If it was an instruction')
    const hook = message.indexOf('If it was the alayashiki session hook')
    const command = message.indexOf('pnpm hook:install')
    expect(instruction).toBeGreaterThan(0)
    expect(message.indexOf('docs/agents-block.md')).toBeGreaterThan(instruction)
    // The command appears once, inside the hook's sentence, tied to where it is run.
    expect(hook).toBeGreaterThan(instruction)
    expect(command).toBeGreaterThan(hook)
    expect(message.lastIndexOf('pnpm hook:install')).toBe(command)
    expect(message.slice(hook)).toMatch(/a checkout of the alayashiki repository you trust, brought up to date first/)
    expect(message.slice(command)).toMatch(/^pnpm hook:install in that checkout and nowhere else\.$/)
  })

  it('leaves a name that never was a tool with the plain refusal', async () => {
    expect((await call('no_such_tool')).error).toEqual({ code: -32601, message: 'unknown tool no_such_tool' })
    expect(unknownToolMessage(undefined)).toBe('unknown tool undefined')
  })

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'])(
    'does not take %s, which an object would answer from its prototype, for a retired tool (#204 review)',
    async (name) => {
      expect(RETIRED_TOOLS.has(name)).toBe(false)
      expect(unknownToolMessage(name)).toBe(`unknown tool ${name}`)
      expect((await call(name)).error).toEqual({ code: -32601, message: `unknown tool ${name}` })
    },
  )
})
