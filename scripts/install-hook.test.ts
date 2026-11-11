import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * The installer, run for real against a home of its own.
 *
 * HOME is a temporary directory holding a `.claude` with a version 4 copy of
 * the hook in it, so the run replaces a copy older than 5 and says where the
 * state went. Nothing here has a `.codex`, so that half installs nothing.
 *
 * USERPROFILE is set as well as HOME: on Windows `os.homedir()` reads
 * USERPROFILE, so with HOME alone the installer would edit the real profile's
 * `.claude`. The script is named with `fileURLToPath`, because a URL's
 * `pathname` is not a path on Windows (`/C:/…`).
 */
const install = (xdgStateHome: string) => {
  const home = mkdtempSync(join(tmpdir(), 'install-home-'))
  mkdirSync(join(home, '.claude'))
  writeFileSync(join(home, '.claude', 'alayashiki-hook.mjs'), "export const HOOK_VERSION = '4'\n")
  const cwd = mkdtempSync(join(tmpdir(), 'install-cwd-'))
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('./install-hook.mjs', import.meta.url))], {
    cwd,
    env: { ...process.env, HOME: home, USERPROFILE: home, XDG_STATE_HOME: xdgStateHome },
    encoding: 'utf8',
  })
  return { home, cwd, out }
}

const movedLine = (out: string) => out.split('\n').find((line) => line.startsWith('state moved'))

describe('where the installer says the state went', () => {
  it('ignores a relative XDG_STATE_HOME, as the hook does', () => {
    const { home, out } = install('relative-state')
    const line = movedLine(out)
    expect(line).toContain(`keeps its state in ${join(home, '.local', 'state', 'alayashiki-hook')},`)
    expect(line).not.toContain('relative-state')
  })

  it('names an absolute XDG_STATE_HOME', () => {
    const state = mkdtempSync(join(tmpdir(), 'install-xdg-'))
    const { out } = install(state)
    expect(movedLine(out)).toContain(`keeps its state in ${join(state, 'alayashiki-hook')},`)
  })

  it('writes only into the home it was given', () => {
    const { home, cwd } = install('relative-state')
    expect(readdirSync(cwd)).toEqual([])
    expect(readdirSync(home, { recursive: true }).sort()).toEqual(
      ['.claude', join('.claude', 'alayashiki-hook.mjs'), join('.claude', 'settings.json')].sort(),
    )
  })
})
