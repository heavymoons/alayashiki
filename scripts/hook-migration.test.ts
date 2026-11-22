import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { toolByName } from '../amplify/functions/mcp/tools'

/**
 * The things about this hook that a test can hold in place.
 *
 * `pnpm hook:install` writes a *copy* into `~/.claude` and `~/.codex/hooks`, so
 * the file that runs is never the one in this repository and an upgrade does
 * not reach it. That makes every server-side default a hazard: change what a
 * default means and a copy written months ago starts asking a different
 * question without anybody touching it. So the hook names what it wants, and
 * it names only tools the server still offers.
 */
const hook = readFileSync(new URL('./alayashiki-hook.mjs', import.meta.url), 'utf8')
const installer = readFileSync(new URL('./install-hook.mjs', import.meta.url), 'utf8')

describe('the hook does not rely on a server default', () => {
  it('names the list and how much of it, on every listing it asks for', () => {
    expect(hook).toContain("{ list: 'open_issues', limit: SHOWN }")
    expect(hook).toContain("{ list: 'recent', limit: 1 }")
    expect(hook).toContain("{ list: 'recent', limit: 50 }")
    expect(hook).toContain('{ keyword: anchor, limit: SHOWN }')
    expect(hook).toContain('{ since, limit: 50 }')
  })

  it('carries a version, so which copy is running can be answered', () => {
    expect(/HOOK_VERSION = '[^']+'/.test(hook)).toBe(true)
    // Read out of the text rather than imported: the hook is a script, and
    // importing it would run it from inside the installer.
    expect(installer).toContain('HOOK_VERSION')
  })

  it('is version 5, the first to keep its state under the home rather than the shared tmpdir (#115)', () => {
    expect(/HOOK_VERSION = '([^']+)'/.exec(hook)?.[1]).toBe('5')
  })
})

describe('the tools it calls are the ones the server offers', () => {
  const called = [...hook.matchAll(/call\(workspace, '([a-z_]+)'/g)].map((match) => match[1]!)

  it('calls something at all, so the check below means something', () => {
    expect(new Set(called)).toEqual(new Set(['list_pages', 'pages_linking', 'get_updates']))
  })

  it.each([...new Set(called)])('%s is a tool', (name) => {
    expect(toolByName.has(name)).toBe(true)
  })

  it('asks for nothing the object tools answered', () => {
    for (const gone of ['orient', 'find_context', 'get_object', 'listChanges', 'findContext']) {
      expect(hook).not.toContain(`'${gone}'`)
      expect(hook).not.toContain(`.${gone}`)
    }
  })
})
