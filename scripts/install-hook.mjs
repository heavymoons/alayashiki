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
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const source = join(dirname(fileURLToPath(import.meta.url)), 'alayashiki-hook.mjs')
const installed = []

/** Claude Code: hooks live in the same settings file as everything else. */
const claude = () => {
  const home = join(homedir(), '.claude')
  if (!existsSync(home)) return
  const script = join(home, 'alayashiki-hook.mjs')
  const settingsPath = join(home, 'settings.json')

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
  installed.push(`Claude Code: ${settingsPath}`)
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
  installed.push(`Codex: ${hooksPath} — run /hooks in Codex to trust it`)
}

claude()
codex()

if (installed.length === 0) {
  console.log('Neither ~/.claude nor ~/.codex is here, so there was nothing to install into.')
} else {
  for (const line of installed) console.log(`installed — ${line}`)
}
