import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { MAX_WORKSPACE_DESCRIPTION_BYTES, WORKSPACE_ID } from '../../shared/constants'
import { MAX_PROJECT_SCOPE } from '../../shared/decisions'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * What an admin is allowed to save, on the path that actually saves it.
 *
 * The rule is unit-tested where it lives. This is about the write path reaching
 * it at all: a limit that only the pure function enforces is a limit a resolver
 * can stop calling, and the row that got in would then be one every agent
 * session is refused a scope for.
 */
const suffix = `ws${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler

const admin = 'member-admin'

const describeIt = (args: Record<string, unknown>) =>
  handler({
    typeName: 'Mutation',
    fieldName: 'describeWorkspace',
    arguments: args,
    identity: { sub: admin },
  })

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
        memberId: admin,
        role: 'admin',
        status: 'active',
        createdAt: 'now',
        updatedAt: 'now',
      },
    }),
  )
}, 180_000)

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
})

describe.skipIf(!available)('describing a workspace', () => {
  it('saves a description that fits what every session is handed', async () => {
    const identity = await describeIt({
      label: 'acme-b',
      purpose: 'project',
      projectScope: ['acme-b', 'acme-c'],
    })
    expect(identity.projectScope).toEqual(['acme-b', 'acme-c'])
    expect(typeof identity.workspaceRef).toBe('string')
  })

  it('refuses one that does not, rather than storing a scope nobody can be shown', async () => {
    const scope = Array.from({ length: MAX_PROJECT_SCOPE }, (_, i) => `${i}-${'x'.repeat(60)}`)
    await expect(
      describeIt({ label: 'acme-b', purpose: 'project', projectScope: scope }),
    ).rejects.toThrow(new RegExp(String(MAX_WORKSPACE_DESCRIPTION_BYTES)))
  })

  it('leaves what was already saved alone when it refuses', async () => {
    // All three fields are written together, so a refusal that had already
    // half-applied would leave a purpose and a scope nobody chose as a pair.
    const identity = await handler({
      typeName: 'Query',
      fieldName: 'readWorkspaceIdentity',
      arguments: {},
      identity: { sub: admin },
    })
    expect(identity.projectScope).toEqual(['acme-b', 'acme-c'])
  })
})
