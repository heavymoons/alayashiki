#!/usr/bin/env node
/**
 * Installs the alayashiki hooks for whichever agents are on this machine.
 *
 * User-level rather than per-repository: somebody working across several
 * repositories would otherwise have it in the ones they remembered, and the one
 * they forgot is the one where a session starts without what is already known.
 *
 * The two agents want the same two events under different names and in
 * different files, so this writes both and says which it wrote.
 *
 * What it writes is a *copy*, which is the thing to know about upgrading. A
 * `git pull` moves the file in this repository and does not touch either
 * installed copy, so an upgrade that changes what the hook asks the server for
 * leaves the old copy asking the old way — and nothing tells anybody. Two
 * things are done about that, because neither alone is enough: the hook names
 * every argument rather than relying on a server default, so an old copy keeps
 * working rather than quietly changing meaning; and this prints the version it
 * installed beside the one it replaced, so the question "am I running the copy
 * I think I am" has a one-command answer. The upgrade instructions in SETUP say
 * to run it.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const source = join(dirname(fileURLToPath(import.meta.url)), 'alayashiki-hook.mjs')
const installed = []

/**
 * The version stamped in a copy of the hook, read from its text.
 *
 * Read rather than imported: the hook is a script, and importing it would run
 * it — against whatever workspaces this machine is connected to, from inside
 * the installer.
 */
const versionOf = (path) => {
  try {
    return /HOOK_VERSION = '([^']+)'/.exec(readFileSync(path, 'utf8'))?.[1] ?? 'unknown'
  } catch {
    return 'none'
  }
}

const shipped = versionOf(source)

/**
 * Whether any copy replaced here kept its state in the temporary directory:
 * every version before 5, and one too old to say which it is.
 */
let movedState = false

/** What was there before, so an upgrade that did not take is visible. */
const replacing = (script) => {
  const before = versionOf(script)
  if (before !== 'none' && !(Number(before) >= 5)) movedState = true
  return before === shipped ? `version ${shipped}` : `version ${shipped}, replacing ${before}`
}

/**
 * Where the hook keeps its state from version 5. This must be the rule the
 * hook's `STATE` follows — a relative XDG_STATE_HOME ignored — or this names a
 * place the hook does not use.
 */
const stateDir = join(
  isAbsolute(process.env.XDG_STATE_HOME ?? '') ? process.env.XDG_STATE_HOME : join(homedir(), '.local', 'state'),
  'alayashiki-hook',
)

/** Claude Code: hooks live in the same settings file as everything else. */
const claude = () => {
  const home = join(homedir(), '.claude')
  if (!existsSync(home)) return
  const script = join(home, 'alayashiki-hook.mjs')
  const settingsPath = join(home, 'settings.json')

  const was = replacing(script)
  copyFileSync(source, script)

  let settings = {}
  try {
    settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
  } catch {
    // No settings yet, which is fine — this writes the first ones.
  }

  settings.hooks ??= {}
  for (const [event, mode] of [
    ['SessionStart', 'start'],
    ['UserPromptSubmit', 'prompt'],
  ]) {
    const entries = settings.hooks[event] ?? []
    // Replace rather than append, so running this twice does not run it twice.
    const kept = entries.filter((entry) => !JSON.stringify(entry).includes('alayashiki-hook'))
    kept.push({ hooks: [{ type: 'command', command: `node "${script}" ${mode}` }] })
    settings.hooks[event] = kept
  }

  writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`)
  installed.push(`Claude Code: ${settingsPath} — ${was}`)
}

/**
 * Codex: hooks live in their own file, and a session start matcher.
 *
 * The timeout is Codex's own — ten seconds is long enough for a cold Lambda and
 * short enough that a workspace which cannot be reached costs a pause rather
 * than a session.
 */
const codex = () => {
  const home = join(homedir(), '.codex')
  if (!existsSync(home)) return
  const hooksDir = join(home, 'hooks')
  const script = join(hooksDir, 'alayashiki-hook.mjs')
  const hooksPath = join(home, 'hooks.json')

  mkdirSync(hooksDir, { recursive: true })
  const was = replacing(script)
  copyFileSync(source, script)

  let config = {}
  try {
    config = JSON.parse(readFileSync(hooksPath, 'utf8'))
  } catch {
    // Same as above: the first run writes the file.
  }

  config.hooks ??= {}
  const entries = (event) =>
    (config.hooks[event] ?? []).filter((entry) => !JSON.stringify(entry).includes('alayashiki-hook'))

  config.hooks.SessionStart = [
    ...entries('SessionStart'),
    {
      // A resumed or compacted session has lost what it was told, so it needs
      // telling again.
      matcher: 'startup|resume|clear|compact',
      hooks: [{ type: 'command', command: `node "${script}" start`, timeout: 10 }],
    },
  ]
  config.hooks.UserPromptSubmit = [
    ...entries('UserPromptSubmit'),
    { hooks: [{ type: 'command', command: `node "${script}" prompt`, timeout: 10 }] },
  ]

  writeFileSync(hooksPath, `${JSON.stringify(config, null, 2)}\n`)
  installed.push(`Codex: ${hooksPath} — ${was}; run /hooks in Codex to trust it`)
}

claude()
codex()

if (installed.length === 0) {
  console.log('Neither ~/.claude nor ~/.codex is here, so there was nothing to install into.')
} else {
  for (const line of installed) console.log(`installed — ${line}`)
  // Said because the first prompt after this looks different, and an
  // unexplained difference reads as a fault. The old directory is left alone:
  // it is the one somebody else may have made, so nothing in it is carried over.
  //
  // Per platform, because the hook checks the place differently on each, and
  // what happens when the check fails is part of what changed.
  if (movedState && process.platform === 'win32') {
    console.log(
      `state moved — the hook now keeps its state in ${stateDir} once its ACL is verified (only you, SYSTEM, Administrators and TrustedInstaller can change it), not the temporary directory; a session already running starts from "no cursor yet" at its next prompt and then follows changes as before; if the ACL cannot be verified (no PowerShell, or a location others can change), changes are not tracked and "no writable cursor" is shown`,
    )
  } else if (movedState) {
    console.log(
      `state moved — the hook now keeps its state in ${stateDir}, not the temporary directory, while it is yours and closed to others and every directory above it is yours or root's and sticky wherever others can write; a session already running starts from "no cursor yet" at its next prompt and then follows changes as before; if those checks fail, changes are not tracked and "no writable cursor" is shown`,
    )
  }
}
