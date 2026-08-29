import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { agentsBlockText, instructionsText } from './guidance'

/**
 * The two deliveries say the same thing.
 *
 * An agent meets these rules through the server's `instructions` and through
 * the block a person pastes into AGENTS.md. If they drift, the one that drifted
 * is the one nobody notices, so both are rendered from one source and this
 * checks the rendered file has not been edited by hand.
 */
describe('guidance', () => {
  it('keeps the checked-in block identical to what the source renders', () => {
    const onDisk = readFileSync(new URL('../../docs/agents-block.md', import.meta.url), 'utf8')
    // Regenerate with `pnpm docs:agents` rather than editing the file.
    expect(onDisk).toBe(agentsBlockText())
  })

  it('tells an agent both what to do and what it costs', () => {
    const instructions = instructionsText()
    for (const expected of ['find_context', 'record_finding', 'get_updates', 'never store credentials']) {
      expect(instructions.toLowerCase()).toContain(expected.toLowerCase())
    }
  })

  it('states the premise that decides where this may be connected', () => {
    // The judgement is made once per environment by a person, and both
    // deliveries have to say so — it is the thing that makes the rest safe.
    for (const text of [instructionsText(), agentsBlockText()]) {
      expect(text).toContain('shareable with this workspace')
    }
  })
})
