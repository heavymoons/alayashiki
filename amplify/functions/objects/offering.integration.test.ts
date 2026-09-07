import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { CRITERIA_CLOSE, CRITERIA_OPEN } from '../../shared/decisions'
import { addressedTag } from '../../shared/keys'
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
  it('is refused in every state but inbox, and writes nothing', async () => {
    // Driven on a probe of its own rather than on `context:agent`, so that what
    // the rest of this file legitimately creates cannot make the assertion
    // pass or fail for a reason that has nothing to do with it.
    const probe = 'project:refused-probe'
    for (const status of ['next', 'waiting', 'scheduled', 'someday']) {
      await expect(
        create({
          title: `offered straight into ${status}`,
          status,
          tags: ['context:agent', probe],
        }),
      ).rejects.toThrow(/clarify_task/)
    }

    expect((await list({ tags: [probe] })).items).toEqual([])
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

  it('tells a finished one to drop the tag, not to go and be clarified', async () => {
    // The same rule, said in the terms of the status it met. Routing a finished
    // task through a clarification it is past would be advice nobody can take.
    const reason = await create({
      title: 'written down after the fact, and offered',
      status: 'done',
      tags: ['context:agent'],
    }).then(
      () => '',
      (error: Error) => error.message,
    )
    expect(reason).toContain('nothing left in it for anybody to take')
    expect(reason).not.toContain('clarify_task')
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
