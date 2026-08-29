/**
 * Writes the AGENTS.md block from the same text the server sends.
 *
 * Run it after changing `amplify/shared/guidance.ts`; the test beside it fails
 * if the file on disk and the source disagree, so the two cannot drift quietly.
 */
import { writeFileSync } from 'node:fs'

import { agentsBlockText } from '../amplify/shared/guidance'

const target = new URL('../docs/agents-block.md', import.meta.url)
writeFileSync(target, agentsBlockText(), 'utf8')
console.log(`wrote ${target.pathname}`)
