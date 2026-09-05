import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { linkTag } from '../../shared/keys'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * What a finished task points at, and when it is allowed to point at all.
 *
 * The tag is the whole value: a sentence in the body says what came of the
 * task to whoever reads that task, while `objectId:` answers the other
 * direction — what did this finding close — which is the question nobody can
 * ask of prose.
 *
 * That is only worth writing if the thing it names is really there, and "read
 * it first, then write the tag" cannot promise it: the gap between the two is
 * long enough to delete an object in, and what survives is a reference to
 * nothing. So the check rides in the write's own transaction, and these tests
 * exist to prove that it does rather than that it usually does — which is why
 * one of them deletes the evidence while the write is in flight.
 */
const suffix = `evid${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler
let proxy: DdbProxy

const member = 'member-1'
const identity = { sub: member }

type Written = { objectId: string; revisionId: string; status?: string }

const call = (fieldName: string, args: Record<string, unknown>) =>
  handler({ typeName: 'Mutation', fieldName, arguments: args, identity }) as unknown as Promise<Written>

const read = (objectId: string) =>
  handler({ typeName: 'Query', fieldName: 'readObject', arguments: { objectId }, identity }) as unknown as Promise<{
    status?: string
    tags: string[]
  }>

const aTask = (title: string) => call('createObject', { kind: 'task', title, content: '', status: 'next' })
const aFinding = (title: string) =>
  call('createObject', { kind: 'note', title, content: 'what was concluded' })

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(env)
  // The handler builds its client at import, so the proxy has to be the
  // endpoint before that.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  ;({ handler } = (await import('./handler')) as never)

  await db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        memberId: member,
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
}, 120_000)

afterEach(() => {
  proxy.onRequest = undefined
})

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await dropTables(client, suffix)
})

describe.skipIf(!available)('finishing a task against what came of it', () => {
  it('keeps the link as a tag, which is what can be read back', async () => {
    const task = await aTask('write the thing up')
    const finding = await aFinding('what the thing turned out to be')

    await call('completeTask', { objectId: task.objectId, note: 'written up', evidence: finding.objectId })

    const closed = await read(task.objectId)
    expect(closed.status).toBe('done')
    expect(closed.tags).toContain(linkTag(finding.objectId))
  })

  it('adds nothing when no evidence is named, as it always did', async () => {
    const task = await aTask('nothing to point at')
    await call('completeTask', { objectId: task.objectId, note: 'done' })

    const closed = await read(task.objectId)
    expect(closed.status).toBe('done')
    expect(closed.tags.some((tag) => tag.startsWith('objectId:'))).toBe(false)
  })

  it('refuses an id nothing answers to, and leaves the task open', async () => {
    const task = await aTask('pointed at nothing')

    await expect(
      call('completeTask', { objectId: task.objectId, evidence: 'no-such-object' }),
    ).rejects.toThrow(/evidence must name something that exists/)

    // The refusal is the whole transaction, so the task did not move either. A
    // task closed with a dangling reference would be worse than one not closed.
    expect((await read(task.objectId)).status).toBe('next')
  })

  it('refuses a tombstone, which exists as a row and is not there as an object', async () => {
    const task = await aTask('pointed at a tombstone')
    const gone = await aFinding('deleted before it was cited')
    await call('deleteObject', { objectId: gone.objectId, expectedRevisionId: gone.revisionId })

    await expect(
      call('completeTask', { objectId: task.objectId, evidence: gone.objectId }),
    ).rejects.toThrow(/evidence must name something that exists/)
  })

  it('refuses the task itself, which states nothing', async () => {
    const task = await aTask('its own evidence')
    await expect(
      call('completeTask', { objectId: task.objectId, evidence: task.objectId }),
    ).rejects.toThrow(/cannot be its own evidence/)
    expect((await read(task.objectId)).status).toBe('next')
  })

  it('refuses evidence deleted after it was read and before the write landed', async () => {
    const task = await aTask('raced')
    const finding = await aFinding('deleted mid-write')

    // The moment a read-then-write cannot cover. Everything the transition
    // needed has been read; the transaction has not reached the server. If the
    // check lived in a read, this write would now store a tag naming a
    // tombstone and nothing would ever say so.
    proxy.onRequest = async (event) => {
      if (event.operation !== 'TransactWriteItems') return
      // Cleared first: the delete below goes through this same proxy.
      proxy.onRequest = undefined
      await call('deleteObject', {
        objectId: finding.objectId,
        expectedRevisionId: finding.revisionId,
      })
    }

    await expect(
      call('completeTask', { objectId: task.objectId, evidence: finding.objectId }),
    ).rejects.toThrow(/evidence must name something that exists/)

    // And named as a refusal rather than as a race: read as a conflict it
    // would be retried, and the message would blame the pace of the workspace
    // for something no amount of retrying can fix.
    expect((await read(task.objectId)).status).toBe('next')
  })

  it('still calls a lost compare-and-swap a conflict', async () => {
    // The other half of the same decoding. A guard refusing and the object
    // moving under the write arrive in the same exception, and only their
    // position tells them apart — so the ordinary conflict has to still be
    // resolved by retrying rather than reported as bad evidence.
    const task = await aTask('changed underneath')
    const finding = await aFinding('perfectly good evidence')

    let raced = false
    proxy.onRequest = async (event) => {
      if (raced || event.operation !== 'TransactWriteItems') return
      raced = true
      proxy.onRequest = undefined
      // Moves the task's currentRevisionId on, which is what the transition's
      // compare-and-swap is holding.
      await call('updateObject', {
        objectId: task.objectId,
        expectedRevisionId: task.revisionId,
        title: 'changed underneath, by somebody else',
      })
    }

    await call('completeTask', { objectId: task.objectId, evidence: finding.objectId })

    const closed = await read(task.objectId)
    expect(closed.status).toBe('done')
    expect(closed.tags).toContain(linkTag(finding.objectId))
  })
})
