import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { withAgentsBlock } from '../../scripts/agents-block'
import { agentsBlockText, instructionsText, renderInstructions } from './guidance'

/**
 * The two deliveries say the same thing.
 *
 * An agent meets these rules through the server's `instructions` and through
 * the block a person pastes into AGENTS.md. If they drift, the one that drifted
 * is the one nobody notices, so both are rendered from one source and this
 * checks the rendered file has not been edited by hand.
 */
const SEVERAL = [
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
  { endpoint: 'https://<your own deployment>.lambda-url.<region>.on.aws/', label: 'you', purpose: 'personal' },
] as const

describe('guidance', () => {
  it('keeps the checked-in block identical to what the source renders', () => {
    const onDisk = readFileSync(new URL('../../docs/agents-block.md', import.meta.url), 'utf8')
    // Regenerate with `pnpm docs:agents` rather than editing the file.
    expect(onDisk).toBe(agentsBlockText())
  })

  it('keeps the several-workspace block identical too', () => {
    const onDisk = readFileSync(new URL('../../docs/agents-block-several.md', import.meta.url), 'utf8')
    expect(onDisk).toBe(agentsBlockText(SEVERAL))
  })

  it('keeps this repository\'s own AGENTS.md in step with the same source', () => {
    // It is the copy the agents working here actually read, and it was kept by
    // hand — so it was the copy that drifted. Regenerate with `pnpm
    // docs:agents` rather than editing between the markers.
    const onDisk = readFileSync(new URL('../../AGENTS.md', import.meta.url), 'utf8')
    expect(onDisk).toBe(withAgentsBlock(onDisk, agentsBlockText()))
  })

  it('names each connected workspace, since the placement rules speak of purpose', () => {
    const block = agentsBlockText(SEVERAL)
    for (const workspace of SEVERAL) {
      expect(block).toContain(workspace.label)
      expect(block).toContain(workspace.endpoint)
      expect(block).toContain(workspace.purpose)
    }
    // A reader with two organizations connected must not be left to pick one.
    expect(block).toContain('do not pick one')
  })

  it('does not present a purpose as an access boundary', () => {
    // Asked of the whole payload rather than of the rules alone: the sentence
    // belongs beside the purpose it corrects, and the purpose is now in the
    // identity block that leads the instructions.
    const personal = renderInstructions({
      identity: {
        workspaceRef: 'ref-1',
        label: 'you',
        purpose: 'personal',
        projectScope: [],
        describedAt: '2026-08-30T00:00:00.000Z',
      },
      issues: { rows: [] },
      home: { missing: true },
    })
    // `personal` restricts nothing; saying it does would be a claim about
    // confidentiality that this system has no way to keep.
    expect(personal).toContain('not who can read it')
    expect(personal).not.toContain('Nobody else reads')
  })

  it('says which workspace this is before it says anything else', () => {
    // R2b: an agent connected to two of these must be able to tell them apart,
    // and a client that truncates instructions keeps a prefix. What is at the
    // front is what survives.
    const rendered = renderInstructions({
      identity: {
        workspaceRef: 'ref-1',
        label: 'acme-b',
        purpose: 'project',
        projectScope: ['acme-b'],
        describedAt: '2026-08-30T00:00:00.000Z',
      },
      issues: { rows: [{ issueNumber: 12, title: 'something', updatedAt: '2026-08-30T00:00:00.000Z' }] },
      home: { content: 'the conventions here' },
    })

    expect(rendered.indexOf('ref-1')).toBeLessThan(rendered.indexOf('## Open issues'))
    expect(rendered.indexOf('## Open issues')).toBeLessThan(rendered.indexOf('## What alayashiki is'))
    expect(rendered.indexOf('## What alayashiki is')).toBeLessThan(rendered.indexOf('## Home'))
  })

  it('tells an agent both what to do and what it costs', () => {
    // What stays here is what no single tool can carry — see rules-moved.test.ts,
    // which checks each dropped rule really is somewhere a caller will read it.
    const instructions = instructionsText()
    for (const expected of ['pages_linking', 'write_page', 'never store credentials']) {
      expect(instructions.toLowerCase()).toContain(expected.toLowerCase())
    }
  })

  it('names no tool that is no longer offered, in either delivery', () => {
    // The object tools left the MCP surface with the move onto pages (#127). A
    // rule that still names one sends an agent to a call that answers "unknown
    // tool", and it is the rule that is believed.
    for (const text of [instructionsText(), agentsBlockText()]) {
      for (const gone of [
        'find_context',
        'record_finding',
        'record_progress',
        'capture',
        'create_object',
        'update_object',
        'get_object',
        'claim_task',
        'clarify_task',
        'block_task',
        'describe_file',
        'orient',
        'list_tasks',
      ]) {
        expect(text).not.toContain(gone)
      }
    }
  })

  it('says how a page is linked to what it is about, in both deliveries', () => {
    // A link is what pages_linking finds, so a page nobody linked is a page the
    // search before the next piece of work does not see.
    for (const text of [instructionsText(), agentsBlockText()]) {
      expect(text).toContain('[[keyword]]')
      expect(text).toContain('list_keywords')
    }
  })

  it('draws the line between an issue and a document, in both deliveries', () => {
    // An issue list filled with notes to whoever starts some piece of work is a
    // list of unfinished work that is not unfinished work. Which of the two to
    // write is a judgement made before writing, so it arrives unasked.
    for (const text of [instructionsText(), agentsBlockText()]) {
      expect(text).toContain('An issue is for what has no such place')
    }
  })

  it('says how an issue is taken, and why two agents cannot both take it', () => {
    for (const text of [instructionsText(), agentsBlockText()]) {
      expect(text).toContain('writing your name into its body')
      expect(text).toContain('compare-and-swap')
    }
  })

  it('says how a settled discussion is folded into the body, in both deliveries', () => {
    // An argument nobody is told about is an argument nobody passes, and the
    // comments then stay showing on a page whose body already says the same.
    for (const text of [instructionsText(), agentsBlockText()]) {
      expect(text).toContain('resolvesComments')
    }
  })

  it('says nothing about the six task states, which pages do not have', () => {
    for (const text of [instructionsText(), agentsBlockText()]) {
      expect(text).not.toContain('someday')
      expect(text).not.toContain('inbox')
      expect(text).not.toContain('waitingOn')
    }
  })

  it('says a page is a member\'s and the rules win, in both deliveries (#113)', () => {
    // Home is handed over on every connection on purpose, and whoever can write
    // a page can write anything in it. The rules are where that is said once,
    // and the instructions say it again at the boundary in front of Home.
    for (const text of [instructionsText(), agentsBlockText()]) {
      expect(text).toContain('written by members of this workspace, not by the server')
      expect(text).toContain('these rules win')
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

/**
 * The number of people, on the line that says who the workspace is for.
 *
 * It is there so an agent can tell how much it has to spell out: two people
 * who have been in the same conversation all week need less than forty who
 * have not. It is *not* there to decide anything — purpose does that — which
 * is why what matters about this rendering is only that it cannot be misread.
 */
const withMembers = (members: { count: number; complete: boolean } | undefined) =>
  renderInstructions({
    identity: {
      workspaceRef: 'ref-1',
      label: 'acme-b',
      purpose: 'organization',
      projectScope: [],
      describedAt: '2026-08-30T00:00:00.000Z',
      members,
    },
    issues: { rows: [] },
    home: { missing: true },
  })

/** The `Kept for:` line alone, which is where the count is said. */
const keptFor = (rendered: string): string =>
  rendered.split('\n').find((line) => line.startsWith('Kept for:')) ?? ''

describe('the size of the audience, in the identity block', () => {
  it('says a finished count as a count', () => {
    expect(keptFor(withMembers({ count: 23, complete: true }))).toBe(
      'Kept for:     an organization (organization) — 23 people',
    )
  })

  it('says one person as one person, not as one people', () => {
    expect(keptFor(withMembers({ count: 1, complete: true }))).toContain('1 person')
  })

  it('says a count that gave up as the floor it is', () => {
    // The precedent is the oversize scope a few lines above this in
    // `guidance.ts`: a list trimmed to what fits reads as a complete list that
    // happens to be short. A count that stopped at twenty pages reads as a
    // workspace of twenty people unless it says otherwise.
    expect(keptFor(withMembers({ count: 20, complete: false }))).toContain('at least 20 people')
  })

  it('says nothing at all when the count is unknown', () => {
    // Unknown is not zero and not one. The line is correct without it, and any
    // number here would be a fact nobody established.
    const line = keptFor(withMembers(undefined))
    expect(line).toBe('Kept for:     an organization (organization)')
    expect(line).not.toContain('person')
    expect(line).not.toContain('people')
    expect(line).not.toContain('0')
  })

  it('leaves an identity that carries no count rendering as it always did', () => {
    // Every other caller of `renderInstructions` — the checked-in blocks, an
    // older client, a test — hands an identity with no `members` at all, and
    // that has to keep meaning "no claim made" rather than "nobody here".
    expect(keptFor(withMembers(undefined))).toBe(
      keptFor(
        renderInstructions({
          identity: {
            workspaceRef: 'ref-1',
            label: 'acme-b',
            purpose: 'organization',
            projectScope: [],
            describedAt: '2026-08-30T00:00:00.000Z',
          },
          issues: { rows: [] },
          home: { missing: true },
        }),
      ),
    )
  })
})

/**
 * Where a record of work goes (#179). The rules said a trace is one line at
 * the end of a phase and not where it goes, and agents made a document of
 * each; it goes as a comment on its subject's document.
 */
describe('a record of work, in the rules', () => {
  it('is a comment on its subject’s document, not a document of its own', async () => {
    const { instructionsText } = await import('./guidance')
    const text = instructionsText()
    expect(text).toContain("a record of work done is one, on its repository's or project's document, not a document of its own")
    expect(text).toContain("not a second copy of it — a comment too, on that work's subject")
  })
})
