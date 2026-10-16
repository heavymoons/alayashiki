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
      owed: [],
      context: [],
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
      owed: [{ heading: 'Addressed to you', lines: ['- [next] something — task-1'] }],
      context: [{ heading: 'Tags in use', lines: ['- repo: repo:acme/b (1)'] }],
    })

    expect(rendered.indexOf('ref-1')).toBeLessThan(rendered.indexOf('## What is owed here'))
    expect(rendered.indexOf('## What is owed here')).toBeLessThan(
      rendered.indexOf('## What alayashiki is'),
    )
  })

  it('tells an agent both what to do and what it costs', () => {
    // `get_updates` is no longer among them: when to call it is in its own tool
    // description, which reaches an agent every time rather than once. What
    // stays here is what no single tool can carry — see rules-moved.test.ts,
    // which checks each dropped rule really is somewhere a caller will read it.
    const instructions = instructionsText()
    for (const expected of ['find_context', 'record_finding', 'never store credentials']) {
      expect(instructions.toLowerCase()).toContain(expected.toLowerCase())
    }
  })

  it('tells an agent to write down what a file was, rather than leaving it to the tool list', () => {
    // Behaviour that is a sequence — look at the bytes, then say what they were
    // — is not inferred from the description of the second tool. An agent that
    // is never told reaches for it when it happens to remember, which is not a
    // convention. So it belongs in what arrives unasked, both ways.
    for (const text of [instructionsText(), agentsBlockText()]) {
      expect(text).toContain('describe_file')
    }
  })

  it('no longer says a file cannot show its contents in the feed', () => {
    // It could not, until there was a way to write them. Leaving the old
    // sentence would tell an agent the thing it had just been asked to do has
    // no effect.
    for (const text of [instructionsText(), agentsBlockText()]) {
      expect(text).not.toContain('its contents do not appear in the feed')
    }
  })

  it('does not promise a captured line is private to whoever wrote it', () => {
    // The inbox is read by status, and that partition is the workspace's: every
    // member sees every captured line, anchor or no anchor. What an anchor adds
    // is the route back from the work it came out of, and saying that as
    // visibility invites an expectation this workspace cannot keep.
    for (const text of [instructionsText(), agentsBlockText()]) {
      expect(text).not.toContain('by whoever wrote it and by nobody else')
      expect(text).toContain('Every member reads the whole inbox')
    }
  })

  it('draws the line between a task and a finding, in both deliveries', () => {
    // The inbox filled with things that were not tasks: a note to whoever
    // starts the purge work, sitting in a list of unfinished work and counted
    // there every session. Which of the two to write is a judgement made
    // before capturing, so it has to arrive unasked rather than in the
    // description of one of the tools.
    for (const text of [instructionsText(), agentsBlockText()]) {
      expect(text).toContain('A task is for what has no such place')
    }
  })

  it('names the tool that moves a task out of inbox, in both deliveries', () => {
    // A sequence again: decide what the line is, then take it. An agent told
    // only that "moving a task out of inbox is where the deciding happens" has
    // to guess that a tool for it exists, and the one thing this workspace has
    // measured is that it does not guess — the inbox stood still while the
    // tools around it were used.
    for (const text of [instructionsText(), agentsBlockText()]) {
      expect(text).toContain('clarify_task')
    }
  })

  it('says a line can be decided as it is captured, in both deliveries', () => {
    /*
     * The measured failure, and why this belongs in the instructions rather
     * than only in a tool description.
     *
     * Every task in the workspace sat at `needsClarification` — `clarify_task`
     * had been called on none of them — so `claim_task` refused all of them and
     * the inbox was write-only. `capture` can now decide a line as it writes
     * it, and an agent reading an instruction block that says deciding happens
     * afterwards will keep doing the thing that was measured not to happen.
     */
    for (const text of [instructionsText(), agentsBlockText()]) {
      expect(text).toContain('capture takes decided lines')
      expect(text).toContain('those land in next')
    }
  })

  it('says a task is closed by the write that finished it, in both deliveries', () => {
    /*
     * The other half of the same failure. The instruction to close a task was
     * already in `record_progress`'s own description and went unfollowed for six
     * weeks, with tasks whose work had merged left open; what was missing was
     * that closing could happen in the call the agent was already making. An
     * argument nobody is told about is an argument nobody passes.
     */
    for (const text of [instructionsText(), agentsBlockText()]) {
      expect(text).toContain('completes closes what that write finished')
    }
  })

  it('says the inbox is not a place to leave something for ever, in both deliveries', () => {
    /*
     * A mechanism that happens to an agent's work whether or not it is told.
     *
     * The sweep moves a task out of `inbox` after thirty days untouched, and an
     * agent that was never told will read its own captured line as lost rather
     * than as filed — and will capture it again. The way back has to be in the
     * same sentence as the fact, which is why the status is named.
     */
    for (const text of [instructionsText(), agentsBlockText()]) {
      expect(text).toContain('thirty days is moved to someday')
      expect(text).toContain('clarify_task brings back')
    }
  })

  it('says a waiting task can name the event rather than a person, in both deliveries', () => {
    /*
     * The other half, and the reason it belongs here rather than only in the
     * tool description: `waitingOn` has always taken free text and turned it
     * into a `user:` tag with nothing checking that such a member exists, so an
     * agent reaching for the only argument it knows about creates a phantom
     * holder. `until` is the argument that exists instead, and part A measured
     * what happens to an argument the instructions do not mention.
     */
    for (const text of [instructionsText(), agentsBlockText()]) {
      expect(text).toContain('block_task takes until for the event')
      expect(text).toContain('invents a member')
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
    owed: [],
    context: [],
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
          owed: [],
          context: [],
        }),
      ),
    )
  })
})
