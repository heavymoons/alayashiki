import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { beforeAll, afterAll, describe, expect, it } from 'vitest'

import { BACKFILL_COMPLETE_PHASE, SWEEP_GRACE_MS, WORKSPACE_ID } from '../../shared/constants'
import { parentNamePk, parentNameSk, wsUpdatedPk } from '../../shared/keys'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * What several agents writing at once actually get back.
 *
 * The import fence appends a `ConditionCheck` on the `Workspace` row to every
 * transaction that does not already name it, and every structural write commits
 * against `treeVersion` on that same row — so one item now carries every write
 * in the deployment, and what happens when two arrive together stopped being an
 * edge case. Two things are asked here.
 *
 * **That a refusal names the condition that refused it.** `treeVersion` is one
 * counter for the whole tree, so `create_node` calls under different parents
 * refuse each other; the sentence they used to get said the parent had changed,
 * which sent a reader to look at a directory nobody had touched. The counter is
 * deliberately still one counter — see the comment on the refusal — so this is
 * about the sentence being true, not about the contention being gone.
 *
 * **That a write beside them is untouched.** A note update carries the fence's
 * `ConditionCheck` on the row the tree writes are updating. If that collided,
 * ordinary note writing would fail whenever anybody made a directory.
 *
 * What this cannot ask about is `TransactionConflict`. DynamoDB Local
 * serialises transactions — 320 of them against one row, sent sixteen at a
 * time, all succeeded — so the response this suite would need is one the
 * emulator never gives. `conflict.test.ts` asserts the handling of it against a
 * hand-made reason object, and says why there.
 */
const suffix = `cw${Date.now()}`
const bucket = 'alayashiki-concurrent-writes'
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)
const owner = 'member-owner'

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let objects: Handler
let fake: FakeS3

const call = (typeName: string, fieldName: string, args: Record<string, unknown>) =>
  objects({ typeName, fieldName, arguments: args, identity: { sub: owner } })

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  fake = await startFakeS3(bucket)
  useLocalEnvironment({ ...env, ARTIFACT_BUCKET: bucket })
  process.env.AWS_ENDPOINT_URL_DYNAMODB = LOCAL_ENDPOINT
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
  ;({ handler: objects } = (await import('./handler')) as never)

  await db.send(new PutCommand({
    TableName: tableName('Member', suffix),
    Item: { workspaceId: WORKSPACE_ID, memberId: owner, role: 'admin', status: 'active', createdAt: 'now', updatedAt: 'now' },
  }))
  await db.send(new PutCommand({
    TableName: tableName('Workspace', suffix),
    Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now' },
  }))
  await db.send(new PutCommand({
    TableName: tableName('Object', suffix),
    Item: {
      workspaceId: WORKSPACE_ID, objectId: 'root', kind: 'directory', title: 'root',
      currentRevisionId: 'root-initial', createdAt: 'now', updatedAt: 'now',
      wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID),
    },
  }))
  await db.send(new PutCommand({
    TableName: tableName('FileFacet', suffix),
    Item: {
      workspaceId: WORKSPACE_ID, objectId: 'root', normalizedName: 'root', childCount: 0,
      parentNamePk: parentNamePk(WORKSPACE_ID, 'root'), parentNameSk: parentNameSk('root', 'root'),
    },
  }))
  await db.send(new PutCommand({
    TableName: tableName('BackfillState', suffix),
    Item: { phase: BACKFILL_COMPLETE_PHASE, finishedAt: new Date(Date.now() - SWEEP_GRACE_MS - 60_000).toISOString() },
  }))
})

afterAll(async () => {
  if (!available) return
  await dropTables(client, suffix)
  await fake.close()
})

type Seen = { name: string; codes: string[]; message: string }

const describeError = (error: unknown): Seen => {
  const e = error as Error & { CancellationReasons?: { Code?: string }[] }
  return {
    name: e?.name ?? 'unknown',
    codes: (e?.CancellationReasons ?? []).map((r) => r?.Code ?? '-'),
    message: String(e?.message ?? ''),
  }
}

describe.skipIf(!available)('several writes arriving at once', () => {
  it('refuses the losers by naming the tree, and leaves the note write alone', async () => {
    const note = (await call('Mutation', 'createObject', {
      kind: 'note', title: 'the note', content: 'first', tags: ['project:m79'],
    })) as { objectId: string; revisionId: string }

    let revisionId = note.revisionId
    const seen: Seen[] = []
    let noteOk = 0
    let nodeOk = 0

    const ROUNDS = 25
    const NODES = 8
    for (let round = 0; round < ROUNDS; round += 1) {
      const nodes = Array.from({ length: NODES }, (_, i) =>
        call('Mutation', 'createNode', {
          kind: 'directory', parentObjectId: 'root', title: `dir-${round}-${i}`,
        }),
      )
      const results = await Promise.allSettled([
        call('Mutation', 'updateObject', {
          objectId: note.objectId, expectedRevisionId: revisionId, content: `round ${round}`,
        }),
        ...nodes,
      ])
      const [update, ...rest] = results
      if (update!.status === 'fulfilled') {
        noteOk += 1
        revisionId = String((update!.value as { revisionId: string }).revisionId)
      } else {
        seen.push(describeError(update!.reason))
      }
      for (const node of rest) {
        if (node.status === 'fulfilled') nodeOk += 1
        else seen.push(describeError(node.reason))
      }
    }

    // The note write never loses. It only reads the `Workspace` row, which is
    // not what the tree writes are contending for.
    expect(noteOk).toBe(ROUNDS)

    /*
     * At least one structural write per round gets through, and most of the
     * rest do not — which is the contention this keeps rather than the bug it
     * is about. Not an exact count: the eight read `treeVersion` at slightly
     * different moments, so one that reads after an earlier one committed
     * commits too. Observed 32 of 200 where the strictly-simultaneous case
     * would be 25, which is why the bound is a bound.
     */
    expect(nodeOk).toBeGreaterThanOrEqual(ROUNDS)
    expect(nodeOk).toBeLessThan(ROUNDS * NODES)
    expect(nodeOk + seen.length).toBe(ROUNDS * NODES)

    // And every one of the losers is told the truth. Their parents are all
    // `root` and nothing touched `root`; what they lost was the counter.
    for (const failure of seen) {
      expect(failure.message).toBe(
        'another change to the tree landed first; nothing was written — re-read and retry',
      )
      expect(failure.message).not.toContain('the parent')
    }
  }, 300_000)

  it('still blames the parent when the parent is the thing that is wrong', async () => {
    // The other branch of the same refusal, and the one retrying will not fix.
    await expect(
      call('Mutation', 'createNode', {
        kind: 'directory', parentObjectId: 'no-such-directory', title: 'orphan',
      }),
    ).rejects.toThrow(/the parent is gone or is no longer a directory/)
  }, 60_000)
})
