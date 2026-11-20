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
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Approving, promoting, demoting and banning, against a real DynamoDB.
 *
 * Nothing called `setMemberRole` or `banMember` before this file existed, which
 * left the one boundary the canon names — a workspace always has an
 * administrator — resting entirely on conditions nobody had ever watched fire.
 * The races that those conditions are actually written for are in
 * `role-races.integration.test.ts`; what is here is everything a single caller
 * can reach, because a guard that is only exercised concurrently is a guard
 * whose ordinary path is also unverified.
 *
 * Every member is built through the path that builds one in production — the
 * first administrator by `claimWorkspace`, everyone after by `approveMember`
 * (#114), and `setMemberRole` for anybody who administers. A hand-written
 * `Member` row would let these pass against a shape the sign-up path never
 * produces.
 *
 * Cognito is the stand-in pool in `testing/cognito.ts`: approval asks it, by
 * `AdminGetUser`, whether the applicant confirmed their code and holds a
 * verified address, and the ban's `AdminDisableUser` is cleanup that happens
 * after the row has already decided the outcome. What a real pool answers is
 * not shown here.
 */
vi.mock('@aws-sdk/client-cognito-identity-provider', async () =>
  (await import('../../testing/cognito')).cognitoModule,
)

const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let members: Handler
let bootstrap: Handler

/** The first registration, which is the only one that becomes an admin by itself. */
const founder = 'founder-sub'

const suffix = `members${Date.now()}`

const call = (fieldName: string, args: Record<string, unknown>, identity: unknown) =>
  members({ typeName: 'Mutation', fieldName, arguments: args, identity })

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise
    return 'it was allowed'
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** Somebody who signed up and confirmed their code, approved by an administrator. */
const admit = async (memberId: string, by = founder): Promise<void> => {
  const user = pool.users.get(memberId) ?? pool.add(memberId)
  await call('approveMember', { username: user.username, email: user.email }, { sub: by })
}

/**
 * The rows every test starts without.
 *
 * One set of tables for the file, emptied between tests rather than dropped and
 * built again: these run beside the rest of the integration suite against one
 * DynamoDB Local, and creating twenty tables per test is load the other suites
 * pay for in timeouts. The workspace and its administrator are put back by the
 * claim below, so what is left behind is nothing rather than something a later
 * test might read.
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

/** The workspace as a whole: the count, and the members it is supposed to count. */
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

const events = async (): Promise<{ actorId: string; targetMemberId: string; action: string }[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: tableName('MembershipEvent', suffix),
      KeyConditionExpression: 'workspaceId = :ws',
      ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
    }),
  )
  return (Items ?? []).map((item) => ({
    actorId: String(item.actorId),
    targetMemberId: String(item.targetMemberId),
    action: String(item.action),
  }))
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(tableEnvironment(suffix))
  process.env.USER_POOL_ID = 'local-pool'
  ;({ handler: members } = (await import('./handler')) as never)
  ;({ handler: bootstrap } = (await import('../bootstrap/handler')) as never)
})

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
})

beforeEach(async () => {
  if (!available) return
  pool.reset()
  await wipe()

  // The workspace and its first administrator, as the first claim makes them.
  // `adminCount` starts at 1 because this transaction put it there.
  pool.add(founder)
  const claimed = await bootstrap({
    typeName: 'Mutation',
    fieldName: 'claimWorkspace',
    arguments: {},
    identity: { sub: founder },
  })
  expect(claimed).toEqual({ outcome: 'admin' })
  pool.sent.length = 0
})

describe.skipIf(!available)('the ordinary membership changes', () => {
  it('approves a confirmed, verified sign-up, and admits an ordinary member', async () => {
    pool.add('newcomer', { sub: 'newcomer-sub' })

    const result = await call(
      'approveMember',
      { username: 'newcomer', email: 'newcomer@example.com' },
      { sub: founder },
    )
    // The member is keyed by the subject Cognito reports, not by the user name.
    expect(result).toMatchObject({ memberId: 'newcomer-sub', action: 'approve' })

    // Asked of the pool, and nothing else: approval confirms and verifies nobody.
    expect(pool.sent).toEqual([
      { command: 'AdminGetUser', input: { UserPoolId: 'local-pool', Username: 'newcomer' } },
    ])

    const after = await state()
    expect(after.of('newcomer-sub')).toMatchObject({
      role: 'member',
      status: 'active',
      cognitoSub: 'newcomer-sub',
      email: 'newcomer@example.com',
    })
    // Approving nobody administers: the count is what it was.
    expect(after.adminCount).toBe(1)
    expect(after.activeAdmins).toEqual([founder])
    expect(await events()).toEqual([
      { actorId: founder, targetMemberId: 'newcomer-sub', action: 'approve' },
    ])
  })

  it('promotes a member, and counts the new administrator once', async () => {
    await admit('second')

    const result = await call('setMemberRole', { memberId: 'second', role: 'admin' }, { sub: founder })
    expect(result).toMatchObject({ memberId: 'second', action: 'promote' })

    const after = await state()
    expect(after.of('second')).toMatchObject({ role: 'admin', status: 'active' })
    expect(after.adminCount).toBe(2)
    expect(after.activeAdmins).toEqual(['second', founder].sort())
    expect(await events()).toContainEqual({
      actorId: founder,
      targetMemberId: 'second',
      action: 'promote',
    })
  })

  it('demotes an administrator, and takes the count back down', async () => {
    await admit('second')
    await call('setMemberRole', { memberId: 'second', role: 'admin' }, { sub: founder })

    const result = await call('setMemberRole', { memberId: 'second', role: 'member' }, { sub: founder })
    expect(result).toMatchObject({ memberId: 'second', action: 'demote' })

    const after = await state()
    expect(after.of('second')).toMatchObject({ role: 'member', status: 'active' })
    expect(after.adminCount).toBe(1)
    expect(after.activeAdmins).toEqual([founder])
    expect(await events()).toContainEqual({
      actorId: founder,
      targetMemberId: 'second',
      action: 'demote',
    })
  })

  it('bans an ordinary member, and leaves the count where it was', async () => {
    await admit('second')

    const result = await call('banMember', { memberId: 'second' }, { sub: founder })
    expect(result).toMatchObject({ memberId: 'second', action: 'ban' })
    expect(pool.sent).toContainEqual({
      command: 'AdminDisableUser',
      input: { UserPoolId: 'local-pool', Username: 'second' },
    })

    const after = await state()
    expect(after.of('second')).toMatchObject({ role: 'member', status: 'banned' })
    expect(after.adminCount).toBe(1)
    expect(after.activeAdmins).toEqual([founder])
    expect(await events()).toContainEqual({
      actorId: founder,
      targetMemberId: 'second',
      action: 'ban',
    })
  })

  it('bans an administrator, and stops counting them', async () => {
    await admit('second')
    await call('setMemberRole', { memberId: 'second', role: 'admin' }, { sub: founder })

    await call('banMember', { memberId: 'second' }, { sub: founder })

    const after = await state()
    // The row still says `admin`; it is `status` that every request resolves,
    // which is why the count and the active administrators agree here.
    expect(after.of('second')).toMatchObject({ role: 'admin', status: 'banned' })
    expect(after.adminCount).toBe(1)
    expect(after.activeAdmins).toEqual([founder])
    expect(await events()).toContainEqual({
      actorId: founder,
      targetMemberId: 'second',
      action: 'ban',
    })
  })
})

/**
 * Approval admits only somebody Cognito holds as confirmed, enabled and
 * verified, at the address the administrator was shown (#114) — asked of the
 * pool at the moment of approval, not of the list the administrator read.
 */
describe.skipIf(!available)('what approval refuses', () => {
  const approve = (username: string, email: string, by = founder) =>
    call('approveMember', { username, email }, { sub: by })

  const admittedNobody = async () => {
    const after = await state()
    expect(after.activeAdmins).toEqual([founder])
    expect(after.adminCount).toBe(1)
    expect(await events()).toEqual([])
  }

  it('refuses a sign-up that has not confirmed its code', async () => {
    pool.add('pending', { status: 'UNCONFIRMED', emailVerified: false })
    expect(await refusal(approve('pending', 'pending@example.com'))).toContain('has not confirmed')
    expect((await state()).of('pending')).toBeUndefined()
    await admittedNobody()
  })

  it('refuses a confirmed sign-up whose address the pool does not hold as verified', async () => {
    pool.add('unverified', { emailVerified: false })
    expect(await refusal(approve('unverified', 'unverified@example.com'))).toContain('not verified')
    expect((await state()).of('unverified')).toBeUndefined()
    await admittedNobody()
  })

  it('refuses a disabled user', async () => {
    pool.add('disabled', { enabled: false })
    expect(await refusal(approve('disabled', 'disabled@example.com'))).toContain('disabled')
    expect((await state()).of('disabled')).toBeUndefined()
    await admittedNobody()
  })

  it('refuses when the address is not the one the administrator was shown', async () => {
    // Listed as one address, changed and verified as another before approval.
    pool.add('mover', { email: 'new@example.com' })
    expect(await refusal(approve('mover', 'mover@example.com'))).toContain('changed since the list was read')
    expect((await state()).of('mover')).toBeUndefined()
    await admittedNobody()
  })

  it('refuses a user name the pool does not know', async () => {
    expect(await refusal(approve('nobody', 'nobody@example.com'))).toContain('no such sign-up')
    await admittedNobody()
  })

  it('refuses a member who does not administer, before Cognito is asked', async () => {
    await admit('plain')
    pool.add('hopeful')
    pool.sent.length = 0
    expect(await refusal(approve('hopeful', 'hopeful@example.com', 'plain'))).toContain('administrators')
    expect(pool.sent).toEqual([])
    expect((await state()).of('hopeful')).toBeUndefined()
  })

  it('refuses a confirmed, verified person with no member row, who has signed in and reaches nothing', async () => {
    pool.add('waiting')
    pool.add('hopeful')
    expect(await refusal(approve('hopeful', 'hopeful@example.com', 'waiting'))).toContain(
      'not an active member',
    )
    expect((await state()).of('hopeful')).toBeUndefined()
  })

  it('admits once when asked twice, with one approval recorded', async () => {
    pool.add('twice')
    expect(await approve('twice', 'twice@example.com')).toMatchObject({ memberId: 'twice', action: 'approve' })
    // The retry after a lost response answers the same, and writes nothing.
    expect(await approve('twice', 'twice@example.com')).toMatchObject({ memberId: 'twice', action: 'approve' })

    const { Items } = await db.send(new ScanCommand({ TableName: tableName('Member', suffix) }))
    expect((Items ?? []).filter((row) => row.memberId === 'twice')).toHaveLength(1)
    expect((await events()).filter((row) => row.targetMemberId === 'twice')).toEqual([
      { actorId: founder, targetMemberId: 'twice', action: 'approve' },
    ])
  })

  it('does not revive a banned member, even once Cognito lets them sign in again', async () => {
    await admit('second')
    await call('banMember', { memberId: 'second' }, { sub: founder })

    // The ban disabled them in Cognito, which refuses first.
    expect(await refusal(approve('second', 'second@example.com'))).toContain('disabled')

    // Re-enabled by hand in the console: the row still says banned, and the
    // write that would admit them is conditioned on there being no row.
    pool.users.get('second')!.enabled = true
    expect(await refusal(approve('second', 'second@example.com'))).toContain('was banned')

    expect((await state()).of('second')).toMatchObject({ status: 'banned' })
    expect((await events()).filter((row) => row.action === 'approve')).toHaveLength(1)
  })
})

describe.skipIf(!available)('what a single caller cannot do', () => {
  it('changes nothing when the member already holds the role it is given', async () => {
    await admit('second')
    await call('setMemberRole', { memberId: 'second', role: 'admin' }, { sub: founder })

    // Answers as though it had acted, and must not act: the transaction's own
    // condition would pass — the role it would require is the role the row
    // already holds — so the count would climb once per call.
    const again = await call('setMemberRole', { memberId: 'second', role: 'admin' }, { sub: founder })
    expect(again).toMatchObject({ memberId: 'second', action: 'promote' })

    const after = await state()
    expect(after.adminCount).toBe(2)
    expect(after.activeAdmins).toEqual(['second', founder].sort())
    expect((await events()).filter((row) => row.action === 'promote')).toHaveLength(1)
  })

  it('refuses a second ban of somebody already banned', async () => {
    await admit('second')
    await call('setMemberRole', { memberId: 'second', role: 'admin' }, { sub: founder })
    await call('banMember', { memberId: 'second' }, { sub: founder })

    // Without the status in the condition this would land again, and the count
    // beneath it would come down a second time for one administrator.
    expect(await refusal(call('banMember', { memberId: 'second' }, { sub: founder }))).toContain(
      'the member changed while this was being applied',
    )

    const after = await state()
    expect(after.adminCount).toBe(1)
    expect(after.activeAdmins).toEqual([founder])
    expect((await events()).filter((row) => row.action === 'ban')).toHaveLength(1)
  })

  it('refuses a role change for somebody who has been banned', async () => {
    await admit('second')
    await call('banMember', { memberId: 'second' }, { sub: founder })

    // A promotion that landed here would put a banned row into `adminCount`,
    // where it would be counted and could never answer a request.
    expect(
      await refusal(call('setMemberRole', { memberId: 'second', role: 'admin' }, { sub: founder })),
    ).toContain('the member changed while this was being applied')

    const after = await state()
    expect(after.of('second')).toMatchObject({ role: 'member', status: 'banned' })
    expect(after.adminCount).toBe(1)
    expect(after.activeAdmins).toEqual([founder])
  })

  it('refuses a role that is neither admin nor member', async () => {
    await admit('second')
    expect(
      await refusal(call('setMemberRole', { memberId: 'second', role: 'owner' }, { sub: founder })),
    ).toContain('role must be admin or member')
    expect((await state()).of('second')).toMatchObject({ role: 'member' })
  })

  it('refuses a change to somebody who is not a member of this workspace', async () => {
    expect(
      await refusal(call('setMemberRole', { memberId: 'stranger', role: 'admin' }, { sub: founder })),
    ).toContain('no such member')
    expect(await refusal(call('banMember', { memberId: 'stranger' }, { sub: founder }))).toContain(
      'no such member',
    )
    expect((await state()).adminCount).toBe(1)
  })

  it('refuses a member who does not administer', async () => {
    await admit('second')
    await admit('third')
    expect(
      await refusal(call('setMemberRole', { memberId: 'third', role: 'admin' }, { sub: 'second' })),
    ).toContain('administrators')
    expect(await refusal(call('banMember', { memberId: 'third' }, { sub: 'second' }))).toContain(
      'administrators',
    )
    expect((await state()).adminCount).toBe(1)
  })

  it('refuses an administrator whose membership has been revoked, on the row rather than the token', async () => {
    await admit('second')
    await admit('third')
    await call('setMemberRole', { memberId: 'second', role: 'admin' }, { sub: founder })
    await call('banMember', { memberId: 'second' }, { sub: founder })

    expect(
      await refusal(call('setMemberRole', { memberId: 'third', role: 'admin' }, { sub: 'second' })),
    ).toContain('not an active member')
    expect(await refusal(call('banMember', { memberId: 'third' }, { sub: 'second' }))).toContain(
      'not an active member',
    )
    expect((await state()).adminCount).toBe(1)
  })

  it('refuses a call carrying no person, which is what an agent’s is', async () => {
    await admit('second')
    expect(
      await refusal(
        call(
          'setMemberRole',
          { memberId: 'second', role: 'admin' },
          { userArn: 'arn:aws:sts::1:assumed-role/mcp/x' },
        ),
      ),
    ).toContain('unauthenticated')
    expect(await refusal(call('banMember', { memberId: 'second' }, null))).toContain(
      'unauthenticated',
    )
    expect((await state()).adminCount).toBe(1)
  })
})

/**
 * The last administrator, and the shape of the only requests that can reach them.
 *
 * Both of these are the caller asking about themselves, and that is not a
 * simplification of the test: a request to demote or ban the last administrator
 * can only ever come *from* them. `requireAdmin` reads the caller's own row, so
 * the only person who can call these while one administrator is left is that
 * administrator — and the only administrator they can name is themselves.
 *
 * Which is why `adminCount > 1` has no test in this file at all. It is not
 * reachable one caller at a time; it answers the two-administrator races in
 * `role-races.integration.test.ts`, which is exactly what its comment says it is
 * there for.
 */
describe.skipIf(!available)('the last administrator', () => {
  it('cannot be demoted, because the only demotion of them is their own', async () => {
    await admit('second')

    expect(
      await refusal(call('setMemberRole', { memberId: founder, role: 'member' }, { sub: founder })),
    ).toContain('an administrator cannot demote themselves')

    const after = await state()
    expect(after.of(founder)).toMatchObject({ role: 'admin', status: 'active' })
    expect(after.adminCount).toBe(1)
    expect(after.activeAdmins).toEqual([founder])
  })

  it('cannot be banned, because the only ban of them is their own', async () => {
    await admit('second')

    expect(await refusal(call('banMember', { memberId: founder }, { sub: founder }))).toContain(
      'an administrator cannot ban themselves',
    )

    const after = await state()
    expect(after.of(founder)).toMatchObject({ role: 'admin', status: 'active' })
    expect(after.adminCount).toBe(1)
    expect(after.activeAdmins).toEqual([founder])
    expect(await events()).toEqual([
      { actorId: founder, targetMemberId: 'second', action: 'approve' },
    ])
  })
})
