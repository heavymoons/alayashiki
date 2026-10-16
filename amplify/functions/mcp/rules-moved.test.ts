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
  { rule: 'when to call get_updates', phrase: 'when you start a piece of work' },
  { rule: 'read in full only what touches your work', phrase: 'read in full only what touches' },
  { rule: 'when to call record_finding', phrase: 'when a phase ends' },
  { rule: 'when to call record_progress', phrase: 'when you finish a meaningful step' },
  { rule: 'capture before the message, not after', phrase: 'about to tell someone what is left' },
  { rule: 'the inbox is not private', phrase: 'read the whole inbox' },
  { rule: 'claim a task before starting it', phrase: 'claim before you begin' },
  { rule: 'a task nobody offered is not yours', phrase: 'silence is not an invitation' },
  { rule: 'ask rather than guess whether a task is done', phrase: 'block_task instead and ask' },
  { rule: 'the subject is what retires a finding', phrase: 'retires the previous version' },
  { rule: 'open a finding with a standalone paragraph', phrase: 'paragraph that stands on its own' },
  { rule: 'split a finding that has outgrown one sitting', phrase: 'split it by a narrower anchor' },
  { rule: 'how widely a finding holds', phrase: 'How widely this holds' },
  { rule: 'a copy names where it was first recorded', phrase: 'FIRST recorded' },
  { rule: 'ask suggest_tags rather than inventing a name', phrase: 'raw material' },
  { rule: 'what you wrote yourself is a note', phrase: 'is a note, not a file' },
  { rule: 'claim only what a row says is available', phrase: 'claim_task only what says available' },
  // What this rule says changed with `decided`: capture is no longer the wrong
  // place to say what would finish a line, it is the first place. What is still
  // true — and still only said here — is what happens to a line that arrives
  // without that: it lands in inbox and waits for somebody.
  { rule: 'an undecided line decides nothing', phrase: 'decided nothing about' },
  { rule: 'prefer deciding to leaving it in inbox', phrase: 'that call is the one nobody makes' },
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
   * Placement is not a property of a tool — it is the same question for
   * `capture`, `create_object`, `put_file` and `record_finding` — and the
   * storage rules are what a reader has to know before reaching for any of
   * them. A description that repeated either would repeat it on every write
   * tool and still be missing wherever it was forgotten.
   */
  it.each([
    ['the narrowest workspace that covers the work', 'narrowest connected workspace'],
    ['do not pick between two that both answer', 'do not pick one'],
    ['do not write one thing into a workspace twice', 'do not write it into the same workspace twice'],
    ['what may be stored here at all', 'shareable with this workspace'],
    ['never store credentials', 'Never store credentials'],
    ['say what a file turned out to be', 'describe_file'],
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
