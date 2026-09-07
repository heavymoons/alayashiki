import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { CRITERIA_CLOSE, CRITERIA_OPEN } from '../../shared/decisions'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The step between capturing a line and taking it, and the guards around it.
 *
 * Everything here is about a body and a set of tags that already exist when the
 * call arrives, which is why none of it is provable against a fixture: what
 * `clarify_task` must not do is destroy a body somebody hand-edited, and what
 * `claim_task` must not do is take a task out of a state nobody decided. Both
 * are read-then-write over rows a previous call wrote, so both are tested
 * through the resolver against a real table.
 */
const suffix = `clar${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler

const me = 'member-1'
const other = 'member-2'

type Written = { objectId: string; revisionId: string; status?: string }
type Read = { status?: string; content?: string; tags: string[]; currentRevisionId: string }

const call = (fieldName: string, args: Record<string, unknown>, actor = me) =>
  handler({
    typeName: 'Mutation',
    fieldName,
    arguments: args,
    identity: { sub: actor },
  }) as unknown as Promise<Written>

const query = (fieldName: string, args: Record<string, unknown>, actor = me) =>
  handler({
    typeName: 'Query',
    fieldName,
    arguments: args,
    identity: { sub: actor },
  }) as unknown as Promise<Record<string, unknown>>

const read = (objectId: string) =>
  query('readObject', { objectId }) as unknown as Promise<Read>

const aTask = (title: string, status = 'inbox', tags: string[] = []) =>
  call('createObject', { kind: 'task', title, content: '', status, tags })

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(env)
  process.env.AWS_ENDPOINT_URL_DYNAMODB = LOCAL_ENDPOINT
  ;({ handler } = (await import('./handler')) as never)

  for (const memberId of [me, other]) {
    await db.send(
      new PutCommand({
        TableName: tableName('Member', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          memberId,
          role: 'admin',
          status: 'active',
          createdAt: 'now',
          updatedAt: 'now',
        },
      }),
    )
  }
  await db.send(
    new PutCommand({
      TableName: tableName('Workspace', suffix),
      Item: { workspaceId: WORKSPACE_ID, adminCount: 2, treeVersion: 0, createdAt: 'now' },
    }),
  )
}, 120_000)

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
})

describe.skipIf(!available)('deciding what a captured line is', () => {
  it('moves it out of inbox with what would finish it at the top of the body', async () => {
    const task = await aTask('something somebody wrote down')

    const clarified = await call('clarifyTask', {
      objectId: task.objectId,
      status: 'next',
      criteria: 'the backfill runs twice and changes nothing the second time',
      forAgent: true,
    })
    expect(clarified.status).toBe('next')

    const after = await read(task.objectId)
    expect(after.status).toBe('next')
    expect(after.content).toBe(
      `${CRITERIA_OPEN}\nthe backfill runs twice and changes nothing the second time\n${CRITERIA_CLOSE}`,
    )
    expect(after.tags).toContain('context:agent')
  })

  it('replaces the criteria rather than accumulating them, and keeps the rest of the body', async () => {
    const task = await aTask('clarified more than once')
    await call('updateObject', {
      objectId: task.objectId,
      expectedRevisionId: task.revisionId,
      content: 'what somebody found out while looking at this',
    })

    const first = await read(task.objectId)
    await call('clarifyTask', {
      objectId: task.objectId,
      status: 'next',
      criteria: 'done when it is green',
      forAgent: true,
    })
    await call('clarifyTask', {
      objectId: task.objectId,
      status: 'someday',
      criteria: 'done when it is green and deployed',
    })

    const after = await read(task.objectId)
    const content = after.content ?? ''
    // One block, not two: prepending would leave two answers to one question
    // with nothing saying which is current.
    expect(content.split(CRITERIA_OPEN)).toHaveLength(2)
    expect(content.split(CRITERIA_CLOSE)).toHaveLength(2)
    expect(content).toContain('done when it is green and deployed')
    // And the body it was written into is still there: replacing the whole body
    // would throw away everything recorded on the task since.
    expect(content).toContain('what somebody found out while looking at this')
    expect(first.currentRevisionId).not.toBe(after.currentRevisionId)
    expect(after.status).toBe('someday')
  })

  it('withdraws and leaves alone the offer to agents, as it was told', async () => {
    const task = await aTask('offered, then not')
    await call('clarifyTask', { objectId: task.objectId, status: 'next', criteria: 'a', forAgent: true })
    expect((await read(task.objectId)).tags).toContain('context:agent')

    // Omitted: clarifying a date should neither make an offer nor withdraw one.
    await call('clarifyTask', {
      objectId: task.objectId,
      status: 'scheduled',
      criteria: 'a',
      dueAt: '2026-12-01T00:00:00.000Z',
    })
    expect((await read(task.objectId)).tags).toContain('context:agent')

    await call('clarifyTask', { objectId: task.objectId, status: 'next', criteria: 'a', forAgent: false })
    expect((await read(task.objectId)).tags).not.toContain('context:agent')
  })

  it('releases the caller\'s own hold when the task is put away', async () => {
    const task = await aTask('taken, then put off')
    await call('clarifyTask', { objectId: task.objectId, status: 'next', criteria: 'a', forAgent: true })
    await call('claimTask', { objectId: task.objectId })
    expect((await read(task.objectId)).tags).toContain(`user:${me}`)

    // "Not now" and "owed by me" cannot both be true of the same task.
    await call('clarifyTask', { objectId: task.objectId, status: 'someday', criteria: 'a' })
    expect((await read(task.objectId)).tags).not.toContain(`user:${me}`)
  })

  it('sends waiting and done to the tools that carry what they need', async () => {
    const task = await aTask('not this tool\'s to decide')
    await expect(
      call('clarifyTask', { objectId: task.objectId, status: 'waiting', criteria: 'a' }),
    ).rejects.toThrow(/block_task/)
    await expect(
      call('clarifyTask', { objectId: task.objectId, status: 'done', criteria: 'a' }),
    ).rejects.toThrow(/complete_task/)
    expect((await read(task.objectId)).status).toBe('inbox')
  })

  it('refuses scheduled with no date, and carries the date when there is one', async () => {
    const task = await aTask('not until when?')
    await expect(
      call('clarifyTask', { objectId: task.objectId, status: 'scheduled', criteria: 'a' }),
    ).rejects.toThrow(/dueAt/)
    expect((await read(task.objectId)).status).toBe('inbox')

    await call('clarifyTask', {
      objectId: task.objectId,
      status: 'scheduled',
      criteria: 'a',
      dueAt: '2026-11-05T00:00:00.000Z',
    })
    const listed = (await query('listTasks', { status: 'scheduled' })) as unknown as {
      items: { objectId: string; dueAt?: string }[]
    }
    expect(listed.items.find((row) => row.objectId === task.objectId)?.dueAt).toBe(
      '2026-11-05T00:00:00.000Z',
    )
  })

  it('refuses criteria that say nothing', async () => {
    const task = await aTask('nothing said')
    await expect(
      call('clarifyTask', { objectId: task.objectId, status: 'next', criteria: '   ' }),
    ).rejects.toThrow(/criteria is required/)
    expect((await read(task.objectId)).status).toBe('inbox')
  })

  it('refuses to reopen a finished task', async () => {
    const task = await aTask('already finished', 'next')
    await call('completeTask', { objectId: task.objectId, note: 'done' })

    await expect(
      call('clarifyTask', { objectId: task.objectId, status: 'next', criteria: 'a' }),
    ).rejects.toThrow(/already done/)
    expect((await read(task.objectId)).status).toBe('done')
  })
})

/**
 * A body this tool did not write, and must not damage.
 *
 * Every case here is a body that arrived through some other route — a generic
 * update, an old client, somebody editing by hand — with markers that are not
 * the one complete pair at the top. Guessing at the boundary would move or
 * delete text nobody asked to touch, so each is refused, and each assertion
 * checks the body is still exactly what it was afterwards.
 */
describe.skipIf(!available)('a criteria block that is not the one this manages', () => {
  const withBody = async (title: string, content: string) => {
    const task = await aTask(title)
    await call('updateObject', {
      objectId: task.objectId,
      expectedRevisionId: task.revisionId,
      content,
    })
    return task.objectId
  }

  const bodies: [string, string][] = [
    ['half a pair, opened and never closed', `${CRITERIA_OPEN}\nsomething\n\nand more prose`],
    ['half a pair, closed and never opened', `something\n${CRITERIA_CLOSE}\n\nand more prose`],
    [
      'two pairs, with no way to say which is the criteria',
      `${CRITERIA_OPEN}\na\n${CRITERIA_CLOSE}\n\n${CRITERIA_OPEN}\nb\n${CRITERIA_CLOSE}`,
    ],
    [
      'a pair below prose, which a rewrite at the top would strand',
      `a paragraph that was here first\n\n${CRITERIA_OPEN}\na\n${CRITERIA_CLOSE}`,
    ],
  ]

  for (const [what, content] of bodies) {
    it(`refuses ${what}, and leaves the body as it found it`, async () => {
      const objectId = await withBody(what, content)
      await expect(
        call('clarifyTask', { objectId, status: 'next', criteria: 'the new criteria' }),
      ).rejects.toThrow(/exactly one criteria block/)

      const after = await read(objectId)
      expect(after.content).toBe(content)
      expect(after.content).not.toContain('the new criteria')
      expect(after.status).toBe('inbox')
    })
  }

  it('refuses criteria carrying the markers, before it writes anything', async () => {
    // The body would otherwise be overwritten with something that the next
    // rewrite reads back as two pairs — the refusal above, arrived at too late.
    const objectId = await withBody('markers in the criteria', 'a body worth keeping')
    await expect(
      call('clarifyTask', {
        objectId,
        status: 'next',
        criteria: `done ${CRITERIA_CLOSE} when`,
      }),
    ).rejects.toThrow(/may not contain/)
    expect((await read(objectId)).content).toBe('a body worth keeping')
  })
})

describe.skipIf(!available)('a task somebody else is holding', () => {
  /**
   * Offered and then taken, through the calls that really produce that state.
   *
   * `createObject` will not make an offered task outside `inbox` — what would
   * finish one is written by `clarify_task` and by nothing else — so this is
   * the same two steps an agent takes, and the hold is written by `claim_task`
   * rather than by a fixture asserting the shape it is about to check.
   */
  const heldByOther = async (title: string) => {
    const task = await aTask(title, 'inbox', ['context:agent'])
    await call('clarifyTask', {
      objectId: task.objectId,
      status: 'next',
      criteria: `what would finish "${title}", agreed before it was taken`,
      forAgent: true,
    })
    await call('claimTask', { objectId: task.objectId }, other)
    return task.objectId
  }

  it('cannot have its status changed out from under the holder', async () => {
    // Moving a held `next` to `scheduled` leaves the holder's user: tag exactly
    // where it is while the task drops out of everything they are shown as
    // owing — taken from them without ever being released.
    const objectId = await heldByOther('held, and moved away')
    await expect(
      call('clarifyTask', {
        objectId,
        status: 'scheduled',
        criteria: 'a',
        dueAt: '2026-12-24T00:00:00.000Z',
      }),
    ).rejects.toThrow(/held by member-2/)

    const after = await read(objectId)
    expect(after.status).toBe('next')
    expect(after.tags).toContain(`user:${other}`)
  })

  it('cannot have what would finish it rewritten either', async () => {
    // The half that was nearly missed: the criteria are what the holder agreed
    // to finish when they took it.
    const objectId = await heldByOther('held, and redefined')
    await expect(
      call('clarifyTask', { objectId, status: 'next', criteria: 'something else entirely' }),
    ).rejects.toThrow(/held by member-2/)
    expect((await read(objectId)).content).not.toContain('something else entirely')
  })

  it('lets the holder clarify what they hold', async () => {
    const objectId = await heldByOther('held by the one clarifying it')
    await call('clarifyTask', { objectId, status: 'next', criteria: 'now stated' }, other)
    expect((await read(objectId)).content).toContain('now stated')
  })
})

/**
 * The criteria surviving a route that is not `clarify_task`.
 *
 * The MCP `update_object` tool refuses a task's status and dueAt, but nothing
 * refuses its content, and the generic GraphQL mutation was deliberately left
 * open — the web screen edits a task's body through it. So a raw call, an old
 * client or an edit racing a clarification can all send text over the top of a
 * block somebody agreed to finish against. Checked here against the resolver,
 * because a rule the screen keeps is a rule only the screen keeps.
 */
describe.skipIf(!available)('a task created with a body of its own', () => {
  it('refuses one that arrives already carrying criteria', async () => {
    // The same door the generic update closes. Left open here, a task could be
    // made to look agreed in one call, and every edit after it would be
    // defended as though somebody had agreed it.
    await expect(
      call('createObject', {
        kind: 'task',
        title: 'agreed by nobody',
        status: 'next',
        content: `${CRITERIA_OPEN}\ndone when I say so\n${CRITERIA_CLOSE}`,
      }),
    ).rejects.toThrow(/clarify_task decides/)
  })

  it('takes one whose body merely mentions the markers', async () => {
    // Refusing this would mean a task could never be given a body that talks
    // about how criteria are written.
    const made = await call('createObject', {
      kind: 'task',
      title: 'about the markers',
      content: `the block starts with ${CRITERIA_OPEN} and that is all I know`,
    })
    expect((await read(made.objectId)).content).toContain(CRITERIA_OPEN)
  })

  it('leaves a note alone, whatever its body carries', async () => {
    const made = await call('createObject', {
      kind: 'note',
      title: 'a note quoting a task',
      content: `${CRITERIA_OPEN}\nnot a task, not criteria\n${CRITERIA_CLOSE}`,
    })
    expect((await read(made.objectId)).content).toContain('not a task, not criteria')
  })
})

describe.skipIf(!available)('a task body written through the generic update', () => {
  const clarified = async (title: string, criteria: string) => {
    const task = await aTask(title)
    await call('clarifyTask', { objectId: task.objectId, status: 'next', criteria })
    return task.objectId
  }

  const rewrite = async (objectId: string, content: string) => {
    const before = await read(objectId)
    return call('updateObject', {
      objectId,
      expectedRevisionId: before.currentRevisionId,
      content,
    })
  }

  it('takes an edit that leaves the block where it is', async () => {
    const objectId = await clarified('edited under the criteria', 'the suite is green')
    const before = (await read(objectId)).content ?? ''
    await rewrite(objectId, `${before}\n\nwhat I found while looking at this`)

    const after = await read(objectId)
    expect(after.content).toContain('what I found while looking at this')
    expect(after.content).toContain('the suite is green')
  })

  it('refuses to let the block be dropped, and leaves the body as it was', async () => {
    const objectId = await clarified('criteria dropped', 'the suite is green')
    const before = (await read(objectId)).content
    await expect(rewrite(objectId, 'only my own notes now')).rejects.toThrow(
      /drops what would finish this task/,
    )
    expect((await read(objectId)).content).toBe(before)
  })

  it('refuses to let the block be rewritten, and names what does change it', async () => {
    const objectId = await clarified('criteria rewritten', 'the suite is green')
    await expect(
      rewrite(objectId, `${CRITERIA_OPEN}\nwhatever I feel like\n${CRITERIA_CLOSE}`),
    ).rejects.toThrow(/clarify_task/)
    expect((await read(objectId)).content).toContain('the suite is green')
  })

  it('refuses to let the markers be broken', async () => {
    const objectId = await clarified('markers broken', 'the suite is green')
    await expect(rewrite(objectId, `${CRITERIA_OPEN}\nthe suite is green`)).rejects.toThrow(
      /exactly one criteria block/,
    )
    expect((await read(objectId)).content).toContain(CRITERIA_CLOSE)
  })

  it('leaves a body alone when the update changes only the title', async () => {
    // An omitted `content` is the body already there, which must not read as an
    // edit that drops anything.
    const objectId = await clarified('renamed, not rewritten', 'the suite is green')
    const before = await read(objectId)
    await call('updateObject', {
      objectId,
      expectedRevisionId: before.currentRevisionId,
      title: 'a better name for it',
    })
    expect((await read(objectId)).content).toBe(before.content)
  })
})
