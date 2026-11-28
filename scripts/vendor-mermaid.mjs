/**
 * Puts Mermaid's browser bundle where the diagram frame loads it from (#253).
 *
 * The frame (`public/diagram/frame.html`) runs in an opaque origin and loads
 * Mermaid as a plain script from this server, so the library is served as a
 * static file rather than bundled into the app. It is copied from the
 * installed package on every `dev` and `build`, so the file served is always
 * the version the lockfile names, and it is never tracked.
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = join(root, 'node_modules', 'mermaid')

if (!existsSync(pkg)) {
  console.error('vendor-mermaid: the mermaid package is not installed. Run `pnpm install`.')
  process.exit(1)
}
const source = join(pkg, 'dist', 'mermaid.min.js')
if (!existsSync(source)) {
  console.error(`vendor-mermaid: ${source} does not exist; the mermaid package no longer ships it there.`)
  process.exit(1)
}

const target = join(root, 'public', 'diagram', 'mermaid.min.js')
mkdirSync(dirname(target), { recursive: true })
copyFileSync(source, target)
console.log(`vendor-mermaid: copied ${source} to ${target}`)
