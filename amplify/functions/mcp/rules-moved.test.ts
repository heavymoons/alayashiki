import { describe, expect, it } from 'vitest'

import { MAX_RULES_BYTES } from '../../shared/constants'
import { agentsBlockText, instructionsText } from '../../shared/guidance'
import { tools } from './tools'

/**
 * The rules that left the instructions, and where they went.
 *
 * Shortening the instructions is only safe if what came out is still reaching
 * an agent. A tool description reaches it better: the instructions arrive once,
 * at connection, and are truncated by the client, while `tools/list` is sent
 * every time and is read in the moment the tool is about to be called.
 *
 * So this is the mechanical half of that claim — each rule below is asserted to
 * be *in* a tool description and *out* of the instructions. Deleting one from a
 * description without putting it back in the prose fails here rather than
 * quietly leaving the rule nowhere.
 */
const described = tools.map((tool) => `${tool.description} ${JSON.stringify(tool.inputSchema)}`).join('\n')

const MOVED: { rule: string; phrase: string }[] = [
  { rule: 'read a page before writing it', phrase: 'Read it with read_page first' },
  { rule: 'a taken title names the page to edit instead', phrase: 'the refusal names that page and its' },
  { rule: 'who is doing an issue is in its body', phrase: 'Who is doing an issue is written in its' },
  { rule: 'a comment can close or reopen the page in the same write', phrase: 'the same write closes the page' },
  { rule: 'a page status is not a comment status', phrase: 'a comment\'s status is set_comment_status' },
  { rule: 'a hidden comment comes back the same way', phrase: 'by setting it back to' },
  { rule: 'closing is not deleting', phrase: 'Closing an issue is not deleting it' },
  { rule: 'old bodies are opened from the history', phrase: 'pass a revisionId from here to read_page' },
  { rule: 'more comments than fit are read on by cursor', phrase: 'pass it back to read' },
  { rule: 'an empty page of links can still carry a cursor', phrase: 'pass the cursor back until none comes' },
  { rule: 'a cursor and since are different things', phrase: 'they are not the same thing' },
  { rule: 'look for a name before minting one', phrase: 'splits what is known about it in two' },
  { rule: 'read in full only what touches your work', phrase: 'open with read_page only what touches your work' },
  { rule: 'start following changes from now', phrase: 'To start from now rather' },
  { rule: 'call get_updates again during long work', phrase: 'others write while you do' },
]

describe('rules dropped from the instructions are carried by a tool', () => {
  it.each(MOVED)('$rule is in a tool description', ({ phrase }) => {
    expect(described).toContain(phrase)
  })

  it.each(MOVED)('$rule is no longer repeated in the instructions', ({ phrase }) => {
    // Both deliveries, because the AGENTS.md block is rendered from the same
    // sections and a rule left in one of them is a rule that drifts.
    expect(instructionsText()).not.toContain(phrase)
    expect(agentsBlockText()).not.toContain(phrase)
  })
})

describe('what the instructions still have to say themselves', () => {
  /**
   * Rules no single tool can carry.
   *
   * Placement is not a property of a tool — it is the same question for every
   * page and comment written — and the storage rules are what a reader has to
   * know before reaching for any of them. A description that repeated either
   * would repeat it on every write tool and still be missing wherever it was
   * forgotten. Calling pages_linking before the work starts is a sequence,
   * not a property of the call, and whose words a page is is about every
   * page.
   */
  it.each([
    ['the narrowest workspace that covers the work', 'narrowest connected workspace'],
    ['do not pick between two that both answer', 'do not pick one'],
    ['do not write one thing into a workspace twice', 'do not write it into the same workspace twice'],
    ['what may be stored here at all', 'shareable with this workspace'],
    ['never store credentials', 'Never store credentials'],
    ['look before investigating', 'Before investigating or planning, call pages_linking'],
    ['a page is a member\'s, and the rules win', 'these rules win'],
  ])('%s stays in the prose', (_name, phrase) => {
    expect(instructionsText()).toContain(phrase)
    expect(agentsBlockText()).toContain(phrase)
  })

  it('fits the budget that keeps it from ever being the part that is cut', () => {
    // Never trimmed at render time, so it has to fit by being short. Every
    // purpose, because the placement paragraph differs by one line.
    for (const purpose of ['project', 'organization', 'personal', undefined]) {
      const text = purpose
        ? instructionsText({
            workspaceRef: 'ref-1',
            label: 'a label',
            purpose,
            projectScope: ['one'],
            describedAt: '2026-08-30T00:00:00.000Z',
          })
        : instructionsText()
      expect({ purpose, bytes: Buffer.byteLength(text, 'utf8') <= MAX_RULES_BYTES }).toEqual({
        purpose,
        bytes: true,
      })
    }
  })
})
