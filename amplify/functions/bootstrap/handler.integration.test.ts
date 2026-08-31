import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The sign-up path, against a real DynamoDB.
 *
 * These are the rules unit tests cannot reach: a conditional write that decides
 * who becomes the administrator, and a transaction that refuses to create a
 * member without an approval to consume. Both are about what happens when two
 * things arrive at once, which is exactly what a mock would be free to get
 * wrong.
 */
const suffix = `boot${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)

let handler: (event: unknown) => Promise<{ outcome: string }>

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(tableEnvironment(suffix))
  // Imported after the environment is set: the handler builds its client at
  // module scope, as it does in Lambda.
  ;({ handler } = (await import('./handler')) as never)
}, 60_000)

afterAll(async () => {
  if (available) await dropTables(client, suffix)
})

const call = (fieldName: string, args: Record<string, unknown>) =>
  handler({ typeName: 'Mutation', fieldName, arguments: args })

describe.skipIf(!available)('the bootstrap claim', () => {
  it('lets exactly one of two simultaneous first sign-ups through', async () => {
    // Reading `Member` and deciding on the result would let both pass: this is
    // the conditional write that makes the decision, so the race is the test.
    const [first, second] = await Promise.all([
      call('claimBootstrap', { userName: 'alice' }),
      call('claimBootstrap', { userName: 'bob' }),
    ])
    const outcomes = [first.outcome, second.outcome].sort()
    expect(outcomes).toEqual(['declined', 'reserved'])
  })

  it('refuses a confirmation that does not hold the reservation', async () => {
    const holder = await db.send(
      new GetCommand({ TableName: tableName('Bootstrap', suffix), Key: { pk: 'bootstrap' } }),
    )
    const other = holder.Item?.claimedBy === 'alice' ? 'bob' : 'alice'

    // A delayed confirmation from the sign-up that lost must not complete
    // somebody else's reservation.
    const result = await call('completeBootstrap', {
      userName: other,
      memberId: 'member-other',
      email: 'other@example.com',
    })
    expect(result.outcome).toBe('declined')
  })

  it('creates the workspace, the first admin and the root in one go', async () => {
    const holder = await db.send(
      new GetCommand({ TableName: tableName('Bootstrap', suffix), Key: { pk: 'bootstrap' } }),
    )
    const userName = String(holder.Item?.claimedBy)

    const result = await call('completeBootstrap', {
      userName,
      memberId: 'member-admin',
      email: 'admin@example.com',
    })
    expect(result.outcome).toBe('completed')

    const workspace = await db.send(
      new GetCommand({
        TableName: tableName('Workspace', suffix),
        Key: { workspaceId: WORKSPACE_ID },
      }),
    )
    expect(workspace.Item?.adminCount).toBe(1)

    // The root is three rows. One with a missing FileFacet passes the parent
    // check and then fails the child counter update forever.
    const [object, facet] = await Promise.all([
      db.send(
        new GetCommand({
          TableName: tableName('Object', suffix),
          Key: { workspaceId: WORKSPACE_ID, objectId: 'root' },
        }),
      ),
      db.send(
        new GetCommand({
          TableName: tableName('FileFacet', suffix),
          Key: { workspaceId: WORKSPACE_ID, objectId: 'root' },
        }),
      ),
    ])
    expect(object.Item?.kind).toBe('directory')
    expect(facet.Item?.childCount).toBe(0)
    // The root is absent from every parent listing: giving it a parent key
    // would put it among its own children.
    expect(facet.Item?.parentNamePk).toBeUndefined()
  })

  it('closes the claim permanently once it has completed', async () => {
    const result = await call('claimBootstrap', { userName: 'carol' })
    expect(result.outcome).toBe('declined')
  })
})

describe.skipIf(!available)('admission after bootstrap', () => {
  it('creates nothing for a confirmation nobody approved', async () => {
    // The hole this closes: a stale confirmation from a lapsed claimant used to
    // arrive after the workspace existed and become an ordinary member.
    const result = await call('createApprovedMember', {
      memberId: 'member-uninvited',
      userName: 'uninvited',
      email: 'uninvited@example.com',
    })
    expect(result.outcome).toBe('noop')

    const member = await db.send(
      new GetCommand({
        TableName: tableName('Member', suffix),
        Key: { workspaceId: WORKSPACE_ID, memberId: 'member-uninvited' },
      }),
    )
    expect(member.Item).toBeUndefined()
  })

  it('admits someone an administrator approved, and consumes the approval', async () => {
    await db.send(
      new PutCommand({
        TableName: tableName('Approval', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          username: 'invited',
          approvedByActorId: 'member-admin',
          approvedAt: new Date().toISOString(),
        },
      }),
    )

    const first = await call('createApprovedMember', {
      memberId: 'member-invited',
      userName: 'invited',
      email: 'invited@example.com',
    })
    expect(first.outcome).toBe('created')

    // One approval admits one person, once: the row is gone, so a repeat finds
    // nothing to consume.
    const again = await call('createApprovedMember', {
      memberId: 'member-invited-again',
      userName: 'invited',
      email: 'invited@example.com',
    })
    expect(again.outcome).toBe('noop')
  })
})
