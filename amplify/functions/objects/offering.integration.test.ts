import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { CRITERIA_CLOSE, CRITERIA_OPEN } from '../../shared/decisions'
import { addressedTag, finishedByTag, statusDuePk, statusDueSk } from '../../shared/keys'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * What may be created already offered to agents.
 *
 * Anything somebody else may take has to say what would finish it, and
 * `claim_task` takes exactly what is `context:agent`, `next` and unheld — so
 * that is the set, and `clarify_task` is the only thing that writes the
 * criteria it needs.
 *
 * Driven through the resolver, which is the point of testing it here rather
 * than at the MCP tool. The rule is not "the MCP door is narrower than the
 * GraphQL one", as it is for `update_object`'s status and dueAt; it is a
 * property of the task, so a caller writing raw GraphQL meets what an agent
 * meets. `create_object` hands its arguments straight through, which
 * `../mcp/create-object-offer.test.ts` holds it to.
 */
const suffix = `offr${Date.now()}`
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
type TaskRow = { objectId: string; title: string; status: string }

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

const read = (objectId: string) => query('readObject', { objectId }) as unknown as Promise<Read>

const list = (args: Record<string, unknown>, actor = me) =>
  query('listTasksByTag', args, actor) as unknown as Promise<{ items: TaskRow[] }>

const create = (args: Record<string, unknown>, actor = me) =>
  call('createObject', { kind: 'task', content: '', ...args }, actor)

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

describe.skipIf(!available)('a task offered to agents as it is created', () => {
  it('is refused straight into next, and writes nothing', async () => {
    // Driven on a probe of its own rather than on `context:agent`, so that what
    // the rest of this file legitimately creates cannot make the assertion
    // pass or fail for a reason that has nothing to do with it.
    const probe = 'project:refused-probe'
    await expect(
      create({ title: 'offered straight into next', status: 'next', tags: ['context:agent', probe] }),
    ).rejects.toThrow(/clarify_task/)

    expect((await list({ tags: [probe] })).items).toEqual([])
  })

  it('is taken into every state nobody can claim from', async () => {
    /*
     * The rule is the takeable set and not one state wider.
     *
     * None of these can be claimed, and the only route out of them into `next`
     * is clarify_task, which writes the criteria itself — so refusing them
     * bought nothing. `done` is here because a finished task carrying the tag
     * is pointless rather than harmful, and refusing it at creation while
     * complete_task produced the same state was the inconsistency.
     */
    for (const status of ['waiting', 'scheduled', 'someday', 'done']) {
      const task = await create({
        title: `offered, and ${status}`,
        status,
        tags: ['context:agent'],
      })
      const after = await read(task.objectId)
      expect(after.status, status).toBe(status)
      expect(after.tags, status).toContain('context:agent')
    }
  })

  it('says to create it and clarify it, not to supply criteria it cannot take', async () => {
    // The refusal that would be a lie: a body arriving with a criteria block is
    // refused too, so "add criteria" names an argument that does not exist.
    const reason = await create({
      title: 'told what to do about it',
      status: 'next',
      tags: ['context:agent'],
    }).then(
      () => '',
      (error: Error) => error.message,
    )
    expect(reason).toContain('Create it in inbox and clarify_task it out')
    expect(reason).toContain('leave context:agent off')
  })

  it('is refused however the caller spelled the tag', async () => {
    // Tags are normalised on the way in, so the offer is `context:agent` as it
    // is stored and queried. A guard reading what was typed would let this one
    // through and then index it into the agent queue anyway.
    await expect(
      create({ title: 'shouted', status: 'next', tags: ['Context:Agent'] }),
    ).rejects.toThrow(/clarify_task/)
  })

  it('takes inbox with the tag on it, since a captured line is not yet offered', async () => {
    const task = await create({
      title: 'captured, and marked for whoever gets to it',
      status: 'inbox',
      tags: ['context:agent'],
    })
    expect((await read(task.objectId)).tags).toContain('context:agent')
    // And claim_task still refuses it, which is why letting it in costs nothing.
    await expect(call('claimTask', { objectId: task.objectId })).rejects.toThrow(/clarify_task/)
  })

  it('takes next from somebody writing a task for themselves', async () => {
    // Nothing here is about tasks in general. Decided by its author and judged
    // finished by its author is the ordinary case, and untouched.
    const task = await create({ title: 'mine to do', status: 'next', tags: ['repo:x'] })
    expect((await read(task.objectId)).status).toBe('next')
  })

  it('leaves a note carrying the tag alone', async () => {
    const note = await call('createObject', {
      kind: 'note',
      title: 'a note about what agents are offered',
      tags: ['context:agent'],
    })
    expect((await read(note.objectId)).tags).toContain('context:agent')
  })

  it('reaches the offer through the route the refusal names', async () => {
    // The whole point of refusing: this path exists, is one call longer, and
    // produces the one thing the refused call could not — what would finish it.
    const task = await create({ title: 'offered properly', status: 'inbox' })
    await call('clarifyTask', {
      objectId: task.objectId,
      status: 'next',
      criteria: 'the backfill runs twice and changes nothing the second time',
      forAgent: true,
    })

    const after = await read(task.objectId)
    expect(after.status).toBe('next')
    expect(after.tags).toContain('context:agent')
    expect(after.content).toBe(
      `${CRITERIA_OPEN}\nthe backfill runs twice and changes nothing the second time\n${CRITERIA_CLOSE}`,
    )
    await call('claimTask', { objectId: task.objectId }, other)
    expect((await read(task.objectId)).tags).toContain(addressedTag(other))
  })
})

/**
 * The same rule at the door the task screen and raw GraphQL save through.
 *
 * This is where it was walked past. Refusing an offered task at creation was a
 * habit of one door, not an invariant: a task captured into `inbox` carrying
 * `context:agent` — which is allowed, because a captured line is not an offer —
 * could be moved to `next` here and become takeable, with nothing saying what
 * would finish it. Everywhere else this call can move it to is still open.
 */
describe.skipIf(!available)('a captured task offered by a generic edit', () => {
  const captured = async (title: string) =>
    create({ title, status: 'inbox', tags: ['context:agent'] })

  const edit = async (objectId: string, args: Record<string, unknown>) => {
    const before = await read(objectId)
    return call('updateObject', { objectId, expectedRevisionId: before.currentRevisionId, ...args })
  }

  it('cannot be moved to next while it still says nothing', async () => {
    const task = await captured('captured, then quietly offered')
    await expect(edit(task.objectId, { status: 'next' })).rejects.toThrow(/clarify_task/)
    expect((await read(task.objectId)).status).toBe('inbox')
  })

  it('is moved anywhere nobody can claim it from', async () => {
    // Parking it and closing it are not offering it. The only route out of any
    // of these into `next` is clarify_task, which writes the criteria itself.
    for (const status of ['waiting', 'scheduled', 'someday', 'done']) {
      const task = await captured(`captured, then moved to ${status}`)
      await edit(task.objectId, { status })

      const after = await read(task.objectId)
      expect(after.status, status).toBe(status)
      expect(after.tags, status).toContain('context:agent')
    }
  })

  it('is still signed when the edit finishes it', async () => {
    // Which is the state refusing `done` would have made unreachable from
    // here, while complete_task produced it anyway.
    const task = await captured('captured, then written off as done')
    await edit(task.objectId, { status: 'done' })

    const after = await read(task.objectId)
    expect(after.status).toBe('done')
    expect(after.tags).toContain(finishedByTag(me))
  })

  it('moves once the same edit takes the offer off', async () => {
    // The exit this route really has: one call carries the tags and the status
    // together, so either of them can be the thing that changes.
    const task = await captured('captured, then kept')
    await edit(task.objectId, { status: 'next', tags: ['project:mine'] })

    const after = await read(task.objectId)
    expect(after.status).toBe('next')
    expect(after.tags).not.toContain('context:agent')
  })

  it('leaves an ordinary edit of a clarified task alone', async () => {
    const task = await create({ title: 'offered, and then edited', status: 'inbox' })
    await call('clarifyTask', {
      objectId: task.objectId,
      status: 'next',
      criteria: 'the suite is green',
      forAgent: true,
    })

    await edit(task.objectId, { title: 'offered, and then edited (spelling)' })
    const after = await read(task.objectId)
    expect(after.status).toBe('next')
    expect(after.tags).toContain('context:agent')
  })
})

/**
 * The same rule at the door that adds the tag without touching the task.
 *
 * `retag` rewrites one tag across whatever carries it, and nothing stopped that
 * tag being `context:agent`: a vocabulary tidy-up could offer every task under
 * some old project name, none of which was ever clarified.
 */
describe.skipIf(!available)('a task offered by a tag rename', () => {
  type Retagged = { changed: number; skipped: string[] }

  const rename = (from: string, to: string) =>
    call('retag', { from, to }) as unknown as Promise<Retagged>

  it('is skipped, and keeps the tag it had', async () => {
    const marker = 'project:about-to-be-offered'
    const task = await create({ title: 'mine, until a rename offered it', status: 'next', tags: [marker] })

    const result = await rename(marker, 'context:agent')
    expect(result.changed).toBe(0)
    expect(result.skipped.join(' ')).toContain('clarify_task')

    const after = await read(task.objectId)
    expect(after.tags).toContain(marker)
    expect(after.tags).not.toContain('context:agent')
  })

  it('renames it when the task already says what would finish it', async () => {
    const marker = 'project:offered-on-purpose'
    const task = await create({ title: 'clarified, then renamed into the offer', status: 'inbox', tags: [marker] })
    await call('clarifyTask', {
      objectId: task.objectId,
      status: 'next',
      criteria: 'the backfill is idempotent',
    })

    const result = await rename(marker, 'context:agent')
    expect(result.changed).toBe(1)
    expect((await read(task.objectId)).tags).toContain('context:agent')
  })

  it('renames it into inbox, where the tag is not yet an offer', async () => {
    const marker = 'project:still-undecided'
    const task = await create({ title: 'captured under an old name', status: 'inbox', tags: [marker] })

    const result = await rename(marker, 'context:agent')
    expect(result.changed).toBe(1)
    expect((await read(task.objectId)).tags).toContain('context:agent')
  })

  it('leaves an ordinary rename alone, and never reads a status for it', async () => {
    const marker = 'project:ordinary-tidy-up'
    const task = await create({ title: 'renamed like any other', status: 'next', tags: [marker] })

    const result = await rename(marker, 'project:tidied')
    expect(result.changed).toBe(1)
    expect((await read(task.objectId)).tags).toContain('project:tidied')
  })
})

/**
 * The same rule on the two transitions that can reach `next`.
 *
 * All four are asked, because what is checked is the state a transition leaves
 * rather than which tool asked for it — but only `claim_task` and
 * `clarify_task` move a task to `next`. `block_task` and `complete_task` move
 * it somewhere nobody can take it from, and the tests below are as much about
 * those two still working as about the two that are stopped: a rule that
 * refused to let a task written before it be parked or closed would be stopping
 * whoever is tidying up rather than whoever is taking undefined work.
 */
describe.skipIf(!available)('a captured task offered by a transition', () => {
  const captured = async (title: string) =>
    create({ title, status: 'inbox', tags: ['context:agent'] })

  it('can still be stopped on a question, which leaves it waiting', async () => {
    // `waiting` is nobody's to take, so nothing here is being handed to anyone.
    // Refusing it would have stopped the person saying they are stuck.
    const task = await captured('blocked before anybody said what it was')
    await call('blockTask', { objectId: task.objectId, note: 'which of the two did you mean?' })
    expect((await read(task.objectId)).status).toBe('waiting')
  })

  it('can still be closed, and is signed for it', async () => {
    // The case that decided how wide the rule should be: a task written before
    // any of this can be tidied away without being clarified first, because
    // closing it is not offering it to anybody.
    const task = await captured('closed before anybody said what it was')
    await call('completeTask', { objectId: task.objectId })

    const after = await read(task.objectId)
    expect(after.status).toBe('done')
    expect(after.tags).toContain(finishedByTag(me))
  })

  it('cannot be claimed once its status alone says next', async () => {
    /*
     * The one state this rule leaves behind rather than prevents.
     *
     * Nothing reachable through the API produces a task that is `next`,
     * offered, and silent — that is what the four doors above are for — so the
     * facet is written directly, standing in for a row from before the rule.
     * Everything else about the task is real: the tags were merged by
     * `createObject` and the body is the one it wrote.
     */
    const task = await captured('offered and next, from before any of this')
    await db.send(
      new PutCommand({
        TableName: tableName('TaskFacet', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          objectId: task.objectId,
          status: 'next',
          statusDuePk: statusDuePk(WORKSPACE_ID, 'next'),
          statusDueSk: statusDueSk(undefined, '2026-01-01T00:00:00.000Z', 0, task.objectId),
          __typename: 'TaskFacet',
        },
      }),
    )

    await expect(call('claimTask', { objectId: task.objectId }, other)).rejects.toThrow(
      /clarify_task/,
    )
    expect((await read(task.objectId)).tags).not.toContain(addressedTag(other))
  })

  it('is claimable the moment somebody says what would finish it', async () => {
    // The exit a transition really has: one call before this one, and it does
    // not disturb anything else.
    const task = await captured('offered, and then said')
    await call('clarifyTask', {
      objectId: task.objectId,
      status: 'next',
      criteria: 'the sweeper leaves no reservation behind',
      forAgent: true,
    })

    await call('claimTask', { objectId: task.objectId }, other)
    expect((await read(task.objectId)).tags).toContain(addressedTag(other))
  })
})
