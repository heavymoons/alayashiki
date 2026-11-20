import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { pool } from '../../testing/cognito'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

vi.mock('@aws-sdk/client-cognito-identity-provider', async () =>
  (await import('../../testing/cognito')).cognitoModule,
)

/**
 * `claimWorkspace`, against a real DynamoDB and a stand-in user pool (#114).
 *
 * The first person to claim becomes the administrator, and the decision is a
 * conditional transaction rather than a read — so the race is the test. Around
 * it, the refusals: Cognito, asked directly, has to say the caller confirmed
 * their code, is enabled and has a verified address, or nothing is written.
 * And the end of the file is what all of it is for: somebody Cognito holds as
 * confirmed and verified, with no `Member` row, reaches neither an API key nor
 * a page.
 *
 * Cognito is `testing/cognito.ts`, so what a real pool answers is not shown
 * here.
 */
const suffix = `boot${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let bootstrap: Handler
let apiKeys: Handler
let objects: Handler

const claim = (sub: string | undefined, identity: unknown = sub ? { sub } : null) =>
  bootstrap({ typeName: 'Mutation', fieldName: 'claimWorkspace', arguments: {}, identity })

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise
    return 'it was allowed'
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

const CLEARED: [string, string[]][] = [
  ['Bootstrap', ['pk']],
  ['Workspace', ['workspaceId']],
  ['Member', ['workspaceId', 'memberId']],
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

const members = async () =>
  ((await db.send(new ScanCommand({ TableName: tableName('Member', suffix) }))).Items ?? []) as {
    memberId: string
    role: string
    status: string
    email?: string
  }[]

const bootstrapRow = async () =>
  (
    await db.send(
      new GetCommand({
        TableName: tableName('Bootstrap', suffix),
        Key: { pk: 'bootstrap' },
        ConsistentRead: true,
      }),
    )
  ).Item

const workspaceRow = async () =>
  (
    await db.send(
      new GetCommand({
        TableName: tableName('Workspace', suffix),
        Key: { workspaceId: WORKSPACE_ID },
        ConsistentRead: true,
      }),
    )
  ).Item

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(tableEnvironment(suffix))
  process.env.USER_POOL_ID = 'local-pool'
  // Imported after the environment is set: the handlers build their clients at
  // module scope, as they do in Lambda.
  ;({ handler: bootstrap } = (await import('./handler')) as never)
  ;({ handler: apiKeys } = (await import('../api-keys/handler')) as never)
  ;({ handler: objects } = (await import('../objects/handler')) as never)
}, 120_000)

afterAll(async () => {
  if (available) await dropTables(client, suffix)
})

beforeEach(async () => {
  if (!available) return
  pool.reset()
  await wipe()
})

describe.skipIf(!available)('the first claim', () => {
  it('makes the first verified caller the administrator, with the workspace, in one go', async () => {
    pool.add('alice')

    expect(await claim('alice')).toEqual({ outcome: 'admin' })

    expect(await members()).toEqual([
      expect.objectContaining({
        memberId: 'alice',
        cognitoSub: 'alice',
        role: 'admin',
        status: 'active',
        // The address Cognito holds as verified, not anything the caller sent.
        email: 'alice@example.com',
      }),
    ])
    const workspace = await workspaceRow()
    expect(workspace?.adminCount).toBe(1)
    expect(workspace?.workspaceRef).toEqual(expect.any(String))
    expect(await bootstrapRow()).toMatchObject({ state: 'completed', completedBy: 'alice' })
    // Asked of the pool, by the caller's subject.
    expect(pool.sent).toEqual([
      { command: 'AdminGetUser', input: { UserPoolId: 'local-pool', Username: 'alice' } },
    ])
  })

  it('answers a second verified caller that they wait, and writes nothing for them', async () => {
    pool.add('alice')
    pool.add('bob')
    await claim('alice')

    expect(await claim('bob')).toEqual({ outcome: 'waiting' })

    expect((await members()).map((row) => row.memberId)).toEqual(['alice'])
    expect((await workspaceRow())?.adminCount).toBe(1)
    expect(await bootstrapRow()).toMatchObject({ completedBy: 'alice' })
  })

  it('lets exactly one of several simultaneous claims through', async () => {
    const callers = ['c-1', 'c-2', 'c-3', 'c-4']
    for (const caller of callers) pool.add(caller)

    const outcomes = await Promise.all(callers.map((caller) => claim(caller)))

    expect(outcomes.map((answer) => answer.outcome).sort()).toEqual([
      'admin',
      'waiting',
      'waiting',
      'waiting',
    ])
    const rows = await members()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ role: 'admin', status: 'active' })
    expect((await workspaceRow())?.adminCount).toBe(1)
  })

  it('answers the administrator asking again with member, and changes nothing', async () => {
    // The retry after a response that was lost.
    pool.add('alice')
    await claim('alice')
    const before = await workspaceRow()
    pool.sent.length = 0

    expect(await claim('alice')).toEqual({ outcome: 'member' })

    expect(await workspaceRow()).toEqual(before)
    expect(await members()).toHaveLength(1)
    // A member row answers before Cognito is asked, so a member admitted before
    // #114 — whose address was never verified — is not refused by this.
    expect(pool.sent).toEqual([])
  })

  /** A reservation the sign-up triggers before #114 wrote, as they wrote it. */
  const reservation = (claimedBy: string, expiresAt: string) =>
    db.send(
      new PutCommand({
        TableName: tableName('Bootstrap', suffix),
        Item: { pk: 'bootstrap', state: 'reserved', claimedBy, claimedAt: '2026-01-01T00:00:00.000Z', expiresAt },
      }),
    )

  it('lets the person who held a reservation from before #114 finish it, lapsed or not', async () => {
    await reservation('alice', '2999-01-01T00:00:00.000Z')
    pool.add('alice')

    expect(await claim('alice')).toEqual({ outcome: 'admin' })
    expect(await bootstrapRow()).toMatchObject({ state: 'completed', completedBy: 'alice' })
  })

  it('does not hand somebody else’s live reservation from before #114 to a different person', async () => {
    // An upgrade landing in the middle of the old sign-up: the reservation is
    // still somebody's, so the workspace must not go to whoever asks next.
    await reservation('alice', '2999-01-01T00:00:00.000Z')
    pool.add('mallory')

    expect(await claim('mallory')).toEqual({ outcome: 'waiting' })
    expect(await members()).toEqual([])
    expect(await workspaceRow()).toBeUndefined()
    expect(await bootstrapRow()).toMatchObject({ state: 'reserved', claimedBy: 'alice' })

    // The holder can still finish it.
    pool.add('alice')
    expect(await claim('alice')).toEqual({ outcome: 'admin' })
  })

  it('opens a lapsed reservation from before #114 to the next verified person', async () => {
    // Recovery: a reservation whose holder never came back does not lock the
    // deployment for good.
    await reservation('somebody-long-gone', '2026-01-01T00:05:00.000Z')
    pool.add('alice')

    expect(await claim('alice')).toEqual({ outcome: 'admin' })
    expect(await bootstrapRow()).toMatchObject({ state: 'completed', completedBy: 'alice' })
  })

  it('stays closed once completed, even with no workspace or member to show for it', async () => {
    await db.send(
      new PutCommand({
        TableName: tableName('Bootstrap', suffix),
        Item: { pk: 'bootstrap', state: 'completed', completedBy: 'someone' },
      }),
    )
    pool.add('alice')

    expect(await claim('alice')).toEqual({ outcome: 'waiting' })
    expect(await members()).toEqual([])
    expect(await workspaceRow()).toBeUndefined()
  })
})

describe.skipIf(!available)('who may not claim', () => {
  const nothingWritten = async () => {
    expect(await members()).toEqual([])
    expect(await workspaceRow()).toBeUndefined()
    expect(await bootstrapRow()).toBeUndefined()
  }

  it('refuses a sign-up that has not confirmed its code', async () => {
    pool.add('alice', { status: 'UNCONFIRMED', emailVerified: false })
    expect(await refusal(claim('alice'))).toContain('has not confirmed')
    await nothingWritten()
  })

  it('refuses a disabled user', async () => {
    pool.add('alice', { enabled: false })
    expect(await refusal(claim('alice'))).toContain('disabled')
    await nothingWritten()
  })

  it('refuses a confirmed user whose address the pool does not hold as verified', async () => {
    pool.add('alice', { emailVerified: false })
    expect(await refusal(claim('alice'))).toContain('not verified')
    await nothingWritten()
  })

  it('refuses a subject the pool does not know', async () => {
    expect(await refusal(claim('nobody'))).toContain('no such sign-up')
    await nothingWritten()
  })

  it('refuses a call carrying no person, which is what an agent’s is', async () => {
    expect(await refusal(claim(undefined, { userArn: 'arn:aws:sts::1:assumed-role/mcp/x' }))).toContain(
      'unauthenticated',
    )
    expect(await refusal(claim(undefined, null))).toContain('unauthenticated')
    expect(pool.sent).toEqual([])
    await nothingWritten()
  })
})

describe.skipIf(!available)('confirmed and verified, but not approved', () => {
  /**
   * Cognito confirmation is not admission. `bob` confirmed his code and the
   * pool holds his address as verified; he has a token. He has no `Member`
   * row, and that row is what every resolver reads.
   */
  beforeEach(async () => {
    pool.add('alice')
    pool.add('bob')
    await claim('alice')
    expect(await claim('bob')).toEqual({ outcome: 'waiting' })
  })

  it('is refused an API key', async () => {
    const answer = refusal(
      apiKeys({
        typeName: 'Mutation',
        fieldName: 'createApiKey',
        arguments: { agentLabel: 'laptop' },
        identity: { sub: 'bob' },
      }),
    )
    expect(await answer).toContain('not an active member')
    const keys = await db.send(new ScanCommand({ TableName: tableName('ApiKey', suffix) }))
    expect(keys.Items ?? []).toEqual([])
  })

  it('is refused a page, to read or to write', async () => {
    const asBob = (typeName: string, fieldName: string, args: Record<string, unknown>) =>
      objects({
        typeName,
        fieldName,
        arguments: args,
        identity: { sub: 'bob' },
        source: null,
        request: { headers: {} },
        prev: null,
      })

    expect(await refusal(asBob('Mutation', 'writePage', { title: 'Hello', content: 'x', type: 'document' }))).toContain(
      'not an active member',
    )
    expect(await refusal(asBob('Query', 'readPage', { title: 'Home' }))).toContain('not an active member')
    const pages = await db.send(new ScanCommand({ TableName: tableName('Page', suffix) }))
    expect(pages.Items ?? []).toEqual([])
  })
})
