import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { tools } from './tools'

/**
 * What an agent is offered of purging: one file, or one deleted page, by an
 * administrator's key, and nothing else.
 *
 * Before the wiki this held that no purge was offered at all: the model's
 * `purgeObject` refused an IAM-signed call, and no tool named it, so "destroy
 * this content" was never put in front of a model as an option. #231 changed
 * the second half on purpose, as redaction did: `purge_file` takes one file
 * out of the bucket, and `purge_page` empties a deleted page's history, for an
 * active administrator — and their resolvers hold, in the transaction that
 * marks what they purge, that the member is still one and the API key the
 * request was authenticated with is still valid. A member's key, or a revoked
 * one, is refused. What still holds is checked here:
 *
 * - `purge_file` and `purge_page` are the only tools whose names say purge,
 *   and both are tools the handler hands the authenticated key's hash to
 *   (`takesCredential`), so the resolver can check the key itself rather than
 *   trust the caller;
 * - nothing reaches the retired `purgeObject`.
 *
 * The GraphQL document a tool sends lives inside its handler's closure and
 * cannot be read back from the tool, so the source of both modules is asked
 * instead. It is the only place a route could be written, and a mechanical
 * check is what keeps a future tool from acquiring one by copy-paste.
 */
const sourceOf = (module: string): string =>
  readFileSync(fileURLToPath(new URL(module, import.meta.url)), 'utf8')

describe('what the MCP surface offers of purging', () => {
  it('names two purge tools, purge_file and purge_page, and hands each the key it is checked against', () => {
    const named = tools.filter((tool) => /purge/i.test(tool.name))
    expect(named.map((tool) => tool.name).sort()).toEqual(['purge_file', 'purge_page'])
    for (const tool of named) {
      expect(tool.takesCredential, tool.name).toBe(true)
      expect(tool.readOnly, tool.name).toBe(false)
      expect(tool.description, tool.name).toMatch(/administrator/)
    }
  })

  it('has tools to check, so the answer above means something', () => {
    expect(tools.length).toBeGreaterThan(0)
    expect(tools.some((tool) => tool.name === 'delete_page')).toBe(true)
  })

  it('sends no request naming the retired mutation from either module', () => {
    for (const module of ['./tools.ts', './handler.ts']) {
      expect(sourceOf(module)).not.toContain('purgeObject')
    }
  })
})
