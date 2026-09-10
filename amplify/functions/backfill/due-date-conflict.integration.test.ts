import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { statusDuePk, statusDueSk } from '../../shared/keys'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * What may happen between the migration reading a row and rewriting it.
 *
 * The whole campaign is a read followed by a write, and the read is a `Scan`
 * that may be minutes old by the time the write goes out. In between, somebody
 * can save that task — and a save writes the whole facet, in the new form,
 * through a resolver that knows what the date means. Putting the converted old
 * value over the top of that is not a stale write to be retried; it is the
 * person's edit undone by a repair.
 *
 * Asserting afterwards cannot see it. Both orders leave a row with a date in
 * it, and a test that only looked at the end would pass against a write with no
 * condition at all. So the two requests are separated: a proxy in front of
 * DynamoDB Local runs the live writer's edit when it sees the migration's
 * update go out, so that update arrives at a row that has moved since it was
 * read.
 */
const suffix = `duecas${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)

let proxy: DdbProxy
let runDueDateBackfill: (deadline: number) => Promise<Record<string, unknown>>

const CREATED = '2026-08-30T00:00:00.000Z'
const objectId = 'task-edited-under-the-walk'

const facetOf = async () => {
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
  // The handler builds its client when the module loads, so the proxy has to be
  // where it will look before the import.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  ;({ runDueDateBackfill } = (await import('./handler')) as never)
}, 60_000)

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await dropTables(client, suffix)
}, 60_000)

describe.skipIf(!available)('a task saved while the migration is walking', () => {
  it('keeps what the live writer said, rather than the conversion of what it replaced', async () => {
    // As the old writer left it: an instant, and a key ordered by that instant.
    await db.send(
      new PutCommand({
        TableName: tableName('TaskFacet', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          objectId,
          status: 'next',
          dueAt: '2026-09-02T00:00:00.000Z',
          statusDuePk: statusDuePk(WORKSPACE_ID, 'next'),
          statusDueSk: statusDueSk('2026-09-02T00:00:00.000Z', CREATED, 0, objectId),
          __typename: 'TaskFacet',
        },
      }),
    )

    /*
     * Somebody moves the date to the 5th between the scan and the write.
     *
     * The hook fires on the write, not on the read: on the scan it would land
     * before the row was read at all, and the walk would simply see the new
     * value — which proves nothing, because there would then be no stale write
     * to refuse. Held here, the update arrives at a row that has moved since it
     * was chosen, which is the whole of the case.
     *
     * Its own client goes straight to the database rather than through the
     * proxy, so the hook does not re-enter on the request it makes.
     */
    const moved = statusDueSk('2026-09-05', CREATED, 0, objectId)
    proxy.onRequest = async (event) => {
      if (event.operation !== 'UpdateItem' || event.table !== tableName('TaskFacet', suffix)) return
      proxy.onRequest = undefined
      await db.send(
        new UpdateCommand({
          TableName: tableName('TaskFacet', suffix),
          Key: { workspaceId: WORKSPACE_ID, objectId },
          UpdateExpression: 'SET dueAt = :due, statusDueSk = :sk',
          ExpressionAttributeValues: { ':due': '2026-09-05', ':sk': moved },
        }),
      )
    }

    const result = await runDueDateBackfill(Date.now() + 60_000)
    proxy.onRequest = undefined

    const facet = await facetOf()
    // The 5th, which is what the person chose — not the 2nd, which is what the
    // walk had in its hand.
    expect(facet?.dueAt).toBe('2026-09-05')
    expect(facet?.statusDueSk).toBe(moved)
    // And the row is in the new form either way, so the campaign still finishes:
    // yielding is not the same as failing.
    expect(result.complete).toBe(true)
  }, 60_000)
})
