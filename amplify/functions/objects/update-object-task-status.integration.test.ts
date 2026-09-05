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
  }) as unknown as Promise<{ status?: string; dueAt?: string }>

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
