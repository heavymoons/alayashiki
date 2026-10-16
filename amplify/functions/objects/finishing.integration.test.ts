import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { COMPLETES_PER_WRITE, WORKSPACE_ID } from '../../shared/constants'
import { CRITERIA_CLOSE, CRITERIA_OPEN } from '../../shared/decisions'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Finishing, as part of the report rather than a call after it.
 *
 * Two halves of one fault. A write that ends a phase hands back the tasks still
 * open under the same anchors and used to tell the caller to close one with
 * `complete_task` — a second call that, in six weeks of real use, was made
 * zero times. And `capture` wrote every line into `inbox`, where taking it
 * needed another call nobody made either, so the inbox filled with tasks that
 * every listing reported as `needsClarification`.
 *
 * Against a real table because every property worth having is about rows a
 * previous call wrote: that the evidence tag names the object this call
 * produced, that a completion failing does not take the write down with it,
 * that a decided line is genuinely claimable afterwards. None of those can be
 * seen in a transaction that was built and never sent.
 */
const suffix = `fin${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler

const me = 'member-1'
const other = 'member-2'

type NotCompleted = { objectId: string; reason: string }
type Written = {
  objectId: string
  revisionId: string
  status?: string
  completed?: string[]
  notCompleted?: NotCompleted[]
  items?: { objectId: string; title: string }[]
}
type Read = { status?: string; content?: string; tags: string[]; currentRevisionId: string }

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

const read = (objectId: string) => query('readObject', { objectId }) as unknown as Promise<Read>

/** A task under an anchor, in whatever state the test needs it in. */
const aTask = (title: string, anchor: string, status = 'next') =>
  call('createObject', { kind: 'task', title, content: '', status, tags: [anchor] })

const progress = (anchor: string, args: Record<string, unknown> = {}) =>
  call('recordProgress', {
    project: 'finishing',
    summary: 'did the thing',
    anchors: [anchor],
    ...args,
  })

const finding = (anchor: string, subject: string, args: Record<string, unknown> = {}) =>
  call('recordFinding', {
    anchors: [anchor],
    type: 'research',
    title: `about ${subject}`,
    content: 'what was concluded',
    holds: 'here',
    subject,
    ...args,
  })

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  useLocalEnvironment(env)
  process.env.AWS_ENDPOINT_URL_DYNAMODB = LOCAL_ENDPOINT
  ;({ handler } = (await import('./handler')) as never)

  for (const memberId of [me, other]) {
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

describe.skipIf(!available)('closing a task in the call that reports the work', () => {
  it('closes what a work log entry finished, with the entry as the evidence', async () => {
    const anchor = 'repo:fin-progress'
    const task = await aTask('the thing that got done', anchor)

    const written = await progress(anchor, { completes: [task.objectId] })

    expect(written.completed).toEqual([task.objectId])
    expect(written.notCompleted).toBeUndefined()

    const after = await read(task.objectId)
    expect(after.status).toBe('done')
    // The whole reason there is no evidence argument: the object this call just
    // wrote is the answer to "what came of it", read back here as the link the
    // task now carries.
    expect(after.tags).toContain(`objectId:${written.objectId}`)
    expect(after.tags).toContain(`finishedBy:${me}`)
    expect(after.content).toContain('Finished by')
  })

  it('closes what a finding finished, with the finding as the evidence', async () => {
    const anchor = 'repo:fin-finding'
    const task = await aTask('what the research settled', anchor)

    const written = await finding(anchor, 'the closing', { completes: [task.objectId] })

    expect(written.completed).toEqual([task.objectId])
    const after = await read(task.objectId)
    expect(after.status).toBe('done')
    expect(after.tags).toContain(`objectId:${written.objectId}`)
  })

  it('closes several at once, which is what a reply naming three is for', async () => {
    const anchor = 'repo:fin-several'
    const tasks = await Promise.all([
      aTask('one', anchor),
      aTask('two', anchor),
      aTask('three', anchor),
    ])
    const written = await progress(anchor, { completes: tasks.map((task) => task.objectId) })

    expect(written.completed?.sort()).toEqual(tasks.map((task) => task.objectId).sort())
    for (const task of tasks) expect((await read(task.objectId)).status).toBe('done')
  })

  it('does not need the caller to be holding the task', async () => {
    // `complete_task` never required it either — `transitionTask` consults
    // `claimableByAgent` only under `requireClaimable`, which `claim_task`
    // alone sets — so nothing had to be loosened for this. Pinned because the
    // opposite would be invisible until a held task refused to close.
    const anchor = 'repo:fin-unheld'
    const captured = await call('capture', {
      anchors: [anchor],
      decided: [
        { line: 'offered to agents, taken by one', criteria: 'done when it is done', forAgent: true },
      ],
    })
    const objectId = captured.items![0]!.objectId
    await call('claimTask', { objectId }, other)
    expect((await read(objectId)).tags).toContain(`user:${other}`)

    const written = await progress(anchor, { completes: [objectId] })
    expect(written.completed).toEqual([objectId])
    // And the hold is gone, because nobody holds a finished task.
    expect((await read(objectId)).tags).not.toContain(`user:${other}`)
  })
})

describe.skipIf(!available)('what a write says about a task it could not close', () => {
  const reasonFor = (written: Written, objectId: string) =>
    (written.notCompleted ?? []).find((row) => row.objectId === objectId)?.reason ?? ''

  it('names the reason for a task already finished, and still writes the entry', async () => {
    const anchor = 'repo:fin-done'
    const task = await aTask('finished once already', anchor)
    const first = await progress(anchor, { completes: [task.objectId] })
    expect(first.completed).toEqual([task.objectId])

    const second = await progress(anchor, { completes: [task.objectId] })
    // The write happened: a caller told otherwise writes the entry twice.
    expect(second.objectId).toBe(first.objectId)
    expect(second.revisionId).not.toBe(first.revisionId)
    expect(second.completed).toBeUndefined()
    expect(reasonFor(second, task.objectId)).toContain('already done')
  })

  it('tells a deletion apart from an id that was never there', async () => {
    const anchor = 'repo:fin-gone'
    const task = await aTask('about to be deleted', anchor)
    await call('deleteObject', {
      objectId: task.objectId,
      expectedRevisionId: task.revisionId,
    })
    const missing = '00000000-0000-4000-8000-000000000000'

    const written = await progress(anchor, { completes: [task.objectId, missing] })

    // Two different things to do about it: one was a task and is gone, the
    // other never existed, and `loadObject` answers both with "not found".
    expect(reasonFor(written, task.objectId)).toContain('has been deleted')
    expect(reasonFor(written, missing)).toContain('no object with this id')
    expect(written.completed).toBeUndefined()
    expect(written.objectId).toBeTruthy()
  })

  it('says what an object is when it is not a task', async () => {
    const anchor = 'repo:fin-note'
    const note = await call('createObject', {
      kind: 'note',
      title: 'not a task at all',
      content: 'x',
      tags: [anchor],
    })
    const written = await progress(anchor, { completes: [note.objectId] })
    expect(reasonFor(written, note.objectId)).toBe('this is a note, not a task')
  })

  it('refuses to make the object it just wrote the task it closed', async () => {
    /*
     * Reachable, and only here: a work log's id is `log-{project}`, so a
     * caller can name the very object this call is appending to. "What came of
     * this task is this task" states nothing — and it is also two actions on
     * one key, which a transaction refuses in words about DynamoDB rather than
     * about the task.
     */
    const written = await progress('repo:fin-itself', { completes: ['log-finishing'] })
    expect(written.objectId).toBe('log-finishing')
    expect(reasonFor(written, 'log-finishing')).toContain('cannot be both the task')
    expect(written.completed).toBeUndefined()
  })

  it('reports one failure without dropping the completion beside it', async () => {
    const anchor = 'repo:fin-mixed'
    const open = await aTask('this one closes', anchor)
    const written = await progress(anchor, {
      completes: [open.objectId, '00000000-0000-4000-8000-000000000001'],
    })
    expect(written.completed).toEqual([open.objectId])
    expect(written.notCompleted).toHaveLength(1)
    expect((await read(open.objectId)).status).toBe('done')
  })
})

describe.skipIf(!available)('how many a write will close', () => {
  it('refuses more than the cap, and writes nothing at all', async () => {
    const anchor = 'repo:fin-cap'
    const tooMany = Array.from(
      { length: COMPLETES_PER_WRITE + 1 },
      (_, i) => `00000000-0000-4000-8000-00000000001${i}`,
    )
    await expect(
      call('recordProgress', {
        project: 'fin-cap-project',
        summary: 'should not be written',
        anchors: [anchor],
        completes: tooMany,
      }),
    ).rejects.toThrow(new RegExp(`at most ${COMPLETES_PER_WRITE} tasks`))

    // Refused before the entry, which is the only moment refusing is honest:
    // afterwards the caller writes the entry again.
    await expect(read('log-fin-cap-project')).rejects.toThrow(/not found/)
  })

  it('is not refused for naming the same task twice', async () => {
    const anchor = 'repo:fin-repeat'
    const tasks = await Promise.all([
      aTask('a', anchor),
      aTask('b', anchor),
      aTask('c', anchor),
    ])
    const named = [...tasks.map((task) => task.objectId), tasks[0]!.objectId]
    const written = await progress(anchor, { completes: named })
    expect(written.completed).toHaveLength(COMPLETES_PER_WRITE)
  })
})

describe.skipIf(!available)('capture reaching next', () => {
  it('lands a decided line in next, with the criteria at the top of its body', async () => {
    const written = await call('capture', {
      anchors: ['repo:fin-decided'],
      decided: [{ line: 'write the thing', criteria: 'the suite is green on main' }],
    })
    const objectId = written.items![0]!.objectId
    const task = await read(objectId)

    expect(task.status).toBe('next')
    expect(task.content).toBe(
      `${CRITERIA_OPEN}\nthe suite is green on main\n${CRITERIA_CLOSE}`,
    )
    expect(task.tags).toContain('repo:fin-decided')
  })

  it('is claimable when forAgent said so, which is the whole point', async () => {
    // Every task in the real workspace sat at `needsClarification`, and
    // `claim_task` refuses that outright. A decided line arriving offered is
    // the one thing that changes.
    const written = await call('capture', {
      anchors: ['repo:fin-claimable'],
      decided: [
        { line: 'something an agent can take', criteria: 'the backfill runs twice', forAgent: true },
      ],
    })
    const objectId = written.items![0]!.objectId
    expect((await read(objectId)).tags).toContain('context:agent')

    const claimed = await call('claimTask', { objectId })
    expect(claimed.status).toBe('next')
    expect((await read(objectId)).tags).toContain(`user:${me}`)
  })

  it('is in next but not offered when forAgent was left off', async () => {
    const anchor = 'repo:fin-notoffered'
    const written = await call('capture', {
      anchors: [anchor],
      decided: [{ line: 'mine to do', criteria: 'done when I say so' }],
    })
    const objectId = written.items![0]!.objectId

    const listed = (await query('listTasksByTag', { tags: [anchor] })) as unknown as {
      items: { objectId: string; status: string; availability: string }[]
    }
    const row = listed.items.find((item) => item.objectId === objectId)
    expect(row).toMatchObject({ status: 'next', availability: 'notOffered' })

    // And refused rather than quietly taken, which is what `notOffered` means.
    await expect(call('claimTask', { objectId })).rejects.toThrow(/not marked for agents/)
  })

  it('still puts an undecided line in inbox, beside a decided one', async () => {
    const anchor = 'repo:fin-both'
    const written = await call('capture', {
      anchors: [anchor],
      items: ['nobody has decided this'],
      decided: [{ line: 'this one is decided', criteria: 'green', forAgent: true }],
    })
    expect(written.items).toHaveLength(2)
    const statuses = await Promise.all(
      written.items!.map(async (item) => [item.title, (await read(item.objectId)).status]),
    )
    expect(Object.fromEntries(statuses)).toEqual({
      'nobody has decided this': 'inbox',
      'this one is decided': 'next',
    })
  })

  it('writes one task for a line sent as both decided and captured', async () => {
    const written = await call('capture', {
      anchors: ['repo:fin-dedupe'],
      items: ['the same line'],
      decided: [{ line: 'the same line', criteria: 'green' }],
    })
    expect(written.items).toHaveLength(1)
    expect((await read(written.items![0]!.objectId)).status).toBe('next')
  })

  it('refuses criteria that say nothing, and criteria carrying the markers', async () => {
    await expect(
      call('capture', { decided: [{ line: 'a', criteria: '   ' }] }),
    ).rejects.toThrow(/criteria is required/)
    await expect(
      call('capture', { decided: [{ line: 'a', criteria: `x ${CRITERIA_OPEN} y` }] }),
    ).rejects.toThrow(/those mark where it goes/)
  })

  it('still refuses a call with nothing in either half', async () => {
    await expect(call('capture', {})).rejects.toThrow(/nothing to capture/)
    await expect(call('capture', { items: [], decided: [] })).rejects.toThrow(
      /nothing to capture/,
    )
  })

  it('commits a batch sitting exactly on the action ceiling, and refuses one past it', async () => {
    // Twenty offered lines with no anchors is five actions each — a revision,
    // the object, its facet, `context:agent` and `userId:` — which is exactly
    // the hundred `TransactWriteItems` allows. The arithmetic being one out
    // here is a refusal in words about DynamoDB, after the caller was told the
    // limit was twenty.
    const decided = Array.from({ length: 20 }, (_, i) => ({
      line: `ceiling ${i}`,
      criteria: 'green',
      forAgent: true,
    }))
    const written = await call('capture', { decided })
    expect(written.items).toHaveLength(20)

    await expect(
      call('capture', { items: ['one too many'], decided }),
    ).rejects.toThrow(/at most 20 lines can be captured at once with 0 routing tags and 20 offered to agents; this is 21/)
  })

  it('counts the offers against the lines, and says so when it refuses', async () => {
    // Three anchors leave room for fourteen captured lines and only twelve when
    // every line is offered, because the offers cost a row apiece.
    const decided = Array.from({ length: 13 }, (_, i) => ({
      line: `offered ${i}`,
      criteria: 'green',
      forAgent: true,
    }))
    await expect(
      call('capture', { anchors: ['repo:a', 'repo:b', 'repo:c'], decided }),
    ).rejects.toThrow(/at most 12 lines .* 3 routing tags and 13 offered to agents; this is 13/)
  })
})
