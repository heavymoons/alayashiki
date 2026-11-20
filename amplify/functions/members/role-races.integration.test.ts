import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { pool } from '../../testing/cognito'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Two administrators acting at the same time, which is the only thing the
 * membership conditions were ever written for.
 *
 * `adminCount > 1` cannot be reached by one caller: `requireAdmin` reads the
 * caller's own row, so while one administrator is left the only demotion or ban
 * of them is their own, and a check above the transaction refuses that first.
 * Everything below therefore needs two callers whose reads overlap — and an
 * overlap is not something a test can assert after the fact, because afterwards
 * the rows agree whichever order they went in. So the call under test goes
 * through a proxy, and the other administrator acts inside the gap between its
 * read and its write.
 *
 * The first two are the bug this file was opened for. A ban decided whether to
 * decrement from a role it read *before* its transaction, while the transaction
 * asked only that the member still be active. Promote in that gap and an
 * administrator is banned uncounted; demote in it and an ordinary member is
 * banned and counted anyway. Either way `adminCount` stops matching the number
 * of administrators, and every refusal in this file rests on that number.
 */
vi.mock('@aws-sdk/client-cognito-identity-provider', async () =>
  (await import('../../testing/cognito')).cognitoModule,
)

const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)

type Handler = (event: unknown) => Promise<Record<string, unknown>>

/**
 * The handlers, reaching the database through the proxy.
 *
 * Every request they make goes through it, including the ones the hook itself
 * causes — which is why the hook clears itself before acting and arms itself
 * again afterwards rather than trying to recognise its own traffic. The test's
 * own client is built with the endpoint named outright, so setting up and
 * reading back never passes the hook at all.
 */
let members: Handler
let bootstrap: Handler
let proxy: DdbProxy

const founder = 'founder-sub'
const second = 'second-sub'
const target = 'target-sub'

const suffix = `roles${Date.now()}`

const on = (handler: Handler) => (fieldName: string, args: Record<string, unknown>, sub: string) =>
  handler({ typeName: 'Mutation', fieldName, arguments: args, identity: { sub } })

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise
    return 'it was allowed'
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** Somebody who signed up and confirmed their code, approved by an administrator. */
const admit = async (memberId: string): Promise<void> => {
  const user = pool.users.get(memberId) ?? pool.add(memberId)
  await on(members)('approveMember', { username: user.username, email: user.email }, founder)
}

/**
 * The rows every test starts without.
 *
 * One set of tables for the file, emptied between tests rather than dropped and
 * built again: these run beside the rest of the integration suite against one
 * DynamoDB Local, and creating twenty tables per test is load the other suites
 * pay for in timeouts. Deleted through the client that names its endpoint
 * outright, so the clearing never reaches the hook.
 */
const CLEARED: [string, string[]][] = [
  ['Bootstrap', ['pk']],
  ['Workspace', ['workspaceId']],
  ['Member', ['workspaceId', 'memberId']],
  ['MembershipEvent', ['workspaceId', 'eventSk']],
  ['ApiKey', ['tokenHash']],
]

const wipe = async (): Promise<void> => {
  for (const [model, keys] of CLEARED) {
    const { Items } = await db.send(new ScanCommand({ TableName: tableName(model, suffix) }))
    for (const item of Items ?? []) {
      await db.send(
        new DeleteCommand({
          TableName: tableName(model, suffix),
          Key: Object.fromEntries(keys.map((key) => [key, item[key]])),
        }),
      )
    }
  }
}

type Row = { memberId: string; role: string; status: string }

const state = async () => {
  const { Items } = await db.send(new ScanCommand({ TableName: tableName('Member', suffix) }))
  const rows = (Items ?? []) as Row[]
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('Workspace', suffix),
      Key: { workspaceId: WORKSPACE_ID },
      ConsistentRead: true,
    }),
  )
  return {
    adminCount: Number(Item?.adminCount),
    activeAdmins: rows
      .filter((row) => row.role === 'admin' && row.status === 'active')
      .map((row) => row.memberId)
      .sort(),
    of: (memberId: string) => rows.find((row) => row.memberId === memberId),
  }
}

const events = async (targetMemberId: string): Promise<string[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: tableName('MembershipEvent', suffix),
      KeyConditionExpression: 'workspaceId = :ws',
      ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
    }),
  )
  return (Items ?? [])
    .filter((item) => String(item.targetMemberId) === targetMemberId)
    .map((item) => String(item.action))
}

/**
 * Runs `interleave` inside the gap of the nth membership transaction to arrive.
 *
 * Answers with a counter of how many of those transactions the call under test
 * sent, which is how a retry is told from a single attempt: both end with the
 * same rows, and only the number of times the transaction was tried separates
 * a handler that read the role again from one that gave up.
 */
const interleaveOn = (
  when: (attempt: number) => boolean,
  interleave: (attempt: number) => Promise<unknown>,
): { transactions: number } => {
  const seen = { transactions: 0 }
  proxy.onRequest = async (event) => {
    if (event.operation !== 'TransactWriteItems') return
    if (!event.transactTables?.includes(tableName('Member', suffix))) return
    seen.transactions += 1
    if (!when(seen.transactions)) return
    // Cleared while the other administrator acts, and armed again afterwards.
    // Their calls go through this proxy too, so a hook left in place would fire
    // on the very requests it is making — and a later attempt by the call under
    // test still has to be seen.
    const armed = proxy.onRequest
    proxy.onRequest = undefined
    await interleave(seen.transactions)
    proxy.onRequest = armed
  }
  return seen
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(tableEnvironment(suffix))
  process.env.USER_POOL_ID = 'local-pool'
  // Before the import, and left there: the SDK reads this when it sends rather
  // than when the client is built, so putting it back afterwards would send
  // every request straight past the proxy.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint

  ;({ handler: bootstrap } = (await import('../bootstrap/handler')) as never)
  ;({ handler: members } = (await import('./handler')) as never)
})

afterAll(async () => {
  if (!available) return
  proxy.onRequest = undefined
  await proxy.close()
  await dropTables(client, suffix)
})

beforeEach(async () => {
  if (!available) return
  proxy.onRequest = undefined
  pool.reset()
  await wipe()

  pool.add(founder)
  await bootstrap({
    typeName: 'Mutation',
    fieldName: 'claimWorkspace',
    arguments: {},
    identity: { sub: founder },
  })

  // Two administrators, so that a demotion or a ban has something to be refused
  // against, and a third person for them to act on.
  await admit(second)
  await admit(target)
  await on(members)('setMemberRole', { memberId: second, role: 'admin' }, founder)
})

describe.skipIf(!available)('a ban whose target changes role underneath it', () => {
  it('counts the promotion that landed in the gap, instead of banning an administrator nobody subtracted', async () => {
    const seen = interleaveOn(
      (attempt) => attempt === 1,
      () => on(members)('setMemberRole', { memberId: target, role: 'admin' }, second),
    )

    await on(members)('banMember', { memberId: target }, founder)
    proxy.onRequest = undefined

    const after = await state()
    expect(after.of(target)).toMatchObject({ role: 'admin', status: 'banned' })
    // The claim `adminCount > 1` is only as good as this equality. Left alone,
    // the promotion would stand in the count and the ban would take nobody out
    // of it: two administrators, and a row saying three.
    expect(after.activeAdmins).toEqual([founder, second].sort())
    expect(after.adminCount).toBe(after.activeAdmins.length)
    expect(after.adminCount).toBe(2)

    // The ban really did have to ask twice, and really did ban.
    expect(seen.transactions).toBe(2)
    expect(await events(target)).toEqual(['approve', 'promote', 'ban'])
  })

  it('does not subtract for a demotion that landed in the gap and already subtracted', async () => {
    await on(members)('setMemberRole', { memberId: target, role: 'admin' }, founder)

    const seen = interleaveOn(
      (attempt) => attempt === 1,
      () => on(members)('setMemberRole', { memberId: target, role: 'member' }, second),
    )

    await on(members)('banMember', { memberId: target }, founder)
    proxy.onRequest = undefined

    const after = await state()
    expect(after.of(target)).toMatchObject({ role: 'member', status: 'banned' })
    // The demotion took the count down once. A ban still holding the role it
    // read would take it down again, for one administrator who left once.
    expect(after.activeAdmins).toEqual([founder, second].sort())
    expect(after.adminCount).toBe(after.activeAdmins.length)
    expect(after.adminCount).toBe(2)

    expect(seen.transactions).toBe(2)
    expect(await events(target)).toEqual(['approve', 'promote', 'demote', 'ban'])
  })

  it('does not ask again when the row is already banned, which is not a role that moved', async () => {
    await on(members)('banMember', { memberId: target }, founder)

    // Nothing to interleave: the counter is the point. A retry decided only by
    // "the member row refused it" would ask this three more times and answer
    // the same way, which is a handler arguing with a settled fact.
    const seen = interleaveOn(
      () => false,
      async () => undefined,
    )

    expect(await refusal(on(members)('banMember', { memberId: target }, founder))).toContain(
      'the member changed while this was being applied',
    )
    proxy.onRequest = undefined

    expect(seen.transactions).toBe(1)
    expect(await events(target)).toEqual(['approve', 'ban'])
  })

  it('gives up rather than fighting a role that keeps moving', async () => {
    // Every attempt has the role changed out from under it, which is somebody
    // working against this ban rather than a race that settles. The bound is
    // what turns that into an answer instead of a handler that never returns.
    const seen = interleaveOn(
      () => true,
      (attempt) =>
        on(members)(
          'setMemberRole',
          { memberId: target, role: attempt % 2 === 1 ? 'admin' : 'member' },
          second,
        ),
    )

    expect(await refusal(on(members)('banMember', { memberId: target }, founder))).toContain(
      'the member changed while this was being applied',
    )
    proxy.onRequest = undefined

    // One attempt and three retries, and then the caller is told.
    expect(seen.transactions).toBe(4)

    const after = await state()
    expect(after.of(target)).toMatchObject({ role: 'member', status: 'active' })
    expect(after.adminCount).toBe(after.activeAdmins.length)
    expect(await events(target)).not.toContain('ban')
  })
})

describe.skipIf(!available)('two administrators acting on each other at once', () => {
  it('lets exactly one demotion through, and leaves one administrator standing', async () => {
    const seen = interleaveOn(
      (attempt) => attempt === 1,
      () => on(members)('setMemberRole', { memberId: founder, role: 'member' }, second),
    )

    // Both read while both were administrators. Reading the count and then
    // demoting would let both through; the condition in the transaction is what
    // does not.
    expect(
      await refusal(on(members)('setMemberRole', { memberId: second, role: 'member' }, founder)),
    ).toContain('this would leave the workspace without an administrator')
    proxy.onRequest = undefined

    const after = await state()
    expect(after.activeAdmins).toEqual([second])
    expect(after.adminCount).toBe(1)
    expect(after.of(founder)).toMatchObject({ role: 'member', status: 'active' })

    // Refused, not retried: the answer to "is this the last administrator" does
    // not change by being asked again.
    expect(seen.transactions).toBe(1)
  })

  it('lets exactly one ban through, and leaves one administrator standing', async () => {
    const seen = interleaveOn(
      (attempt) => attempt === 1,
      () => on(members)('banMember', { memberId: founder }, second),
    )

    expect(await refusal(on(members)('banMember', { memberId: second }, founder))).toContain(
      'this would leave the workspace without an administrator',
    )
    proxy.onRequest = undefined

    const after = await state()
    expect(after.activeAdmins).toEqual([second])
    expect(after.adminCount).toBe(1)
    expect(after.of(founder)).toMatchObject({ status: 'banned' })
    expect(await events(second)).not.toContain('ban')

    // The last-administrator refusal must not be mistaken for the role having
    // moved: this one is not asked twice.
    expect(seen.transactions).toBe(1)
  })

  it('counts a member promoted by two administrators at once only once', async () => {
    const seen = interleaveOn(
      (attempt) => attempt === 1,
      () => on(members)('setMemberRole', { memberId: target, role: 'admin' }, second),
    )

    expect(
      await refusal(on(members)('setMemberRole', { memberId: target, role: 'admin' }, founder)),
    ).toContain('the member changed while this was being applied')
    proxy.onRequest = undefined

    const after = await state()
    expect(after.of(target)).toMatchObject({ role: 'admin', status: 'active' })
    expect(after.activeAdmins).toEqual([founder, second, target].sort())
    expect(after.adminCount).toBe(after.activeAdmins.length)
    expect(after.adminCount).toBe(3)
    expect(await events(target)).toEqual(['approve', 'promote'])

    expect(seen.transactions).toBe(1)
  })
})

/**
 * Approval racing the approver's own demotion, and another approval (#114).
 *
 * `requireAdmin` reads the approver's row before the transaction, so a demotion
 * landing in the gap would let somebody who no longer administers admit a
 * member — unless the transaction checks the row again. It does, and the two
 * writes serialise: either the approval commits first, while the approver still
 * administers, or the demotion does and the approval is refused.
 */
describe.skipIf(!available)('an approval while the workspace changes underneath it', () => {
  const newcomer = 'newcomer-sub'

  it('refuses an approval whose approver was demoted in the gap, and admits nobody', async () => {
    pool.add(newcomer)
    const seen = interleaveOn(
      (attempt) => attempt === 1,
      () => on(members)('setMemberRole', { memberId: second, role: 'member' }, founder),
    )

    expect(
      await refusal(
        on(members)('approveMember', { username: newcomer, email: `${newcomer}@example.com` }, second),
      ),
    ).toContain('this operation is for administrators')
    proxy.onRequest = undefined

    const after = await state()
    expect(after.of(newcomer)).toBeUndefined()
    expect(after.of(second)).toMatchObject({ role: 'member', status: 'active' })
    expect(after.adminCount).toBe(after.activeAdmins.length)
    expect(await events(newcomer)).toEqual([])
    expect(seen.transactions).toBe(1)
  })

  it('makes one member of two administrators approving the same person at once', async () => {
    pool.add(newcomer)
    const approve = (by: string) =>
      on(members)('approveMember', { username: newcomer, email: `${newcomer}@example.com` }, by)
    interleaveOn(
      (attempt) => attempt === 1,
      () => approve(second),
    )

    // The other administrator's approval lands in the gap; this one then finds
    // the row there and answers as though it had written it.
    expect(await approve(founder)).toMatchObject({ memberId: newcomer, action: 'approve' })
    proxy.onRequest = undefined

    const { Items } = await db.send(new ScanCommand({ TableName: tableName('Member', suffix) }))
    expect((Items ?? []).filter((row) => row.memberId === newcomer)).toHaveLength(1)
    expect((await state()).of(newcomer)).toMatchObject({ role: 'member', status: 'active' })
    expect(await events(newcomer)).toEqual(['approve'])
  })
})
