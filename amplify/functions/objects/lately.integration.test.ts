import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import {
  LATELY_DEADLINE_MS,
  LATELY_MAX_PAGES,
  LATELY_ROWS_READ,
  LATELY_ROWS_SHOWN,
  WORKSPACE_ID,
} from '../../shared/constants'
import { FIELDS_CARRYING_LATELY, withoutLately } from '../../shared/decisions'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbEvent, DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The block of news that rides on answers an agent was already reading.
 *
 * A client with no session hook is oriented once and then hears nothing. This
 * is what changes that, and everything worth pinning about it is a claim it
 * makes about *what other people did* — which is exactly the sort of claim a
 * test written against a mock gets to decide for itself. So: a real index, a
 * real cleanup table, and the handler's own code between them.
 *
 * The three that matter most are the ones where the block could take something
 * away rather than add to it. It must not answer with a file, because files
 * come back when they are asked for and not otherwise. It must not hand back a
 * tag an open job is about to destroy. And it must never, by being slow or by
 * failing, cost a caller the confirmation of a write that has already
 * committed — so slow, refused and half-refused are all injected here rather
 * than reasoned about.
 */
const suffix = `lately${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (
  event: unknown,
  context?: { getRemainingTimeInMillis?: () => number },
) => Promise<Record<string, unknown>>
let handler: Handler
let proxy: DdbProxy

const member = 'member-1'

/**
 * The two callers this workspace can tell apart, and the block is for one of them.
 *
 * An agent reaches the API under an IAM identity no browser can obtain and
 * names the member it verified; a person is their own Cognito subject. Most of
 * this suite drives as the agent, because that is who the block exists for —
 * a suite written as a person would have watched the whole feature be skipped
 * and called it a pass.
 */
const AGENT = { userArn: 'arn:aws:sts::111122223333:assumed-role/alayashiki-mcp/session' }
const PERSON = { sub: member }

type LatelyRow = {
  objectId: string
  kind: string
  title: string
  snippet?: string
  tags: string[]
  updatedAt: string
}
type Lately = {
  readWith: string
  cutShort: boolean
  recent: LatelyRow[]
  vocabulary?: { namespace: string; tags: { tag: string; count: number }[] }[]
}
type Answer = { objectId?: string; revisionId?: string; lately?: Lately }

const call = (
  typeName: 'Query' | 'Mutation',
  fieldName: string,
  args: Record<string, unknown>,
  how: {
    as?: 'agent' | 'person'
    /** What the invocation has left, where a test is about the clock. */
    msLeft?: number
  } = {},
) =>
  handler(
    {
      // The shape the generated mapping template actually delivers:
      // `typeName`, `fieldName`, `arguments`, `identity`, `source`, `request`,
      // `prev`, and nothing else. Not a guess — it is what
      // `graphql-function-transformer` builds, and it is why an earlier version
      // of this suite could inject `info.selectionSetList` and watch a gate
      // work that could never fire in production.
      typeName,
      fieldName,
      // An agent names the actor it verified; a person may not, and the
      // resolver discards the claim if they try.
      arguments: how.as === 'person' ? args : { ...args, actorId: member },
      identity: how.as === 'person' ? PERSON : AGENT,
      source: null,
      request: { headers: {} },
      prev: null,
    },
    how.msLeft === undefined ? undefined : { getRemainingTimeInMillis: () => how.msLeft! },
  ) as unknown as Promise<Answer>

/** A write whose only purpose is to be answered — every test needs one. */
let written = 0
const write = (title = `a note ${(written += 1)}`, tags: string[] = []) =>
  call('Mutation', 'createObject', { kind: 'note', title, content: 'body', tags })

const titles = (answer: Answer) => (answer.lately?.recent ?? []).map((row) => row.title)

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(env)
  // The handler builds its client at import, so the proxy has to be the
  // endpoint before that: these tests inject into the reads the block makes.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  ;({ handler } = (await import('./handler')) as never)

  await db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        memberId: member,
        role: 'admin',
        status: 'active',
        createdAt: 'now',
        updatedAt: 'now',
      },
    }),
  )
  await db.send(
    new PutCommand({
      TableName: tableName('Workspace', suffix),
      Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now' },
    }),
  )
  // The tree's root, which `createNode` files under. Files and directories are
  // half of what this suite is about — what the block must *not* answer with —
  // so it has to be able to make one.
  await db.send(
    new PutCommand({
      TableName: tableName('Object', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        objectId: 'root',
        kind: 'directory',
        title: 'root',
        currentRevisionId: 'root-initial',
        createdAt: 'now',
        updatedAt: 'now',
      },
    }),
  )
  await db.send(
    new PutCommand({
      TableName: tableName('FileFacet', suffix),
      Item: { workspaceId: WORKSPACE_ID, objectId: 'root', normalizedName: 'root', childCount: 0 },
    }),
  )
}, 120_000)

afterEach(() => {
  proxy.onRequest = undefined
})

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await dropTables(client, suffix)
}, 60_000)

describe.skipIf(!available)('what the block is made of', () => {
  it('answers with notes and tasks, and with neither files nor directories', async () => {
    await write('a note that is news')
    await call('Mutation', 'createObject', {
      kind: 'task',
      title: 'a task that is news',
      content: 'body',
    })
    await call('Mutation', 'createNode', {
      kind: 'directory',
      parentObjectId: 'root',
      title: 'a directory that is not',
    })
    await call('Mutation', 'createNode', {
      kind: 'file',
      parentObjectId: 'root',
      title: 'a file that is not',
    })

    const answer = await write('the write being answered')
    const shown = titles(answer)
    // Settled in #23 and not a property of `find_context`: a file is answered
    // when a caller names one. This route would have been a way past that,
    // reached by every agent on every write.
    expect(shown).not.toContain('a file that is not')
    expect(shown).not.toContain('a directory that is not')
    // And the note and the task really were in reach, so the two absences
    // above are a rule rather than a short page.
    expect(shown).toContain('a note that is news')
    expect(shown).toContain('a task that is news')
    for (const row of answer.lately!.recent) expect(['note', 'task']).toContain(row.kind)
  })

  /**
   * A tombstone is not news.
   *
   * It stays in `byWorkspaceUpdated` on purpose — that is how a deletion
   * reaches `get_updates` — so it arrives here and has to be turned away.
   * `pendingUntil` is turned away by the same rule and cannot be produced
   * through this index at all: a file being uploaded carries none of the feed
   * keys until its bytes land, so no row with one is ever read here. It is
   * pinned over `belongsInLately` instead, where the shape can be stated
   * without inventing a row production never writes.
   */
  it('does not answer with what somebody deleted', async () => {
    const doomed = await write('a note about to go')
    await call('Mutation', 'deleteObject', {
      objectId: doomed.objectId,
      expectedRevisionId: doomed.revisionId,
    })

    expect(titles(await write())).not.toContain('a note about to go')
  })

  it('carries the objectId that reads a row back, and it is the right one', async () => {
    await write('a note somebody will want in full')
    const answer = await write()
    const row = answer.lately?.recent.find((item) => item.title === 'a note somebody will want in full')
    expect(row?.objectId).toBeDefined()

    // Read back through the id on the row, because that is the whole claim: a
    // reader with only a title goes to the tags for a route, and a retired
    // finding's tags point at whatever replaced it.
    const read = (await call('Query', 'readObject', { objectId: row!.objectId })) as unknown as {
      title: string
    }
    expect(read.title).toBe('a note somebody will want in full')
    expect(answer.lately?.readWith).toContain('get_object')
  })

  it('shows at most five, having read more than five to find them', async () => {
    // Directories in front of the notes, more of them than the block shows.
    // A fetch capped at what it shows would come back with nothing but these
    // filtered out, and answer with none of the notes below them.
    for (let i = 0; i < 8; i += 1) {
      await write(`buried note ${i}`)
    }
    for (let i = 0; i < LATELY_ROWS_SHOWN + 2; i += 1) {
      await call('Mutation', 'createNode', {
        kind: 'directory',
        parentObjectId: 'root',
        title: `in the way ${i}`,
      })
    }

    const answer = await write('the write being answered')
    expect(answer.lately?.recent).toHaveLength(LATELY_ROWS_SHOWN)
    expect(titles(answer).some((title) => title.startsWith('buried note'))).toBe(true)
    expect(titles(answer).every((title) => !title.startsWith('in the way'))).toBe(true)
    expect(LATELY_ROWS_READ).toBeGreaterThan(LATELY_ROWS_SHOWN)
    expect(answer.lately?.cutShort).toBe(false)
  })

  it('answers with the tags in use', async () => {
    await write('a note with a tag', ['topic:vocabulary-shows-up'])
    const answer = await write()
    const named = (answer.lately?.vocabulary ?? []).flatMap((group) =>
      group.tags.map((entry) => entry.tag),
    )
    expect(named).toContain('topic:vocabulary-shows-up')
  })
})

/**
 * A window of the index filled with things this block does not answer with.
 *
 * `byWorkspaceUpdated` carries files, directories and tombstones beside the
 * notes, and the filter runs after the read. One page of twenty-five was enough
 * for a quiet workspace and wrong for a real one: drop thirty files and the
 * block came back with an empty `recent`, which a reader cannot tell from a
 * workspace where nothing has happened. Those are opposite facts, and telling
 * one of them is the entire point.
 *
 * So it pages on, and when the pages run out with fewer than five in hand it
 * says so instead of answering with a short list that means something else.
 * Both halves are pinned: the one that finds the rows, and the one that admits
 * it could not.
 */
describe.skipIf(!available)('a window full of things it does not answer with', () => {
  const directories = async (count: number, mark: string) => {
    for (let i = 0; i < count; i += 1) {
      await call('Mutation', 'createNode', {
        kind: 'directory',
        parentObjectId: 'root',
        title: `${mark}-${i}`,
      })
    }
  }

  it('reads past a page of them to find the notes underneath', async () => {
    await write('buried under a page of directories')
    // More than one page of the index, and fewer than the budget allows.
    await directories(LATELY_ROWS_READ + 3, 'one-page')

    const answer = await write('the write being answered')
    expect(titles(answer)).toContain('buried under a page of directories')
    // Found, so nothing was cut off — the honest signal stays down when the
    // search really did reach what it was looking for.
    expect(answer.lately?.cutShort).toBe(false)
  }, 60_000)

  it('says the list is short rather than letting it read as a quiet workspace', async () => {
    // Past what the page budget allows, so the notes below are out of reach.
    await directories(LATELY_MAX_PAGES * LATELY_ROWS_READ + 1, 'beyond-reach')

    const answer = await write('the write being answered')
    expect(answer.lately).toBeDefined()
    expect(answer.lately!.recent.length).toBeLessThan(LATELY_ROWS_SHOWN)
    // The whole of the fix. Without this the answer above is the same shape as
    // a workspace nobody has written in, and the reader has no way to ask.
    expect(answer.lately?.cutShort).toBe(true)
  }, 120_000)
})

/**
 * Whose writes are in it, and what that does and does not promise.
 *
 * Two claims that read as one and are not. The caller's own work is not left
 * out — the server has no notion of "yours" that survives two agents sharing
 * one key, and leaving it out would mean an agent could never see the state it
 * had just put the workspace in. But the caller's *latest* write is not
 * promised to be here, and saying it was would be a promise the index cannot
 * keep.
 */
describe.skipIf(!available)('the caller is not excluded, and is not promised either', () => {
  it('includes what this same caller wrote a moment ago', async () => {
    await write('written by the very caller reading this')
    expect(titles(await write())).toContain('written by the very caller reading this')
  })

  it('reads it off an index that is allowed to lag, which is why nothing is promised', async () => {
    const reads: DdbEvent[] = []
    proxy.onRequest = (event) => {
      if (event.index === 'byWorkspaceUpdated') reads.push(event)
    }
    await write()
    proxy.onRequest = undefined

    expect(reads.length).toBeGreaterThan(0)
    // A global secondary index cannot be read consistently, and this asks for
    // no consistency it could not get. That is the mechanism behind the
    // non-promise: the row this very request wrote may not be there yet, so a
    // test asserting that it always is would be asserting something the
    // storage does not do.
    for (const read of reads) expect(read.consistentRead).not.toBe(true)
  })
})

/**
 * Who the block is for, which is the question it exists to answer.
 *
 * A client with no session hook is oriented once and then has no route at all
 * to what other agents did. That is an agent. A person on the web has
 * `/search`, the notes and tasks screens and `/files` — the same information,
 * presented properly, whenever they want it — so the answer to a write is not
 * where they should meet it, and the four reads behind it are spent on a field
 * their page never renders.
 *
 * This is the gate that saves the human path, and it is the only one that does.
 * The one below it reads the caller's selection, and no browser can narrow one:
 * the generated data client walks every nested custom type, and a custom
 * operation takes no selection set from its caller. Nothing about that is
 * worked around here — it is simply not consulted for a caller that should not
 * get the block at all.
 */
describe.skipIf(!available)('a person at a screen, who has better places to look', () => {
  const indexReads = () => {
    const seen: DdbEvent[] = []
    proxy.onRequest = (event) => {
      if (event.operation === 'Query' && event.index === 'byWorkspaceUpdated') seen.push(event)
    }
    return seen
  }

  it('does not assemble it, or read for it, for a signed-in person', async () => {
    const reads = indexReads()
    const answer = await call(
      'Mutation',
      'createObject',
      { kind: 'note', title: 'written from a browser', content: 'body' },
      { as: 'person' },
    )
    proxy.onRequest = undefined

    expect(answer.lately).toBeUndefined()
    // The saving, not the absent field. A gate that skipped the assembly after
    // the queries would satisfy the line above and cost exactly what it was
    // added to save.
    expect(reads).toHaveLength(0)
    expect(answer).toMatchObject({ objectId: expect.any(String), revisionId: expect.any(String) })
  })

  it('withholds it from a person even when the arguments ask for it', async () => {
    // A browser sends no `withLately` at all, so absent has to keep meaning
    // yes for everyone else while still meaning nothing for a person. An
    // explicit yes from a person is still refused: who is calling decides.
    const answer = await call(
      'Mutation',
      'createObject',
      {
        kind: 'note',
        title: 'a browser asking for everything',
        content: 'body',
        withLately: true,
      },
      { as: 'person' },
    )
    expect(answer.lately).toBeUndefined()
  })

  it('assembles it for an agent that named no selection at all', async () => {
    const answer = await call('Mutation', 'createObject', {
      kind: 'note',
      title: 'written by an agent with no hook',
      content: 'body',
    })
    expect(answer.lately).toBeDefined()
  })

  it('leaves a person the rest of their answer untouched', async () => {
    const note = await call(
      'Mutation',
      'createObject',
      { kind: 'note', title: 'a person still gets everything else', content: 'body' },
      { as: 'person' },
    )
    const finding = (await call(
      'Mutation',
      'recordFinding',
      {
        anchors: ['repo:example/from-a-browser'],
        type: 'decision',
        title: 'written from a browser',
        content: 'the body',
        holds: 'here',
        subject: 'browser',
      },
      { as: 'person' },
    )) as unknown as { objectId: string; placement?: unknown; lately?: unknown }

    expect(note.objectId).toBeDefined()
    // `placement` answers a different question and is not part of this:
    // withholding the news must not withhold what the screen does read.
    expect(finding.placement).toBeDefined()
    expect(finding.lately).toBeUndefined()
  })
})

/**
 * What a caller that says it has no time for it pays.
 *
 * Nothing, and that is the whole of it. The MCP layer keeps the clock for a
 * whole invocation, and when what is left will not pay for the rest of a batch
 * it sends `withLately: false`. This is where that decision has to stop the
 * *reads*, because the failure it exists to prevent is twenty requests each
 * waiting for a fetch — a decision that only hid the answer would leave every
 * one of those waits in place.
 *
 * Which is exactly what the first attempt did. It read `info.selectionSetList`,
 * a field the generated mapping template does not build, so it answered
 * "assemble" on every call — and the test injected `info` directly and agreed
 * that it worked. These arguments arrive; that is the whole reason this is an
 * argument.
 */
describe.skipIf(!available)('a caller with no time for it', () => {
  const indexReads = () => {
    const seen: DdbEvent[] = []
    proxy.onRequest = (event) => {
      if (event.operation === 'Query' && event.index === 'byWorkspaceUpdated') seen.push(event)
    }
    return seen
  }

  it('assembles it when the arguments say nothing about it', async () => {
    expect((await write('a caller that did not say')).lately).toBeDefined()
  })

  it('assembles it on an explicit yes', async () => {
    const answer = await call('Mutation', 'createObject', {
      kind: 'note',
      title: 'a caller that asked',
      content: 'body',
      withLately: true,
    })
    expect(answer.lately).toBeDefined()
  })

  it('does not assemble it, or read for it, on an explicit no', async () => {
    const reads = indexReads()
    const answer = await call('Mutation', 'createObject', {
      kind: 'note',
      title: 'a caller with no time',
      content: 'body',
      withLately: false,
    })
    proxy.onRequest = undefined

    expect(answer.lately).toBeUndefined()
    // The saving, not the absent field. A gate that skipped the assembly after
    // the queries would satisfy the line above and leave every wait in place.
    expect(reads).toHaveLength(0)
    expect(answer).toMatchObject({ objectId: expect.any(String), revisionId: expect.any(String) })
  })

  it('keeps the flag out of what the write records', async () => {
    // It is a hint about this invocation, not a property of the note. Letting
    // it reach the tags or the body would make a remark about timing permanent.
    const answer = await call('Mutation', 'createObject', {
      kind: 'note',
      title: 'a note written by a caller in a hurry',
      content: 'body',
      tags: ['topic:hurry'],
      withLately: false,
    })
    const read = (await call('Query', 'readObject', { objectId: answer.objectId! })) as unknown as {
      content: string
      tags: string[]
    }
    expect(read.tags).toEqual(expect.arrayContaining(['topic:hurry']))
    expect(read.tags.some((tag) => tag.includes('withLately'))).toBe(false)
    expect(read.content).toBe('body')
  })
})

describe.skipIf(!available)('which answers carry it', () => {
  it('carries it on a write, a search and an orientation', async () => {
    const note = await write('something to transition from')
    const task = (await call('Mutation', 'createObject', {
      kind: 'task',
      title: 'a task to move about',
      content: 'body',
      tags: ['context:agent'],
    })) as Answer

    const clarified = (await call('Mutation', 'clarifyTask', {
      objectId: task.objectId,
      status: 'next',
      criteria: 'done when this test says so',
      forAgent: true,
    })) as Answer
    const claimed = (await call('Mutation', 'claimTask', { objectId: task.objectId })) as Answer
    const blocked = (await call('Mutation', 'blockTask', {
      objectId: task.objectId,
      waitingOn: member,
    })) as Answer
    const answers: Record<string, Answer> = {
      createObject: note,
      clarifyTask: clarified,
      claimTask: claimed,
      blockTask: blocked,
      updateObject: (await call('Mutation', 'updateObject', {
        objectId: note.objectId,
        expectedRevisionId: note.revisionId,
        title: 'something to transition from, renamed',
      })) as Answer,
      capture: (await call('Mutation', 'capture', { items: ['one thing'] })) as Answer,
      recordProgress: (await call('Mutation', 'recordProgress', {
        project: 'lately',
        summary: 'a step',
      })) as Answer,
      recordFinding: (await call('Mutation', 'recordFinding', {
        anchors: ['repo:example/x'],
        type: 'research',
        title: 'what was found',
        content: 'the body',
        holds: 'here',
        subject: 'lately',
      })) as Answer,
      completeTask: (await call('Mutation', 'completeTask', { objectId: task.objectId })) as Answer,
      findContext: (await call('Query', 'findContext', { anchors: ['repo:example/x'] })) as Answer,
    }

    // Named from the list the resolver decides on, so a field added there
    // without being answered here fails rather than being quietly untested.
    expect(Object.keys(answers).sort()).toEqual([...FIELDS_CARRYING_LATELY].sort())
    for (const [field, answer] of Object.entries(answers)) {
      expect({ field, carried: answer.lately !== undefined }).toEqual({ field, carried: true })
    }
  })

  it.each([
    // The feed itself. A digest on a digest is the one case where this is only
    // noise, and it is the call the whole block stands in for.
    ['Query', 'listChanges', {}],
    ['Query', 'listObjectsByKind', { kind: 'note' }],
    ['Query', 'listDirectory', { parentObjectId: 'root' }],
    ['Query', 'listTasks', { status: 'inbox' }],
    ['Query', 'listTags', {}],
    // `orient` already is this answer, in a fuller form: it returns what has
    // changed recently and the vocabulary in use, twenty-five tags a namespace
    // against eight. A smaller copy of its own reply attached to it read the
    // vocabulary from the database twice to say the same thing.
    ['Query', 'orient', {}],
  ] as const)('does not carry it on %s %s', async (typeName, fieldName, args) => {
    const answer = await call(typeName, fieldName, args)
    expect(answer.lately).toBeUndefined()
  })

  it('does not carry it on a read of one object', async () => {
    const note = await write()
    const answer = await call('Query', 'readObject', { objectId: note.objectId })
    expect(answer.lately).toBeUndefined()
  })

  it('does not carry it on a delete', async () => {
    const note = await write()
    const answer = await call('Mutation', 'deleteObject', {
      objectId: note.objectId,
      expectedRevisionId: note.revisionId,
    })
    expect(answer.lately).toBeUndefined()
    expect(answer.objectId).toBe(note.objectId)
  })
})

/**
 * The shape the MCP layer actually has to take the block out of.
 *
 * `callAppSync` returns `payload.data`, so a tool's value is
 * `{ createObject: <this answer> }` — the block is **inside** the root field.
 * A rule that looked at the top level found nothing to drop on every real
 * answer, and the unit tests agreed because their fixture was flat.
 *
 * This is the tie between the two: the answer here comes from the resolver, and
 * the rule that has to lighten it is the real one. If the resolver ever moves
 * the field, or the rule ever stops finding it, this fails — and neither of
 * those can be noticed from a hand-written fixture.
 */
describe.skipIf(!available)('the block can actually be taken off a real answer', () => {
  it('is inside the root field, and the drop rule finds it there', async () => {
    const answer = await write('an answer somebody may have to lighten')
    expect(answer.lately).toBeDefined()

    const asMcpSeesIt = { createObject: answer }
    const lighter = withoutLately(asMcpSeesIt) as { createObject?: Record<string, unknown> }
    expect(lighter).toBeDefined()
    expect(lighter.createObject).not.toHaveProperty('lately')
    // And nothing else went with it: the confirmation is the part that must
    // survive, which is the whole reason the block is the thing that gives way.
    expect(lighter.createObject).toMatchObject({
      objectId: answer.objectId,
      revisionId: answer.revisionId,
    })
  })
})

/**
 * The deadline is the smaller of the constant and the time there really is.
 *
 * A constant alone is an assumption about how much of an invocation is left,
 * and a resolver reached near the end of one has less than it assumes. This is
 * the second guard: the first is the MCP layer's, which stops asking at all
 * when a batch cannot afford twenty of these.
 */
describe.skipIf(!available)('a resolver near the end of its invocation', () => {
  const indexReads = () => {
    const seen: DdbEvent[] = []
    proxy.onRequest = (event) => {
      if (event.operation === 'Query' && event.index === 'byWorkspaceUpdated') seen.push(event)
    }
    return seen
  }

  it('does not go looking when there is no time left to look', async () => {
    const reads = indexReads()
    const answer = await call(
      'Mutation',
      'createObject',
      { kind: 'note', title: 'written with the clock nearly out', content: 'body' },
      { msLeft: 200 },
    )
    proxy.onRequest = undefined

    expect(answer).toMatchObject({ objectId: expect.any(String), revisionId: expect.any(String) })
    expect(answer.lately).toBeUndefined()
    // No deadline at all rather than a short one: the remaining time belongs to
    // the reply, and the write has already committed.
    expect(reads).toHaveLength(0)
  })

  it('still asks when there is plenty', async () => {
    const answer = await call(
      'Mutation',
      'createObject',
      { kind: 'note', title: 'written with time to spare', content: 'body' },
      { msLeft: 30_000 },
    )
    expect(answer.lately).toBeDefined()
  })
})

/**
 * What happens when the reads behind it do not go well.
 *
 * The write has committed by the time any of this runs. A `try`/`catch` covers
 * the read that fails and does nothing at all about the read that is merely
 * slow — and slow is the one that costs something, because the objects Lambda
 * has thirty seconds for the whole invocation and a throttled index will spend
 * them without ever throwing.
 *
 * So all three are injected: too slow, refused outright, and one half of the
 * pair refused while the other answers. Every one of them has to come back with
 * the write's own answer intact.
 */
describe.skipIf(!available)('a fetch that is slow, refused, or half refused', () => {
  const objectIndexRead = (event: DdbEvent) =>
    event.operation === 'Query' && event.index === 'byWorkspaceUpdated'
  const vocabularyRead = (event: DdbEvent) =>
    event.operation === 'Query' && event.table === tableName('TagStat', suffix)

  it('answers without it when the read outlasts its deadline', async () => {
    proxy.onRequest = async (event) => {
      if (!objectIndexRead(event)) return
      // Past the deadline, and nowhere near the Lambda's own thirty seconds:
      // the point is that a slow read is survived rather than waited out.
      await new Promise((resolve) => setTimeout(resolve, LATELY_DEADLINE_MS + 400))
    }

    const answer = await write('a write behind a slow index')
    expect(answer.objectId).toBeDefined()
    expect(answer.revisionId).toBeDefined()
    expect(answer.lately).toBeUndefined()
  }, 30_000)

  it('answers without it when the index says no', async () => {
    proxy.onRequest = (event) =>
      objectIndexRead(event)
        ? {
            status: 400,
            type: 'com.amazonaws.dynamodb.v20120810#ProvisionedThroughputExceededException',
            message: 'the level of configured provisioned throughput was exceeded',
          }
        : undefined

    const answer = await write('a write behind a throttled index')
    expect(answer).toMatchObject({ objectId: expect.any(String), revisionId: expect.any(String) })
    expect(answer.lately).toBeUndefined()
  }, 30_000)

  /**
   * One half refused, and the block goes rather than half of it.
   *
   * The alternative — answering with the rows and no tags — is indistinguishable
   * from a workspace that uses no tags, and the vocabulary's own absence
   * already means something specific here: that the exclusion could not be
   * applied. Two causes, one shape, and a reader with no way to tell them
   * apart.
   */
  it('answers without it when only the vocabulary read is refused', async () => {
    proxy.onRequest = (event) =>
      vocabularyRead(event)
        ? {
            status: 400,
            type: 'com.amazonaws.dynamodb.v20120810#ProvisionedThroughputExceededException',
            message: 'the level of configured provisioned throughput was exceeded',
          }
        : undefined

    const answer = await write('a write behind a throttled vocabulary')
    expect(answer).toMatchObject({ objectId: expect.any(String), revisionId: expect.any(String) })
    expect(answer.lately).toBeUndefined()
  }, 30_000)

  it('still carries it once the reads answer again', async () => {
    // Nothing here is latched: the next call is a fresh set of reads, and a
    // test that did not say so would leave "it recovers" as an assumption.
    const answer = await write('a write once everything answers')
    expect(answer.lately).toBeDefined()
  })
})
