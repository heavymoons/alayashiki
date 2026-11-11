import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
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
const install = (xdgStateHome: string, preload: string[] = []) => {
  const home = mkdtempSync(join(tmpdir(), 'install-home-'))
  mkdirSync(join(home, '.claude'))
  writeFileSync(join(home, '.claude', 'alayashiki-hook.mjs'), "export const HOOK_VERSION = '4'\n")
  const cwd = mkdtempSync(join(tmpdir(), 'install-cwd-'))
  const out = execFileSync(process.execPath, [...preload, fileURLToPath(new URL('./install-hook.mjs', import.meta.url))], {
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

/**
 * Windows, as far as a preload can make it: `process.platform` says win32 and
 * nothing else changes, which is all the installer looks at. HOME and
 * USERPROFILE are still the temporary home `install` makes.
 */
describe('what the installer says on Windows', () => {
  const asWindows = () => {
    const preload = join(mkdtempSync(join(tmpdir(), 'install-sim-')), 'preload.mjs')
    writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'win32' })\n")
    return ['--import', pathToFileURL(preload).href]
  }

  it('says the state is kept once its ACL is verified, and what happens when it cannot be', () => {
    const state = mkdtempSync(join(tmpdir(), 'install-xdg-'))
    const { home, out } = install(state, asWindows())
    const line = movedLine(out)
    expect(line).toContain(
      `keeps its state in ${join(state, 'alayashiki-hook')} once its ACL is verified (only you, SYSTEM, Administrators and TrustedInstaller can change it)`,
    )
    expect(line).toContain('starts from "no cursor yet" at its next prompt')
    expect(line).toContain(
      'if the ACL cannot be verified (no PowerShell, or a location others can change), changes are not tracked and "no writable cursor" is shown',
    )
    expect(line).not.toContain('sticky')
    expect(readdirSync(home, { recursive: true }).sort()).toEqual(
      ['.claude', join('.claude', 'alayashiki-hook.mjs'), join('.claude', 'settings.json')].sort(),
    )
  })

  it('and on POSIX names the checks it relies on instead', () => {
    const line = movedLine(install(mkdtempSync(join(tmpdir(), 'install-xdg-'))).out)
    expect(line).toContain('sticky wherever others can write')
    expect(line).not.toContain('ACL')
  })
})
