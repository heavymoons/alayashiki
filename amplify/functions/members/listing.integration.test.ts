import { DeleteCommand, DynamoDBDocumentClient, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { sealCursor } from '../../shared/decisions'
import { pool } from '../../testing/cognito'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Listing the members, the sign-ups waiting for approval, the membership
 * changes and the destructions, a page at a time.
 *
 * Before this file both lists were read in one call that stopped where the
 * first page stopped and said nothing about it: members past DynamoDB's first
 * page and sign-ups past Cognito's sixtieth were not on the screen, and
 * somebody who is not on the screen is somebody an administrator cannot let in
 * or shut out. The membership changes stopped the same way, and a record of who
 * let whom in that stops partway cannot tell "this did not happen" from "this is
 * not on the screen". So did the destructions, for the same reason.
 *
 * The two event lists are keyed alike, `(workspaceId, eventSk)`, so a position
 * in one is a well-formed position in the other. Only the name each cursor is
 * sealed under tells them apart, and the tests below hold each to refusing the
 * other's.
 *
 * Every member is built the way `membership.integration.test.ts` builds one —
 * the first administrator by `claimWorkspace`, everyone after by
 * `approveMember`, and `setMemberRole` and `banMember` for everything else — so
 * the refusals below are `requireAdmin` reading rows the sign-up path really
 * writes, not rows written to agree with it.
 *
 * DynamoDB is reached through the proxy in `testing/ddb.ts`, so that a page can
 * be made to come back short while still carrying a cursor: the case where
 * deciding the end from how many rows came back loses everybody after it.
 * Cognito is the stand-in pool in `testing/cognito.ts`; a test about paging
 * says what `ListUsers` answers through `pool.listUsers`.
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
let proxy: DdbProxy

const founder = 'founder-sub'
const suffix = `listing${Date.now()}`
const memberTable = tableName('Member', suffix)
const eventTable = tableName('MembershipEvent', suffix)
const auditTable = tableName('AuditEvent', suffix)

type Page = { items: Record<string, unknown>[]; cursor?: string }

const call = (fieldName: string, args: Record<string, unknown>, identity: unknown) =>
  members({ typeName: 'Mutation', fieldName, arguments: args, identity })

const list = async (fieldName: string, args: Record<string, unknown>, identity: unknown) =>
  (await members({ typeName: 'Query', fieldName, arguments: args, identity })) as unknown as Page

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise
    return 'it was allowed'
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/**
 * Follows a listing's cursors until one is not returned, and keeps every page.
 *
 * The end is the absence of a cursor and nothing else, so that is the only
 * thing this stops on. Bounded, so a listing that hands back the same cursor for
 * ever fails the test rather than hanging it.
 */
const walk = async (
  fieldName: string,
  args: Record<string, unknown> = {},
  identity: unknown = { sub: founder },
): Promise<Page[]> => {
  const pages: Page[] = []
  let cursor: string | undefined
  for (let step = 0; step < 20; step += 1) {
    const page = await list(fieldName, { ...args, cursor }, identity)
    pages.push(page)
    if (!page.cursor) return pages
    cursor = page.cursor
  }
  throw new Error(`${fieldName} was still handing out cursors after twenty pages`)
}

/** Somebody who signed up and confirmed their code, approved by an administrator. */
const admit = async (memberId: string, by = founder): Promise<void> => {
  const user = pool.users.get(memberId) ?? pool.add(memberId)
  await call('approveMember', { username: user.username, email: user.email }, { sub: by })
}

const CLEARED: [string, string[]][] = [
  ['Bootstrap', ['pk']],
  ['Workspace', ['workspaceId']],
  ['Member', ['workspaceId', 'memberId']],
  ['MembershipEvent', ['workspaceId', 'eventSk']],
  ['AuditEvent', ['workspaceId', 'eventSk']],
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

/** What `listMembers` actually asked DynamoDB for, as it went over the wire. */
const sentLimits: number[] = []
const watchMemberQueries = (cap?: number) => {
  proxy.rewriteRequest = (event, body) => {
    if (event.operation !== 'Query' || event.table !== memberTable) return undefined
    sentLimits.push(Number(body.Limit))
    return cap === undefined ? undefined : { ...body, Limit: cap }
  }
}

/** What `listMembershipEvents` asked DynamoDB for, capping the page at `cap` if given. */
const watchEventQueries = (cap?: number) => {
  proxy.rewriteRequest = (event, body) => {
    if (event.operation !== 'Query' || event.table !== eventTable) return undefined
    sentLimits.push(Number(body.Limit))
    return cap === undefined ? undefined : { ...body, Limit: cap }
  }
}

/**
 * Membership changes written straight into the table, one a minute apart, the
 * key shaped as `membershipEvent` in the handler shapes it. Returned newest
 * first, which is the order the listing promises.
 */
const recordEvents = async (count: number): Promise<string[]> => {
  const written: string[] = []
  for (let index = 0; index < count; index += 1) {
    const occurredAt = new Date(Date.UTC(2026, 8, 1, 0, index)).toISOString()
    const target = `target-${index}`
    await db.send(
      new PutCommand({
        TableName: eventTable,
        Item: {
          workspaceId: WORKSPACE_ID,
          eventSk: `${occurredAt}#${target}`,
          eventId: target,
          occurredAt,
          actorId: founder,
          targetMemberId: target,
          action: 'approve',
          __typename: 'MembershipEvent',
        },
      }),
    )
    written.push(target)
  }
  return written.reverse()
}

/** What `listAuditEvents` asked DynamoDB for, capping the page at `cap` if given. */
const watchAuditQueries = (cap?: number) => {
  proxy.rewriteRequest = (event, body) => {
    if (event.operation !== 'Query' || event.table !== auditTable) return undefined
    sentLimits.push(Number(body.Limit))
    return cap === undefined ? undefined : { ...body, Limit: cap }
  }
}

/**
 * Purges written straight into the table, one a minute apart, keyed as
 * `purgeObject` keys them (`${occurredAt}#${objectId}`). Returned newest first,
 * which is the order the listing promises.
 */
const recordPurges = async (count: number): Promise<string[]> => {
  const written: string[] = []
  for (let index = 0; index < count; index += 1) {
    const occurredAt = new Date(Date.UTC(2026, 8, 1, 0, index)).toISOString()
    const objectId = `object-${index}`
    await db.send(
      new PutCommand({
        TableName: auditTable,
        Item: {
          workspaceId: WORKSPACE_ID,
          eventSk: `${occurredAt}#${objectId}`,
          eventId: objectId,
          occurredAt,
          actorId: founder,
          action: 'purge',
          objectId,
          jobId: `job-${index}`,
        },
      }),
    )
    written.push(objectId)
  }
  return written.reverse()
}

/** A confirmed sign-up as `ListUsers` reports one, not held in the pool. */
const signUp = (username: string) => ({
  Username: username,
  Attributes: [
    { Name: 'sub', Value: username },
    { Name: 'email', Value: `${username}@example.com` },
    { Name: 'email_verified', Value: 'true' },
  ],
  UserCreateDate: new Date('2026-09-01T00:00:00.000Z'),
  UserStatus: 'CONFIRMED',
  Enabled: true,
})

const listUsersCalls = () => pool.sent.filter((sent) => sent.command === 'ListUsers')

const ids = (pages: Page[], field: string): string[] =>
  pages.flatMap((page) => page.items.map((item) => String(item[field])))

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(tableEnvironment(suffix))
  // Before the imports, and left in place: the SDK reads it when it sends.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  process.env.USER_POOL_ID = 'local-pool'
  ;({ handler: members } = (await import('./handler')) as never)
  ;({ handler: bootstrap } = (await import('../bootstrap/handler')) as never)
})

afterAll(async () => {
  if (!available) return
  proxy.rewriteRequest = undefined
  await proxy.close()
  await dropTables(client, suffix)
})

beforeEach(async () => {
  if (!available) return
  proxy.rewriteRequest = undefined
  sentLimits.length = 0
  pool.reset()
  await wipe()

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

describe.skipIf(!available)('listMembers, followed to the end', () => {
  it('ends on an empty page when the rows are an exact multiple of the page, and loses nobody', async () => {
    // Four members, two to a page. The second page stops exactly on the last
    // row and still carries DynamoDB's `LastEvaluatedKey`; only the third, empty,
    // page comes back without a cursor.
    await admit('m-1')
    await admit('m-2')
    await admit('m-3')
    const inserted = [founder, 'm-1', 'm-2', 'm-3'].sort()

    const pages = await walk('listMembers', { limit: 2 })

    expect(pages.map((page) => page.items.length)).toEqual([2, 2, 0])
    expect(pages.map((page) => Boolean(page.cursor))).toEqual([true, true, false])
    const seen = ids(pages, 'memberId')
    expect(seen).toHaveLength(new Set(seen).size)
    expect([...seen].sort()).toEqual(inserted)
  })

  it('ends on a short page when the rows are not a multiple of the page, and loses nobody', async () => {
    for (const id of ['m-1', 'm-2', 'm-3', 'm-4']) await admit(id)
    const inserted = [founder, 'm-1', 'm-2', 'm-3', 'm-4'].sort()

    const pages = await walk('listMembers', { limit: 2 })

    expect(pages.map((page) => page.items.length)).toEqual([2, 2, 1])
    const seen = ids(pages, 'memberId')
    expect(seen).toHaveLength(new Set(seen).size)
    expect([...seen].sort()).toEqual(inserted)
  })

  it('keeps going past a page shorter than it asked for, when that page has a cursor', async () => {
    // DynamoDB stops a page early at a megabyte; here the proxy stands in for
    // that by capping the page at two while the handler asks for three. A
    // listing that took "fewer than I asked for" to mean "nothing more" would
    // stop after the first page and leave three members off the screen.
    for (const id of ['m-1', 'm-2', 'm-3', 'm-4']) await admit(id)
    const inserted = [founder, 'm-1', 'm-2', 'm-3', 'm-4'].sort()
    watchMemberQueries(2)

    const pages = await walk('listMembers', { limit: 3 })

    expect(sentLimits).toEqual(pages.map(() => 3))
    expect(pages.map((page) => page.items.length)).toEqual([2, 2, 1])
    expect(pages[0]!.cursor).toBeTruthy()
    const seen = ids(pages, 'memberId')
    expect(seen).toHaveLength(new Set(seen).size)
    expect([...seen].sort()).toEqual(inserted)
  })

  it('asks for the default page when given no limit, and clamps a larger one rather than refusing it', async () => {
    watchMemberQueries()
    await list('listMembers', {}, { sub: founder })
    await list('listMembers', { limit: 5000 }, { sub: founder })
    expect(sentLimits).toEqual([50, 100])
  })
})

describe.skipIf(!available)('listPendingSignUps, one Cognito request per call', () => {
  it('passes the token through, and follows a short page that still has a token', async () => {
    // Fewer users than the limit, and a token anyway: the ListUsers reference
    // says a page may come back short with more behind it.
    pool.listUsers = (input) => {
      if (input.PaginationToken === undefined) {
        return { Users: [signUp('u-1'), signUp('u-2')], PaginationToken: 'token-1' }
      }
      if (input.PaginationToken === 'token-1') return { Users: [signUp('u-3')] }
      throw new Error(`unexpected token ${String(input.PaginationToken)}`)
    }

    const first = await list('listPendingSignUps', { limit: 5 }, { sub: founder })
    expect(first.items.map((item) => item.username)).toEqual(['u-1', 'u-2'])
    expect(first.items[0]).toEqual({
      username: 'u-1',
      email: 'u-1@example.com',
      emailVerified: true,
      requestedAt: '2026-09-01T00:00:00.000Z',
    })
    expect(first.cursor).toBeTruthy()
    expect(listUsersCalls()).toHaveLength(1)

    const second = await list('listPendingSignUps', { limit: 5, cursor: first.cursor }, { sub: founder })
    expect(second.items.map((item) => item.username)).toEqual(['u-3'])
    expect(second.cursor).toBeUndefined()
    expect(listUsersCalls()).toHaveLength(2)

    expect(listUsersCalls().map((sent) => sent.input)).toEqual([
      {
        UserPoolId: 'local-pool',
        Filter: 'cognito:user_status = "CONFIRMED"',
        Limit: 5,
        PaginationToken: undefined,
      },
      {
        UserPoolId: 'local-pool',
        Filter: 'cognito:user_status = "CONFIRMED"',
        Limit: 5,
        PaginationToken: 'token-1',
      },
    ])
  })

  it('shows the sixty-first sign-up and everyone after it', async () => {
    const waiting = Array.from({ length: 61 }, (_, index) => `u-${String(index).padStart(2, '0')}`)
    // Cognito as it pages: the token is where the last page stopped.
    pool.listUsers = (input) => {
      const from = input.PaginationToken === undefined ? 0 : Number(input.PaginationToken)
      const to = from + Number(input.Limit)
      return {
        Users: waiting.slice(from, to).map(signUp),
        ...(to < waiting.length ? { PaginationToken: String(to) } : {}),
      }
    }

    const pages = await walk('listPendingSignUps')

    expect(pages.map((page) => page.items.length)).toEqual([50, 11])
    expect(ids(pages, 'username')).toEqual(waiting)
    // One request per page, never a loop inside one call.
    expect(listUsersCalls()).toHaveLength(pages.length)
    expect(listUsersCalls().map((sent) => sent.input.Limit)).toEqual([50, 50])
  })

  it('lists the confirmed with no member row, says whether each address is verified, and leaves out the rest', async () => {
    // Admitted, and admitted then banned: both have rows, so neither is waiting.
    await admit('m-1')
    await admit('gone')
    await call('banMember', { memberId: 'gone' }, { sub: founder })
    pool.add('waiting-1')
    pool.add('unverified', { emailVerified: false })
    // Never confirmed the code: unproven, and not listed at all.
    pool.add('unconfirmed', { status: 'UNCONFIRMED', emailVerified: false })

    const page = await list('listPendingSignUps', {}, { sub: founder })

    expect([...page.items].sort((a, b) => String(a.username).localeCompare(String(b.username)))).toEqual([
      {
        username: 'unverified',
        email: 'unverified@example.com',
        emailVerified: false,
        requestedAt: '2026-09-01T00:00:00.000Z',
      },
      {
        username: 'waiting-1',
        email: 'waiting-1@example.com',
        emailVerified: true,
        requestedAt: '2026-09-01T00:00:00.000Z',
      },
    ])
  })

  it('hands on the cursor of a page that the admitted emptied', async () => {
    // The founder is confirmed in Cognito and has a row; a page holding only
    // them comes back empty, and the token still says more is behind it.
    pool.listUsers = (input) =>
      input.PaginationToken === undefined
        ? { Users: [signUp(founder)], PaginationToken: 'token-1' }
        : { Users: [signUp('u-9')] }

    const pages = await walk('listPendingSignUps')

    expect(pages.map((page) => page.items.length)).toEqual([0, 1])
    expect(ids(pages, 'username')).toEqual(['u-9'])
  })

  it('clamps a limit above sixty to Cognito’s own maximum, and still filters to the confirmed', async () => {
    pool.listUsers = () => ({ Users: [] })

    const page = await list('listPendingSignUps', { limit: 500 }, { sub: founder })

    expect(page).toEqual({ items: [], cursor: undefined })
    expect(listUsersCalls()).toHaveLength(1)
    expect(listUsersCalls()[0]!.input).toMatchObject({
      Limit: 60,
      Filter: 'cognito:user_status = "CONFIRMED"',
    })
  })
})

describe.skipIf(!available)('listMembershipEvents, followed to the end', () => {
  it('ends on an empty page when the rows are an exact multiple of the page, newest first, losing none', async () => {
    // Four changes, two to a page. The second page stops exactly on the oldest
    // row and still carries `LastEvaluatedKey`; only the third, empty, page
    // comes back without a cursor.
    const newestFirst = await recordEvents(4)

    const pages = await walk('listMembershipEvents', { limit: 2 })

    expect(pages.map((page) => page.items.length)).toEqual([2, 2, 0])
    expect(pages.map((page) => Boolean(page.cursor))).toEqual([true, true, false])
    expect(ids(pages, 'targetMemberId')).toEqual(newestFirst)
  })

  it('ends on a short page when the rows are not a multiple of the page, newest first, losing none', async () => {
    const newestFirst = await recordEvents(5)

    const pages = await walk('listMembershipEvents', { limit: 2 })

    expect(pages.map((page) => page.items.length)).toEqual([2, 2, 1])
    expect(ids(pages, 'targetMemberId')).toEqual(newestFirst)
    expect(pages[0]!.items[0]).toEqual({
      occurredAt: '2026-09-01T00:04:00.000Z',
      actorId: founder,
      targetMemberId: 'target-4',
      action: 'approve',
    })
  })

  it('keeps going past a page shorter than it asked for, when that page has a cursor', async () => {
    // The proxy caps the page at two while the handler asks for three, standing
    // in for DynamoDB stopping a page at a megabyte.
    const newestFirst = await recordEvents(5)
    watchEventQueries(2)

    const pages = await walk('listMembershipEvents', { limit: 3 })

    expect(sentLimits).toEqual(pages.map(() => 3))
    expect(pages.map((page) => page.items.length)).toEqual([2, 2, 1])
    expect(ids(pages, 'targetMemberId')).toEqual(newestFirst)
  })

  it('lists what approval, a role change and a ban write, each exactly once', async () => {
    await admit('m-1')
    await call('setMemberRole', { memberId: 'm-1', role: 'admin' }, { sub: founder })
    await call('banMember', { memberId: 'm-1' }, { sub: founder })

    const pages = await walk('listMembershipEvents', { limit: 1 })

    const seen = pages.flatMap((page) => page.items.map((item) => `${item.action}:${item.targetMemberId}`))
    expect(seen).toHaveLength(3)
    expect([...seen].sort()).toEqual(['approve:m-1', 'ban:m-1', 'promote:m-1'].sort())
  })

  it('asks for the default page when given no limit, and clamps a larger one rather than refusing it', async () => {
    watchEventQueries()
    await list('listMembershipEvents', {}, { sub: founder })
    await list('listMembershipEvents', { limit: 5000 }, { sub: founder })
    expect(sentLimits).toEqual([50, 100])
  })
})

describe.skipIf(!available)('listAuditEvents, followed to the end', () => {
  it('ends on an empty page when the rows are an exact multiple of the page, newest first, losing none', async () => {
    const newestFirst = await recordPurges(4)

    const pages = await walk('listAuditEvents', { limit: 2 })

    expect(pages.map((page) => page.items.length)).toEqual([2, 2, 0])
    expect(pages.map((page) => Boolean(page.cursor))).toEqual([true, true, false])
    expect(ids(pages, 'objectId')).toEqual(newestFirst)
  })

  it('ends on a short page when the rows are not a multiple of the page, newest first, losing none', async () => {
    const newestFirst = await recordPurges(5)

    const pages = await walk('listAuditEvents', { limit: 2 })

    expect(pages.map((page) => page.items.length)).toEqual([2, 2, 1])
    expect(pages.map((page) => Boolean(page.cursor))).toEqual([true, true, false])
    expect(ids(pages, 'objectId')).toEqual(newestFirst)
    expect(pages[0]!.items[0]).toEqual({
      occurredAt: '2026-09-01T00:04:00.000Z',
      actorId: founder,
      action: 'purge',
      objectId: 'object-4',
      jobId: 'job-4',
    })
  })

  it('keeps going past a page shorter than it asked for, when that page has a cursor', async () => {
    // The proxy caps the page at two while the handler asks for three, standing
    // in for DynamoDB stopping a page at a megabyte.
    const newestFirst = await recordPurges(5)
    watchAuditQueries(2)

    const pages = await walk('listAuditEvents', { limit: 3 })

    expect(sentLimits).toEqual(pages.map(() => 3))
    expect(pages.map((page) => page.items.length)).toEqual([2, 2, 1])
    expect(ids(pages, 'objectId')).toEqual(newestFirst)
  })

  it('asks for the default page when given no limit, and clamps a larger one rather than refusing it', async () => {
    watchAuditQueries()
    await list('listAuditEvents', {}, { sub: founder })
    await list('listAuditEvents', { limit: 5000 }, { sub: founder })
    expect(sentLimits).toEqual([50, 100])
  })
})

describe.skipIf(!available)('the two event lists, keyed alike', () => {
  /**
   * A real cursor from each event list. Both tables hold rows, so each cursor
   * is a position that exists, in a table keyed exactly as the other is: what
   * refuses it can only be the name it was sealed under.
   */
  const eventCursors = async (): Promise<{ events: string; audit: string }> => {
    await recordEvents(2)
    await recordPurges(2)
    const events = (await list('listMembershipEvents', { limit: 1 }, { sub: founder })).cursor
    const audit = (await list('listAuditEvents', { limit: 1 }, { sub: founder })).cursor
    if (!events || !audit) throw new Error('both event lists should have handed out a cursor')
    return { events, audit }
  }

  it('refuses the membership changes’ cursor on the destructions, before DynamoDB is asked', async () => {
    const issued = await eventCursors()
    watchAuditQueries()

    expect(
      await refusal(list('listAuditEvents', { cursor: issued.events }, { sub: founder })),
    ).toContain('belongs to a different listing')
    expect(sentLimits).toEqual([])
  })

  it('refuses the destructions’ cursor on the membership changes, before DynamoDB is asked', async () => {
    const issued = await eventCursors()
    watchEventQueries()

    expect(
      await refusal(list('listMembershipEvents', { cursor: issued.audit }, { sub: founder })),
    ).toContain('belongs to a different listing')
    expect(sentLimits).toEqual([])
  })

  it('still follows each list with its own cursor', async () => {
    const issued = await eventCursors()

    const changes = await list('listMembershipEvents', { limit: 1, cursor: issued.events }, { sub: founder })
    expect(changes.items.map((item) => item.targetMemberId)).toEqual(['target-0'])
    const destroyed = await list('listAuditEvents', { limit: 1, cursor: issued.audit }, { sub: founder })
    expect(destroyed.items.map((item) => item.objectId)).toEqual(['object-0'])
  })
})

describe.skipIf(!available)('a cursor the listing did not issue', () => {
  /** A real cursor from each listing, as a caller would hold it. */
  const cursors = async (): Promise<{
    members: string
    pending: string
    events: string
    audit: string
  }> => {
    // The approval writes the membership event the third cursor stops on.
    await admit('m-1')
    await recordPurges(1)
    const members = (await list('listMembers', { limit: 1 }, { sub: founder })).cursor
    pool.listUsers = () => ({ Users: [signUp('u-1')], PaginationToken: 'token-1' })
    const pending = (await list('listPendingSignUps', { limit: 1 }, { sub: founder })).cursor
    const events = (await list('listMembershipEvents', { limit: 1 }, { sub: founder })).cursor
    const audit = (await list('listAuditEvents', { limit: 1 }, { sub: founder })).cursor
    if (!members || !pending || !events || !audit) {
      throw new Error('every listing should have handed out a cursor')
    }
    pool.sent.length = 0
    return { members, pending, events, audit }
  }

  it('refuses the sign-ups’ cursor on the members, and the members’ cursor on the sign-ups', async () => {
    const issued = await cursors()

    expect(
      await refusal(list('listMembers', { cursor: issued.pending }, { sub: founder })),
    ).toContain('belongs to a different listing')
    expect(
      await refusal(list('listPendingSignUps', { cursor: issued.members }, { sub: founder })),
    ).toContain('belongs to a different listing')
    // Refused before Cognito was asked anything.
    expect(listUsersCalls()).toEqual([])
  })

  it('refuses the members’ and the sign-ups’ cursors on the membership events, and theirs on both', async () => {
    const issued = await cursors()
    watchEventQueries()

    for (const cursor of [issued.members, issued.pending]) {
      expect(
        await refusal(list('listMembershipEvents', { cursor }, { sub: founder })),
      ).toContain('belongs to a different listing')
    }
    // Refused before DynamoDB was asked anything.
    expect(sentLimits).toEqual([])
    expect(
      await refusal(list('listMembers', { cursor: issued.events }, { sub: founder })),
    ).toContain('belongs to a different listing')
    expect(
      await refusal(list('listPendingSignUps', { cursor: issued.events }, { sub: founder })),
    ).toContain('belongs to a different listing')
    expect(listUsersCalls()).toEqual([])
  })

  it('refuses the members’ and the sign-ups’ cursors on the destructions, and theirs on both', async () => {
    const issued = await cursors()
    watchAuditQueries()

    for (const cursor of [issued.members, issued.pending]) {
      expect(await refusal(list('listAuditEvents', { cursor }, { sub: founder }))).toContain(
        'belongs to a different listing',
      )
    }
    // Refused before DynamoDB was asked anything.
    expect(sentLimits).toEqual([])
    expect(
      await refusal(list('listMembers', { cursor: issued.audit }, { sub: founder })),
    ).toContain('belongs to a different listing')
    expect(
      await refusal(list('listPendingSignUps', { cursor: issued.audit }, { sub: founder })),
    ).toContain('belongs to a different listing')
    expect(listUsersCalls()).toEqual([])
  })

  it('refuses a cursor sealed by a different deployment, on every listing', async () => {
    pool.listUsers = () => ({ Users: [] })
    const elsewhere = 'a-different-deployment'

    expect(
      await refusal(
        list(
          'listMembers',
          { cursor: sealCursor(elsewhere, { memberKey: { workspaceId: 'ws-default', memberId: 'm-1' } }) },
          { sub: founder },
        ),
      ),
    ).toContain('different alayashiki')
    expect(
      await refusal(
        list(
          'listPendingSignUps',
          { cursor: sealCursor(elsewhere, { pendingToken: 'token-1' }) },
          { sub: founder },
        ),
      ),
    ).toContain('different alayashiki')
    expect(
      await refusal(
        list(
          'listMembershipEvents',
          {
            cursor: sealCursor(elsewhere, {
              eventKey: { workspaceId: 'ws-default', eventSk: '2026-09-01T00:00:00.000Z#e-1' },
            }),
          },
          { sub: founder },
        ),
      ),
    ).toContain('different alayashiki')
    expect(
      await refusal(
        list(
          'listAuditEvents',
          {
            cursor: sealCursor(elsewhere, {
              auditKey: { workspaceId: 'ws-default', eventSk: '2026-09-01T00:00:00.000Z#object-1' },
            }),
          },
          { sub: founder },
        ),
      ),
    ).toContain('different alayashiki')
    expect(listUsersCalls()).toEqual([])
  })

  it('refuses an unsealed cursor on every listing, rather than starting again from the first page', async () => {
    pool.listUsers = () => ({ Users: [signUp('u-1')] })
    // The two shapes an unsealed cursor has had: a base64'd `LastEvaluatedKey`,
    // and a token passed through bare.
    const bareKey = Buffer.from(
      JSON.stringify({ workspaceId: 'ws-default', memberId: founder }),
    ).toString('base64')

    for (const cursor of [bareKey, 'token-1']) {
      expect(await refusal(list('listMembers', { cursor }, { sub: founder }))).toContain(
        'was not issued by listMembers',
      )
      expect(await refusal(list('listPendingSignUps', { cursor }, { sub: founder }))).toContain(
        'was not issued by listPendingSignUps',
      )
      expect(await refusal(list('listMembershipEvents', { cursor }, { sub: founder }))).toContain(
        'was not issued by listMembershipEvents',
      )
      expect(await refusal(list('listAuditEvents', { cursor }, { sub: founder }))).toContain(
        'was not issued by listAuditEvents',
      )
    }
    expect(listUsersCalls()).toEqual([])
  })
})

describe.skipIf(!available)('who may list', () => {
  const all = ['listMembers', 'listPendingSignUps', 'listMembershipEvents', 'listAuditEvents'] as const

  it('refuses an ordinary member', async () => {
    pool.listUsers = () => ({ Users: [] })
    await admit('plain')
    for (const fieldName of all) {
      expect(await refusal(list(fieldName, {}, { sub: 'plain' }))).toContain('administrators')
    }
    expect(listUsersCalls()).toEqual([])
  })

  it('refuses an administrator who has been banned, on the row rather than the token', async () => {
    pool.listUsers = () => ({ Users: [] })
    await admit('gone')
    await call('setMemberRole', { memberId: 'gone', role: 'admin' }, { sub: founder })
    await call('banMember', { memberId: 'gone' }, { sub: founder })
    for (const fieldName of all) {
      expect(await refusal(list(fieldName, {}, { sub: 'gone' }))).toContain('not an active member')
    }
    expect(listUsersCalls()).toEqual([])
  })

  it('refuses an administrator who has been demoted', async () => {
    pool.listUsers = () => ({ Users: [] })
    await admit('former')
    await call('setMemberRole', { memberId: 'former', role: 'admin' }, { sub: founder })
    await call('setMemberRole', { memberId: 'former', role: 'member' }, { sub: founder })
    for (const fieldName of all) {
      expect(await refusal(list(fieldName, {}, { sub: 'former' }))).toContain('administrators')
    }
    expect(listUsersCalls()).toEqual([])
  })

  it('allows an active administrator, including one who was promoted', async () => {
    pool.listUsers = () => ({ Users: [signUp('u-1')] })
    await admit('second')
    await call('setMemberRole', { memberId: 'second', role: 'admin' }, { sub: founder })
    for (const sub of [founder, 'second']) {
      const page = await list('listMembers', {}, { sub })
      expect(page.items.map((item) => item.memberId).sort()).toEqual([founder, 'second'].sort())
      const waiting = await list('listPendingSignUps', {}, { sub })
      expect(waiting.items.map((item) => item.username)).toEqual(['u-1'])
      // The approval of `second` and the promotion of it.
      const changes = await list('listMembershipEvents', {}, { sub })
      expect(changes.items).toHaveLength(2)
    }
  })
})

describe.skipIf(!available)('who may follow the destructions past the first page', () => {
  /**
   * A cursor an administrator was really handed. Holding one is not a
   * permission: every page asks `requireAdmin` again, from `identity.sub` alone.
   */
  const handedToTheFounder = async (): Promise<string> => {
    await recordPurges(2)
    const { cursor } = await list('listAuditEvents', { limit: 1 }, { sub: founder })
    if (!cursor) throw new Error('the first page should have handed out a cursor')
    return cursor
  }

  it('refuses an ordinary member holding an administrator’s cursor', async () => {
    const cursor = await handedToTheFounder()
    await admit('plain')
    expect(await refusal(list('listAuditEvents', { cursor }, { sub: 'plain' }))).toContain(
      'administrators',
    )
  })

  it('refuses a banned administrator holding a cursor', async () => {
    const cursor = await handedToTheFounder()
    await admit('gone')
    await call('setMemberRole', { memberId: 'gone', role: 'admin' }, { sub: founder })
    await call('banMember', { memberId: 'gone' }, { sub: founder })
    expect(await refusal(list('listAuditEvents', { cursor }, { sub: 'gone' }))).toContain(
      'not an active member',
    )
  })

  it('refuses a demoted administrator holding a cursor', async () => {
    const cursor = await handedToTheFounder()
    await admit('former')
    await call('setMemberRole', { memberId: 'former', role: 'admin' }, { sub: founder })
    await call('setMemberRole', { memberId: 'former', role: 'member' }, { sub: founder })
    expect(await refusal(list('listAuditEvents', { cursor }, { sub: 'former' }))).toContain(
      'administrators',
    )
  })

  it('refuses an IAM caller holding a cursor, even one naming an administrator as its actor', async () => {
    // The MCP handler signs with IAM and carries no `sub`; an `actorId` argument
    // is not something this listing falls back to.
    const cursor = await handedToTheFounder()
    expect(
      await refusal(
        list(
          'listAuditEvents',
          { cursor, actorId: founder },
          { userArn: 'arn:aws:sts::1:assumed-role/mcp/x' },
        ),
      ),
    ).toContain('unauthenticated')
  })

  it('lets the administrator read on', async () => {
    const cursor = await handedToTheFounder()
    const page = await list('listAuditEvents', { cursor, limit: 1 }, { sub: founder })
    expect(page.items.map((item) => item.objectId)).toEqual(['object-0'])
  })
})
