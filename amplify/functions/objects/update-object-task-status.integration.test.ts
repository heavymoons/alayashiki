import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * `updateObject`'s generic status/dueAt path, against the real resolver.
 *
 * The MCP `update_object` tool refuses `status` and `dueAt` (see
 * `mcp/update-object-guard.test.ts`), because they duplicate `claim_task`,
 * `complete_task`, `block_task` and `clarify_task` without those tools'
 * holder checks. That guard lives entirely in the MCP tool layer — this
 * resolver was deliberately left untouched, because the web UI and any other
 * GraphQL caller still update a task's status through this same generic
 * mutation. This is the regression check for that: the resolver still moves
 * a task's status exactly as it did before the MCP-side guard existed.
 */
const suffix = `uots${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler

const member = 'member-1'

const call = (fieldName: string, args: Record<string, unknown>) =>
  handler({
    typeName: 'Mutation',
    fieldName,
    arguments: args,
    identity: { sub: member },
  }) as unknown as Promise<{ objectId: string; revisionId: string; status?: string }>

const read = (objectId: string) =>
  handler({
    typeName: 'Query',
    fieldName: 'readObject',
    arguments: { objectId },
    identity: { sub: member },
  }) as unknown as Promise<{
    status?: string
    dueAt?: string
    content?: string
    currentRevisionId: string
  }>

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(env)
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
}, 60_000)

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
})

describe.skipIf(!available)('updateObject still carries a task through status and dueAt', () => {
  it('changes status when called directly against the resolver, as the web UI does', async () => {
    const task = await call('createObject', { kind: 'task', title: 'from the web UI', content: '', status: 'inbox' })

    await call('updateObject', {
      objectId: task.objectId,
      expectedRevisionId: task.revisionId,
      status: 'next',
    })
    expect((await read(task.objectId)).status).toBe('next')
  })

  it('also still accepts dueAt through the same generic path', async () => {
    const task = await call('createObject', { kind: 'task', title: 'needs a date', content: '', status: 'next' })

    await call('updateObject', {
      objectId: task.objectId,
      expectedRevisionId: task.revisionId,
      dueAt: '2026-09-10',
    })
    expect((await read(task.objectId)).dueAt).toBe('2026-09-10')
  })
})

/**
 * What the task screen could not do until it had a detail to do it in.
 *
 * A task was created with a title and a date and nothing else: `createObject`
 * was called without `content`, and there was no way to open one afterwards, so
 * no task written from the web ever had a body. A date could be set at creation
 * and never changed, because the only write the screen made re-sent whatever
 * date was already there. Both go through this same generic mutation, so both
 * are checked against the resolver rather than against the screen.
 */
describe.skipIf(!available)('a task edited after it was created', () => {
  it('takes a body written after creation, and reads it back', async () => {
    const task = await call('createObject', {
      kind: 'task',
      title: 'captured with nothing in it',
      status: 'inbox',
    })
    expect((await read(task.objectId)).content).toBe('')

    await call('updateObject', {
      objectId: task.objectId,
      expectedRevisionId: task.revisionId,
      content: 'what this is actually about',
    })
    expect((await read(task.objectId)).content).toBe('what this is actually about')
  })

  it('takes a due date on a task that was created without one', async () => {
    const task = await call('createObject', {
      kind: 'task',
      title: 'no date when it was written down',
      content: '',
      status: 'next',
    })
    expect((await read(task.objectId)).dueAt).toBeUndefined()

    await call('updateObject', {
      objectId: task.objectId,
      expectedRevisionId: task.revisionId,
      dueAt: '2026-09-02T00:00:00.000Z',
    })
    expect((await read(task.objectId)).dueAt).toBe('2026-09-02T00:00:00.000Z')
  })

  it('changes a due date that was already set', async () => {
    const task = await call('createObject', {
      kind: 'task',
      title: 'a date that moved',
      content: '',
      status: 'next',
      dueAt: '2026-09-02T00:00:00.000Z',
    })

    const first = await read(task.objectId)
    await call('updateObject', {
      objectId: task.objectId,
      expectedRevisionId: first.currentRevisionId,
      dueAt: '2026-09-09T00:00:00.000Z',
    })
    expect((await read(task.objectId)).dueAt).toBe('2026-09-09T00:00:00.000Z')
  })

  it('carries title, body, date and state in one write, as the detail saves them', async () => {
    const task = await call('createObject', {
      kind: 'task',
      title: 'everything at once',
      content: '',
      status: 'inbox',
    })

    await call('updateObject', {
      objectId: task.objectId,
      expectedRevisionId: task.revisionId,
      title: 'renamed while being decided about',
      content: 'and given a body',
      dueAt: '2026-10-01T00:00:00.000Z',
      status: 'scheduled',
    })

    const after = await read(task.objectId)
    expect(after.status).toBe('scheduled')
    expect(after.dueAt).toBe('2026-10-01T00:00:00.000Z')
    expect(after.content).toBe('and given a body')
  })
})
