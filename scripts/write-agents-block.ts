/**
 * Writes the AGENTS.md block from the same text the server sends.
 *
 * Run it after changing `amplify/shared/guidance.ts`; the test beside it fails
 * if the file on disk and the source disagree, so the two cannot drift quietly.
 */
import { readFileSync, writeFileSync } from 'node:fs'

import { agentsBlockText } from '../amplify/shared/guidance'
import { withAgentsBlock } from './agents-block'

const single = new URL('../docs/agents-block.md', import.meta.url)
writeFileSync(single, agentsBlockText(), 'utf8')
console.log(`wrote ${single.pathname}`)

/**
 * The same rules for a repository connected to more than one workspace.
 *
 * Written out rather than left to the reader, because the placement rules are
 * phrased in terms of purpose and are unusable until the reader can see which
 * connected workspace has which.
 */
const several = new URL('../docs/agents-block-several.md', import.meta.url)
writeFileSync(
  several,
  agentsBlockText([
    {
      endpoint: 'https://<the project deployment>.lambda-url.<region>.on.aws/',
      label: 'acme-b',
      purpose: 'project',
      projectScope: ['acme-b'],
    },
    {
      endpoint: 'https://<the organization deployment>.lambda-url.<region>.on.aws/',
      label: 'acme',
      purpose: 'organization',
      projectScope: ['acme-a', 'acme-b', 'acme-c'],
    },
    {
      endpoint: 'https://<your own deployment>.lambda-url.<region>.on.aws/',
      label: 'you',
      purpose: 'personal',
    },
  ]),
  'utf8',
)
console.log(`wrote ${several.pathname}`)

/**
 * And this repository's own AGENTS.md, between its markers.
 *
 * The block boundary lives in `agents-block.ts` so the test that checks this
 * output can read it without importing a script that writes files.
 */
const agents = new URL('../AGENTS.md', import.meta.url)
writeFileSync(agents, withAgentsBlock(readFileSync(agents, 'utf8'), agentsBlockText()), 'utf8')
console.log(`wrote the marked block in ${agents.pathname}`)
