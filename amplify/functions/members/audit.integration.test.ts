import { BatchWriteCommand, DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Reading what has been destroyed, and who may read it.
 *
 * `purgeObject` writes these rows in the transaction that destroys the content,
 * and until this query existed nothing read them: the record was written and
 * unreadable, which is the same as not having one. The claim the canon makes —
 * "the record of a purge cannot itself be purged" — is worth nothing if nobody
 * can see the record.
 *
 * The authorization is the other half. The purge request is refused to agents
 * and reserved to a person who is the object's creator or an admin, so the list
 * of what has been destroyed is not readable through a call the request itself
 * would have refused.
 */
const suffix = `audit${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler

const admin = 'admin-1'
const plain = 'member-1'
const bannedAdmin = 'admin-gone'

type Row = { occurredAt: string; actorId: string; action: string; objectId?: string; jobId?: string }

const list = async (identity: unknown, args: Record<string, unknown> = {}) =>
  (await handler({
    typeName: 'Query',
    fieldName: 'listAuditEvents',
    arguments: args,
    identity,
  })) as unknown as { items: Row[] }

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise
    return 'it was allowed'
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

const member = (memberId: string, role: string, status: string) =>
  db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        memberId,
        role,
        status,
        createdAt: 'now',
        updatedAt: 'now',
      },
    }),
  )

/** One purge, as the request's own transaction writes it. */
const purged = (occurredAt: string, objectId: string, jobId: string, actorId = admin) =>
  db.send(
    new PutCommand({
      TableName: tableName('AuditEvent', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        eventSk: `${occurredAt}#${objectId}`,
        eventId: objectId,
        occurredAt,
        actorId,
        action: 'purge',
        objectId,
        jobId,
      },
    }),
  )

/**
 * More purges than any page will return, all older than the three named ones.
 *
 * A ceiling nothing exceeds is a ceiling nobody is holding up: with three rows
 * in the table, asking for five hundred and asking for a hundred give the same
 * answer, and `Math.min(…, 100)` can be deleted without a test noticing. These
 * are dated 2025 so that the tests about *which* rows come back, and in what
 * order, still see the three they were written about at the front.
 */
const CEILING = 100
const bulk = async (): Promise<void> => {
  const rows = Array.from({ length: CEILING }, (_, index) => {
    const occurredAt = `2025-01-01T00:00:${String(index).padStart(2, '0')}.000Z`
    return {
      PutRequest: {
        Item: {
          workspaceId: WORKSPACE_ID,
          eventSk: `${occurredAt}#filler-${index}`,
          eventId: `filler-${index}`,
          occurredAt,
          actorId: admin,
          action: 'purge',
          objectId: `object-filler-${index}`,
          jobId: `job-filler-${index}`,
        },
      },
    }
  })
  for (let at = 0; at < rows.length; at += 25) {
    await db.send(
      new BatchWriteCommand({
        RequestItems: { [tableName('AuditEvent', suffix)]: rows.slice(at, at + 25) },
      }),
    )
  }
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(env)
  ;({ handler } = (await import('./handler')) as never)

  await member(admin, 'admin', 'active')
  await member(plain, 'member', 'active')
  await member(bannedAdmin, 'admin', 'banned')

  // Written out of order, so that "newest first" is the query's doing rather
  // than the order they happened to be put in.
  await purged('2026-09-02T00:00:00.000Z', 'object-middle', 'job-middle')
  await purged('2026-09-03T00:00:00.000Z', 'object-newest', 'job-newest', plain)
  await purged('2026-09-01T00:00:00.000Z', 'object-oldest', 'job-oldest')
  await bulk()
}, 60_000)

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
})

describe.skipIf(!available)('reading what has been destroyed', () => {
  it('answers an admin newest first, whatever order the rows were written in', async () => {
    const { items } = await list({ sub: admin }, { limit: 3 })
    expect(items.map((row) => row.objectId)).toEqual([
      'object-newest',
      'object-middle',
      'object-oldest',
    ])
  })

  it('answers with fifty when nobody says how many, rather than with everything', async () => {
    const { items } = await list({ sub: admin })
    expect(items).toHaveLength(50)
  })

  it('holds a page to a hundred however many are asked for', async () => {
    // More than a hundred rows are here, so a caller asking for five hundred
    // finds out whether the ceiling is a ceiling. With three rows in the table
    // this assertion would hold with `Math.min` deleted.
    const { items } = await list({ sub: admin }, { limit: 500 })
    expect(items).toHaveLength(CEILING)
  })

  it('carries the object and the job that destroyed it, and who asked', async () => {
    const { items } = await list({ sub: admin })
    expect(items[0]).toMatchObject({
      action: 'purge',
      objectId: 'object-newest',
      jobId: 'job-newest',
      // Never from an argument: the purge request takes it from `identity.sub`,
      // and this is the row it wrote.
      actorId: plain,
      occurredAt: '2026-09-03T00:00:00.000Z',
    })
  })

  it('takes a smaller limit than the ceiling, so a screen can ask for a page', async () => {
    const { items } = await list({ sub: admin }, { limit: 2 })
    expect(items.map((row) => row.objectId)).toEqual(['object-newest', 'object-middle'])
  })

  it('refuses a member who does not administer', async () => {
    expect(await refusal(list({ sub: plain }))).toContain('administrators')
  })

  it('refuses an admin whose membership has been revoked, on the row rather than the token', async () => {
    expect(await refusal(list({ sub: bannedAdmin }))).toContain('not an active member')
  })

  it('refuses a call carrying no person, which is what an agent’s is', async () => {
    // The MCP handler signs with IAM and carries no `sub`. It cannot request a
    // purge, and it cannot read the list of them either.
    expect(await refusal(list({ userArn: 'arn:aws:sts::1:assumed-role/mcp/x' }))).toContain(
      'unauthenticated',
    )
    expect(await refusal(list(null))).toContain('unauthenticated')
  })
})
