import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { statusDueSk } from '../../shared/keys'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * A due date is a day, at every door that can write one.
 *
 * The rule is in three places and has to be one rule: `create_object` and
 * `clarify_task` are what an agent reaches, and the task screen and any raw
 * GraphQL call reach `updateObject`. Asked here through the resolver, because
 * that is the only thing all three have in common — the MCP tools' own
 * descriptions are checked where they are written, and a description is not a
 * refusal.
 *
 * The second half is what happens while the migration has not run. Both forms
 * of the date are in `byStatusDue` at once, and the listing every task screen
 * is built on reads that index in key order, so a day stored in the old form
 * has to land between the days either side of it.
 */
const suffix = `due${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler

const me = 'member-1'

type Written = { objectId: string; revisionId: string; status?: string }

const call = (fieldName: string, args: Record<string, unknown>) =>
  handler({
    typeName: 'Mutation',
    fieldName,
    arguments: args,
    identity: { sub: me },
  }) as unknown as Promise<Written>

const query = (fieldName: string, args: Record<string, unknown>) =>
  handler({
    typeName: 'Query',
    fieldName,
    arguments: args,
    identity: { sub: me },
  }) as unknown as Promise<Record<string, unknown>>

const facetOf = async (objectId: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('TaskFacet', suffix),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  return Item
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(env)
  process.env.AWS_ENDPOINT_URL_DYNAMODB = LOCAL_ENDPOINT
  ;({ handler } = (await import('./handler')) as never)

  await db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        memberId: me,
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
  if (available) await dropTables(client, suffix)
}, 60_000)

describe.skipIf(!available)('a due date is a day, wherever one is written', () => {
  it('stores the day it was given, and puts it in the key unchanged', async () => {
    const { objectId } = await call('createObject', {
      kind: 'task',
      title: 'a dated task',
      status: 'inbox',
      dueAt: '2026-09-02',
    })

    const facet = await facetOf(objectId)
    expect(facet?.dueAt).toBe('2026-09-02')
    // Not `2026-09-02T00:00:00.000Z`, which is what the screen used to send and
    // what every reader west of UTC then showed as the 1st.
    expect(String(facet?.statusDueSk).startsWith('2026-09-02#')).toBe(true)
  })

  it('refuses an instant at createObject, which is what the old description asked for', async () => {
    await expect(
      call('createObject', {
        kind: 'task',
        title: 'an instant',
        status: 'inbox',
        dueAt: '2026-09-02T00:00:00.000Z',
      }),
    ).rejects.toThrow(/YYYY-MM-DD/)
  })

  it('refuses a day that does not exist at createObject', async () => {
    await expect(
      call('createObject', {
        kind: 'task',
        title: 'the thirtieth of February',
        status: 'inbox',
        dueAt: '2026-02-30',
      }),
    ).rejects.toThrow(/no such day as 2026-02-30/)
  })

  it('refuses both at updateObject, which is the screen and raw GraphQL', async () => {
    const created = await call('createObject', { kind: 'task', title: 'edited', status: 'inbox' })

    await expect(
      call('updateObject', {
        objectId: created.objectId,
        expectedRevisionId: created.revisionId,
        dueAt: '2026-02-30',
      }),
    ).rejects.toThrow(/no such day as 2026-02-30/)

    await expect(
      call('updateObject', {
        objectId: created.objectId,
        expectedRevisionId: created.revisionId,
        dueAt: '2026-09-02T00:00:00.000Z',
      }),
    ).rejects.toThrow(/YYYY-MM-DD/)

    // And the refusal is a call that did not happen, rather than a half-written
    // one: nothing about the task moved.
    const facet = await facetOf(created.objectId)
    expect(facet?.dueAt).toBeUndefined()
  })

  it('refuses both at clarifyTask, the other door an agent can reach', async () => {
    const created = await call('createObject', { kind: 'task', title: 'clarified', status: 'inbox' })

    await expect(
      call('clarifyTask', {
        objectId: created.objectId,
        status: 'scheduled',
        criteria: 'the report is filed',
        dueAt: '2026-02-30',
      }),
    ).rejects.toThrow(/no such day as 2026-02-30/)

    await expect(
      call('clarifyTask', {
        objectId: created.objectId,
        status: 'scheduled',
        criteria: 'the report is filed',
        dueAt: '2026-09-02T00:00:00.000Z',
      }),
    ).rejects.toThrow(/YYYY-MM-DD/)

    // Still where it started. A refused clarification decides nothing.
    const facet = await facetOf(created.objectId)
    expect(facet?.status).toBe('inbox')
    expect(facet?.dueAt).toBeUndefined()
  })

  it('takes a day at clarifyTask and writes it as one', async () => {
    const created = await call('createObject', { kind: 'task', title: 'scheduled', status: 'inbox' })
    await call('clarifyTask', {
      objectId: created.objectId,
      status: 'scheduled',
      criteria: 'the report is filed',
      dueAt: '2026-09-30',
    })

    const facet = await facetOf(created.objectId)
    expect(facet?.dueAt).toBe('2026-09-30')
    expect(String(facet?.statusDueSk).startsWith('2026-09-30#')).toBe(true)
  })

  it('refuses an empty date rather than storing one that sorts before every real one', async () => {
    // `mergedTaskFacet` has no way to spell "there is no date now", so an empty
    // string is not a clearing: it is a due date of zero length, in front of
    // every other value in the key.
    await expect(
      call('createObject', { kind: 'task', title: 'empty', status: 'inbox', dueAt: '' }),
    ).rejects.toThrow(/YYYY-MM-DD/)
  })
})

/**
 * The writers that carry a date through rather than being given one.
 *
 * `validateDueAt` guards what a caller *sends*, and most saves send nothing:
 * a facet is rewritten whole every time, so `updateObject` with only a title
 * and every task transition put back whatever they read. While the old form is
 * still in the table that is how a converted row goes back — a writer reads the
 * facet, the migration converts it and raises its flag, the writer commits, and
 * the instant is stored again with nothing to say so. The revision
 * compare-and-swap cannot catch it: the migration writes `TaskFacet` and moves
 * no revision.
 *
 * So the writer asks the migration's own question at the one place a facet is
 * built. Here that is asked of each door in turn, because "every door" is the
 * claim and a fixture cannot make it.
 */
describe.skipIf(!available)('a save that carries a date through', () => {
  /*
   * These tasks move between states — `blockTask` leaves one waiting,
   * `completeTask` leaves one done — so their facets are taken out again
   * afterwards. The listing tests below read whole status partitions, and a
   * task parked in one of them by a test about something else would be read as
   * part of the ordering under test.
   */
  const made: string[] = []

  afterEach(async () => {
    for (const objectId of made.splice(0)) {
      await db.send(
        new DeleteCommand({
          TableName: tableName('TaskFacet', suffix),
          Key: { workspaceId: WORKSPACE_ID, objectId },
        }),
      )
    }
  })

  /** A task as the old writer left it: the instant, and a key ordered by it. */
  const asTheOldWriterLeftIt = async (objectId: string, dueAt: string) => {
    const facet = await facetOf(objectId)
    const parts = String(facet?.statusDueSk).split('#')
    await db.send(
      new UpdateCommand({
        TableName: tableName('TaskFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        UpdateExpression: 'SET dueAt = :due, statusDueSk = :sk',
        ExpressionAttributeValues: {
          ':due': dueAt,
          ':sk': statusDueSk(
            dueAt,
            String(parts[parts.length - 3]),
            Number(parts[parts.length - 2]),
            objectId,
          ),
        },
      }),
    )
  }

  const aTask = async (title: string, status = 'inbox', dueAt = '2026-12-01') => {
    const written = await call('createObject', { kind: 'task', title, content: '', status, dueAt })
    made.push(written.objectId)
    await asTheOldWriterLeftIt(written.objectId, '2026-09-02T00:00:00.000Z')
    return written
  }

  it('converts it on updateObject, which sends no date when only the title changed', async () => {
    const task = await aTask('renamed, not re-dated')
    expect((await facetOf(task.objectId))?.dueAt).toBe('2026-09-02T00:00:00.000Z')

    await call('updateObject', {
      objectId: task.objectId,
      expectedRevisionId: task.revisionId,
      title: 'renamed',
      content: '',
    })

    const facet = await facetOf(task.objectId)
    expect(facet?.dueAt).toBe('2026-09-02')
    expect(String(facet?.statusDueSk).startsWith('2026-09-02#')).toBe(true)
  })

  it('converts it on clarifyTask, which re-saves a date it was not given', async () => {
    const task = await aTask('clarified, not re-dated')

    await call('clarifyTask', { objectId: task.objectId, status: 'next', criteria: 'a' })

    const facet = await facetOf(task.objectId)
    expect(facet?.dueAt).toBe('2026-09-02')
    expect(String(facet?.statusDueSk).startsWith('2026-09-02#')).toBe(true)
  })

  it('converts it on completeTask, which is a transition and re-saves it too', async () => {
    const task = await aTask('finished, not re-dated')
    await call('clarifyTask', { objectId: task.objectId, status: 'next', criteria: 'a' })
    await asTheOldWriterLeftIt(task.objectId, '2026-09-02T00:00:00.000Z')

    await call('completeTask', { objectId: task.objectId, note: 'done' })

    const facet = await facetOf(task.objectId)
    expect(facet?.dueAt).toBe('2026-09-02')
  })

  it('converts it on blockTask', async () => {
    const task = await aTask('blocked, not re-dated')
    await call('clarifyTask', { objectId: task.objectId, status: 'next', criteria: 'a' })
    await asTheOldWriterLeftIt(task.objectId, '2026-09-02T00:00:00.000Z')

    await call('blockTask', { objectId: task.objectId, note: 'waiting on somebody' })

    expect((await facetOf(task.objectId))?.dueAt).toBe('2026-09-02')
  })

  it('writes a value nobody can decide back exactly as it was', async () => {
    // The other half of the same rule. Converting this would be the guess the
    // migration refuses to make, and it would take the row out of the count
    // that holds the flag down — so the save leaves it, and it stays counted.
    const task = await aTask('ambiguous, and still ambiguous')
    await asTheOldWriterLeftIt(task.objectId, '2026-09-02T23:00:00-08:00')

    await call('updateObject', {
      objectId: task.objectId,
      expectedRevisionId: task.revisionId,
      title: 'renamed',
      content: '',
    })

    const facet = await facetOf(task.objectId)
    expect(facet?.dueAt).toBe('2026-09-02T23:00:00-08:00')
    expect(String(facet?.statusDueSk).startsWith('2026-09-02T23:00:00-08:00#')).toBe(true)
  })
})

describe.skipIf(!available)('the listing while both forms of the date are in the index', () => {
  it('reads a legacy instant in date order with the days around it', async () => {
    const days = ['2026-10-01', '2026-10-03']
    const created: Record<string, string> = {}
    for (const day of days) {
      const { objectId } = await call('createObject', {
        kind: 'task',
        title: `waiting on ${day}`,
        status: 'waiting',
        dueAt: day,
      })
      created[day] = objectId
    }

    /*
     * The row in between, in the form the old writer left.
     *
     * Written through `statusDueSk` rather than as a literal, because that is
     * the function the old writer used and the only thing that makes this the
     * shape production actually produced. What has changed underneath it is the
     * sentinel, which a dated row does not reach.
     */
    const legacy = await call('createObject', {
      kind: 'task',
      title: 'waiting on the 2nd, stored as an instant',
      status: 'waiting',
    })
    const facet = await facetOf(legacy.objectId)
    const parts = String(facet?.statusDueSk).split('#')
    await db.send(
      new UpdateCommand({
        TableName: tableName('TaskFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: legacy.objectId },
        UpdateExpression: 'SET dueAt = :due, statusDueSk = :sk',
        ExpressionAttributeValues: {
          ':due': '2026-10-02T00:00:00.000Z',
          ':sk': statusDueSk(
            '2026-10-02T00:00:00.000Z',
            String(parts[parts.length - 3]),
            Number(parts[parts.length - 2]),
            legacy.objectId,
          ),
        },
      }),
    )

    const listed = (await query('listTasks', { status: 'waiting', limit: 50 })) as {
      items: { objectId: string; dueAt?: string }[]
    }

    expect(listed.items.map((row) => row.objectId)).toEqual([
      created['2026-10-01'],
      legacy.objectId,
      created['2026-10-03'],
    ])
    // And the partition really is the index, not a sort applied afterwards.
    expect(listed.items[1]?.dueAt).toBe('2026-10-02T00:00:00.000Z')
  })

  /**
   * The key `statusDueSk` wrote before `b29c06c` (2026-08-30).
   *
   * The old function is gone, so this is a string built to match it exactly —
   * `amplify/shared/keys.ts` at `b29c06c^`, lines 38-39, was
   * `` `${dueAt ?? DUE_AT_SENTINEL}#${objectId}` ``, and the sentinel of that
   * day was the instant one. That commit left the rows already written alone,
   * so two-element keys are still in the table beside four-element ones.
   */
  const legacyStatusDueSk = (dueAt: string, objectId: string): string => `${dueAt}#${objectId}`

  const setFacet = (objectId: string, dueAt: string, sk: string) =>
    db.send(
      new UpdateCommand({
        TableName: tableName('TaskFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        UpdateExpression: 'SET dueAt = :due, statusDueSk = :sk',
        ExpressionAttributeValues: { ':due': dueAt, ':sk': sk },
      }),
    )

  it('sorts both key shapes and both date forms together, part way through', async () => {
    /*
     * The table as the migration actually finds it, and leaves it for a while.
     *
     * Four rows, one of each combination that can be in `byStatusDue` at once:
     * a day in today's four-element key, an instant in the two-element key
     * written before 2026-08-30, a day in a two-element key — which is what a
     * migrated old row looks like, because the migration replaces the date and
     * keeps the shape — and an instant still in a four-element key. The
     * listing is the index in key order, so all four have to fall on their own
     * dates whatever is behind them.
     */
    const made: Record<string, string> = {}
    for (const day of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04']) {
      const { objectId } = await call('createObject', {
        kind: 'task',
        title: `next on ${day}`,
        status: 'next',
        dueAt: day,
      })
      made[day] = objectId
    }

    // The 2nd: never migrated, and written before the middle two elements
    // existed.
    await setFacet(
      String(made['2026-11-02']),
      '2026-11-02T00:00:00.000Z',
      legacyStatusDueSk('2026-11-02T00:00:00.000Z', String(made['2026-11-02'])),
    )
    // The 3rd: the same era, already converted — the date replaced, the key
    // still two elements.
    await setFacet(
      String(made['2026-11-03']),
      '2026-11-03',
      legacyStatusDueSk('2026-11-03', String(made['2026-11-03'])),
    )
    // The 4th: written after 2026-08-30 and not converted yet, so the instant
    // sits in a four-element key.
    const fourth = await facetOf(String(made['2026-11-04']))
    const parts = String(fourth?.statusDueSk).split('#')
    await setFacet(
      String(made['2026-11-04']),
      '2026-11-04T00:00:00.000Z',
      statusDueSk(
        '2026-11-04T00:00:00.000Z',
        String(parts[parts.length - 3]),
        Number(parts[parts.length - 2]),
        String(made['2026-11-04']),
      ),
    )

    const listed = (await query('listTasks', { status: 'next', limit: 50 })) as {
      items: { objectId: string; dueAt?: string }[]
    }

    expect(listed.items.map((row) => row.objectId)).toEqual([
      made['2026-11-01'],
      made['2026-11-02'],
      made['2026-11-03'],
      made['2026-11-04'],
    ])
    // And it really is the stored mixture being read, not four days that were
    // quietly normalised on the way in.
    expect(listed.items.map((row) => row.dueAt)).toEqual([
      '2026-11-01',
      '2026-11-02T00:00:00.000Z',
      '2026-11-03',
      '2026-11-04T00:00:00.000Z',
    ])
  })

  it('keeps an undated task last against a sentinel of either shape', async () => {
    const dated = await call('createObject', {
      kind: 'task',
      title: 'someday, dated',
      status: 'someday',
      dueAt: '2030-01-01',
    })
    const undated = await call('createObject', {
      kind: 'task',
      title: 'someday, undated',
      status: 'someday',
    })

    // The same task as the old writer left it: no `dueAt`, and the sentinel it
    // used to carry in the key.
    const legacy = await call('createObject', {
      kind: 'task',
      title: 'someday, undated before this was a day',
      status: 'someday',
    })
    const facet = await facetOf(legacy.objectId)
    const parts = String(facet?.statusDueSk).split('#')
    await db.send(
      new UpdateCommand({
        TableName: tableName('TaskFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: legacy.objectId },
        UpdateExpression: 'SET statusDueSk = :sk',
        ExpressionAttributeValues: {
          ':sk': statusDueSk(
            '9999-12-31T00:00:00.000Z',
            String(parts[parts.length - 3]),
            Number(parts[parts.length - 2]),
            legacy.objectId,
          ),
        },
      }),
    )

    const listed = (await query('listTasks', { status: 'someday', limit: 50 })) as {
      items: { objectId: string }[]
    }
    const order = listed.items.map((row) => row.objectId)

    // Whichever way round the two sentinels fall, neither may come before a
    // task that has a date.
    expect(order[0]).toBe(dated.objectId)
    expect(order.slice(1).sort()).toEqual([undated.objectId, legacy.objectId].sort())
  })
})
