import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { MAX_TAGS_PER_OBJECT, WORKSPACE_ID } from '../../shared/constants'
import { addressedTag, finishedByTag, linkTag } from '../../shared/keys'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Who finished a task, as against who owes one.
 *
 * `user:` was answering both questions and getting one of them wrong whichever
 * way it was written: released on completion, the record of who did the work
 * went with it; left in place, the task stayed in that member's listing for
 * good. `finishedBy:` is the second answer, and these tests hold it to being
 * exactly that — written on both routes to `done`, read by a query about what
 * somebody finished, and invisible to the two queries about what is still owed
 * and what is still on offer.
 *
 * Both routes, because they were not the same route. `complete_task` released
 * the hold; the task screen's generic update did not, and that is the one that
 * left finished tasks in `list_tasks(mine: true)`.
 */
const suffix = `fin${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler

const member = 'member-1'
const other = 'member-2'

type Written = { objectId: string; revisionId: string; status?: string }

const as = (memberId: string) => (fieldName: string, args: Record<string, unknown>) =>
  handler({
    typeName: 'Mutation',
    fieldName,
    arguments: args,
    identity: { sub: memberId },
  }) as unknown as Promise<Written>

const call = as(member)

const read = (objectId: string) =>
  handler({
    typeName: 'Query',
    fieldName: 'readObject',
    arguments: { objectId },
    identity: { sub: member },
  }) as unknown as Promise<{ status?: string; tags: string[]; currentRevisionId: string }>

type TaskRow = { objectId: string; title: string; status: string }

const list = (args: Record<string, unknown>) =>
  handler({
    typeName: 'Query',
    fieldName: 'listTasksByTag',
    arguments: args,
    identity: { sub: member },
  }) as unknown as Promise<{ items: TaskRow[] }>

const orient = () =>
  handler({
    typeName: 'Query',
    fieldName: 'orient',
    arguments: {},
    identity: { sub: member },
  }) as unknown as Promise<{
    myTasks: { items: TaskRow[] }
    agentQueue: { items: TaskRow[] }
  }>

/**
 * A task somebody is holding, through the calls that really produce one.
 *
 * Captured, clarified into the offer, then claimed: `claim_task` is what writes
 * a `user:` tag in production, and a fixture that wrote one itself would be
 * asserting against a shape no caller can reach. The clarification is not a
 * detour either — `createObject` refuses a task that is `next` and offered, so
 * these three calls are the whole route a takeable task exists by.
 */
const aHeldTask = async (title: string, extraTags: string[] = []) => {
  const task = await call('createObject', {
    kind: 'task',
    title,
    content: '',
    status: 'inbox',
    tags: ['context:agent', ...extraTags],
  })
  await call('clarifyTask', {
    objectId: task.objectId,
    status: 'next',
    criteria: `what would finish "${title}"`,
    forAgent: true,
  })
  await call('claimTask', { objectId: task.objectId })
  const held = await read(task.objectId)
  expect(held.tags).toContain(addressedTag(member))
  return task
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(env)
  ;({ handler } = (await import('./handler')) as never)

  for (const memberId of [member, other]) {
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

describe.skipIf(!available)('complete_task says who finished it', () => {
  it('releases the hold and signs the task', async () => {
    const task = await aHeldTask('written up by whoever took it')

    await call('completeTask', { objectId: task.objectId, note: 'written up' })

    const closed = await read(task.objectId)
    expect(closed.status).toBe('done')
    expect(closed.tags).not.toContain(addressedTag(member))
    expect(closed.tags).toContain(finishedByTag(member))
  })

  it('signs the member who finished it, not the one who was holding it', async () => {
    const task = await aHeldTask('taken by one, finished by another')

    await as(other)('completeTask', { objectId: task.objectId })

    const closed = await read(task.objectId)
    expect(closed.tags).not.toContain(addressedTag(member))
    expect(closed.tags).toContain(finishedByTag(other))
    expect(closed.tags).not.toContain(finishedByTag(member))
  })
})

/**
 * The route the task screen saves through, which is the one that leaked.
 *
 * The MCP `update_object` refuses `status` outright, so this generic mutation
 * is reached from the web UI and from raw GraphQL — and until now it was the
 * only way a task arrived at `done` still addressed to somebody.
 */
describe.skipIf(!available)('finishing a task from the detail screen', () => {
  it('releases the hold and signs it, exactly as complete_task does', async () => {
    const task = await aHeldTask('finished from the screen')
    const before = await read(task.objectId)

    await call('updateObject', {
      objectId: task.objectId,
      expectedRevisionId: before.currentRevisionId,
      status: 'done',
    })

    const closed = await read(task.objectId)
    expect(closed.status).toBe('done')
    expect(closed.tags).not.toContain(addressedTag(member))
    expect(closed.tags).toContain(finishedByTag(member))
  })

  it('does not sign a task that was already finished to whoever edits it next', async () => {
    // The signature is written on the way into `done`. A title corrected
    // afterwards would otherwise hand the work to whoever last touched it.
    const task = await aHeldTask('finished once, edited later')
    await call('completeTask', { objectId: task.objectId })

    const closed = await read(task.objectId)
    await as(other)('updateObject', {
      objectId: task.objectId,
      expectedRevisionId: closed.currentRevisionId,
      title: 'finished once, edited later (spelling)',
      status: 'done',
    })

    const edited = await read(task.objectId)
    expect(edited.tags).toContain(finishedByTag(member))
    expect(edited.tags).not.toContain(finishedByTag(other))
  })

  it('refuses to move a task out of done, as the task tools already did', async () => {
    const task = await aHeldTask('finished, and not to be reopened here')
    await call('completeTask', { objectId: task.objectId })
    const closed = await read(task.objectId)

    await expect(
      call('updateObject', {
        objectId: task.objectId,
        expectedRevisionId: closed.currentRevisionId,
        status: 'next',
      }),
    ).rejects.toThrow(/already done/)

    // Refused before anything was written, rather than half-applied.
    const after = await read(task.objectId)
    expect(after.status).toBe('done')
    expect(after.currentRevisionId).toBe(closed.currentRevisionId)
  })

  it('still lets a finished task be corrected while it stays finished', async () => {
    const task = await aHeldTask('finished with a typo')
    await call('completeTask', { objectId: task.objectId })
    const closed = await read(task.objectId)

    await call('updateObject', {
      objectId: task.objectId,
      expectedRevisionId: closed.currentRevisionId,
      title: 'finished without a typo',
      status: 'done',
    })

    expect((await read(task.objectId)).status).toBe('done')
  })
})

describe.skipIf(!available)('what the signature is and is not read by', () => {
  it('answers what this member finished', async () => {
    const task = await aHeldTask('the one to find again')
    await call('completeTask', { objectId: task.objectId })

    const found = await list({ tags: [finishedByTag(member)] })
    expect(found.items.map((row) => row.objectId)).toContain(task.objectId)
    expect(found.items.find((row) => row.objectId === task.objectId)?.status).toBe('done')
  })

  it('answers it to a caller that was never told its own member id', async () => {
    // Which is every agent. `finished` is the server building the same tag the
    // test above spells out — without it the signature answers only to whoever
    // can look a member id up, and half of what it is for is gone.
    const task = await aHeldTask('found without knowing who I am')
    await call('completeTask', { objectId: task.objectId })

    const found = await list({ finished: true })
    expect(found.items.map((row) => row.objectId)).toContain(task.objectId)
  })

  it('answers only what this member finished, not what another did', async () => {
    const mine = await aHeldTask('finished by me')
    const theirs = await aHeldTask('finished by them')
    await call('completeTask', { objectId: mine.objectId })
    await as(other)('completeTask', { objectId: theirs.objectId })

    const found = await list({ finished: true })
    expect(found.items.map((row) => row.objectId)).toContain(mine.objectId)
    expect(found.items.map((row) => row.objectId)).not.toContain(theirs.objectId)
  })

  it('narrows by the tags it is given as well, rather than replacing them', async () => {
    const here = await aHeldTask('finished, and about this', ['project:somewhere'])
    const elsewhere = await aHeldTask('finished, and about nothing in particular')
    await call('completeTask', { objectId: here.objectId })
    await call('completeTask', { objectId: elsewhere.objectId })

    const found = await list({ finished: true, tags: ['project:somewhere'] })
    expect(found.items.map((row) => row.objectId)).toEqual([here.objectId])
  })

  it('refuses finished beside mine rather than answering with nothing', async () => {
    // Finishing releases the address, so the two can never both be true. An
    // empty page would read as "you have finished none of your tasks".
    await expect(list({ finished: true, mine: true })).rejects.toThrow(
      /finished cannot be combined with mine/,
    )
  })

  it('still refuses a call that names no drive at all', async () => {
    await expect(list({})).rejects.toThrow(/mine: true, or finished: true/)
  })

  it('leaves what the member owes, which is what the hold was in the way of', async () => {
    // The symptom, stated as the query that showed it: `mine` with no status
    // returns every state, so a finished task that kept its holder sat in this
    // answer forever.
    const task = await aHeldTask('owed until it was finished')
    expect((await list({ mine: true })).items.map((row) => row.objectId)).toContain(task.objectId)

    await call('completeTask', { objectId: task.objectId })

    expect((await list({ mine: true })).items.map((row) => row.objectId)).not.toContain(
      task.objectId,
    )
  })

  it('drives neither the owed list nor the offer to agents', async () => {
    const task = await aHeldTask('gone from both lists')
    await call('completeTask', { objectId: task.objectId })

    const { myTasks, agentQueue } = await orient()
    expect(myTasks.items.map((row) => row.objectId)).not.toContain(task.objectId)
    expect(agentQueue.items.map((row) => row.objectId)).not.toContain(task.objectId)
  })
})

/**
 * What the signature costs, against the budget that bounds the transaction.
 *
 * It takes the slot the released hold gives up, so a task carrying the maximum
 * can still be finished. Naming evidence as well asks for one slot more than
 * the task has, and is refused rather than silently trimmed — the tag count is
 * what keeps the write inside `TransactWriteItems`' hundred actions.
 */
describe.skipIf(!available)('a task carrying as many tags as it may', () => {
  /** Filled to the cap once claimed: fillers, `context:agent`, `userId:`, `user:`. */
  const brimming = (marker: string) =>
    Array.from({ length: MAX_TAGS_PER_OBJECT - 3 }, (_, i) => `topic:${marker}-${i}`)

  it('is finished without asking for a slot it does not have', async () => {
    const task = await aHeldTask('at the budget', brimming('budget'))
    const held = await read(task.objectId)
    expect(held.tags).toHaveLength(MAX_TAGS_PER_OBJECT)

    await call('completeTask', { objectId: task.objectId })

    const closed = await read(task.objectId)
    expect(closed.tags).toContain(finishedByTag(member))
    expect(closed.tags).toHaveLength(MAX_TAGS_PER_OBJECT)
  })

  it('is refused when evidence would need one more, and stays open', async () => {
    const task = await aHeldTask('at the budget, with something to point at', brimming('evidence'))
    const finding = await call('createObject', {
      kind: 'note',
      title: 'what came of it',
      content: 'the conclusion',
    })

    // Both ways out, named. The generic cap refusal says the number and stops,
    // which leaves a caller that used to be able to do this with nowhere to go.
    await expect(
      call('completeTask', { objectId: task.objectId, evidence: finding.objectId }),
    ).rejects.toThrow(/close it without evidence and add the link with retag, or retag a tag away/)

    const still = await read(task.objectId)
    expect(still.status).toBe('next')
    expect(still.tags).not.toContain(linkTag(finding.objectId))
  })
})

/**
 * The one task that could never be signed: the one that was born `done`.
 *
 * `finishedBy:` is written on the way *into* `done`, and every route back out
 * is closed, so a task created there had no way in and no way round. Writing
 * finished work down after the fact is a legitimate thing to do — what was
 * wrong was that the record of it stayed outside the query the namespace
 * exists to answer, for good.
 */
describe.skipIf(!available)('a task created as already done', () => {
  const create = (args: Record<string, unknown>, actor = member) =>
    as(actor)('createObject', { kind: 'task', content: '', ...args })

  it('is signed by whoever wrote it down, and answers list_tasks(finished)', async () => {
    const task = await create({ title: 'done before it was written down', status: 'done' })

    const after = await read(task.objectId)
    expect(after.status).toBe('done')
    expect(after.tags).toContain(finishedByTag(member))

    const finished = await list({ finished: true })
    expect(finished.items.map((row) => row.objectId)).toContain(task.objectId)
  })

  it('signs the writer, not whoever the tags addressed it to', async () => {
    // `user:` is what a member is shown as owing, and a task that is over is
    // owed by nobody. Every other route to `done` releases the address in the
    // same move as it signs; arriving there has to leave the same shape rather
    // than one that sits in somebody's owed list forever.
    const task = await create({
      title: 'written down against somebody else',
      status: 'done',
      tags: [addressedTag(other)],
    })

    const after = await read(task.objectId)
    expect(after.tags).not.toContain(addressedTag(other))
    expect(after.tags).toContain(finishedByTag(member))
  })

  it('releases a hold however the caller spelled it', async () => {
    /*
     * The order the release and the normalisation happen in, which was wrong.
     *
     * `finishedTags` drops `user:` tags as they are stored. Handed what a
     * caller typed, ` User:member-1 ` walked straight past the release and was
     * *then* normalised into `user:member-1` by the tag merge — so the task was
     * signed, and sat in that member's owed list for good, which is the one
     * thing splitting the two namespaces was for.
     */
    const task = await create({
      title: 'written down against a shouted address',
      status: 'done',
      tags: [` User:${member} `, ' Context:Somewhere '],
    })

    const after = await read(task.objectId)
    expect(after.tags).not.toContain(addressedTag(member))
    expect(after.tags).toContain(finishedByTag(member))
    // The tag that was not an address is still normalised and still there:
    // what changed is the order, not what normalisation does.
    expect(after.tags).toContain('context:somewhere')

    const owed = await list({ mine: true })
    expect(owed.items.map((row) => row.objectId)).not.toContain(task.objectId)
  })

  it('leaves a task that is not done unsigned', async () => {
    const task = await create({ title: 'still to do', status: 'next' })
    expect((await read(task.objectId)).tags).not.toContain(finishedByTag(member))
  })
})

/**
 * The same order, on the door the task screen saves through.
 *
 * `updateObject` builds its tags the same way and had the same hole: an address
 * spelled any other way survived the release and became one afterwards.
 */
describe.skipIf(!available)('finishing through the generic update with a shouted address', () => {
  it('releases it there too', async () => {
    const task = await aHeldTask('finished from the screen, against a shouted address')
    const before = await read(task.objectId)

    await call('updateObject', {
      objectId: task.objectId,
      expectedRevisionId: before.currentRevisionId,
      status: 'done',
      tags: [` User:${other} `, 'context:agent'],
    })

    const closed = await read(task.objectId)
    expect(closed.tags).not.toContain(addressedTag(other))
    expect(closed.tags).not.toContain(addressedTag(member))
    expect(closed.tags).toContain(finishedByTag(member))
  })
})
