import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { UNTIL_CLOSE, UNTIL_OPEN, untilIn } from '../../shared/decisions'
import { addressedTag, wsUpdatedSk } from '../../shared/keys'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * What a waiting task is waiting for, and how it gets looked at again.
 *
 * The two halves of the same complaint. `waitingOn` has only ever been an
 * address — free text turned into a `user:` tag, with nothing checking that
 * such a member exists — so a task waiting on a release had nowhere to say so
 * and no way to be seen again. Neither half is provable against a fixture: what
 * `until` must *not* do is produce a holder, and holders are derived from the
 * tags a previous call wrote, so the calls are made through the resolver
 * against a real table.
 */
const suffix = `wait${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler

const me = 'member-1'
const answerer = 'member-2'

type Written = { objectId: string; revisionId: string; status?: string }
type Row = {
  objectId: string
  status: string
  holders?: string[]
  availability?: string
  untouchedForDays?: number
}

const call = (fieldName: string, args: Record<string, unknown>, actor = me) =>
  handler({
    typeName: 'Mutation',
    fieldName,
    arguments: args,
    identity: { sub: actor },
  }) as unknown as Promise<Written>

const query = (fieldName: string, args: Record<string, unknown>, actor = me) =>
  handler({
    typeName: 'Query',
    fieldName,
    arguments: args,
    identity: { sub: actor },
  }) as unknown as Promise<Record<string, unknown>>

const read = (objectId: string) =>
  query('readObject', { objectId }) as unknown as Promise<{
    content?: string
    tags: string[]
    status?: string
  }>

/** A task in `waiting`, reached the only way one can be: captured, then blocked. */
const blocked = async (title: string, args: Record<string, unknown> = {}) => {
  const task = await call('createObject', { kind: 'task', title, content: '', status: 'inbox' })
  const moved = await call('blockTask', { objectId: task.objectId, ...args })
  return { ...task, status: moved.status }
}

const waitingRows = async (actor = me): Promise<Row[]> => {
  const answer = (await query('orient', { withIdentity: false }, actor)) as unknown as {
    waiting: { items: Row[]; hasMore: boolean }
  }
  return answer.waiting.items
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(env)
  process.env.AWS_ENDPOINT_URL_DYNAMODB = LOCAL_ENDPOINT
  ;({ handler } = (await import('./handler')) as never)

  for (const memberId of [me, answerer]) {
    await db.send(
      new PutCommand({
        TableName: tableName('Member', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          memberId,
          role: 'admin',
          status: 'active',
          createdAt: 'now',
          updatedAt: 'now',
        },
      }),
    )
  }
  await db.send(
    new PutCommand({
      TableName: tableName('Workspace', suffix),
      Item: { workspaceId: WORKSPACE_ID, adminCount: 2, treeVersion: 0, createdAt: 'now' },
    }),
  )
}, 120_000)

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
})

/*
 * The orientation suite runs first, and that is not arbitrary.
 *
 * `orient` carries `ORIENT_TASK_LIMIT` rows of each list — five — in the order
 * `byStatusDue` holds them, which for undated tasks is oldest captured first.
 * So a suite that filled the `waiting` partition before asking what
 * orientation shows would be asking about the sixth row of a five-row list,
 * and would fail for a reason that has nothing to do with what it is checking.
 */
describe.skipIf(!available)('waiting tasks coming back into view', () => {
  it('shows a waiting task nobody holds, with how long since it was touched', async () => {
    const task = await blocked('nobody is holding this one', { until: 'the thing happens' })

    const rows = await waitingRows()
    const row = rows.find((item) => item.objectId === task.objectId)
    // Addressed to nobody, so `myTasks` cannot find it and nothing else in
    // orientation could: before this list it was written and then gone.
    expect(row).toBeDefined()
    expect(row!.status).toBe('waiting')
    expect(row!.untouchedForDays).toBe(0)
  })

  it('counts days since the last write, not days in this status', async () => {
    const task = await blocked('untouched for a while', { until: 'somebody looks at it' })

    /*
     * The stamp moved rather than the clock, because the number's claim is
     * about `Object.updatedAt` and nothing else. The feed's sort key moves with
     * it — it is `updatedAt#objectId` — so writing one without the other would
     * leave a row this suite has no business leaving.
     *
     * The tag rows are left where they are deliberately: this task carries no
     * `user:` or `context:agent` tag, so no tag-driven query in orientation
     * reads it, and `byStatusDue` — which is what the waiting list drives on —
     * knows nothing about them.
     */
    const updatedAt = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString()
    await db.send(
      new UpdateCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: task.objectId },
        UpdateExpression: 'SET updatedAt = :at, wsUpdatedSk = :sk',
        ExpressionAttributeValues: {
          ':at': updatedAt,
          ':sk': wsUpdatedSk(updatedAt, task.objectId),
        },
      }),
    )

    const rows = await waitingRows()
    expect(rows.find((item) => item.objectId === task.objectId)!.untouchedForDays).toBe(5)

    // And the number is a reading of that stamp rather than a stored count:
    // writing to the task again resets it, which is exactly what the field is
    // named for and exactly what "days waiting" would not do.
    await call('blockTask', { objectId: task.objectId, until: 'somebody looks at it again' })
    const again = await waitingRows()
    expect(again.find((item) => item.objectId === task.objectId)!.untouchedForDays).toBe(0)
  })

  it('does not say the same task is both addressed to you and merely waiting', async () => {
    const task = await blocked('escalated to me', { waitingOn: me })

    const answer = (await query('orient', { withIdentity: false })) as unknown as {
      myTasks: { items: Row[] }
      waiting: { items: Row[] }
    }
    // Two headings claiming one row leave a reader unable to tell which was the
    // true one, which is the rule `agentQueue` already keeps against `myTasks`.
    expect(answer.myTasks.items.map((row) => row.objectId)).toContain(task.objectId)
    expect(answer.waiting.items.map((row) => row.objectId)).not.toContain(task.objectId)
  })

  it('leaves the facet alone: nothing new is stored to answer the number', async () => {
    const task = await blocked('what the facet knows', { until: 'the event' })

    const { Item } = await db.send(
      new GetCommand({
        TableName: tableName('TaskFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: task.objectId },
        ConsistentRead: true,
      }),
    )
    /*
     * The attribute that was planned and then not added, asserted absent.
     *
     * A facet attribute would have to be carried by `export` and `import` or
     * the value is lost on a round trip, and the number is derivable from a
     * stamp every object already has. What is bought by not adding it is no
     * schema change and no migration; what is given up is precision when a
     * waiting task is edited — which is why the field is named for the stamp.
     */
    expect(Item).toBeDefined()
    expect(Object.keys(Item!)).not.toContain('waitingSince')
  })
})

describe.skipIf(!available)('the condition a waiting task names, beside the address', () => {
  it('records until on its own, and gives the task to nobody', async () => {
    const task = await blocked('waiting on the release', {
      until: 'the 1.4 release is published',
      note: 'nothing to ask anybody',
    })
    expect(task.status).toBe('waiting')

    const after = await read(task.objectId)
    // Read back structurally rather than found in the prose, which is the whole
    // reason it goes between markers.
    expect(untilIn(String(after.content))).toMatchObject({
      ok: true,
      until: 'the 1.4 release is published',
    })
    // And the thing `waitingOn` would have done: no member invented, nobody
    // holding it. A `user:` tag here is read by holdersOf, by what orient says
    // is addressed to you, by taskAvailability and by clarifiableBy.
    expect(after.tags.some((tag) => tag.startsWith('user:'))).toBe(false)
  })

  it('records waitingOn on its own, as the address it has always been', async () => {
    const task = await blocked('waiting on a person', { waitingOn: answerer })

    const after = await read(task.objectId)
    expect(after.tags).toContain(addressedTag(answerer))
    expect(untilIn(String(after.content))).toMatchObject({ ok: true, until: null })
  })

  it('takes both, and keeps them apart', async () => {
    const task = await blocked('waiting on both', {
      waitingOn: answerer,
      until: 'they have seen the draft',
    })

    const after = await read(task.objectId)
    expect(after.tags).toContain(addressedTag(answerer))
    expect(untilIn(String(after.content))).toMatchObject({
      ok: true,
      until: 'they have seen the draft',
    })
  })

  it('leaves holders and availability exactly as a block without it leaves them', async () => {
    // The assertion the whole argument rests on: a condition is not a holder.
    // Two tasks, identical but for `until`, read back through the listing that
    // derives both answers.
    const plain = await blocked('blocked with nothing said')
    const condition = await blocked('blocked with a condition', { until: 'the window opens' })

    const page = (await query('listTasks', { status: 'waiting' })) as unknown as { items: Row[] }
    const of = (objectId: string) => page.items.find((row) => row.objectId === objectId)!

    expect(of(condition.objectId).holders).toEqual(of(plain.objectId).holders)
    expect(of(condition.objectId).availability).toBe(of(plain.objectId).availability)
    expect(of(condition.objectId).holders).toEqual([])
  })

  it('replaces the condition when the task is blocked again', async () => {
    const task = await blocked('waiting on one thing, then another', { until: 'the first thing' })
    await call('blockTask', { objectId: task.objectId, until: 'the second thing' })

    const after = await read(task.objectId)
    expect(untilIn(String(after.content))).toMatchObject({ ok: true, until: 'the second thing' })
    expect(String(after.content).split(UNTIL_OPEN)).toHaveLength(2)
  })

  it('refuses a condition carrying the markers that say where it goes', async () => {
    const task = await blocked('a condition that would break its own markers')
    await expect(
      call('blockTask', { objectId: task.objectId, until: `x ${UNTIL_CLOSE} y` }),
    ).rejects.toThrow(/may not contain/)
  })
})
