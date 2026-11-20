import { describe, expect, it } from 'vitest'

import { tools } from './tools'

/**
 * Every write tool carries the canonical safety rules, with no exceptions.
 *
 * The canonical says "every write tool's description" — not "every tool with
 * a field that stores content". Narrowing it that way is exactly how
 * `retag`, `rename_node` and `initiate_upload` were missed: none of them
 * takes a content field, but all three change what is stored here. An
 * exception list would need a judgement call for each new tool, and a
 * judgement call is a place this can drift again. So the rule is mechanical:
 * every tool that is not read-only must contain the one canonical string,
 * verbatim — checked here rather than by eye, so a new write tool that
 * forgets it fails the moment it is registered.
 *
 * The string below is a deliberate copy of the constant in `tools.ts`, not an
 * import of it. Importing would make this test agree with whatever the
 * constant became, which is the one thing it must not do: its job is to hold
 * the wording still. When the canonical wording changes, change it in both
 * places, on purpose.
 */
const STORAGE_RULES =
  'Everything stored here is visible to every member of this workspace and to their agents. ' +
  'History is kept: deletion leaves a tombstone with the revisions intact, and only an admin can ' +
  'redact chosen past revisions and comments, which does not reach files, earlier exports or backups. Never store credentials, tokens or keys — use a secret manager. ' +
  'This holds for a workspace with a single member too: whatever an agent reads is sent to its model provider.'

describe('every write tool carries the canonical storage rules', () => {
  const writeTools = tools.filter((tool) => !tool.readOnly)

  it('has write tools to check at all', () => {
    expect(writeTools.length).toBeGreaterThan(0)
  })

  it.each(writeTools.map((tool) => [tool.name, tool] as const))(
    '%s describes the canonical storage rules',
    (_name, tool) => {
      expect(tool.description).toContain(STORAGE_RULES)
    },
  )
})
