import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import {
  CONTEXT_DEFAULT_INCLUDES_TASKS,
  NOTES_ONLY_BELOW_HOOK_VERSION,
} from '../amplify/shared/constants'
import { toolByName } from '../amplify/functions/mcp/tools'

/**
 * The one thing about this hook that a test can hold in place.
 *
 * `pnpm hook:install` writes a *copy* into `~/.claude` and `~/.codex/hooks`, so
 * the file that runs is never the one in this repository and an upgrade does
 * not reach it. That makes every server-side default a hazard: change what a
 * default means and a copy written months ago starts asking a different
 * question without anybody touching it. `find_context` is where it happened —
 * its default became notes and tasks together, and an old copy would render
 * tasks under a heading that says what this workspace already knows and push
 * findings out of the ten it prints.
 *
 * Two things stop that, and both are the kind that get dropped in a later edit
 * because they look redundant. So they are pinned here.
 */
const hook = readFileSync(new URL('./alayashiki-hook.mjs', import.meta.url), 'utf8')
const installer = readFileSync(new URL('./install-hook.mjs', import.meta.url), 'utf8')

describe('the hook does not rely on a server default', () => {
  it('names the kinds it can render rather than taking whatever comes back', () => {
    // Removing either line does not break anything today, which is exactly why
    // they need a test: they break on the day the server's default moves, in an
    // installed copy nobody is looking at.
    expect(hook).toContain("kinds: ['note']")
    // And two calls rather than one, because a mixed answer spends the same ten
    // rows on findings and on tasks — so a busy inbox stops the repository
    // showing what it already knows.
    expect(hook).toContain("kinds: ['task']")
  })

  it('carries a version, so which copy is running can be answered', () => {
    expect(/HOOK_VERSION = '[^']+'/.test(hook)).toBe(true)
    // Read out of the text rather than imported: the hook is a script, and
    // importing it would run it from inside the installer.
    expect(installer).toContain('HOOK_VERSION')
  })
})

describe('the compatibility kept for the copies that are behind', () => {
  const shipped = Number(/HOOK_VERSION = '([^']+)'/.exec(hook)?.[1])

  /*
   * What this can and cannot decide.
   *
   * It used to fail once `HOOK_VERSION` moved more than one past the version
   * being protected, on the reasoning that changing the hook forces everybody
   * to reinstall. That reasoning was wrong, and this test was where it was
   * written down. Changing the hook here does nothing to a copy on somebody
   * else's machine: it makes that copy two versions old instead of one, and a
   * v1 copy goes on calling `find_context` without `kinds` exactly as before.
   * A release that changes the hook is a reason the compatibility is still
   * needed, not a reason it has expired — and the test drove the opposite.
   *
   * Whether every machine has reinstalled is not a question a machine can
   * answer. A person answers it, and then sets the constant to null; the work
   * is in the alayashiki inbox as `eee0cfa8`. What is left to pin here is the
   * consistency: that the version being protected is one that existed, and that
   * what the tool list tells an agent matches what the resolver will do.
   */
  it('protects a version of the hook that actually shipped', () => {
    if (NOTES_ONLY_BELOW_HOOK_VERSION === null) return
    // A compatibility held for a version that never existed protects nobody,
    // and nobody would ever be able to establish that it was safe to fold up.
    expect(NOTES_ONLY_BELOW_HOOK_VERSION).toBeGreaterThan(0)
    expect(NOTES_ONLY_BELOW_HOOK_VERSION).toBeLessThanOrEqual(shipped)
  })

  it('does not hold anything back for the copy this repository ships', () => {
    // The shipped hook names its kinds, so it is unaffected either way. If the
    // constant ever reached the shipped version, the compatibility would be
    // protecting the one copy that does not need it.
    if (NOTES_ONLY_BELOW_HOOK_VERSION === null) return
    expect(shipped).toBeGreaterThanOrEqual(NOTES_ONLY_BELOW_HOOK_VERSION)
  })

  it('tells an agent the default the resolver will actually apply', () => {
    // The two are computed from one constant, so they can only disagree if
    // somebody writes the wording out by hand — which is the edit this catches.
    const kinds = (
      toolByName.get('find_context')?.inputSchema as {
        properties?: { kinds?: { description?: string } }
      }
    ).properties?.kinds?.description
    expect(kinds).toBeDefined()
    expect(kinds!.includes('Defaults to both')).toBe(CONTEXT_DEFAULT_INCLUDES_TASKS)
    expect(kinds!.includes('notes alone')).toBe(!CONTEXT_DEFAULT_INCLUDES_TASKS)
  })
})
