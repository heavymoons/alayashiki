import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { linkTag } from '../../shared/keys'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Who holds a task, what state it is in, and what those two together allow.
 *
 * None of it is provable against a fixture. Every guard here reads rows a
 * previous call wrote — the status a task was left in, the address a claim
 * put on it — and a hand-built row would be standing in for exactly the
 * agreement being tested. So the tasks are created, claimed and finished
 * through the resolver, against a real table.
 */
const suffix = `hold${Date.now()}`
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

/**
 * A task offered to agents, made the only way one can be made.
 *
 * `createObject` refuses `context:agent` outside `inbox`, because what would
 * finish a task is written by `clarify_task` and by nothing else — so these
 * are captured and then clarified rather than conjured in a single call. That
 * is not a detour around the guard: it is the route agents take, and a helper
 * that skipped it would be standing in for the step the guard exists to force.
 *
 * `waiting` has no clarification of its own — that is `block_task`, which also
 * says who was asked — so it is reached by clarifying and then blocking.
 */
const anOffer = async (title: string, status = 'next', tags: string[] = []) => {
  const task = await aTask(title, 'inbox', ['context:agent', ...tags])
  if (status === 'inbox') return task
  await call('clarifyTask', {
    objectId: task.objectId,
    status: status === 'waiting' ? 'next' : status,
    criteria: `what would finish "${title}", said by whoever offered it`,
    forAgent: true,
    ...(status === 'scheduled' ? { dueAt: '2026-12-24T00:00:00.000Z' } : {}),
  })
  if (status === 'waiting') await call('blockTask', { objectId: task.objectId })
  return task
}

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

describe.skipIf(!available)('what claim_task will and will not take', () => {
  it('takes a task that is offered, actionable and unheld', async () => {
    const task = await anOffer('there to be taken')
    const claimed = await call('claimTask', { objectId: task.objectId })
    expect(claimed.status).toBe('next')
    expect((await read(task.objectId)).tags).toContain(`user:${me}`)
  })

  it('refuses every state but next, whatever the tags say', async () => {
    // The hole: the guard read the tags and never the status, so a captured
    // line tagged for agents could be taken straight out of inbox — skipping
    // the one step where somebody says what it is.
    for (const status of ['inbox', 'scheduled', 'someday', 'waiting']) {
      const task = await anOffer(`offered but ${status}`, status)
      await expect(call('claimTask', { objectId: task.objectId })).rejects.toThrow(
        status === 'inbox' ? /clarify_task/ : new RegExp(`${status}, not next`),
      )
      const after = await read(task.objectId)
      expect(after.status).toBe(status)
      expect(after.tags).not.toContain(`user:${me}`)
    }
  })

  it('still refuses what was never offered, and what somebody else holds', async () => {
    const unoffered = await aTask('written by a person for themselves', 'next')
    await expect(call('claimTask', { objectId: unoffered.objectId })).rejects.toThrow(
      /context:agent/,
    )

    const held = await anOffer('somebody else has it')
    await call('claimTask', { objectId: held.objectId }, other)
    await expect(call('claimTask', { objectId: held.objectId })).rejects.toThrow(
      /held by member-2/,
    )
  })
})

describe.skipIf(!available)('finishing a task that is already finished', () => {
  it('is refused, so one closing does not become two', async () => {
    const task = await anOffer('closed once')
    const first = await call('createObject', { kind: 'note', title: 'what came of it' })
    const second = await call('createObject', { kind: 'note', title: 'something else' })

    await call('completeTask', { objectId: task.objectId, evidence: first.objectId })
    await expect(
      call('completeTask', { objectId: task.objectId, evidence: second.objectId }),
    ).rejects.toThrow(/already done/)

    // Two `objectId:` tags would say the task closed against two different
    // things, with nothing to say which closing was the real one.
    const after = await read(task.objectId)
    expect(after.tags).toContain(linkTag(first.objectId))
    expect(after.tags).not.toContain(linkTag(second.objectId))
    expect(after.tags.filter((tag) => tag.startsWith('objectId:'))).toHaveLength(1)
  })
})

describe.skipIf(!available)('a task that stopped on somebody\'s answer', () => {
  type Orientation = { agentQueue: { items: { objectId: string }[] } }

  it('is not offered again to the next session that looks', async () => {
    // The whole of what block_task is for: an agent that stops has to be able
    // to say so without the task looking as though it is still moving. Called
    // with no waitingOn it simply waits — which releases the address, and an
    // unheld task offered to agents is precisely the shape the agent queue
    // drives on. Only the status keeps it out, so this walks the real route
    // rather than trusting that it does.
    const task = await anOffer('stopped on a question')
    await call('claimTask', { objectId: task.objectId })
    await call('blockTask', { objectId: task.objectId, note: 'which of the two did you mean?' })

    const blocked = await read(task.objectId)
    expect(blocked.status).toBe('waiting')
    // Nobody holds it: waitingOn was left out, so it is addressed to no one.
    expect(blocked.tags.filter((tag) => tag.startsWith('user:'))).toEqual([])
    expect(blocked.tags).toContain('context:agent')

    const orientation = (await query('orient', {})) as unknown as Orientation
    expect(orientation.agentQueue.items.map((row) => row.objectId)).not.toContain(task.objectId)

    // And is refused if a session reaches for it anyway.
    await expect(call('claimTask', { objectId: task.objectId })).rejects.toThrow(
      /waiting, not next/,
    )
  })

  it('cannot be a finished task, made unfinished by asking about it', async () => {
    // The third transition out of done, left behind when the other two closed
    // it: this would reopen work that already recorded what came of it, and
    // address it to somebody who was never asked anything.
    const task = await anOffer('finished, then queried')
    await call('completeTask', { objectId: task.objectId, note: 'done' })

    await expect(
      call('blockTask', { objectId: task.objectId, waitingOn: other, note: 'about this' }),
    ).rejects.toThrow(/already done/)

    const after = await read(task.objectId)
    expect(after.status).toBe('done')
    expect(after.tags).not.toContain(`user:${other}`)
  })
})

describe.skipIf(!available)('what orientation says about who holds what', () => {
  type OrientTask = { objectId: string; holders?: string[]; availability?: string }
  type Orientation = {
    myTasks: { items: OrientTask[] }
    agentQueue: { items: OrientTask[] }
    inbox: { items: OrientTask[] }
  }

  it('names the holder and what the caller may do, on every list it returns', async () => {
    const mine = await anOffer('taken by the caller')
    await call('claimTask', { objectId: mine.objectId })
    const offered = await anOffer('nobody has taken this')
    await aTask('still undecided')

    const orientation = (await query('orient', {})) as unknown as Orientation

    const held = orientation.myTasks.items.find((row) => row.objectId === mine.objectId)
    expect(held?.holders).toEqual([me])
    expect(held?.availability).toBe('heldBySelf')

    // The one list that invites a claim has to be able to say so, and an empty
    // holders here means nobody holds it rather than that orient did not look.
    const free = orientation.agentQueue.items.find((row) => row.objectId === offered.objectId)
    expect(free?.holders).toEqual([])
    expect(free?.availability).toBe('available')

    // The inbox shows the longest-waiting few rather than the newest, so this
    // asks about the rows it did return: every one of them is a captured line
    // nobody has decided about, and that is what the field has to say.
    expect(orientation.inbox.items.length).toBeGreaterThan(0)
    for (const row of orientation.inbox.items) {
      expect(row.availability).toBe('needsClarification')
    }
  })

  it('calls the same task somebody else\'s when somebody else has it', async () => {
    const task = await anOffer('theirs, not yours')
    await call('claimTask', { objectId: task.objectId }, other)

    const theirs = (await query('listTasksByTag', {
      tags: ['context:agent'],
      status: 'next',
    })) as unknown as { items: OrientTask[] }
    const row = theirs.items.find((item) => item.objectId === task.objectId)
    expect(row?.holders).toEqual([other])
    expect(row?.availability).toBe('heldByOther')
  })
})
