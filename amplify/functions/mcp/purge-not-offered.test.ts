import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { tools } from './tools'

/**
 * Purge is not something an agent is offered, told about, or able to reach.
 *
 * The resolver refuses an IAM-signed call on its own — the caller is
 * `identity.sub`, which a person's session carries and an agent's does not —
 * and this is the second half of the same decision: it is also absent from the
 * list an agent reads. The two are not the same claim. A tool that existed and
 * always failed would still put "destroy this file's content" in front of a
 * model as an option, which is exactly the position the canon says not to
 * create: destroying content is not something an agent should be able to be
 * talked into.
 *
 * The GraphQL document a tool sends lives inside its handler's closure and
 * cannot be read back from the tool, so the source of both modules is asked
 * instead. It is the only place a route to `purgeObject` could be written, and
 * a mechanical check is what keeps a future tool from acquiring one by
 * copy-paste.
 */
const sourceOf = (module: string): string =>
  readFileSync(fileURLToPath(new URL(module, import.meta.url)), 'utf8')

describe('the MCP surface never reaches purge', () => {
  it('lists no tool that names it', () => {
    const listed = tools.map((tool) =>
      JSON.stringify({ name: tool.name, description: tool.description, schema: tool.inputSchema }),
    )
    expect(listed.some((tool) => /purge/i.test(tool))).toBe(false)
  })

  it('has tools to check, so the absence above means something', () => {
    expect(tools.length).toBeGreaterThan(0)
    expect(tools.some((tool) => tool.name === 'delete_page')).toBe(true)
  })

  it('sends no request naming the mutation, from either module', () => {
    expect(sourceOf('./tools.ts')).not.toContain('purgeObject')
    expect(sourceOf('./handler.ts')).not.toContain('purgeObject')
  })
})
