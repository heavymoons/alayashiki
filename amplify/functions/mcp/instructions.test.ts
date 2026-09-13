import { describe, expect, it, vi } from 'vitest'

/**
 * What a connecting session is handed, and in what order.
 *
 * Driven through the AppSync boundary rather than by calling the renderer with
 * hand-written parts, because the property worth holding is about the two
 * queries: which one is awaited first, and what is left standing when the
 * second one fails. A test that assembled the parts itself would prove that its
 * own assembly works.
 */
const { callAppSync } = vi.hoisted(() => ({ callAppSync: vi.fn() }))
vi.mock('./appsync', () => ({ callAppSync }))

const { connectionInstructions } = await import('./handler')

const IDENTITY = {
  workspaceRef: '11111111-2222-3333-4444-555555555555',
  label: 'acme-b',
  purpose: 'project',
  projectScope: ['acme-b'],
  describedAt: '2026-08-30T00:00:00.000Z',
}

const ORIENT = {
  identity: IDENTITY,
  workspaceGuide: null,
  personalGuide: null,
  myTasks: {
    items: [{ objectId: 'task-1', title: 'answer the review', status: 'next' }],
    hasMore: false,
  },
  agentQueue: {
    items: [{ objectId: 'task-2', title: 'nobody has taken this', status: 'next' }],
    hasMore: true,
    cursor: '!cursor-for-the-offer',
  },
  inbox: { items: [{ objectId: 'task-3', title: 'undecided', status: 'inbox' }], hasMore: false },
  myRecent: [],
  recentElsewhere: [],
  vocabulary: [{ namespace: 'repo', tags: [{ tag: 'repo:acme/b', count: 3 }] }],
}

/** Answers the identity query one way and the orientation query another. */
const answering = (orient: () => unknown) => {
  callAppSync.mockImplementation(async (query: string) => {
    if (query.includes('readWorkspaceIdentity')) return { readWorkspaceIdentity: IDENTITY }
    return { orient: orient() }
  })
}

const caller = { actorId: 'member-1', agent: 'test' }

describe('what arrives first', () => {
  it('leads with which workspace this is, then what is owed, then the rules', async () => {
    answering(() => ORIENT)
    const { instructions } = await connectionInstructions(caller)

    const identity = instructions.indexOf(IDENTITY.workspaceRef)
    const owed = instructions.indexOf('## What is owed here')
    const rules = instructions.indexOf('## What alayashiki is')
    const context = instructions.indexOf('## How this workspace is being used')

    expect(identity).toBeGreaterThanOrEqual(0)
    // Not "all four are present" — the order is the whole change. A client that
    // truncates keeps a prefix, so what a session loses is decided here.
    expect(identity).toBeLessThan(owed)
    expect(owed).toBeLessThan(rules)
    expect(rules).toBeLessThan(context)
  })

  it('names the four things a workspace is, ref included', async () => {
    answering(() => ORIENT)
    const { instructions } = await connectionInstructions(caller)

    expect(instructions).toContain(IDENTITY.workspaceRef)
    expect(instructions).toContain('acme-b')
    expect(instructions).toContain('(project)')
    expect(instructions).toContain('Covers:')
  })

  it('offers a claim under one heading only', async () => {
    answering(() => ORIENT)
    const { instructions } = await connectionInstructions(caller)

    expect(instructions).toContain('Offered to agents')
    // Held, and undecided, are not invitations. Prompting a claim beside them
    // is prompting a call that will be refused, or worse, taken.
    expect(instructions.match(/claim_task one of these/g)).toHaveLength(1)
  })

  it('carries the cursor into the call it tells the reader to make', async () => {
    answering(() => ORIENT)
    const { instructions } = await connectionInstructions(caller)

    // Without it that call starts at the top and re-offers the rows above it.
    expect(instructions).toContain('cursor: "!cursor-for-the-offer"')
  })

  /*
   * Counted from the rule rather than from the code that was wrong.
   *
   * The rule is that a section prints when it has rows *or* a continuation, and
   * it is about sections, not about which list a section happens to be. There
   * are three owed lists, so there are three places for it to apply — and each
   * gets its own case here, because the fault was found in one of them and
   * fixed one at a time twice already.
   */
  it.each([
    ['myTasks', 'Addressed to you', 'list_tasks({mine: true'],
    ['agentQueue', 'Offered to agents', '!only-a-cursor'],
    ['inbox', 'Waiting to be sorted', 'list_tasks({status: "inbox"})'],
  ])('prints the %s heading when it has no rows and a way to reach some', async (list, heading, reach) => {
    // A tag-driven list stops after a bounded number of index pages, so a run
    // of tasks somebody else holds comes back empty with a cursor pointing past
    // them. Dropping the section there loses the only route to what follows.
    answering(() => ({
      ...ORIENT,
      myTasks: { items: [], hasMore: false },
      agentQueue: { items: [], hasMore: false },
      inbox: { items: [], hasMore: false },
      [list]: { items: [], hasMore: true, cursor: '!only-a-cursor' },
    }))
    const { instructions } = await connectionInstructions(caller)

    expect(instructions).toContain(heading)
    expect(instructions).toContain(reach)
  })

  it('leaves out a list with nothing in it', async () => {
    answering(() => ({
      ...ORIENT,
      agentQueue: { items: [], hasMore: false },
      inbox: { items: [], hasMore: false },
    }))
    const { instructions } = await connectionInstructions(caller)

    expect(instructions).not.toContain('Offered to agents')
    expect(instructions).not.toContain('Waiting to be sorted')
    expect(instructions).toContain('Addressed to you')
  })
})

describe('when orientation cannot be read', () => {
  it('still says which workspace this is, and says what was lost', async () => {
    callAppSync.mockImplementation(async (query: string) => {
      if (query.includes('readWorkspaceIdentity')) return { readWorkspaceIdentity: IDENTITY }
      throw new Error('AppSync said no')
    })

    const { identity, instructions } = await connectionInstructions(caller)

    // The reason the two are separate queries. One query would have taken the
    // workspace's own name down with the orientation.
    expect(identity?.workspaceRef).toBe(IDENTITY.workspaceRef)
    expect(instructions).toContain(IDENTITY.workspaceRef)
    expect(instructions).toContain('acme-b')
    expect(instructions).toContain('AppSync said no')
    expect(instructions).toContain('## What alayashiki is')
    expect(instructions).not.toContain('## What is owed here')
  })

  it('says the workspace is undescribed when its identity is the query that failed', async () => {
    callAppSync.mockImplementation(async (query: string) => {
      if (query.includes('readWorkspaceIdentity')) throw new Error('no identity either')
      return { orient: ORIENT }
    })

    const { instructions } = await connectionInstructions(caller)
    expect(instructions).toContain('has not been described yet')
    // And the rest of the session is still worth having.
    expect(instructions).toContain('## What is owed here')
  })
})

/**
 * What the connecting session pays for, and what it declines.
 *
 * The identity reaches it from `readWorkspaceIdentity`, which counts the
 * workspace's members. `orient` would count them again, strongly consistent,
 * up to twenty pages — and this function reads only `owed` and `context`, so
 * the second number is walked and then dropped. Asserted on the variables
 * because that is what reaches the resolver: the selection cannot carry it,
 * since the payload the `@function` transformer builds has no `info` in it.
 */
describe('what the second query is asked for', () => {
  it('declines the identity, having just rendered one', async () => {
    answering(() => ORIENT)
    callAppSync.mockClear()
    await connectionInstructions(caller)

    const orientCall = (callAppSync.mock.calls as [string, Record<string, unknown>][]).find(
      (call) => call[0].includes('orient('),
    )
    expect(orientCall).toBeDefined()
    const [document, variables] = orientCall!
    expect(variables.withIdentity).toBe(false)
    // The document still selects it, and still declares the variable. Taking
    // the field out of the selection would change nothing about what the
    // resolver does — it would only stop the answer carrying what it built.
    expect(document).toContain('$withIdentity: Boolean')
    expect(document).toContain('identity {')
  })
})

/**
 * A field the resolver fills and the query does not ask for.
 *
 * AppSync answers the selection and nothing else, so a field added to the
 * resolver and forgotten in `identityQuery` is a field that never leaves the
 * server — and nothing fails: the identity arrives, correct, one field short.
 * The mock below therefore answers the way the service does, by looking at what
 * was asked, so that dropping the field from the selection puts the number out
 * of the instructions here.
 */
describe('what the identity query has to ask for to be told', () => {
  const answeringAsAppSyncWould = (members: { count: number; complete: boolean }) => {
    callAppSync.mockImplementation(async (query: string) => {
      if (!query.includes('readWorkspaceIdentity')) return { orient: ORIENT }
      // Only what the selection names. This is the whole point of the test.
      const asked = query.includes('members { count complete }')
      return { readWorkspaceIdentity: { ...IDENTITY, ...(asked ? { members } : {}) } }
    })
  }

  it('hands a connecting session the number of people in the workspace', async () => {
    answeringAsAppSyncWould({ count: 23, complete: true })
    const { instructions } = await connectionInstructions(caller)
    expect(instructions).toContain('23 people')
  })

  it('hands it as a floor when the count gave up', async () => {
    answeringAsAppSyncWould({ count: 20, complete: false })
    const { instructions } = await connectionInstructions(caller)
    expect(instructions).toContain('at least 20 people')
  })
})
