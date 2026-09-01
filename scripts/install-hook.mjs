#!/usr/bin/env node
/**
 * Adds the two alayashiki hooks to the user's Claude Code settings.
 *
 * User-level rather than per-repository: somebody working across several
 * repositories would otherwise have it in the ones they remembered, and the one
 * they forgot is the one where a session starts without what is already known.
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const home = join(homedir(), '.claude')
const script = join(home, 'alayashiki-hook.mjs')
const settingsPath = join(home, 'settings.json')

mkdirSync(home, { recursive: true })
copyFileSync(join(dirname(fileURLToPath(import.meta.url)), 'alayashiki-hook.mjs'), script)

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
  const entries = (settings.hooks[event] ??= [])
  // Replace rather than append, so running this twice does not run it twice.
  const kept = entries.filter((entry) => !JSON.stringify(entry).includes('alayashiki-hook'))
  kept.push({ hooks: [{ type: 'command', command: `node "${script}" ${mode}` }] })
  settings.hooks[event] = kept
}

writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`)
console.log(`installed ${script} and hooked it into ${settingsPath}`)
