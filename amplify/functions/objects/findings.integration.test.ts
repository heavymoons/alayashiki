import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  BatchWriteCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import {
  DURABLE_TYPES,
  FINDING_INDEX_COMPLETE_PHASE,
  MAX_CONTEXT_ANCHORS,
  MAX_FINDING_INDEX_ROWS,
  WORKSPACE_ID,
} from '../../shared/constants'
import { findingIndexFits, findingKeyId, findingKeysOf } from '../../shared/decisions'
import { findingCurrentPk, tagPk, tagSk, workspaceObjectId } from '../../shared/keys'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * What a new finding retires, and how it knows.
 *
 * `record_finding` promises the retirement unconditionally — "anything
 * previously recorded as current for the same anchors, type and subject is
 * marked superseded automatically" — and used to keep that promise by searching:
 * one eventually consistent `byTag` page per anchor, deduplicated, cut to fifty,
 * and then narrowed by comparing tags. Both halves failed silently. Fifty newer
 * findings about another subject pushed the real predecessor out of reach, and a
 * finding written moments earlier might not be in the index at all — and since
 * `status:` has no index and no filter anywhere, nothing could even ask which
 * findings were current, so two of them stayed that way with nothing noticing.
 *
 * Every finding here is written through the real `recordFinding`. That is not
 * fastidiousness: the thing under test is a row written inside a transaction by
 * production code, and a hand-seeded `FindingCurrent` row would pass every
 * assertion below while proving that the seed matches the assertion.
 *
 * The one thing seeded by hand is the backfill's own flag, because that is what
 * an operator does to it.
 */
const suffix = `findings${Date.now()}`
const available = await localAvailable()
const client: DynamoDBClient = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler
/**
 * The repair, imported here rather than beside the other backfill passes.
 *
 * What it exists for is this file's subject: the findings written before
 * anything maintained an index of them. Its own suite drives the blob passes,
 * which are unrelated and slow, and the interesting cases here need a proxy in
 * front of the database — which this file already has.
 */
let runFindingIndexBackfill: (deadline: number) => Promise<Record<string, unknown>>
let proxy: DdbProxy

const member = 'member-1'
const identity = { sub: member }

type Recorded = {
  objectId: string
  supersededObjectIds?: string[]
  supersededTitles?: string[]
  mayReplace?: string[]
}

const call = (fieldName: string, args: Record<string, unknown>) =>
  handler({ typeName: 'Mutation', fieldName, arguments: args, identity })

/** What the caller last saw, for the compare-and-swap every edit below carries. */
const read = async (objectId: string) =>
  (await handler({
    typeName: 'Query',
    fieldName: 'readObject',
    arguments: { objectId },
    identity,
  })) as unknown as { currentRevisionId: string; tags: string[] }

const finding = async (
  anchors: string[],
  subject: string,
  extra: Record<string, unknown> = {},
): Promise<Recorded> =>
  (await call('recordFinding', {
    anchors,
    type: 'research',
    title: `about ${subject}`,
    content: `what was concluded about ${subject}`,
    holds: 'here',
    subject,
    ...extra,
  })) as unknown as Recorded

/** The tags a row really carries, from `ObjectTag` rather than from the cache on the object. */
const tagsOf = async (objectId: string): Promise<string[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: tableName('ObjectTag', suffix),
      KeyConditionExpression: 'workspaceObjectId = :k',
      ExpressionAttributeValues: { ':k': workspaceObjectId(WORKSPACE_ID, objectId) },
      ConsistentRead: true,
    }),
  )
  return (Items ?? []).map((row) => String(row.tag)).sort()
}

const isCurrent = async (objectId: string): Promise<boolean> =>
  (await tagsOf(objectId)).includes('status:current')

const scan = async (model: string): Promise<Record<string, unknown>[]> => {
  const items: Record<string, unknown>[] = []
  let startKey: Record<string, unknown> | undefined
  do {
    const page = await db.send(
      new ScanCommand({ TableName: tableName(model, suffix), ExclusiveStartKey: startKey }),
    )
    items.push(...((page.Items ?? []) as Record<string, unknown>[]))
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (startKey)
  return items
}

/** Which index rows one object has, as `(anchor, type, subject)` triples. */
const indexOf = async (objectId: string): Promise<string[]> =>
  (await scan('FindingCurrent'))
    .filter((row) => String(row.objectId) === objectId)
    .map((row) => `${String(row.anchor)}|${String(row.type)}|${String(row.subject ?? '')}`)
    .sort()

/**
 * That the whole table says exactly what the tags say — everywhere, not on the
 * object this test happened to touch.
 *
 * The rule lives in one pure function, so the check is the rule: for every
 * object that is not a tombstone, the rows that exist are `findingKeysOf` of its
 * stored tags, and no others exist at all. A door that follows the rule for the
 * object it edited and leaves a stale row behind for another is exactly the
 * shape this repository keeps finding, and it would pass an assertion made
 * about one object.
 */
const disagreements = async (): Promise<string[]> => {
  const objects = await scan('Object')
  const expected = new Map<string, string>()
  for (const object of objects) {
    const objectId = String(object.objectId)
    if (object.deletedAt) continue
    const tags = await tagsOf(objectId)
    const keys = findingKeysOf(String(object.kind), tags)
    // An object too large to index has no rows, and that is the invariant
    // rather than an exception to it: indexing it would make its own delete
    // and its own retirement transactions that cannot be sent.
    if (!findingIndexFits(tags.length, keys.length)) continue
    for (const key of keys) {
      expected.set(
        `${findingCurrentPk(WORKSPACE_ID, key.anchor, key.type, key.subject)}\u0000${objectId}`,
        `${objectId} ${findingKeyId(key)}`,
      )
    }
  }

  const found = new Set(
    (await scan('FindingCurrent')).map((row) => `${String(row.findingPk)}\u0000${String(row.objectId)}`),
  )

  const missing = [...expected].filter(([key]) => !found.has(key)).map(([, said]) => `missing ${said}`)
  const spare = [...found].filter((key) => !expected.has(key)).map((key) => `spare ${key}`)
  return [...missing, ...spare].sort()
}

/**
 * The flag `record_finding` asks before it trusts the index, moved by hand.
 *
 * `settled` back-dates it past the grace period, which is what an operator's
 * flag looks like a day after the backfill raised it. `unsettled` removes it
 * altogether, which is every deployment until the backfill has run.
 */
const settled = () =>
  db.send(
    new PutCommand({
      TableName: tableName('BackfillState', suffix),
      Item: {
        phase: FINDING_INDEX_COMPLETE_PHASE,
        finishedAt: '2020-01-01T00:00:00.000Z',
        updatedAt: '2020-01-01T00:00:00.000Z',
        __typename: 'BackfillState',
      },
    }),
  )

const unsettled = () =>
  db.send(
    new DeleteCommand({
      TableName: tableName('BackfillState', suffix),
      Key: { phase: FINDING_INDEX_COMPLETE_PHASE },
    }),
  )

/**
 * The repair, run from the beginning, with its flag back-dated afterwards.
 *
 * Three rows go first: the two phases, and the completion row this file's
 * `beforeAll` put up by hand. A run that finds that flag already up does
 * nothing at all — which is the point of it, and would make a test of the
 * repair a test of nothing. Back-dating afterwards is the day an operator
 * waits before the gate opens.
 */
const repair = async (open = true): Promise<Record<string, unknown>> => {
  for (const phase of [
    'findings',
    'verify-findings',
    'verify-finding-rows',
    FINDING_INDEX_COMPLETE_PHASE,
  ]) {
    await db.send(
      new DeleteCommand({ TableName: tableName('BackfillState', suffix), Key: { phase } }),
    )
  }
  const result = await runFindingIndexBackfill(Date.now() + 60_000)
  if (open) await settled()
  return result
}

const waitFor = async (ready: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    if (ready()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('the condition never became true')
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(env)
  // The handler builds its client at import, so the proxy has to be the
  // endpoint before that. `db` above talks to the real one, so the fixtures are
  // never counted as the handler's reads.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  ;({ handler } = (await import('./handler')) as never)
  ;({ runFindingIndexBackfill } = (await import('../backfill/handler')) as never)

  await db.send(
    new BatchWriteCommand({
      RequestItems: {
        [tableName('Member', suffix)]: [
          {
            PutRequest: {
              Item: {
                workspaceId: WORKSPACE_ID,
                memberId: member,
                role: 'admin',
                status: 'active',
                createdAt: 'now',
                updatedAt: 'now',
              },
            },
          },
        ],
        [tableName('Workspace', suffix)]: [
          {
            PutRequest: {
              Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now' },
            },
          },
        ],
      },
    }),
  )
  await settled()
}, 300_000)

afterEach(() => {
  proxy.onRequest = undefined
})

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await dropTables(client, suffix)
})

describe.skipIf(!available)('what a finding replaces', () => {
  it('retires the one before it, and leaves the tags and the index saying the same thing', async () => {
    const first = await finding(['repo:plain'], 'rollout')
    expect(await indexOf(first.objectId)).toEqual(['repo:plain|research|rollout'])
    expect(await disagreements()).toEqual([])

    const second = await finding(['repo:plain'], 'rollout')
    expect(second.supersededObjectIds).toEqual([first.objectId])
    expect(second.supersededTitles).toEqual(['about rollout'])

    // The retirement's own row goes in the transaction that marks it
    // superseded, so there is no moment where the tags and the index disagree
    // and nothing left over afterwards.
    expect(await isCurrent(first.objectId)).toBe(false)
    expect(await indexOf(first.objectId)).toEqual([])
    expect(await indexOf(second.objectId)).toEqual(['repo:plain|research|rollout'])
    expect(await disagreements()).toEqual([])
  })

  it('leaves a finding about one anchor alone when the new one is about two', async () => {
    const narrow = await finding(['repo:cover-a'], 'shape')
    const wide = await finding(['repo:cover-a', 'repo:cover-b'], 'shape')

    // A finding about one thing is not replaced by a finding about that thing
    // and another, and the intersection is what says so: `narrow` has no row
    // under `repo:cover-b`, so it survives that anchor's partition.
    expect(wide.supersededObjectIds).toEqual([])
    expect(await isCurrent(narrow.objectId)).toBe(true)
  })

  it('retires a finding about more anchors than its replacement names', async () => {
    const three = await finding(['repo:deep-a', 'repo:deep-b', 'repo:deep-c'], 'shape')
    const two = await finding(['repo:deep-a', 'repo:deep-b'], 'shape')

    // `three` carries a row under both of the anchors asked about, so it is in
    // both partitions and survives the intersection — which is the `⊇` rule as
    // a set operation rather than as a comparison of tag lists.
    expect(two.supersededObjectIds).toEqual([three.objectId])
    expect(await indexOf(three.objectId)).toEqual([])
    expect(await disagreements()).toEqual([])
  })

  it('leaves another subject under the same anchor and type untouched', async () => {
    const other = await finding(['repo:subjects'], 'naming')
    const mine = await finding(['repo:subjects'], 'rollout')

    expect(mine.supersededObjectIds).toEqual([])
    expect(await isCurrent(other.objectId)).toBe(true)
    // Filed together is not being about the same thing — the fault #13 was.
    expect(await indexOf(other.objectId)).toEqual(['repo:subjects|research|naming'])
  })

  it('never retires a finding that carries no subject, and names it instead', async () => {
    // The shape that predates the field: a note tagged like a finding with no
    // `subject:` of its own. It has to come in through `create_object`, because
    // `record_finding` has required a subject since #13.
    const unlabelled = (await call('createObject', {
      kind: 'note',
      title: 'an older finding',
      content: 'what was concluded, before subjects',
      tags: ['repo:unlabelled', 'type:research', 'status:current'],
    })) as { objectId: string }

    // Filed under the empty subject, which is what lets the reply name it at
    // all: nothing else records that this note is a current finding.
    expect(await indexOf(unlabelled.objectId)).toEqual(['repo:unlabelled|research|'])

    const mine = await finding(['repo:unlabelled'], 'rollout')
    expect(mine.supersededObjectIds).toEqual([])
    expect(await isCurrent(unlabelled.objectId)).toBe(true)
    expect(mine.mayReplace).toEqual([`${unlabelled.objectId}: an older finding`])
  })
})

describe.skipIf(!available)('the fifty-row cliff, and the gate that decides which answer is used', () => {
  const ANCHOR = 'repo:cliff'
  let buried: string

  beforeAll(async () => {
    if (!available) return
    buried = (await finding([ANCHOR], 'buried')).objectId
    // Fifty-one findings about other subjects, newer than it, under the same
    // anchor and the same type. The search this replaces reads one page of a
    // hundred tag rows, deduplicates, hydrates and cuts to fifty — so from here
    // on the predecessor is past the end of what it can see, however current it
    // is.
    for (let i = 0; i < 51; i += 1) await finding([ANCHOR], `filler-${i}`)
  }, 600_000)

  it('leaves it current before the backfill has settled, which is what happens today', async () => {
    await unsettled()
    const written = await finding([ANCHOR], 'buried')

    // Not a wish: this is the old answer, kept in force deliberately until the
    // index has rows for the findings that predate it. Retiring nothing would
    // be worse than searching, because it would be silently and confidently
    // empty rather than merely short.
    expect(written.supersededObjectIds).toEqual([])
    expect(await isCurrent(buried)).toBe(true)

    // The rows are written from the first deploy regardless, which is what
    // makes the backfill's job finite and the gate's flip safe.
    expect(await indexOf(written.objectId)).toEqual([`${ANCHOR}|research|buried`])
  })

  it('reaches it once the backfill has settled, however deep it is buried', async () => {
    await settled()
    const written = await finding([ANCHOR], 'buried')

    // Both of them: the original, and the one the unsettled call above left
    // beside it. A partition is not a page.
    expect((written.supersededObjectIds ?? []).length).toBe(2)
    expect(written.supersededObjectIds).toContain(buried)
    expect(await isCurrent(buried)).toBe(false)
    expect(await disagreements()).toEqual([])
  })
})

describe.skipIf(!available)('the window where the tag index has not caught up', () => {
  it('retires a finding written moments earlier, with byTag refusing to answer at all', async () => {
    const first = await finding(['repo:window'], 'rollout')

    /*
     * Stronger than a lag, and deliberately so. A `byTag` query that has not
     * caught up returns an answer missing a row; here every one of them fails
     * outright, so a retirement that still happens cannot have come from that
     * index under any timing. The one other caller inside this write is the
     * listing of open tasks, which is explicitly allowed to fail after the
     * write it is replying to has committed.
     */
    let refused = 0
    // And what the read that replaced it asked for, on the wire. DynamoDB Local
    // answers the same either way, so an assertion about the *answer* would pass
    // just as happily against a read that never asked for consistency — and
    // asking is the whole of what makes an absence here mean anything.
    const asked: (boolean | undefined)[] = []
    proxy.onRequest = (event) => {
      if (event.operation === 'Query' && event.index === 'byTag') {
        refused += 1
        throw new Error('byTag has not caught up')
      }
      if (event.operation === 'Query' && event.table === tableName('FindingCurrent', suffix)) {
        asked.push(event.consistentRead)
      }
    }

    const second = await finding(['repo:window'], 'rollout')
    expect(refused).toBeGreaterThan(0)
    expect(asked.length).toBeGreaterThan(0)
    expect(asked.every((one) => one === true)).toBe(true)
    expect(second.supersededObjectIds).toEqual([first.objectId])
    expect(await isCurrent(first.objectId)).toBe(false)
  })
})

describe.skipIf(!available)('two findings born at the same instant', () => {
  it('leaves both current, and the next one about that subject retires both', async () => {
    const ANCHOR = 'repo:race'

    /*
     * A real race rather than a story about one. The first call is held at its
     * own create — after it has read the partition and found it empty — while
     * the second call runs from beginning to end. The second therefore reads
     * the same empty partition, and neither can see the other.
     */
    let held: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      held = resolve
    })
    let holding = false
    proxy.onRequest = async (event) => {
      if (
        !holding &&
        event.operation === 'TransactWriteItems' &&
        (event.transactTables ?? []).includes(tableName('Object', suffix))
      ) {
        holding = true
        await gate
      }
    }

    const slow = finding([ANCHOR], 'twins')
    await waitFor(() => holding)
    const quick = await finding([ANCHOR], 'twins')
    held?.()
    const first = await slow

    // No compare-and-swap, on purpose: what was worth ending is "past fifty it
    // breaks in silence", not "two in the same millisecond".
    expect(quick.supersededObjectIds).toEqual([])
    expect(first.supersededObjectIds).toEqual([])
    expect(await isCurrent(first.objectId)).toBe(true)
    expect(await isCurrent(quick.objectId)).toBe(true)
    expect(await disagreements()).toEqual([])

    proxy.onRequest = undefined
    const next = await finding([ANCHOR], 'twins')

    // The self-healing claim, pinned. An exact partition holds both, so the
    // intersection names both, and the state does not need anybody to notice it.
    expect((next.supersededObjectIds ?? []).sort()).toEqual(
      [first.objectId, quick.objectId].sort(),
    )
    expect(await disagreements()).toEqual([])
  })
})

describe.skipIf(!available)('a retirement that did not happen', () => {
  /**
   * Failing the retirement and nothing else.
   *
   * Both the new finding's creation and the retirement are transactions on the
   * `Object` table, so counting them would break whichever came first. The
   * retirement is the one that *updates* a row that already exists, and the row
   * it updates is named — so the request itself says which transaction this is,
   * rather than the test guessing from its position.
   */
  const failTheRetirementOf = (objectId: string) => {
    proxy.onRequest = (event) => {
      if (event.operation !== 'TransactWriteItems') return
      const items = (event.body?.TransactItems ?? []) as {
        Update?: { TableName?: string; Key?: { objectId?: { S?: string } } }
      }[]
      const retiring = items.some(
        (item) =>
          item.Update?.TableName === tableName('Object', suffix) &&
          item.Update?.Key?.objectId?.S === objectId,
      )
      if (retiring) throw new Error('the retirement could not be written')
    }
  }

  it('says which one it could not retire, and leaves nothing disagreeing', async () => {
    const ANCHOR = 'repo:retirement-failed'
    const first = await finding([ANCHOR], 'rollout')

    failTheRetirementOf(first.objectId)
    const second = (await finding([ANCHOR], 'rollout')) as Recorded & {
      notSuperseded?: { objectId: string; reason: string }[]
    }
    proxy.onRequest = undefined

    /*
     * The gap this closes. The reply used to name only what was retired, and a
     * caller never saw the candidates — so three names said nothing about a
     * fourth that failed, while a comment at the throw claimed the shortfall
     * was "visible to the caller in the same breath".
     */
    expect(second.supersededObjectIds ?? []).toEqual([])
    expect((second.notSuperseded ?? []).map((row) => row.objectId)).toEqual([first.objectId])
    expect(second.notSuperseded?.[0]?.reason).toContain('could not be written')

    // Two current findings about one subject, which is the thing worth being
    // told about — and nothing inconsistent, which is why being told is enough.
    // The index row comes off in the same transaction that marks the tags, so a
    // failure leaves both saying the same thing.
    expect(await isCurrent(first.objectId)).toBe(true)
    expect(await isCurrent(second.objectId)).toBe(true)
    expect(await indexOf(first.objectId)).toEqual([`${ANCHOR}|research|rollout`])
    expect(await disagreements()).toEqual([])

    // The new finding links back to it regardless: the backlink is written with
    // the finding, from the candidates, not from what the retirements managed.
    expect(await tagsOf(second.objectId)).toContain(`objectId:${first.objectId}`)
  })

  it('is repaired by the next finding about that subject', async () => {
    const ANCHOR = 'repo:retirement-heals'
    const first = await finding([ANCHOR], 'rollout')

    failTheRetirementOf(first.objectId)
    const second = await finding([ANCHOR], 'rollout')
    proxy.onRequest = undefined

    // The same mechanism two findings written in the same instant rely on,
    // pinned here for the path where a write failed rather than where two races
    // crossed: an exact partition holds both, so the intersection names both.
    const third = await finding([ANCHOR], 'rollout')
    expect((third.supersededObjectIds ?? []).sort()).toEqual(
      [first.objectId, second.objectId].sort(),
    )
    expect(await disagreements()).toEqual([])
  })

  it('is repaired now by update_object, which is what the tool says to do', async () => {
    const ANCHOR = 'repo:retirement-by-hand'
    const first = await finding([ANCHOR], 'rollout')

    failTheRetirementOf(first.objectId)
    await finding([ANCHOR], 'rollout')
    proxy.onRequest = undefined

    // Named in `record_finding`'s own description, because waiting for the next
    // finding is not always an option — the duplicate is read in the meantime,
    // and a reader cannot choose between two things both claiming to be current.
    const stale = await read(first.objectId)
    await call('updateObject', {
      objectId: first.objectId,
      expectedRevisionId: stale.currentRevisionId,
      tags: stale.tags.filter((tag) => tag !== 'status:current'),
    })

    expect(await isCurrent(first.objectId)).toBe(false)
    expect(await indexOf(first.objectId)).toEqual([])
    expect(await disagreements()).toEqual([])
  })
})

describe.skipIf(!available)('the other doors onto a finding’s tags', () => {
  it('follows an ordinary edit that changes nothing the index keys on', async () => {
    const written = await finding(['repo:doors-edit'], 'rollout')
    const before = await indexOf(written.objectId)
    const current = await read(written.objectId)

    await call('updateObject', {
      objectId: written.objectId,
      expectedRevisionId: current.currentRevisionId,
      title: 'a better title',
    })

    expect(await indexOf(written.objectId)).toEqual(before)
    expect(await disagreements()).toEqual([])
  })

  it('takes the rows away when update_object takes status:current off', async () => {
    const written = await finding(['repo:doors-status'], 'rollout')
    const current = await read(written.objectId)

    await call('updateObject', {
      objectId: written.objectId,
      expectedRevisionId: current.currentRevisionId,
      tags: current.tags.filter((tag) => tag !== 'status:current'),
    })

    // Followed rather than refused: `status:` is the projection people read, and
    // a door that let it be edited while the index stayed behind would be the
    // disagreement the index exists to make impossible.
    expect(await indexOf(written.objectId)).toEqual([])
    expect(await disagreements()).toEqual([])
  })

  it('drops only the anchor that was taken away', async () => {
    const written = await finding(['repo:doors-a', 'repo:doors-b'], 'rollout')
    const current = await read(written.objectId)

    await call('updateObject', {
      objectId: written.objectId,
      expectedRevisionId: current.currentRevisionId,
      tags: current.tags.filter((tag) => tag !== 'repo:doors-b'),
    })

    expect(await indexOf(written.objectId)).toEqual(['repo:doors-a|research|rollout'])
    expect(await disagreements()).toEqual([])
  })

  it('moves the rows when retag renames the anchor under them', async () => {
    const written = await finding(['repo:doors-old'], 'rollout')

    const result = (await call('retag', { from: 'repo:doors-old', to: 'repo:doors-new' })) as {
      changed: number
    }
    expect(result.changed).toBe(1)

    // A tidying pass over the vocabulary can move what a finding is filed under.
    // The index follows it, because it is written by the same transaction the
    // rewrite goes through rather than by the tool that asked for the rewrite.
    expect(await indexOf(written.objectId)).toEqual(['repo:doors-new|research|rollout'])
    expect(await disagreements()).toEqual([])
  })

  it('takes the rows with the tombstone', async () => {
    const written = await finding(['repo:doors-gone'], 'rollout')
    const current = await read(written.objectId)

    await call('deleteObject', {
      objectId: written.objectId,
      expectedRevisionId: current.currentRevisionId,
    })

    expect(await indexOf(written.objectId)).toEqual([])
    expect(await disagreements()).toEqual([])
  })

  it('indexes a finding-shaped note that came in through create_object', async () => {
    const byHand = (await call('createObject', {
      kind: 'note',
      title: 'recorded the long way round',
      content: 'what was concluded',
      tags: ['repo:doors-hand', 'type:decision', 'status:current', 'subject:rollout'],
    })) as { objectId: string }

    // The rule is about what the tags say, not about which tool said it — so a
    // note assembled by hand is retired by the next `record_finding` about the
    // same thing, which is what it looks like it should be.
    expect(await indexOf(byHand.objectId)).toEqual(['repo:doors-hand|decision|rollout'])

    const replacement = await finding(['repo:doors-hand'], 'rollout', { type: 'decision' })
    expect(replacement.supersededObjectIds).toEqual([byHand.objectId])
  })

  it('leaves a task tagged like a finding out of it', async () => {
    const task = (await call('createObject', {
      kind: 'task',
      title: 'a task filed under a type',
      content: 'still to do',
      tags: ['repo:doors-task', 'type:decision', 'status:current', 'subject:rollout'],
    })) as { objectId: string }

    // Findings are notes. A task carrying those tags is somebody filing a task,
    // and retiring it would take work off a list nobody asked to have shortened.
    expect(await indexOf(task.objectId)).toEqual([])
    const replacement = await finding(['repo:doors-task'], 'rollout', { type: 'decision' })
    expect(replacement.supersededObjectIds).toEqual([])
  })

  it('refuses a note that would be current under more pairs than a transaction can carry', async () => {
    const anchors = Array.from({ length: MAX_FINDING_INDEX_ROWS + 1 }, (_, i) => `repo:over-${i}`)
    await expect(
      call('createObject', {
        kind: 'note',
        title: 'too many at once',
        content: 'x',
        tags: [...anchors, 'type:research', 'status:current', 'subject:rollout'],
      }),
    ).rejects.toThrow(/at most 5 anchor and type pairs/)

    // Refused rather than trimmed to the first five. Indexing some of the
    // anchors is how a rule comes to hold until the data gets big enough.
    expect(await disagreements()).toEqual([])
  })
})

describe.skipIf(!available)('the anchors a finding may be given', () => {
  it('counts a repeated anchor once', async () => {
    const written = await finding(
      ['repo:dupes', 'repo:dupes', 'REPO:Dupes'],
      'rollout',
    )
    // Normalised first and deduplicated first, so the repetition costs neither a
    // second partition read nor a place against the cap.
    expect(await indexOf(written.objectId)).toEqual(['repo:dupes|research|rollout'])
  })

  it('refuses more distinct anchors than find_context will read', async () => {
    const anchors = Array.from({ length: MAX_CONTEXT_ANCHORS + 1 }, (_, i) => `repo:many-${i}`)
    await expect(finding(anchors, 'rollout')).rejects.toThrow(/at most 5 anchors/)
  })

  it('refuses an anchor that does not say where the work is', async () => {
    // The message has promised `repo:`, `url:` or `project:` since it was
    // written, and never checked. It has to now: those are the tags the index is
    // partitioned by, so a finding anchored anywhere else would carry no row for
    // that anchor and would be neither found nor retired.
    await expect(finding(['topic:rollout'], 'rollout')).rejects.toThrow(/topic:rollout/)
  })
})

describe.skipIf(!available)('the repair that gives the older findings their rows', () => {
  const ANCHOR = 'repo:backfilled'

  it('writes a row for a finding that has none, and the next finding then reaches it', async () => {
    const older = await finding([ANCHOR], 'rollout')

    /*
     * What a finding written before any of this looks like: rows in `ObjectTag`
     * and nothing in `FindingCurrent`. Produced by writing a real one and then
     * taking its index rows away, because the writers that make them are the
     * same code under test — there is no way left to create one otherwise, and
     * hand-building the object instead would prove only that the fixture and
     * the assertion agree.
     */
    for (const row of await scan('FindingCurrent')) {
      if (String(row.objectId) !== older.objectId) continue
      await db.send(
        new DeleteCommand({
          TableName: tableName('FindingCurrent', suffix),
          Key: { findingPk: String(row.findingPk), objectId: older.objectId },
        }),
      )
    }
    expect(await indexOf(older.objectId)).toEqual([])

    // Which is exactly the state the gate exists for: an exact read of an empty
    // partition retires nothing, silently.
    const blind = await finding([ANCHOR], 'rollout')
    expect(blind.supersededObjectIds).toEqual([])

    const repaired = await repair()
    expect(repaired.complete).toBe(true)
    expect(await indexOf(older.objectId)).toEqual([`${ANCHOR}|research|rollout`])

    const next = await finding([ANCHOR], 'rollout')
    expect((next.supersededObjectIds ?? []).sort()).toEqual([older.objectId, blind.objectId].sort())
    expect(await disagreements()).toEqual([])
  }, 120_000)

  it('drops a row whose finding was retired while the walk was in flight', async () => {
    const raced = await finding(['repo:raced'], 'rollout')
    for (const row of await scan('FindingCurrent')) {
      if (String(row.objectId) !== raced.objectId) continue
      await db.send(
        new DeleteCommand({
          TableName: tableName('FindingCurrent', suffix),
          Key: { findingPk: String(row.findingPk), objectId: raced.objectId },
        }),
      )
    }

    /*
     * A retirement landing between the walk reading the object and the write it
     * is about to make. That order matters and the other one does not: a writer
     * that goes first deletes a row which does not exist yet, so nothing
     * afterwards would ever take this one away.
     *
     * Through `db`, which is not behind the proxy, so the hook cannot re-enter
     * on the very request it is hooking.
     */
    let retired = false
    proxy.onRequest = async (event) => {
      if (retired) return
      if (
        event.operation !== 'TransactWriteItems' ||
        !(event.transactTables ?? []).includes(tableName('FindingCurrent', suffix))
      ) {
        return
      }
      // Cleared before it acts, because the retirement it makes is itself a
      // transaction over this table — a hook that did not would re-enter on the
      // request it makes.
      retired = true
      const current = await read(raced.objectId)
      await call('updateObject', {
        objectId: raced.objectId,
        expectedRevisionId: current.currentRevisionId,
        tags: [...current.tags.filter((tag) => tag !== 'status:current'), 'status:superseded'],
      })
    }

    await repair()
    proxy.onRequest = undefined
    expect(retired).toBe(true)

    // The condition is read at the moment of the write, not at the moment of
    // the walk, which is the only order in which both directions come out the
    // same way.
    expect(await indexOf(raced.objectId)).toEqual([])
    expect(await disagreements()).toEqual([])
  }, 120_000)
})

describe.skipIf(!available)('the state the subject was chosen from', () => {
  /**
   * The interleaving, driven from the one hook that can sit between the walk's
   * read and its write.
   *
   * `findingKeysOf` takes the lexicographically smallest of several `subject:`
   * tags, so adding a smaller one **moves** the index rather than adding to it.
   * A condition that asked only whether the subject it read is still there
   * would hold right through that move, and the row it wrote would be one no
   * writer afterwards ever deletes — nothing looks again.
   */
  const arrive = (objectId: string, subject: string) => {
    let done = false
    proxy.onRequest = async (event) => {
      if (done) return
      if (
        event.operation !== 'TransactWriteItems' ||
        !(event.transactTables ?? []).includes(tableName('FindingCurrent', suffix))
      ) {
        return
      }
      // Cleared before it acts: the edit it makes is itself a transaction over
      // this table.
      done = true
      const current = await read(objectId)
      await call('updateObject', {
        objectId,
        expectedRevisionId: current.currentRevisionId,
        tags: [...current.tags, `subject:${subject}`],
      })
    }
    return () => done
  }

  /** A finding as it was left before anything indexed one: rows in the tags, none here. */
  const unindexed = async (written: Recorded) => {
    for (const row of await scan('FindingCurrent')) {
      if (String(row.objectId) !== written.objectId) continue
      await db.send(
        new DeleteCommand({
          TableName: tableName('FindingCurrent', suffix),
          Key: { findingPk: String(row.findingPk), objectId: written.objectId },
        }),
      )
    }
    expect(await indexOf(written.objectId)).toEqual([])
  }

  it('does not resurrect the subject it read when a smaller one arrives', async () => {
    const older = await finding(['repo:moved'], 'z')
    await unindexed(older)

    const arrived = arrive(older.objectId, 'a')
    await repair()
    proxy.onRequest = undefined
    expect(arrived()).toBe(true)

    // The writer moved the index to `a`; the walk chose `z` from a state that
    // no longer holds, and must not write it. A `z` row here is a note whose
    // real subject is `a` waiting to be retired by the next finding about `z`.
    expect(await indexOf(older.objectId)).toEqual(['repo:moved|research|a'])
    expect(await disagreements()).toEqual([])

    const wrong = await finding(['repo:moved'], 'z')
    expect(wrong.supersededObjectIds).toEqual([])
    const right = await finding(['repo:moved'], 'a')
    expect(right.supersededObjectIds).toEqual([older.objectId])
  })

  it('writes the row after a change that moved the object but not its keys', async () => {
    const older = await finding(['repo:retouched'], 'rollout')
    await unindexed(older)

    /*
     * A title edit, which changes `currentRevisionId` and nothing the index is
     * keyed on. The writer therefore writes no row — its before and after keys
     * are the same — so the row this note needs can only come from the walk,
     * and the walk's first attempt is refused for staleness.
     *
     * Which is why "the object moved" and "the row is already there" cannot be
     * one answer. Read as the latter, the walk would take the refusal for
     * success and move on, and the row would simply never exist.
     */
    let done = false
    proxy.onRequest = async (event) => {
      if (done) return
      if (
        event.operation !== 'TransactWriteItems' ||
        !(event.transactTables ?? []).includes(tableName('FindingCurrent', suffix))
      ) {
        return
      }
      done = true
      const current = await read(older.objectId)
      await call('updateObject', {
        objectId: older.objectId,
        expectedRevisionId: current.currentRevisionId,
        title: 'a better title',
      })
    }

    const result = await repair()
    proxy.onRequest = undefined
    expect(done).toBe(true)

    expect(await indexOf(older.objectId)).toEqual(['repo:retouched|research|rollout'])
    expect(result.complete).toBe(true)
    expect(await disagreements()).toEqual([])
  })

  it('does the same for a finding that had no subject at all', async () => {
    // The empty subject is the one case a `contains` could never have expressed
    // — "and still has no subject" is not a condition — so it is the case that
    // says whether the binding is to the state or to the tag.
    const older = (await call('createObject', {
      kind: 'note',
      title: 'an older finding',
      content: 'what was concluded, before subjects',
      tags: ['repo:labelled', 'type:research', 'status:current'],
    })) as { objectId: string }
    await unindexed(older as Recorded)

    const arrived = arrive(older.objectId, 'a')
    await repair()
    proxy.onRequest = undefined
    expect(arrived()).toBe(true)

    expect(await indexOf(older.objectId)).toEqual(['repo:labelled|research|a'])
    expect(await disagreements()).toEqual([])

    // And it is no longer something to be offered as "possibly the same thing":
    // it has said what it is about.
    const later = await finding(['repo:labelled'], 'rollout')
    expect(later.mayReplace).toEqual([])
  })
})

describe.skipIf(!available)('the types a finding may be, now that it is every type but one', () => {
  it('retires a predecessor under each of them, not only the four it used to be', async () => {
    // One anchor and one subject per type, so that each retirement is evidence
    // about that type rather than about the three tags they would share.
    for (const type of DURABLE_TYPES) {
      const anchor = `repo:durable-${type}`
      const first = await finding([anchor], type, { type })
      expect(await indexOf(first.objectId), type).toEqual([`${anchor}|${type}|${type}`])

      const second = await finding([anchor], type, { type })
      // The widening is only worth having if retirement came with it: a
      // `type:runbook` that could be written and never superseded would leave
      // two of them current with nothing saying which to believe.
      expect(second.supersededObjectIds, type).toEqual([first.objectId])
      expect(await isCurrent(first.objectId), type).toBe(false)
    }
    expect(await disagreements()).toEqual([])
  }, 120_000)

  it('sends a progress entry to the door that appends rather than retires', async () => {
    const refused = call('recordFinding', {
      anchors: ['repo:progress-door'],
      type: 'progress',
      title: 'got this far',
      content: 'what happened',
      holds: 'here',
      subject: 'rollout',
    })

    // `suggest_tags` recommends `progress`, so an agent arrives here having
    // been told to use it. The refusal has to name where it goes, or the only
    // thing it tells that agent is that the vocabulary contradicts itself.
    await expect(refused).rejects.toThrow(/record_progress/)
  })

  it('counts the pairs as anchors times types, and lets an over-cap edit shrink', async () => {
    // Three anchors and one type is three rows. The product is what the cap is
    // on, and before every type but four was refused at the door, one `type:`
    // tag was all a finding could carry — so the type side could only ever
    // multiply by one, and this boundary had nothing to bite.
    const written = await finding(['repo:cap-a', 'repo:cap-b', 'repo:cap-c'], 'rollout')
    expect(await indexOf(written.objectId)).toHaveLength(3)

    const current = await read(written.objectId)
    await expect(
      call('updateObject', {
        objectId: written.objectId,
        expectedRevisionId: current.currentRevisionId,
        tags: [...current.tags, 'type:summary'],
      }),
    ).rejects.toThrow(/would be current under 6/)

    // The way out, and it is an ordinary edit: the second type is affordable
    // against two anchors. The cap bounds growth, so the refusal above is not
    // the start of a state nothing can be edited out of.
    const shrunk = [...current.tags.filter((tag) => tag !== 'repo:cap-c'), 'type:summary']
    await call('updateObject', {
      objectId: written.objectId,
      expectedRevisionId: current.currentRevisionId,
      tags: shrunk,
    })

    expect(await indexOf(written.objectId)).toEqual([
      'repo:cap-a|research|rollout',
      'repo:cap-a|summary|rollout',
      'repo:cap-b|research|rollout',
      'repo:cap-b|summary|rollout',
    ])
    expect(await disagreements()).toEqual([])
  }, 120_000)
})

describe.skipIf(!available)('a legacy finding too large to index', () => {
  /*
   * Twenty anchors and four durable types is eighty index rows, which the old
   * rules allowed and this one refuses at the door. So it is seeded the way the
   * data itself arrived: rows written before any of this existed.
   *
   * Indexing it is what would trap it. Its delete would need a hundred and ten
   * actions and its retirement a hundred and eleven against a hard hundred, and
   * the ordinary way out — editing it down to five anchors — would need a
   * hundred and eleven as well. The rows could only be removed by a write that
   * cannot be sent.
   */
  // One set of anchors and one subject per note. Sharing them would make a
  // single `record_finding` about the subject retire all three, and the test
  // that reads "this one can still be retired" would be quietly saying
  // something about the other two as well.
  const anchorsOf = (objectId: string) =>
    Array.from({ length: 20 }, (_, i) => `repo:${objectId}-${i}`)

  const tagsFor = (objectId: string) => [
    ...anchorsOf(objectId),
    'type:research',
    'type:plan',
    'type:decision',
    'type:review',
    `subject:${objectId}`,
    'status:current',
    `userId:${member}`,
  ]

  const seedLegacy = async (objectId: string) => {
    const TAGS = tagsFor(objectId)
    await db.send(
      new PutCommand({
        TableName: tableName('ObjectRevision', suffix),
        Item: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId),
          revisionId: `${objectId}-rev-1`,
          workspaceId: WORKSPACE_ID,
          objectId,
          content: 'what was concluded, long ago',
          contentBytes: 28,
          createdAt: '2020-01-01T00:00:00.000Z',
          createdByActorId: member,
        },
      }),
    )
    await db.send(
      new PutCommand({
        TableName: tableName('Object', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          objectId,
          kind: 'note',
          title: objectId,
          normalizedTitle: objectId,
          currentRevisionId: `${objectId}-rev-1`,
          snippet: 'what was concluded, long ago',
          createdByActorId: member,
          lastEditedByActorId: member,
          tags: TAGS,
          createdAt: '2020-01-01T00:00:00.000Z',
          updatedAt: '2020-01-01T00:00:00.000Z',
        },
      }),
    )
    for (const tag of TAGS) {
      await db.send(
        new PutCommand({
          TableName: tableName('ObjectTag', suffix),
          Item: {
            workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId),
            tag,
            workspaceId: WORKSPACE_ID,
            objectId,
            // The index keys a real write puts on every tag row. Without them
            // the row is invisible to `byTag`, and the search that is meant to
            // still reach these notes would answer that there are none —
            // passing this test for a reason that has nothing to do with it.
            tagPk: tagPk(WORKSPACE_ID, tag),
            tagSk: tagSk('2020-01-01T00:00:00.000Z', objectId),
            updatedAt: '2020-01-01T00:00:00.000Z',
          },
        }),
      )
    }
  }

  beforeAll(async () => {
    if (!available) return
    for (const objectId of ['legacy-wide', 'legacy-doomed', 'legacy-retired']) {
      await seedLegacy(objectId)
    }
  }, 120_000)

  it('is left unindexed, and holds the flag down for as long as it exists', async () => {
    const result = await repair(false)

    // Not indexed, and not silently: the flag staying down is what keeps the
    // old retirement path in force, which is the only path that can still deal
    // with these.
    expect(result.complete).toBe(false)
    expect(Number(result.missing)).toBeGreaterThan(0)
    expect(await indexOf('legacy-wide')).toEqual([])
    expect(await indexOf('legacy-doomed')).toEqual([])
    expect(await indexOf('legacy-retired')).toEqual([])
  }, 120_000)

  it('can still be deleted', async () => {
    const current = await read('legacy-doomed')
    await call('deleteObject', {
      objectId: 'legacy-doomed',
      expectedRevisionId: current.currentRevisionId,
    })

    // Thirty actions rather than a hundred and ten, because there are no rows
    // to delete — a write does not carry deletes for rows nothing ever wrote.
    const tombstone = await scan('Object')
    expect(tombstone.find((row) => String(row.objectId) === 'legacy-doomed')?.deletedAt).toBeTruthy()
  }, 120_000)

  it('can still be retired, by the search the flag being down keeps in force', async () => {
    const written = await finding([anchorsOf('legacy-retired')[0]!], 'legacy-retired')

    expect(written.supersededObjectIds).toEqual(['legacy-retired'])
    expect(await isCurrent('legacy-retired')).toBe(false)
  }, 120_000)

  it('is editable and shrinkable, because the cap bounds growth and not size', async () => {
    // The rule that defines the state must not bar the way out of it. A flat
    // refusal on the resulting size refused a change of title, made `retag`
    // answer `changed: 0`, and — the one that matters — refused the edit that
    // would bring it back under the cap.
    const current = await read('legacy-wide')
    await call('updateObject', {
      objectId: 'legacy-wide',
      expectedRevisionId: current.currentRevisionId,
      title: 'a better title',
    })
    expect((await read('legacy-wide')).tags.length).toBe(tagsFor('legacy-wide').length)

    // Growing it is still refused, and the message says which way it may go.
    const now = await read('legacy-wide')
    await expect(
      call('updateObject', {
        objectId: 'legacy-wide',
        expectedRevisionId: now.currentRevisionId,
        tags: [...now.tags, 'repo:legacy-wide-extra'],
      }),
    ).rejects.toThrow(/may only shrink/)
  }, 120_000)

  it('is indexed once it is trimmed, and the flag then goes up', async () => {
    const current = await read('legacy-wide')
    await call('updateObject', {
      objectId: 'legacy-wide',
      expectedRevisionId: current.currentRevisionId,
      tags: [
        anchorsOf('legacy-wide')[0]!,
        'type:research',
        'subject:legacy-wide',
        'status:current',
      ],
    })

    // The way out is an ordinary edit, and it is an ordinary edit precisely
    // because nothing indexed it: had the rows been written, this very write
    // would have been the one that could not be sent.
    expect(await indexOf('legacy-wide')).toEqual([
      `${anchorsOf('legacy-wide')[0]!}|research|legacy-wide`,
    ])

    const result = await repair()
    expect(result.complete).toBe(true)
    expect(Number(result.missing)).toBe(0)
    expect(await disagreements()).toEqual([])
  }, 120_000)
})
