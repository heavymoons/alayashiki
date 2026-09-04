import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { NOTES_ONLY_FOR_HOOK_VERSION } from '../amplify/shared/constants'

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
  it('is held for a hook version that still exists, and no longer', () => {
    const shipped = Number(/HOOK_VERSION = '([^']+)'/.exec(hook)?.[1])
    const heldFor = NOTES_ONLY_FOR_HOOK_VERSION

    // Written as one comparison so it says something in both states rather than
    // quietly skipping once the compatibility is gone.
    //
    // When this fails: the hook has changed again, so every machine has to
    // reinstall for that reason anyway — which is the moment a compatibility
    // kept for the version before it has nobody left to protect. Set
    // NOTES_ONLY_FOR_HOOK_VERSION to null, delete the branch in contextKinds'
    // caller, and update the default this test's neighbours pin.
    expect(heldFor === null || shipped <= heldFor + 1).toBe(true)
  })
})

describe('the upgrade instructions say to reinstall it', () => {
  const upgradeDocs = ['../SETUP.md', '../SETUP.ja.md']

  it.each(upgradeDocs)('%s puts hook:install in the commands, not only in the prose', (path) => {
    const text = readFileSync(new URL(path, import.meta.url), 'utf8')
    const upgrade = text.slice(text.search(/^## (Upgrading|アップグレード)$/m))
    const commands = /```sh\n([\s\S]*?)```/.exec(upgrade)?.[1] ?? ''

    // In the block somebody copies and runs. A paragraph beside it explaining
    // that the hook is a copy is read by whoever was already looking; the line
    // in the block is run by everybody.
    expect(commands).toContain('pnpm hook:install')
  })
})
