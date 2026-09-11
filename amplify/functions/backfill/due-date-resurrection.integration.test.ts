import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { statusDueSk } from '../../shared/keys'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The order the compare-and-swap does not cover, and cannot.
 *
 * `rewriteDueAt` refuses to put the migration's conversion over a writer that
 * got there first. Nothing in it addresses the other way round: a writer that
 * read the facet *before* the migration ran and commits *after* it. That writer
 * sends no due date at all — it is saving a title — so `validateDueAt` never
 * sees one, and the revision compare-and-swap it does carry has nothing to
 * disagree with, because the migration writes `TaskFacet` and moves no revision.
 * The instant goes back, the next run answers `complete: true, written: 0`
 * because its flag is already up, and the old form stays for good. The flag
 * saying every due date in this workspace is a day is then simply false.
 *
 * Retiring the old writers does not help: the writer here is this commit's own.
 *
 * Asserting afterwards cannot see it either, which is why this needs a proxy.
 * Run the two in sequence and the migration converts a row the writer has
 * already finished with, and every ordering looks the same at the end. So the
 * resolver goes through a proxy that runs the whole migration when it sees the
 * save's transaction go out, and the transaction then commits on top of a row
 * that has been converted underneath it.
 */
const suffix = `duerez${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)

let proxy: DdbProxy
let runDueDateBackfill: (deadline: number) => Promise<Record<string, unknown>>
let objects: (event: unknown) => Promise<Record<string, unknown>>

const me = 'member-1'

const call = (fieldName: string, args: Record<string, unknown>) =>
  objects({
    typeName: 'Mutation',
    fieldName,
    arguments: args,
    identity: { sub: me },
  }) as unknown as Promise<{ objectId: string; revisionId: string }>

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
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(tableEnvironment(suffix))

  // Each handler builds its client as the module loads, so the endpoint each
  // one gets is decided by what is set when it is imported. The migration goes
  // straight to the database — it is what the hook calls, and a hook that
  // re-entered on its own requests would deadlock rather than test anything —
  // and the resolver goes through the proxy, because its transaction is the
  // request that has to be held.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = LOCAL_ENDPOINT
  ;({ runDueDateBackfill } = (await import('./handler')) as never)
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  ;({ handler: objects } = (await import('../objects/handler')) as never)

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
  if (!available) return
  proxy.onRequest = undefined
  await proxy.close()
  await dropTables(client, suffix)
}, 60_000)

describe.skipIf(!available)('a save that read the facet before the migration ran', () => {
  it('cannot put the old spelling back after the flag has gone up', async () => {
    const task = await call('createObject', {
      kind: 'task',
      title: 'dated before any of this',
      content: '',
      status: 'next',
      dueAt: '2026-12-01',
    })

    // As the old writer left it. Written through `statusDueSk` so the key is
    // the shape production actually produced, with the row's own createdAt and
    // position kept.
    const before = await facetOf(task.objectId)
    const parts = String(before?.statusDueSk).split('#')
    await db.send(
      new UpdateCommand({
        TableName: tableName('TaskFacet', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: task.objectId },
        UpdateExpression: 'SET dueAt = :due, statusDueSk = :sk',
        ExpressionAttributeValues: {
          ':due': '2026-09-02T00:00:00.000Z',
          ':sk': statusDueSk(
            '2026-09-02T00:00:00.000Z',
            String(parts[parts.length - 3]),
            Number(parts[parts.length - 2]),
            task.objectId,
          ),
        },
      }),
    )

    /*
     * The migration runs in the gap between the save's read and its write.
     *
     * Hooked on the transaction rather than on the read: on the read it would
     * land before the resolver had anything in its hand, and the save would
     * simply pick up the converted value — which proves nothing, because there
     * would then be no stale value for the write to carry.
     */
    let migrated: Record<string, unknown> | undefined
    proxy.onRequest = async (event) => {
      if (event.operation !== 'TransactWriteItems') return
      if (!event.transactTables?.includes(tableName('TaskFacet', suffix))) return
      proxy.onRequest = undefined
      migrated = await runDueDateBackfill(Date.now() + 60_000)
    }

    await call('updateObject', {
      objectId: task.objectId,
      expectedRevisionId: task.revisionId,
      title: 'renamed while the migration was running',
      content: '',
    })
    proxy.onRequest = undefined

    // The migration really did finish in the gap, and really did say so.
    expect(migrated).toMatchObject({ complete: true, missing: 0 })

    const facet = await facetOf(task.objectId)
    // Not `2026-09-02T00:00:00.000Z`, which is the value the save had in its
    // hand and would otherwise have put straight back.
    expect(facet?.dueAt).toBe('2026-09-02')
    expect(String(facet?.statusDueSk).startsWith('2026-09-02#')).toBe(true)

    // And the claim the flag makes is still true afterwards, which is the whole
    // point: a second run finds nothing to do and nothing to count. Without the
    // conversion in the writer this is where it would be lost for good — the
    // flag is up, so the campaign returns at once and never looks again.
    const again = await runDueDateBackfill(Date.now() + 60_000)
    expect(again).toMatchObject({ complete: true, missing: 0 })
    expect((await facetOf(task.objectId))?.dueAt).toBe('2026-09-02')
  }, 60_000)
})
