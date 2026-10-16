import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { BACKFILL_COMPLETE_PHASE, SWEEP_ACTOR_ID, WORKSPACE_ID } from '../../shared/constants'
import type { TaskStatus } from '../../shared/constants'
import {
  blobExpiryPk,
  blobStatePk,
  cleanupOpenPk,
  pendingPk,
  statusDuePk,
  statusDueSk,
  tagPk,
  tagSk,
  workspaceObjectId,
  wsUpdatedPk,
  wsUpdatedSk,
} from '../../shared/keys'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbEvent, DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Settling reservations nothing went live with.
 *
 * The sweeper's whole value is in what it declines to touch, so that is what
 * these check: a live row is not in its work list at all, a reservation still
 * inside its window is left alone, and a key that merely starts with another
 * key's name is a different key.
 */
const suffix = `rec${Date.now()}`
const bucket = 'alayashiki-reconcile-test'
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = () => Promise<Record<string, unknown>>
type ReservationSweep = (
  bucket: string,
  cutoff: string,
  deadline: number,
) => Promise<{ settled: number; versionsDeleted: number; drained: boolean }>
type ExpirySweep = (
  bucket: string,
  now: string,
  deadline: number,
) => Promise<{ collected: number; versionsDeleted: number; drained: boolean }>
type LegacyPass = (
  bucket: string,
  cutoff: string,
  deadline: number,
  backfilled: boolean,
) => Promise<{
  examined: number
  deleted: number
  ownerless: number
  resumed: boolean
  suspended: boolean
  skipped: boolean
}>

type JobItem = (args: {
  jobId: string
  objectId: string
  kind: 'vocabulary' | 'purge'
  tags: readonly string[]
  now: string
}) => { Put?: { TableName: string; Item: Record<string, unknown> } }

let handler: Handler
let cleanupJobItem: JobItem
let collectUnnamedCommitted: LegacyPass
let collectExpiredEphemeral: ExpirySweep
let collectLapsedReservations: ReservationSweep
let fake: FakeS3
let s3: S3Client
let proxy: DdbProxy
type VocabularySweep = (
  cutoff: string,
  deadline: number,
) => Promise<{ examined: number; removed: number; drained: boolean }>
let collectDeadVocabulary: VocabularySweep
type InboxPass = (
  cutoff: string,
  deadline: number,
) => Promise<{ examined: number; moved: number; rowsFailed: number; drained: boolean }>
let collectStaleInbox: InboxPass

const longAgo = '2020-01-01T00:00:00.000Z'
const wellAhead = '2999-01-01T00:00:00.000Z'

const reserve = async (args: {
  objectId: string
  s3Key: string
  state: 'reserved' | 'reaping' | 'live'
  reservedUntil?: string
}) =>
  db.send(
    new PutCommand({
      TableName: tableName('ObjectBlob', suffix),
      Item: {
        workspaceObjectId: workspaceObjectId(WORKSPACE_ID, args.objectId),
        s3Key: args.s3Key,
        workspaceId: WORKSPACE_ID,
        objectId: args.objectId,
        state: args.state,
        createdAt: longAgo,
        // A live row carries neither, which is what keeps it out of the index
        // the sweeper drives on.
        ...(args.state === 'live'
          ? {}
          : {
              reservedUntil: args.reservedUntil ?? longAgo,
              blobStatePk: blobStatePk(WORKSPACE_ID, args.state),
            }),
      },
    }),
  )

const rowExists = async (objectId: string, s3Key: string): Promise<boolean> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('ObjectBlob', suffix),
      Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId), s3Key },
      ConsistentRead: true,
    }),
  )
  return Boolean(Item)
}

const write = (key: string) =>
  s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: Buffer.from(key) }))

/**
 * A budget the listing spends, rather than the machine.
 *
 * The committed sweep stops on a wall clock, and a test that hands it a
 * handful of milliseconds is not asking what it does when its budget runs out.
 * It is asking what this machine manages in a handful of milliseconds — a page
 * of keys when nothing else is running, and not even the cursor read that
 * comes before the first listing when four other files are talking to the same
 * database. That second answer is a different case entirely: the pass declines
 * at the door without moving, and the run that was supposed to stop in the
 * middle of a page never started.
 *
 * So the budget is made wide enough that nothing ahead of the first listing
 * can spend it, and the listing is made to spend all of it — the fake bucket
 * holds the page back until the budget the run was opened with has gone. The
 * run then stops on the same event on an idle machine and on a busy one, and
 * it is still the pass's own deadline that stops it: this only decides *when*
 * the deadline passes, and nothing about what the pass does about it.
 *
 * Returns the function that opens a run's budget; call it once per run, as the
 * `deadline` argument. Clear `fake.onRequest` when the test is done with it.
 */
const budgetSpentByListing = (ms: number) => {
  let deadline = 0
  fake.onRequest = async (event) => {
    if (event.operation !== 'list') return
    const left = deadline - Date.now()
    if (left > 0) await new Promise((resolve) => setTimeout(resolve, left + 5))
  }
  return () => {
    deadline = Date.now() + ms
    return deadline
  }
}

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  fake = await startFakeS3(bucket)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment({ ...env, ARTIFACT_BUCKET: bucket })
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
  // The handler builds its client at import, so the proxy has to be the
  // endpoint before that. It forwards everything until a test hooks it.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  ;({
    handler,
    collectUnnamedCommitted,
    collectExpiredEphemeral,
    collectLapsedReservations,
    collectDeadVocabulary,
    collectStaleInbox,
  } = (await import('./handler')) as never)
  ;({ cleanupJobItem } = (await import('../shared/cleanup')) as never)
  s3 = new S3Client({})
})

afterEach(() => {
  proxy.onRequest = undefined
})

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await dropTables(client, suffix)
  await fake.close()
})

describe.skipIf(!available)('settling lapsed reservations', () => {
  it('takes every version and delete marker of a key nothing went live with', async () => {
    const key = 'content/obj-lapsed/rev-1'
    await write(key)
    await write(key)
    // A delete marker hides the versions under it; leaving one behind leaves
    // them, which is why they are collected together.
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
    await reserve({ objectId: 'obj-lapsed', s3Key: key, state: 'reserved' })

    await handler()

    expect(fake.versions(key)).toEqual([])
    // The row goes last, and only after its bytes: deleted first, those bytes
    // would have nothing left to find them by.
    expect(await rowExists('obj-lapsed', key)).toBe(false)
  })

  it('finishes what a run that died halfway had already claimed', async () => {
    const key = 'content/obj-reaping/rev-1'
    await write(key)
    await reserve({ objectId: 'obj-reaping', s3Key: key, state: 'reaping' })

    await handler()

    expect(fake.versions(key)).toEqual([])
    expect(await rowExists('obj-reaping', key)).toBe(false)
  })

  it('leaves a reservation whose window is still open', async () => {
    const key = 'content/obj-open/rev-1'
    await write(key)
    await reserve({ objectId: 'obj-open', s3Key: key, state: 'reserved', reservedUntil: wellAhead })

    await handler()

    // An upload in flight looks exactly like an abandoned one; the deadline is
    // the only thing that tells them apart.
    expect(fake.versions(key)).toHaveLength(1)
    expect(await rowExists('obj-open', key)).toBe(true)
  })

  it('never reads a live row, let alone deletes what it names', async () => {
    const key = 'content/obj-live/rev-1'
    await write(key)
    await reserve({ objectId: 'obj-live', s3Key: key, state: 'live' })

    await handler()

    expect(fake.versions(key)).toHaveLength(1)
    expect(await rowExists('obj-live', key)).toBe(true)
  })

  it('does not mistake a longer key for the one it is settling', async () => {
    // `ListObjectVersions` takes a prefix, and a prefix is not a key.
    await write('committed/ab')
    await write('committed/abc')
    await reserve({ objectId: 'obj-prefix', s3Key: 'committed/ab', state: 'reserved' })
    await reserve({ objectId: 'obj-prefix', s3Key: 'committed/abc', state: 'live' })

    await handler()

    expect(fake.versions('committed/ab')).toEqual([])
    expect(fake.versions('committed/abc')).toHaveLength(1)
  })
})

describe.skipIf(!available)('two work queues, one invocation', () => {
  it('settles reservations before walking the prefix that has no end', async () => {
    const key = 'content/obj-starved/rev-1'
    await write(key)
    await reserve({ objectId: 'obj-starved', s3Key: key, state: 'reserved' })
    // Something for the unbounded pass to walk, so it really does run.
    await write('committed/starved-decoy')

    const from = fake.events.length
    await handler()
    const events = fake.events.slice(from)

    const settled = events.findIndex(
      (event) => event.operation === 'delete' && event.key === key,
    )
    const legacy = events.findIndex(
      (event) => event.operation === 'list' && event.prefix === 'committed/',
    )

    // The pass over `committed/` reads every version there and asks DynamoDB
    // about each. Running it first meant that once the bucket held more than an
    // invocation's worth, the reservations below it were never reached again —
    // and they are the only route to bytes a failed `putFile` or `storeBody`
    // left behind. Bounded work first is the fix, and this is what says so.
    expect(settled).toBeGreaterThanOrEqual(0)
    expect(legacy).toBeGreaterThan(settled)
    expect(await rowExists('obj-starved', key)).toBe(false)
  })

  it('finishes when another invocation settled the same claim first', async () => {
    const key = 'content/obj-raced/rev-1'
    const other = 'content/obj-after/rev-1'
    await write(key)
    await write(other)
    await reserve({ objectId: 'obj-raced', s3Key: key, state: 'reaping' })
    await reserve({ objectId: 'obj-after', s3Key: other, state: 'reserved' })

    // What a stale index entry looks like from inside: the row is read from
    // `byStateReserved`, and by the time this run reaches its conditional delete
    // somebody else has settled and removed it. The hook removes the row at
    // exactly that point, which is otherwise only reachable by two invocations
    // overlapping.
    fake.onRequest = async (event) => {
      if (event.operation === 'list' && event.prefix === key) {
        await db.send(
          new DeleteCommand({
            TableName: tableName('ObjectBlob', suffix),
            Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, 'obj-raced'), s3Key: key },
          }),
        )
      }
    }

    const result = await handler()
    fake.onRequest = undefined

    // The exception is what mattered: letting it out would end the invocation
    // and take every row after this one with it, which is the opposite of what
    // a sweeper is for.
    expect(fake.versions(key)).toEqual([])
    expect(await rowExists('obj-after', other)).toBe(false)
    expect(Number(result.reservationsSettled)).toBe(1)
  })
})

describe.skipIf(!available)('versions no object can reach', () => {
  /** The flag, finished at whatever moment the case is about. */
  const raise = (finishedAt: string | null) =>
    finishedAt
      ? db.send(
          new PutCommand({
            TableName: tableName('BackfillState', suffix),
            Item: {
              phase: BACKFILL_COMPLETE_PHASE,
              finishedAt,
              updatedAt: finishedAt,
            },
          }),
        )
      : db.send(
          new DeleteCommand({
            TableName: tableName('BackfillState', suffix),
            Key: { phase: BACKFILL_COMPLETE_PHASE },
          }),
        )

  it('leaves an orphan alone while the backfill flag is down', async () => {
    const key = 'committed/orphan-early'
    await write(key)
    fake.backdate(key, longAgo)
    await raise(null)

    await handler()

    // No artifact row and no blob row — but with the backfill unfinished, that
    // is also what a key whose relation has simply not been written yet looks
    // like. The two are indistinguishable, and only one of them is safe to act
    // on.
    expect(fake.versions(key)).toHaveLength(1)
  })

  it('deletes it once the flag says every older key has a row', async () => {
    const key = 'committed/orphan-early'
    await raise(longAgo)

    const result = await handler()

    // These are the bytes a `putFile` left when it wrote them and then died
    // before its transaction. No purge could ever have collected them: a purge
    // starts from an object, and this belongs to none.
    expect(fake.versions(key)).toEqual([])
    expect(Number(result.ownerless)).toBeGreaterThan(0)
  })

  it('spares a key an object still names', async () => {
    const key = 'committed/orphan-owned'
    await write(key)
    fake.backdate(key, longAgo)
    await reserve({ objectId: 'obj-owner', s3Key: key, state: 'live' })
    await raise(longAgo)

    await handler()

    // There is no artifact row for it — the case the backfill exists to cover,
    // where the row expired and the revision's snapshot is all that is left.
    // Deleting on the artifact row's absence alone would take those bytes.
    expect(fake.versions(key)).toHaveLength(1)
  })

  it('spares one too young for an index to have caught up on', async () => {
    const key = 'committed/orphan-fresh'
    await write(key)
    await raise(longAgo)

    await handler()

    // The lookup that says nobody owns this is an index, and an index proves
    // nothing about a row written a moment ago. A day of age is what makes its
    // silence mean something, and this version does not have it.
    expect(fake.versions(key)).toHaveLength(1)
  })

  it('waits out the grace period on the flag itself, not only on the bytes', async () => {
    const key = 'committed/orphan-just-backfilled'
    await write(key)
    fake.backdate(key, longAgo)
    // Finished this instant, which is exactly the dangerous moment. The backfill
    // verifies against the base table and raises the flag as soon as that
    // agrees, while the rows it wrote seconds earlier may not be in `byKey`
    // yet — and the keys it just wrote are precisely the ones nothing else
    // names. Old bytes plus a young flag has to mean wait.
    await raise(new Date().toISOString())

    const result = await handler()

    expect(fake.versions(key)).toHaveLength(1)
    expect(result.backfillSettled).toBe(false)

    // And once the flag has stood as long as everything else here waits, the
    // same version goes.
    await raise(longAgo)
    await handler()
    expect(fake.versions(key)).toEqual([])

    await raise(null)
  })
})

describe.skipIf(!available)('bytes whose week is up', () => {
  /** A live row for bytes that expire, as `blobLive` leaves one. */
  const living = (objectId: string, s3Key: string, expiresAt?: string) =>
    db.send(
      new PutCommand({
        TableName: tableName('ObjectBlob', suffix),
        Item: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId),
          s3Key,
          workspaceId: WORKSPACE_ID,
          objectId,
          state: 'live',
          createdAt: longAgo,
          // Permanent bytes carry neither, which is what keeps them out of the
          // index rather than merely unselected by it.
          ...(expiresAt ? { expiresAt, blobExpiryPk: blobExpiryPk(WORKSPACE_ID) } : {}),
        },
      }),
    )

  it('deletes every version of an expired key, and the row after them', async () => {
    const key = 'ephemeral/gone'
    await write(key)
    await write(key)
    // A delete marker over the top, which is what a lifecycle expiration would
    // have left — and what would have kept the bytes underneath alive for
    // another week.
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
    await living('obj-expired', key, longAgo)

    const result = await handler()

    expect(fake.versions(key)).toEqual([])
    expect(await rowExists('obj-expired', key)).toBe(false)
    expect(Number(result.expiredCollected)).toBeGreaterThan(0)
  })

  it('leaves bytes whose week is not up', async () => {
    const key = 'ephemeral/still-here'
    await write(key)
    await living('obj-unexpired', key, wellAhead)

    await handler()

    expect(fake.versions(key)).toHaveLength(1)
    expect(await rowExists('obj-unexpired', key)).toBe(true)
  })

  it('cannot reach bytes that were never given a deadline', async () => {
    const key = 'committed/kept'
    await write(key)
    await living('obj-permanent', key)

    await handler()

    // Not skipped by the sweep — absent from the list it reads. Permanent bytes
    // carry no index key, so there is no value the sweep could compare wrongly.
    expect(fake.versions(key)).toHaveLength(1)
    expect(await rowExists('obj-permanent', key)).toBe(true)
  })

  it('finishes what a run that died halfway had already claimed', async () => {
    const key = 'ephemeral/half-done'
    await write(key)
    await living('obj-half', key, longAgo)
    await db.send(
      new UpdateCommand({
        TableName: tableName('ObjectBlob', suffix),
        Key: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, 'obj-half'),
          s3Key: key,
        },
        UpdateExpression: 'SET #state = :reaping',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: { ':reaping': 'reaping' },
      }),
    )

    await handler()

    // A claim that was made and not finished has to be claimable again, or its
    // bytes would sit there with nothing willing to take them.
    expect(fake.versions(key)).toEqual([])
    expect(await rowExists('obj-half', key)).toBe(false)
  })
})

describe.skipIf(!available)('a backlog larger than one run', () => {
  /**
   * More than the page the sweep reads at a time, and more than any one run
   * with a small budget will take. What is being checked is that "the rest goes
   * next time" is a fact about the code rather than a hope: the work list is
   * the rows, and a collected row is a deleted one, so what is left is exactly
   * what the next query returns.
   */
  const backlog = 600
  const keyOf = (i: number) => `ephemeral/backlog-${String(i).padStart(4, '0')}`
  // Staggered deadlines, all past, so "oldest first" is a thing that can be
  // observed rather than asserted.
  const dueAt = (i: number) => new Date(Date.parse(longAgo) + i * 1_000).toISOString()

  beforeAll(async () => {
    if (!available) return
    fake.reset()
    for (let i = 0; i < backlog; i += 1) {
      await write(keyOf(i))
      await db.send(
        new PutCommand({
          TableName: tableName('ObjectBlob', suffix),
          Item: {
            workspaceObjectId: workspaceObjectId(WORKSPACE_ID, 'obj-backlog'),
            s3Key: keyOf(i),
            workspaceId: WORKSPACE_ID,
            objectId: 'obj-backlog',
            state: 'live',
            createdAt: longAgo,
            expiresAt: dueAt(i),
            blobExpiryPk: blobExpiryPk(WORKSPACE_ID),
          },
        }),
      )
    }
  }, 300_000)

  it('takes the oldest first and drains the rest on the runs after', async () => {
    const now = new Date().toISOString()

    // A budget far too small for the whole backlog, which is the case a fixed
    // count of rows per run could never describe: five hundred rows is not a
    // bound on time, and six hundred expiries is not an unusual day.
    const first = await collectExpiredEphemeral(bucket, now, Date.now() + 50)
    expect(first.drained).toBe(false)
    expect(first.collected).toBeGreaterThan(0)
    expect(first.collected).toBeLessThan(backlog)

    // Whatever it took, it took from the front. Nothing waits behind something
    // that has been waiting less long.
    expect(fake.versions(keyOf(0))).toEqual([])
    expect(fake.versions(keyOf(backlog - 1))).toHaveLength(1)

    /*
     * The bound is the backlog, and it used to be a number of tries.
     *
     * Two hundred was a bound on the machine rather than on the code, and it
     * was measured to be one: this suite run on its own collects seven to nine
     * rows in a 50ms run, and the same code inside the full parallel
     * integration run collects **two**, because every other suite is competing
     * for the same processor, the same DynamoDB Local and the same loopback.
     * Six hundred rows at two a run is three hundred, and the cap was two
     * hundred — so the test failed for being run beside more work, which is
     * not a fact about the sweep.
     *
     * What the sweep actually promises is that a run with any budget at all
     * takes at least one row: it consults the clock *after* a row rather than
     * before it. So six hundred rows cannot need more than six hundred runs
     * however slow the machine is, and that is a cap the code guarantees. The
     * assertion inside the loop is the same promise stated per run — every run
     * either advances or finishes — which is strictly more than the old cap
     * said, and it fails on the run that stalls rather than a hundred runs
     * later on a number.
     */
    /*
     * The promise the bound below rests on, asked of a run with nothing to
     * spend at all.
     *
     * The sweep consults the clock *after* a row rather than before one, so
     * every run takes at least one however little time it is given. That is
     * what makes "six hundred rows need at most six hundred runs" a fact about
     * the code — and without it the loop below would not merely be slow, it
     * would not terminate, because a run that collects nothing leaves exactly
     * as much to do as it found.
     */
    const spent = await collectExpiredEphemeral(bucket, now, Date.now())
    expect(spent.collected).toBeGreaterThan(0)

    let runs = 2
    let result = spent
    while (!result.drained && runs <= backlog) {
      result = await collectExpiredEphemeral(bucket, now, Date.now() + 50)
      runs += 1
      expect(result.collected > 0 || result.drained).toBe(true)
    }

    // The point of the whole change: more than one run was needed, and the runs
    // after the first finished what the first could not.
    expect(runs).toBeGreaterThan(1)
    expect(result.drained).toBe(true)
    expect(fake.keys().filter((key) => key.startsWith('ephemeral/backlog-'))).toEqual([])
  }, 300_000)
})

describe.skipIf(!available)('no pass may spend another pass\'s share', () => {
  /** Named, because the number of runs this can take is a fact about it. */
  const crowd = 400
  const keyOf = (i: number) => `content/obj-crowd/rev-${String(i).padStart(4, '0')}`

  beforeAll(async () => {
    if (!available) return
    fake.reset()
    for (let i = 0; i < crowd; i += 1) {
      await write(keyOf(i))
      await reserve({ objectId: 'obj-crowd', s3Key: keyOf(i), state: 'reserved' })
    }
  }, 300_000)

  it('leaves the reservations half-done rather than running past its deadline', async () => {
    const cutoff = new Date().toISOString()

    // The reservation pass runs first, and until now nothing stopped it before
    // it had emptied its list. A count of rows was not a stop: rows cost
    // different amounts, and the two passes behind this one only ever get what
    // it does not want.
    const first = await collectLapsedReservations(bucket, cutoff, Date.now() + 50)
    expect(first.drained).toBe(false)
    expect(first.settled).toBeGreaterThan(0)

    /*
     * How many runs this can take, and why the ceiling is where it is.
     *
     * The clock is consulted after a row rather than before one, so every run
     * settles at least one however little it is given — which makes four
     * hundred rows at most four hundred runs, plus the one that finds the list
     * empty and says so. That is a fact about the code, the same one the
     * ephemeral backlog above leans on, and it is the only honest ceiling:
     * anything lower is a guess at how many rows this machine settles in fifty
     * milliseconds, and on a loaded one the answer is one. The old cap of two
     * hundred was such a guess, and it ran out with a hundred and seventy rows
     * still in the bucket.
     *
     * The later runs are given more than the first because the total work does
     * not change with the budget — four hundred rows cost what they cost — and
     * a wider one spends fewer queries getting through them. What it does not
     * change is what is being asserted: every run still stops on its own
     * deadline, and only the last of them drains the list.
     */
    let runs = 1
    let result = first
    while (!result.drained && runs <= crowd + 1) {
      result = await collectLapsedReservations(bucket, cutoff, Date.now() + 200)
      runs += 1
      // A run that settles nothing and does not drain would come back
      // identical for ever, so the loop above would be a timeout rather than a
      // failure. Say it here instead, where it names what went wrong.
      expect(result.settled > 0 || result.drained).toBe(true)
    }

    expect(runs).toBeGreaterThan(1)
    expect(result.drained).toBe(true)
    expect(fake.keys().filter((key) => key.startsWith('content/obj-crowd/'))).toEqual([])
  }, 300_000)
})

describe.skipIf(!available)('a page it cannot finish', () => {
  /**
   * Five ordinary versions that nothing will delete: no artifact row, and the
   * backfill flag down, so every one of them is read and left alone. That is
   * the case the old shape could never escape — reading them changed nothing,
   * so a run that ran out of time in the middle left the bucket and the cursor
   * exactly as it found them, and the next run read the same five from the
   * start.
   */
  const keys = Array.from(
    { length: 200 },
    // Padded so that the order they sort in is the order they are listed in,
    // which is what lets a test name the version a run stopped on.
    (_, i) => `committed/unfinishable-${String(i).padStart(3, '0')}`,
  )

  const cursor = async () => {
    const { Item } = await db.send(
      new GetCommand({
        TableName: tableName('SweepCursor', suffix),
        Key: { sweep: 'committed' },
        ConsistentRead: true,
      }),
    )
    return Item
  }

  beforeAll(async () => {
    if (!available) return
    fake.reset()
    await db.send(
      new DeleteCommand({
        TableName: tableName('SweepCursor', suffix),
        Key: { sweep: 'committed' },
      }),
    )
    for (const key of keys) await write(key)
  }, 120_000)

  it('does not begin on a budget the passes before it already spent', async () => {
    const result = await collectUnnamedCommitted(
      bucket,
      new Date().toISOString(),
      Date.now() - 1,
      false,
    )

    // A page opened with nothing left to spend is read and never recorded, so
    // the whole of it is done again next time. Declining is not a lost pass:
    // the two passes ahead of this one have already moved.
    expect(result.skipped).toBe(true)
    expect(result.examined).toBe(0)
    expect(await cursor()).toBeUndefined()
  })

  it('resumes after the key it stopped on, not at the page it stopped in', async () => {
    const cutoff = new Date().toISOString()

    // One page holds all of them — no truncation anywhere — so a place kept per
    // page has nowhere to point and the run would simply finish. Only a place
    // kept inside the page can stop here at all.
    //
    // The budget goes on the listing rather than on however many keys this
    // machine got through, so the run stops after the first key every time
    // instead of after five on an idle box and before the door on a busy one.
    const open = budgetSpentByListing(200)
    let first = await collectUnnamedCommitted(bucket, cutoff, open(), false)
    // A run declined at the door read nothing and wrote nothing, so it is not
    // a result to assert on — it is the case the test above this one makes,
    // and here it is only a turn the machine took for itself. Open another.
    for (let retry = 0; first.skipped && retry < 5; retry += 1) {
      first = await collectUnnamedCommitted(bucket, cutoff, open(), false)
    }
    fake.onRequest = undefined
    expect(first.skipped).toBe(false)
    expect(first.suspended).toBe(true)
    expect(first.examined).toBeGreaterThan(0)
    expect(first.examined).toBeLessThan(keys.length)

    const saved = await cursor()
    expect(saved?.keyMarker).toBe(keys[first.examined - 1])
    // A key and nothing else. It is defined for any string, so it keeps meaning
    // something whatever happens to what it named — which is exactly what a
    // version id does not do.
    expect(saved?.versionIdMarker).toBeUndefined()

    // The assertion that matters, and the one a weaker test would miss: how
    // many are left. Claiming only that it suspended and left a cursor passes
    // just as well against a run that read them all and then stopped.
    const second = await collectUnnamedCommitted(bucket, cutoff, Date.now() + 60_000, false)
    expect(second.resumed).toBe(true)
    expect(second.examined).toBe(keys.length - first.examined)
    expect(second.suspended).toBe(false)
    expect(await cursor()).toBeUndefined()
  })
})

describe.skipIf(!available)('pages holding nothing but delete markers', () => {
  /**
   * Keys whose only listing entries are delete markers, spread over several
   * pages. The version loop never runs for any of them, so a clock read only
   * after a version is a clock never read — the pass would open page after page
   * on the Next markers and let the runtime end the invocation with nothing
   * written down. Delete markers are listing entries and have to be able to
   * stop it.
   */
  const keys = Array.from(
    { length: 40 },
    (_, i) => `committed/marker-only-${String(i).padStart(3, '0')}`,
  )

  const cursor = async () => {
    const { Item } = await db.send(
      new GetCommand({
        TableName: tableName('SweepCursor', suffix),
        Key: { sweep: 'committed' },
        ConsistentRead: true,
      }),
    )
    return Item
  }

  beforeAll(async () => {
    if (!available) return
    fake.reset()
    await db.send(
      new DeleteCommand({
        TableName: tableName('SweepCursor', suffix),
        Key: { sweep: 'committed' },
      }),
    )
    for (const key of keys) {
      await write(key)
      // Hide it, then take the version away: what is left under this key is a
      // delete marker and nothing else.
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
      const [version] = fake.versions(key)
      await s3.send(
        new DeleteObjectCommand({ Bucket: bucket, Key: key, VersionId: version!.versionId }),
      )
    }
    fake.pageSize = 3
  }, 120_000)

  it('stops on them, writes a place down, and carries on from it', async () => {
    const cutoff = new Date().toISOString()

    // The listing is what spends the budget, because there is no per-key work
    // here to spend it on — that is the whole point of the fixture, and without
    // it the run finishes on a fast machine and the case goes untested. A
    // fixed sleep against a fixed dozen milliseconds does not do it either: on
    // a loaded machine the dozen is gone before the door, and a run declined
    // there suspends nothing and writes nothing down.
    const open = budgetSpentByListing(200)
    let first = await collectUnnamedCommitted(bucket, cutoff, open(), false)
    for (let retry = 0; first.skipped && retry < 5; retry += 1) {
      first = await collectUnnamedCommitted(bucket, cutoff, open(), false)
    }
    fake.onRequest = undefined
    expect(first.skipped).toBe(false)
    // Nothing to examine — every entry here is a delete marker — and yet it
    // must have stopped and recorded where.
    expect(first.examined).toBe(0)
    expect(first.suspended).toBe(true)
    const saved = await cursor()
    expect(saved?.keyMarker).toBeTruthy()

    // And carry on from there rather than from the top.
    const second = await collectUnnamedCommitted(bucket, cutoff, Date.now() + 60_000, false)
    expect(second.resumed).toBe(true)
    expect(second.suspended).toBe(false)
    expect(await cursor()).toBeUndefined()
  }, 120_000)
})

describe.skipIf(!available)('a place that has stopped naming anything', () => {
  const keys = ['committed/stale-a', 'committed/stale-b', 'committed/stale-c']

  const cursor = async () => {
    const { Item } = await db.send(
      new GetCommand({
        TableName: tableName('SweepCursor', suffix),
        Key: { sweep: 'committed' },
        ConsistentRead: true,
      }),
    )
    return Item
  }

  beforeAll(async () => {
    if (!available) return
    fake.reset()
    for (const key of keys) await write(key)
  }, 120_000)

  it('starts the prefix again rather than guessing what a lost marker meant', async () => {
    // A pair saved by an earlier run whose version has since gone. This is not
    // hypothetical: the pass that settles lapsed reservations deletes keys under
    // `committed/` too, and it runs between one of these and the next.
    await db.send(
      new PutCommand({
        TableName: tableName('SweepCursor', suffix),
        Item: {
          sweep: 'committed',
          keyMarker: keys[0],
          versionIdMarker: 'a-version-that-was-collected',
          updatedAt: new Date().toISOString(),
        },
      }),
    )

    const result = await collectUnnamedCommitted(
      bucket,
      new Date().toISOString(),
      Date.now() + 60_000,
      false,
    )

    // Every key, from the top — not the two after the marker, and not an
    // exception out of the invocation.
    expect(result.examined).toBe(keys.length)
    expect(result.suspended).toBe(false)
    expect(await cursor()).toBeUndefined()
  }, 120_000)
})

describe.skipIf(!available)('one key wider than a page', () => {
  /**
   * A single key with far more listing entries than a page holds, none of them
   * deletable, and no artifact row to name any of them.
   *
   * Nothing bounds how many versions a key has — this pass says so itself — and
   * the delete-marker fixture above does not reach the case: forty separate
   * keys at three to a page always leave a whole key behind to stop on. Here
   * there is never one. The key is the last entry of every page, so it is
   * always the partial key, and the only place to carry on from is the pair S3
   * hands back.
   */
  const key = 'committed/one-wide-key'

  const cursor = async () => {
    const { Item } = await db.send(
      new GetCommand({
        TableName: tableName('SweepCursor', suffix),
        Key: { sweep: 'committed' },
        ConsistentRead: true,
      }),
    )
    return Item
  }

  beforeAll(async () => {
    if (!available) return
    fake.reset()
    await db.send(
      new DeleteCommand({
        TableName: tableName('SweepCursor', suffix),
        Key: { sweep: 'committed' },
      }),
    )
    // Versions rather than only delete markers, and that is what makes the case
    // visible. A key of nothing but markers gives the loop no work to do, so
    // its clock and the page boundary's are read microseconds apart and a run
    // slips through to the boundary whatever the loop did. Versions cost a read
    // apiece, so the budget runs out *inside* the key — which is the moment the
    // place has to have been written down already.
    for (let i = 0; i < 24; i += 1) await write(key)
    for (let i = 0; i < 6; i += 1) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
    }
    fake.pageSize = 3
  }, 120_000)

  it('carries on through the key instead of reopening the same page', async () => {
    const cutoff = new Date().toISOString()
    /*
     * Enough to open the pass, and gone by the time the first page is in hand.
     *
     * The budget has to run out inside the *first* page of every run. Later
     * pages are not the case: reaching one at all means the page before it
     * passed its boundary, and the boundary sets a place of its own — so a run
     * that stopped on its second page would appear to advance however the key
     * loop behaved. A budget already spent is a third thing again, declined at
     * the door, and tested elsewhere.
     *
     * Which is why the listing is what spends it rather than a fixed sleep
     * against a fixed number of milliseconds. Fifteen milliseconds is gone
     * before the door on a loaded machine, and a run declined there leaves the
     * place exactly as it found it — two identical entries below, and a test
     * that fails for having measured the machine instead of the pass.
     */
    const budget = budgetSpentByListing(200)

    const places: string[] = []
    let result = await collectUnnamedCommitted(bucket, cutoff, budget(), false)
    let runs = 1
    // A run declined at the door stopped nowhere, because it never started, so
    // it is not one of the places. It still spends a turn of the loop below,
    // which is what keeps "it ends" something this test can fail on.
    if (!result.skipped) places.push(JSON.stringify(await cursor()))

    // The failure this replaces is not a wrong answer but no answer: the run
    // stops in the same spot every time and the sweep never reaches the keys
    // after this one. So what is asserted is that it ends at all.
    while ((result.suspended || result.skipped) && runs < 30) {
      result = await collectUnnamedCommitted(bucket, cutoff, budget(), false)
      runs += 1
      if (!result.skipped) places.push(JSON.stringify(await cursor()))
    }
    fake.onRequest = undefined

    expect(result.suspended).toBe(false)
    expect(result.skipped).toBe(false)
    expect(runs).toBeGreaterThan(1)
    expect(places.length).toBeGreaterThan(2)
    // And every stop was somewhere new, which is the same statement made about
    // each step rather than about the end.
    expect(new Set(places).size).toBe(places.length)
    // Never a version that is not there: the markers used here are the pairs S3
    // returned, and nothing in this fixture is deleted.
    expect(fake.invalidMarkers).toEqual([])
  }, 120_000)
})

describe.skipIf(!available)('a file whose upload never arrived', () => {
  /** A node the way an upload makes one: real, waited for, and shown nowhere. */
  const pendingFile = (objectId: string, pendingUntil: string) =>
    db.send(
      new PutCommand({
        TableName: tableName('Object', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          objectId,
          kind: 'file',
          title: `${objectId}.bin`,
          currentRevisionId: `${objectId}-initial`,
          createdAt: longAgo,
          updatedAt: longAgo,
          // Every key is withheld, the feed's among them: a pending file was
          // never announced, so there is nothing for a burial to balance.
          pendingUntil,
          pendingPk: pendingPk(WORKSPACE_ID),
          tags: [`userId:${'member-1'}`],
        },
      }),
    )

  const objectRow = async (objectId: string) => {
    const { Item } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        ConsistentRead: true,
      }),
    )
    return Item
  }

  it('buries one whose deadline has passed, and leaves its history alone', async () => {
    await pendingFile('obj-abandoned', longAgo)
    await db.send(
      new PutCommand({
        TableName: tableName('ObjectTag', suffix),
        Item: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, 'obj-abandoned'),
          tag: 'userId:member-1',
          workspaceId: WORKSPACE_ID,
          objectId: 'obj-abandoned',
          updatedAt: longAgo,
        },
      }),
    )
    // Something else carries it too, so what the count comes to says whether
    // one carrier was taken off it — rather than whether a row was removed,
    // which is a different guard's to say.
    await db.send(
      new PutCommand({
        TableName: tableName('TagStat', suffix),
        Item: { workspaceId: WORKSPACE_ID, tag: 'userId:member-1', count: 2 },
      }),
    )

    const result = await handler()
    expect(Number(result.pendingBuried)).toBeGreaterThan(0)

    const row = await objectRow('obj-abandoned')
    // A tombstone rather than a removal, as every deletion here is: no path in
    // this system erases history, and one made for a sweeper's convenience
    // would be the weakest place to break that.
    expect(row?.deletedAt).toBeTruthy()
    expect(row?.pendingUntil).toBeUndefined()
    expect(row?.pendingPk).toBeUndefined()
    // And still not in the feed. Telling every reader that something they
    // never saw had gone is a worse answer than silence.
    expect(row?.wsUpdatedPk).toBeUndefined()

    // Its tag rows go with it. A tombstone left in a tag index is a deleted
    // file that still answers a search.
    const { Items } = await db.send(
      new QueryCommand({
        TableName: tableName('ObjectTag', suffix),
        KeyConditionExpression: 'workspaceObjectId = :k',
        ExpressionAttributeValues: { ':k': workspaceObjectId(WORKSPACE_ID, 'obj-abandoned') },
      }),
    )
    expect(Items).toEqual([])

    // And the count that tag was carried in comes down with them — through a
    // cleanup job written by this same transaction, which the pass after this
    // one carries out in this same invocation. This is the third door on the
    // rule the other two deletes go through, and a burial that only tried
    // would leave the vocabulary naming a word one fewer object carries.
    const { Item: stat } = await db.send(
      new GetCommand({
        TableName: tableName('TagStat', suffix),
        Key: { workspaceId: WORKSPACE_ID, tag: 'userId:member-1' },
        ConsistentRead: true,
      }),
    )
    expect(Number(stat?.count)).toBe(1)
  })

  it('leaves one that is still being waited for', async () => {
    await pendingFile('obj-still-coming', wellAhead)

    await handler()

    // The deadline is the upload's own window plus the grace every sweep here
    // allows. Inside it, `completeUpload` can still publish this.
    const row = await objectRow('obj-still-coming')
    expect(row?.deletedAt).toBeUndefined()
    expect(row?.pendingUntil).toBe(wellAhead)
  })

  it('does not touch a file that was published', async () => {
    await db.send(
      new PutCommand({
        TableName: tableName('Object', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          objectId: 'obj-published',
          kind: 'file',
          title: 'published.bin',
          currentRevisionId: 'r1',
          createdAt: longAgo,
          updatedAt: longAgo,
          kindUpdatedPk: `WS#${WORKSPACE_ID}#KIND#file`,
          // No `pendingUntil`, and therefore no key in the work list at all —
          // not skipped by the sweep, invisible to it.
        },
      }),
    )

    await handler()

    expect((await objectRow('obj-published'))?.deletedAt).toBeUndefined()
  })
})

describe.skipIf(!available)('a cleanup job whose worker never came back', () => {
  it('finishes it, which is why a delete may hand work to somebody else', async () => {
    // Written by the delete's own builder rather than by hand: what this pass
    // has to work on is the row a real delete leaves, and a fixture shaped by
    // the test would be a fixture shaped to pass.
    const action = cleanupJobItem({
      jobId: 'job-stalled',
      objectId: 'obj-deleted',
      kind: 'vocabulary',
      tags: ['topic:left-behind'],
      now: longAgo,
    })
    await db.send(new PutCommand({ TableName: tableName('CleanupJob', suffix), Item: action.Put!.Item }))
    await db.send(
      new PutCommand({
        TableName: tableName('TagStat', suffix),
        Item: { workspaceId: WORKSPACE_ID, tag: 'topic:left-behind', count: 1 },
      }),
    )

    const result = await handler()
    expect(Number(result.cleanupFinished)).toBe(1)

    // The count came down. What becomes of a row that reaches zero is the
    // worker's own test to make; what this one says is that the schedule
    // reaches the worker at all.
    const { Item: stat } = await db.send(
      new GetCommand({
        TableName: tableName('TagStat', suffix),
        Key: { workspaceId: WORKSPACE_ID, tag: 'topic:left-behind' },
        ConsistentRead: true,
      }),
    )
    expect(Number(stat?.count ?? 0)).toBe(0)

    const { Item: job } = await db.send(
      new GetCommand({
        TableName: tableName('CleanupJob', suffix),
        Key: { jobPk: cleanupOpenPk(WORKSPACE_ID), jobId: 'job-stalled' },
        ConsistentRead: true,
      }),
    )
    expect(job).toBeUndefined()
  })
})

describe.skipIf(!available)('a cleanup job that fails every time', () => {
  it('costs the run that job and no more of it', async () => {
    /*
     * A job that cannot succeed, made by the delete's own builder.
     *
     * Two corrections for one tag is one `TransactWriteItems` naming the same
     * item twice, which DynamoDB refuses outright and forever. What it stands
     * in for is the ordinary case: two deletions sharing a `topic:` tag land
     * close together, both transactions touch that row, and one is cancelled
     * with `TransactionConflict` — which nothing retries. That one cannot be
     * produced on demand; this one fails in the same place, every time.
     */
    const action = cleanupJobItem({
      jobId: 'job-poisoned',
      objectId: 'obj-poisoned',
      kind: 'vocabulary',
      tags: ['topic:twice', 'topic:twice'],
      now: longAgo,
    })
    await db.send(new PutCommand({ TableName: tableName('CleanupJob', suffix), Item: action.Put!.Item }))

    // The run reaches its end and says what happened. Without the job being
    // caught here, this invocation would end inside the fifth pass — and the
    // pass that walks `committed/`, the only thing that collects a version no
    // object can reach, comes after it.
    const result = await handler()
    expect(Number(result.cleanupFailed)).toBe(1)

    await db.send(
      new DeleteCommand({
        TableName: tableName('CleanupJob', suffix),
        Key: { jobPk: cleanupOpenPk(WORKSPACE_ID), jobId: 'job-poisoned' },
      }),
    )
  })
})

describe.skipIf(!available)('vocabulary rows nothing carries any more', () => {
  const stat = (tag: string, count: number, lastUsedAt: string) =>
    db.send(
      new PutCommand({
        TableName: tableName('TagStat', suffix),
        Item: { workspaceId: WORKSPACE_ID, tag, count, lastUsedAt, namespace: 'topic' },
      }),
    )

  const statRow = async (tag: string) => {
    const { Item } = await db.send(
      new GetCommand({
        TableName: tableName('TagStat', suffix),
        Key: { workspaceId: WORKSPACE_ID, tag },
        ConsistentRead: true,
      }),
    )
    return Item
  }

  const drop = (tag: string) =>
    db.send(
      new DeleteCommand({
        TableName: tableName('TagStat', suffix),
        Key: { workspaceId: WORKSPACE_ID, tag },
      }),
    )

  it('takes the settled ones and leaves everything else', async () => {
    await stat('topic:dead-and-settled', 0, longAgo)
    await stat('topic:dead-but-recent', 0, wellAhead)
    await stat('topic:alive', 3, longAgo)

    const result = await collectDeadVocabulary(new Date().toISOString(), Date.now() + 30_000)
    expect(result.drained).toBe(true)

    // Nothing carries it and nothing can still be on its way to it.
    expect(await statRow('topic:dead-and-settled')).toBeUndefined()
    // Inside the window, where an add from a create may still land — the
    // negative is what that add cancels against, so the row stays.
    expect(await statRow('topic:dead-but-recent')).toBeDefined()
    // And a row something carries is not this pass's business at any age.
    expect(Number((await statRow('topic:alive'))?.count)).toBe(3)

    await drop('topic:dead-but-recent')
    await drop('topic:alive')
  })

  it('keeps a row that was written back between the read and the delete', async () => {
    await stat('topic:written-back', 0, longAgo)

    proxy.onRequest = (event) => {
      if (event.operation !== 'DeleteItem') return undefined
      if (event.table !== tableName('TagStat', suffix)) return undefined
      proxy.onRequest = undefined
      // Another request tags something with it again, in the window between the
      // read that saw nothing and the delete that acts on what it saw. A plain
      // `ADD` outside any transaction, which is what every create and edit
      // does — so this window is open in ordinary use and not only under a bug.
      return db
        .send(
          new UpdateCommand({
            TableName: tableName('TagStat', suffix),
            Key: { workspaceId: WORKSPACE_ID, tag: 'topic:written-back' },
            UpdateExpression: 'ADD #count :one',
            ExpressionAttributeNames: { '#count': 'count' },
            ExpressionAttributeValues: { ':one': 1 },
          }),
        )
        .then(() => undefined)
    }

    await collectDeadVocabulary(new Date().toISOString(), Date.now() + 30_000)

    // The row belongs to whatever carries it now. Deleting it would take a live
    // object's tag out of every listing, with nothing to put it back.
    expect(Number((await statRow('topic:written-back'))?.count)).toBe(1)
    await drop('topic:written-back')
  })

  it('keeps its place inside the walk, not only between runs', async () => {
    // Emptied first, so that what the walk meets in key order is what this test
    // put there — the assertion below is about which row a run with no budget
    // gets to, and every other row in the partition is noise in front of it.
    const { Items } = await db.send(
      new QueryCommand({
        TableName: tableName('TagStat', suffix),
        KeyConditionExpression: 'workspaceId = :ws',
        ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
      }),
    )
    for (const row of Items ?? []) await drop(String(row.tag))

    for (const tag of ['topic:dead-a', 'topic:dead-b', 'topic:dead-c']) await stat(tag, 0, longAgo)

    // A budget already spent. Every pass here has to advance by at least one
    // row whatever the clock says, and record where it got to — a walk that
    // saved its place only at the end of a page would read the same opening
    // range for ever.
    const first = await collectDeadVocabulary(new Date().toISOString(), Date.now())
    expect(first.removed).toBe(1)
    expect(first.drained).toBe(false)

    const second = await collectDeadVocabulary(new Date().toISOString(), Date.now())
    expect(second.removed).toBe(1)

    await collectDeadVocabulary(new Date().toISOString(), Date.now() + 30_000)
    for (const tag of ['topic:dead-a', 'topic:dead-b', 'topic:dead-c']) {
      expect(await statRow(tag)).toBeUndefined()
    }
  })
})

/**
 * Putting away an inbox nobody can read.
 *
 * The rules this workspace ships say every member reads the whole inbox, and
 * that is what makes a captured line not private to whoever wrote it. The
 * deployed workspace's inbox read past a hundred items with the cursor still
 * going, which makes the promise one nobody keeps — and the lines behind it are
 * counted as read regardless.
 *
 * Every assertion here is about what the pass declines and how far it gets past
 * what it declines, which is why none of it is provable against a fixture: the
 * rows it leaves alone stay in the partition it is walking, and whether it ever
 * reaches what is behind them is a property of the cursor and of nothing else.
 */
const taskRevisions = async (objectId: string) => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: tableName('ObjectRevision', suffix),
      KeyConditionExpression: 'workspaceObjectId = :k',
      ExpressionAttributeValues: { ':k': workspaceObjectId(WORKSPACE_ID, objectId) },
      ConsistentRead: true,
    }),
  )
  return Items ?? []
}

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

const objectOf = async (objectId: string) => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: tableName('Object', suffix),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  return Item
}

/**
 * A task as the writers leave one, built here rather than through the resolver.
 *
 * The objects function is a different Lambda with a different environment, and
 * importing it into this file would mean two handlers' module-level clients
 * against one proxy. What the pass actually reads is four rows — the object, its
 * current revision, its facet and its tag rows — and those are what this
 * writes, with the same key builders production uses so that a key shape
 * drifting is a compile error rather than a test that agrees with itself.
 */
const aTask = async (args: {
  objectId: string
  updatedAt: string
  createdAt: string
  status?: TaskStatus
  tags?: readonly string[]
  content?: string
}) => {
  const status = args.status ?? 'inbox'
  const revisionId = `${args.objectId}-initial`
  const tags = args.tags ?? []
  await db.send(
    new PutCommand({
      TableName: tableName('Object', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        objectId: args.objectId,
        kind: 'task',
        title: args.objectId,
        normalizedTitle: args.objectId,
        currentRevisionId: revisionId,
        createdByActorId: 'member-1',
        createdAt: args.createdAt,
        updatedAt: args.updatedAt,
        tags: [...tags],
        wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID),
        wsUpdatedSk: wsUpdatedSk(args.updatedAt, args.objectId),
      },
    }),
  )
  await db.send(
    new PutCommand({
      TableName: tableName('ObjectRevision', suffix),
      Item: {
        workspaceObjectId: workspaceObjectId(WORKSPACE_ID, args.objectId),
        revisionId,
        workspaceId: WORKSPACE_ID,
        objectId: args.objectId,
        content: args.content ?? '',
        contentBytes: (args.content ?? '').length,
        createdByActorId: 'member-1',
        createdAt: args.createdAt,
      },
    }),
  )
  await db.send(
    new PutCommand({
      TableName: tableName('TaskFacet', suffix),
      Item: {
        workspaceId: WORKSPACE_ID,
        objectId: args.objectId,
        status,
        statusDuePk: statusDuePk(WORKSPACE_ID, status),
        statusDueSk: statusDueSk(undefined, args.createdAt, 0, args.objectId),
      },
    }),
  )
  for (const tag of tags) {
    await db.send(
      new PutCommand({
        TableName: tableName('ObjectTag', suffix),
        Item: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, args.objectId),
          tag,
          workspaceId: WORKSPACE_ID,
          objectId: args.objectId,
          tagPk: tagPk(WORKSPACE_ID, tag),
          tagSk: tagSk(args.updatedAt, args.objectId),
          updatedAt: args.updatedAt,
        },
      }),
    )
  }
}

/** The inbox walk's saved place, removed so a suite starts where it means to. */
const forgetInboxPlace = () =>
  db.send(new DeleteCommand({ TableName: tableName('SweepCursor', suffix), Key: { sweep: 'inbox' } }))

describe.skipIf(!available)('putting an untouched inbox task away', () => {
  beforeAll(async () => {
    if (!available) return
    await forgetInboxPlace()
  })

  afterAll(async () => {
    if (!available) return
    // The runs below stop on spent deadlines, so one of them leaves a place
    // behind. A later suite starting from it would walk past rows it seeded.
    await forgetInboxPlace()
  })

  it('moves what nothing has written to, and leaves the other two alone', async () => {
    await aTask({ objectId: 'inbox-stale', createdAt: longAgo, updatedAt: longAgo })
    // Written to a moment ago by this suite's reckoning: a task somebody is
    // editing is a task somebody is looking after, whatever its age.
    await aTask({ objectId: 'inbox-minded', createdAt: longAgo, updatedAt: wellAhead })
    // And a status this pass has no business in. `someday` is where the move
    // goes, so a task already there must not be moved again and again.
    await aTask({
      objectId: 'inbox-elsewhere',
      createdAt: longAgo,
      updatedAt: longAgo,
      status: 'someday',
    })

    const result = await collectStaleInbox(new Date().toISOString(), Date.now() + 30_000)
    expect(result.drained).toBe(true)
    expect(result.moved).toBe(1)
    expect(result.rowsFailed).toBe(0)

    expect((await facetOf('inbox-stale'))?.status).toBe('someday')
    expect((await facetOf('inbox-minded'))?.status).toBe('inbox')
    // Examined at all? No: it is in another partition of the index, which is
    // the structural half of the guarantee rather than a condition anybody has
    // to remember to write.
    expect((await facetOf('inbox-elsewhere'))?.status).toBe('someday')
  })

  it('leaves the moved task where list_tasks finds it, and nothing deleted', async () => {
    await aTask({ objectId: 'inbox-recoverable', createdAt: longAgo, updatedAt: longAgo })

    await collectStaleInbox(new Date().toISOString(), Date.now() + 30_000)

    // The recovery route, asked of the index `list_tasks({status: "someday"})`
    // drives on rather than of the row the move wrote. A move nothing can find
    // again is a deletion with a nicer name.
    const { Items } = await db.send(
      new QueryCommand({
        TableName: tableName('TaskFacet', suffix),
        IndexName: 'byStatusDue',
        KeyConditionExpression: 'statusDuePk = :pk',
        ExpressionAttributeValues: { ':pk': statusDuePk(WORKSPACE_ID, 'someday') },
      }),
    )
    expect((Items ?? []).map((row) => String(row.objectId))).toContain('inbox-recoverable')

    const object = await objectOf('inbox-recoverable')
    expect(object?.deletedAt).toBeUndefined()
  })

  it('writes the move into the task’s own history, signed by the sweep', async () => {
    await aTask({
      objectId: 'inbox-history',
      createdAt: longAgo,
      updatedAt: longAgo,
      content: 'what the person wrote down',
      tags: ['topic:inbox-history'],
    })

    await collectStaleInbox(new Date().toISOString(), Date.now() + 30_000)

    const revisions = await taskRevisions('inbox-history')
    expect(revisions).toHaveLength(2)
    const object = await objectOf('inbox-history')
    const written = revisions.find((row) => row.revisionId === object?.currentRevisionId)!
    // A change with no revision would be the first mutation in this system with
    // no history, which is the reason this writes a transaction at all rather
    // than updating the facet on its own.
    expect(written.parentRevisionId).toBe('inbox-history-initial')
    expect(String(written.content)).toContain('what the person wrote down')
    expect(String(written.content)).toContain('Moved to someday')
    // And the way back, in the body, because the body is what somebody reading
    // the task later actually sees.
    expect(String(written.content)).toContain('list_tasks({status: "someday"})')
    // Signed by the schedule rather than by the person whose task it is: a
    // judgement they never made has no business in their history.
    expect(written.createdByActorId).toBe(SWEEP_ACTOR_ID)
    expect(written.actorPk).toBeUndefined()

    /*
     * And every tag row, rewritten to the new stamp.
     *
     * `tagSk` is `updatedAt#objectId`, and `queryTasksByTag` and `find_context`
     * *refuse* a row whose sort key disagrees with its object — deliberately,
     * since passing it by puts it out of a continuation's reach for good. A
     * move that bumped `updatedAt` and left the tag rows would make every
     * tag-driven listing holding this task throw, for ever.
     */
    const { Items: tagRows } = await db.send(
      new QueryCommand({
        TableName: tableName('ObjectTag', suffix),
        KeyConditionExpression: 'workspaceObjectId = :k',
        ExpressionAttributeValues: { ':k': workspaceObjectId(WORKSPACE_ID, 'inbox-history') },
        ConsistentRead: true,
      }),
    )
    expect(tagRows).toHaveLength(1)
    expect(String(tagRows![0]!.tagSk)).toBe(
      tagSk(String(object?.updatedAt), 'inbox-history'),
    )
  })

  it('carries on past a row it declined rather than stopping in front of it', async () => {
    await forgetInboxPlace()
    // Emptied first: the assertion is about which row each run with no budget
    // reaches, and anything else in the partition is noise in front of it.
    const { Items: standing } = await db.send(
      new QueryCommand({
        TableName: tableName('TaskFacet', suffix),
        IndexName: 'byStatusDue',
        KeyConditionExpression: 'statusDuePk = :pk',
        ExpressionAttributeValues: { ':pk': statusDuePk(WORKSPACE_ID, 'inbox') },
      }),
    )
    for (const row of standing ?? []) {
      await db.send(
        new DeleteCommand({
          TableName: tableName('TaskFacet', suffix),
          Key: { workspaceId: WORKSPACE_ID, objectId: String(row.objectId) },
        }),
      )
    }

    // In walk order, which for undated tasks is oldest captured first.
    await aTask({ objectId: 'walk-a', createdAt: '2020-01-01T00:00:00.000Z', updatedAt: longAgo })
    await aTask({ objectId: 'walk-b', createdAt: '2020-01-02T00:00:00.000Z', updatedAt: wellAhead })
    await aTask({ objectId: 'walk-c', createdAt: '2020-01-03T00:00:00.000Z', updatedAt: longAgo })

    const now = () => new Date().toISOString()
    // A budget already spent, so each run advances by exactly one row — which
    // is the other half of what makes every invocation move.
    const first = await collectStaleInbox(now(), Date.now())
    expect([first.examined, first.moved, first.drained]).toEqual([1, 1, false])

    const second = await collectStaleInbox(now(), Date.now())
    // `walk-b` is minded, so it is declined — and it stays in the partition,
    // which is exactly the row a cursorless pass would meet for ever.
    expect([second.examined, second.moved, second.drained]).toEqual([1, 0, false])

    const third = await collectStaleInbox(now(), Date.now())
    // The row *behind* the declined one. Without the cursor this run would have
    // read `walk-b` again and moved nothing, this hour and every hour after.
    expect([third.examined, third.moved]).toEqual([1, 1])
    expect((await facetOf('walk-c'))?.status).toBe('someday')

    // And the place is given up on reaching the end, so the next run starts at
    // the beginning: reaching the end and starting from it are not the same
    // thing, and the next run has to be able to tell them apart.
    const fourth = await collectStaleInbox(now(), Date.now() + 30_000)
    expect(fourth.drained).toBe(true)
    const { Item: place } = await db.send(
      new GetCommand({
        TableName: tableName('SweepCursor', suffix),
        Key: { sweep: 'inbox' },
        ConsistentRead: true,
      }),
    )
    expect(place).toBeUndefined()
  })

  it('leaves a task written to between the read and the write where it is', async () => {
    await forgetInboxPlace()
    await aTask({ objectId: 'inbox-raced', createdAt: longAgo, updatedAt: longAgo })

    // The window the compare-and-swap exists for: the read says the task was
    // untouched a moment ago, and somebody writes to it before the transaction
    // lands. Only the condition can say it is untouched *as* this is written.
    const edited = new Date().toISOString()
    proxy.onRequest = (event) => {
      if (event.operation !== 'TransactWriteItems') return undefined
      proxy.onRequest = undefined
      // A whole edit rather than only the field the condition reads: a revision
      // and the object pointing at it. Moving the pointer alone would leave a
      // row naming a revision that does not exist, which is a different fault
      // and one the next run would report as a failure rather than a race.
      return db
        .send(
          new PutCommand({
            TableName: tableName('ObjectRevision', suffix),
            Item: {
              workspaceObjectId: workspaceObjectId(WORKSPACE_ID, 'inbox-raced'),
              revisionId: 'inbox-raced-edited',
              workspaceId: WORKSPACE_ID,
              objectId: 'inbox-raced',
              content: 'somebody came back to it',
              contentBytes: 24,
              parentRevisionId: 'inbox-raced-initial',
              createdByActorId: 'member-1',
              createdAt: edited,
            },
          }),
        )
        .then(() =>
          db.send(
            new UpdateCommand({
              TableName: tableName('Object', suffix),
              Key: { workspaceId: WORKSPACE_ID, objectId: 'inbox-raced' },
              UpdateExpression: 'SET currentRevisionId = :rev, updatedAt = :at, wsUpdatedSk = :sk',
              ExpressionAttributeValues: {
                ':rev': 'inbox-raced-edited',
                ':at': edited,
                ':sk': wsUpdatedSk(edited, 'inbox-raced'),
              },
            }),
          ),
        )
        .then(() => undefined)
    }

    const result = await collectStaleInbox(new Date().toISOString(), Date.now() + 30_000)

    // Not a failure and not a move: the task is minded after all, and next hour
    // judges it against the stamp whoever wrote to it left.
    expect(result.moved).toBe(0)
    expect(result.rowsFailed).toBe(0)
    expect((await facetOf('inbox-raced'))?.status).toBe('inbox')
  })

  it('leaves a body it cannot rewrite in place, and says so', async () => {
    await forgetInboxPlace()
    // A body in the bucket rather than on the row. Appending to it would mean a
    // second S3 key and the `ObjectBlob` row that keeps it alive — a storage
    // path this function does not have — so the task is left exactly as it is
    // and the log is where it is said out loud.
    await aTask({ objectId: 'inbox-big-body', createdAt: longAgo, updatedAt: longAgo })
    await db.send(
      new UpdateCommand({
        TableName: tableName('ObjectRevision', suffix),
        Key: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, 'inbox-big-body'),
          revisionId: 'inbox-big-body-initial',
        },
        UpdateExpression: 'SET contentS3Key = :key REMOVE content',
        ExpressionAttributeValues: { ':key': 'content/inbox-big-body/initial' },
      }),
    )

    const result = await collectStaleInbox(new Date().toISOString(), Date.now() + 30_000)

    expect(result.rowsFailed).toBe(0)
    expect((await facetOf('inbox-big-body'))?.status).toBe('inbox')
    // Untouched in every sense: the revision it named is still the one it names.
    expect((await objectOf('inbox-big-body'))?.currentRevisionId).toBe('inbox-big-body-initial')
  })
})

/**
 * What one pass failing costs the other six, and what one row costs its pass.
 *
 * The sweep awaited its passes in series with nothing around them, so whichever
 * threw first took every pass behind it with it — and on an hourly schedule a
 * cause that does not go away is not a delay but a stop: the same pass throws
 * at the same point every hour and the rest never run again. These are the
 * tests that say it does not any more, and they are written as injections
 * because the failures worth surviving are the ones no condition here
 * anticipates. A fixture that produced them by being malformed would be a
 * fixture for the cases somebody already thought of.
 */
const REFUSED = {
  status: 400,
  type: 'com.amazon.coral.validate#ValidationException',
  message: 'injected: this request will never succeed',
} as const

/** Refuses every request a predicate picks out, for as long as it is installed. */
const refuse = (match: (event: DdbEvent) => boolean) => {
  proxy.onRequest = (event) => (match(event) ? REFUSED : undefined)
}

/** One attribute of a request's `Key`, as the wire carries it. */
const keyAttribute = (event: DdbEvent, name: string): string | undefined => {
  const key = (event.body as { Key?: Record<string, { S?: string }> } | undefined)?.Key
  return key?.[name]?.S
}

describe.skipIf(!available)('a pass that cannot run at all', () => {
  /** The counter that says a pass did something, for each of the seven. */
  const did = {
    reservations: 'reservationsSettled',
    ephemeral: 'expiredCollected',
    pending: 'pendingBuried',
    cleanup: 'cleanupFinished',
    vocabulary: 'vocabularyRemoved',
    inbox: 'inboxMoved',
    committed: 'deleted',
  } as const

  beforeAll(async () => {
    if (!available) return
    // The inbox walk's place, so that the rows seeded below are in front of it
    // rather than behind it. A suite that inherited a place would seed work for
    // a pass that then walked straight past it.
    await forgetInboxPlace()
    // The bucket, emptied: the describes above leave a few hundred versions
    // under `committed/` that the last pass would read on every one of the runs
    // below, and none of them is what these tests are about.
    fake.reset()
    // The flag the committed pass needs before an absence can mean anything,
    // finished long enough ago to have settled.
    await db.send(
      new PutCommand({
        TableName: tableName('BackfillState', suffix),
        Item: { phase: BACKFILL_COMPLETE_PHASE, finishedAt: longAgo, updatedAt: longAgo },
      }),
    )
  })

  afterEach(() => {
    fake.onRequest = undefined
  })

  afterAll(async () => {
    if (!available) return
    await db.send(
      new DeleteCommand({
        TableName: tableName('BackfillState', suffix),
        Key: { phase: BACKFILL_COMPLETE_PHASE },
      }),
    )
  })

  /**
   * One piece of work for every pass, so that "the others still ran" is
   * something the run's own counters say rather than something inferred from
   * nothing having thrown.
   *
   * Fresh per test, because a pass that succeeds consumes its work: the second
   * run would report zero for a pass that did everything asked of it.
   */
  const seedWork = async (tag: string) => {
    const reserved = `content/pass-${tag}/rev-1`
    const expiring = `ephemeral/pass-${tag}`
    const orphan = `committed/pass-${tag}`

    await write(reserved)
    await reserve({ objectId: `obj-pass-${tag}`, s3Key: reserved, state: 'reserved' })

    await write(expiring)
    await db.send(
      new PutCommand({
        TableName: tableName('ObjectBlob', suffix),
        Item: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, `obj-pass-${tag}`),
          s3Key: expiring,
          workspaceId: WORKSPACE_ID,
          objectId: `obj-pass-${tag}`,
          state: 'live',
          createdAt: longAgo,
          expiresAt: longAgo,
          blobExpiryPk: blobExpiryPk(WORKSPACE_ID),
        },
      }),
    )

    // A file made for an upload that never came, with no tag rows: the burial
    // is then the one transaction, which is all this needs it to be.
    await db.send(
      new PutCommand({
        TableName: tableName('Object', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          objectId: `obj-pending-${tag}`,
          kind: 'file',
          title: `${tag}.bin`,
          currentRevisionId: `${tag}-initial`,
          createdAt: longAgo,
          updatedAt: longAgo,
          pendingUntil: longAgo,
          pendingPk: pendingPk(WORKSPACE_ID),
          tags: [],
        },
      }),
    )

    // A cleanup job of its own rather than the one the burial writes, so that
    // the fifth pass has work even in the test where the fourth never runs.
    const job = cleanupJobItem({
      jobId: `job-pass-${tag}`,
      objectId: `obj-cleanup-${tag}`,
      kind: 'vocabulary',
      tags: [`topic:cleanup-${tag}`],
      now: longAgo,
    })
    await db.send(new PutCommand({ TableName: tableName('CleanupJob', suffix), Item: job.Put!.Item }))
    await db.send(
      new PutCommand({
        TableName: tableName('TagStat', suffix),
        Item: { workspaceId: WORKSPACE_ID, tag: `topic:cleanup-${tag}`, count: 1 },
      }),
    )

    // A tally nothing carries and nothing can still be on its way to, which is
    // what the sixth pass takes. Separate from the row above on purpose: the
    // cleanup job stamps the row it lowers with *now*, so its own grace window
    // has only just started.
    await db.send(
      new PutCommand({
        TableName: tableName('TagStat', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          tag: `topic:dead-${tag}`,
          count: 0,
          lastUsedAt: longAgo,
          namespace: 'topic',
        },
      }),
    )

    // A version under `committed/` no object can reach, old enough for the
    // index's silence about it to mean something.
    await write(orphan)
    fake.backdate(orphan, longAgo)

    // And a task nobody has written to since 2020, which is what the seventh
    // pass takes. Its `createdAt` puts it at the front of the walk, so a place
    // left behind by an earlier run of this same suite cannot hide it.
    await aTask({
      objectId: `obj-inbox-${tag}`,
      createdAt: '2019-01-01T00:00:00.000Z',
      updatedAt: longAgo,
    })
  }

  /** Every pass but the named one did its work, and the named one is reported. */
  const expectOnlyThatPassFailed = (
    result: Record<string, unknown>,
    failed: keyof typeof did,
  ) => {
    expect(result.failedPasses).toEqual([failed])
    expect(Number(result[did[failed]])).toBe(0)
    // Compared as one object rather than asserted one pass at a time, so that a
    // regression says which pass stopped running instead of only that a number
    // was not above zero.
    const others = Object.entries(did).filter(([pass]) => pass !== failed)
    expect(
      Object.fromEntries(others.map(([pass, counter]) => [pass, Number(result[counter]) > 0])),
    ).toEqual(Object.fromEntries(others.map(([pass]) => [pass, true])))
  }

  it('settling reservations fails without stopping the five behind it', async () => {
    await seedWork('res')
    // The work list itself, which is where this pass begins and therefore the
    // one failure it cannot get past.
    refuse(
      (event) =>
        event.operation === 'Query' &&
        event.table === tableName('ObjectBlob', suffix) &&
        event.index === 'byStateReserved',
    )

    expectOnlyThatPassFailed(await handler(), 'reservations')
  }, 120_000)

  it('the ephemeral sweep fails without stopping the rest', async () => {
    await seedWork('eph')
    refuse(
      (event) =>
        event.operation === 'Query' &&
        event.table === tableName('ObjectBlob', suffix) &&
        event.index === 'byExpiry',
    )

    expectOnlyThatPassFailed(await handler(), 'ephemeral')
  }, 120_000)

  it('burying abandoned uploads fails without stopping the rest', async () => {
    await seedWork('pen')
    refuse(
      (event) =>
        event.operation === 'Query' &&
        event.table === tableName('Object', suffix) &&
        event.index === 'byPending',
    )

    expectOnlyThatPassFailed(await handler(), 'pending')
  }, 120_000)

  it('resuming cleanup jobs fails without stopping the rest', async () => {
    await seedWork('cln')
    // The strongly consistent read that finds the open jobs. It is outside the
    // per-job isolation `resumeCleanupJobs` already has, which is the whole
    // reason that pass needs wrapping too.
    refuse(
      (event) => event.operation === 'Query' && event.table === tableName('CleanupJob', suffix),
    )

    expectOnlyThatPassFailed(await handler(), 'cleanup')
  }, 120_000)

  it('the vocabulary sweep fails without stopping the rest', async () => {
    await seedWork('voc')
    refuse(
      (event) => event.operation === 'Query' && event.table === tableName('TagStat', suffix),
    )

    expectOnlyThatPassFailed(await handler(), 'vocabulary')
  }, 120_000)

  it('putting the inbox away fails without stopping the rest', async () => {
    await seedWork('inb')
    // The work list this pass drives on, which is where it begins and therefore
    // the one failure it cannot get past.
    refuse(
      (event) =>
        event.operation === 'Query' &&
        event.table === tableName('TaskFacet', suffix) &&
        event.index === 'byStatusDue',
    )

    expectOnlyThatPassFailed(await handler(), 'inbox')
  }, 120_000)

  it('the walk over committed/ fails without taking the six before it', async () => {
    await seedWork('com')
    // The listing this pass opens with. Its own `catch` recovers from a stale
    // saved marker and re-raises everything else, and this is everything else:
    // there is no cursor, so the first listing is the one that throws.
    fake.onRequest = (event) => {
      if (event.operation === 'list' && event.prefix === 'committed/') {
        throw new Error('injected: this listing will never succeed')
      }
    }

    expectOnlyThatPassFailed(await handler(), 'committed')
  }, 120_000)
})

describe.skipIf(!available)('a row that can never be settled', () => {
  beforeAll(async () => {
    if (!available) return
    fake.reset()
    await forgetInboxPlace()
    await db.send(
      new PutCommand({
        TableName: tableName('BackfillState', suffix),
        Item: { phase: BACKFILL_COMPLETE_PHASE, finishedAt: longAgo, updatedAt: longAgo },
      }),
    )
  })

  afterEach(() => {
    fake.onRequest = undefined
  })

  afterAll(async () => {
    if (!available) return
    await db.send(
      new DeleteCommand({
        TableName: tableName('BackfillState', suffix),
        Key: { phase: BACKFILL_COMPLETE_PHASE },
      }),
    )
  })

  it('leaves a reservation it cannot empty and settles the ones behind it', async () => {
    const poison = 'content/obj-row-poison/rev-1'
    const after = 'content/obj-row-after/rev-1'
    await write(poison)
    await write(after)
    await reserve({ objectId: 'obj-row-poison', s3Key: poison, state: 'reserved' })
    await reserve({ objectId: 'obj-row-after', s3Key: after, state: 'reserved' })

    // The listing that finds one key's versions, refused for one key only. A
    // bucket that answers `AccessDenied` for a single prefix is the shape of
    // this in production; what matters is that it is always the same row.
    fake.onRequest = (event) => {
      if (event.operation === 'list' && event.prefix === poison) {
        throw new Error('injected: this key can never be emptied')
      }
    }

    const result = await handler()

    // The row and its bytes are still there, which is the honest outcome: the
    // row is deleted last and only after its bytes, so a key that cannot be
    // emptied keeps the row that is the only way back to it.
    expect(fake.versions(poison)).toHaveLength(1)
    expect(await rowExists('obj-row-poison', poison)).toBe(true)
    // And the row behind it was settled in the same run rather than next hour.
    expect(fake.versions(after)).toEqual([])
    expect(await rowExists('obj-row-after', after)).toBe(false)
    expect(Number(result.reservationRowsFailed)).toBeGreaterThanOrEqual(1)
    expect(result.failedPasses).toEqual([])
  }, 120_000)

  it('leaves an expired key it cannot empty and collects the ones behind it', async () => {
    const poison = 'ephemeral/row-poison'
    const after = 'ephemeral/row-after'
    const living = (objectId: string, s3Key: string, expiresAt: string) =>
      db.send(
        new PutCommand({
          TableName: tableName('ObjectBlob', suffix),
          Item: {
            workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId),
            s3Key,
            workspaceId: WORKSPACE_ID,
            objectId,
            state: 'live',
            createdAt: longAgo,
            expiresAt,
            blobExpiryPk: blobExpiryPk(WORKSPACE_ID),
          },
        }),
      )

    await write(poison)
    await write(after)
    // Staggered, so the poisoned one is reached first and the question is
    // really whether anything behind it is reached at all.
    await living('obj-row-poison-x', poison, longAgo)
    await living('obj-row-after-x', after, new Date(Date.parse(longAgo) + 1_000).toISOString())

    fake.onRequest = (event) => {
      if (event.operation === 'list' && event.prefix === poison) {
        throw new Error('injected: this key can never be emptied')
      }
    }

    const result = await handler()

    expect(fake.versions(poison)).toHaveLength(1)
    expect(await rowExists('obj-row-poison-x', poison)).toBe(true)
    expect(fake.versions(after)).toEqual([])
    expect(await rowExists('obj-row-after-x', after)).toBe(false)
    // At least one, and possibly two: a claimed row keeps its place in the
    // expiry index, so the page is read again once the row behind it is gone
    // and the same failure is counted a second time. What is being pinned is
    // that the pass carried on, not how many times it tried.
    expect(Number(result.expiredRowsFailed)).toBeGreaterThanOrEqual(1)
    expect(result.failedPasses).toEqual([])
  }, 120_000)

  it('leaves a file it cannot bury and buries the ones behind it', async () => {
    const pendingFile = (objectId: string, pendingUntil: string) =>
      db.send(
        new PutCommand({
          TableName: tableName('Object', suffix),
          Item: {
            workspaceId: WORKSPACE_ID,
            objectId,
            kind: 'file',
            title: `${objectId}.bin`,
            currentRevisionId: `${objectId}-initial`,
            createdAt: longAgo,
            updatedAt: longAgo,
            pendingUntil,
            pendingPk: pendingPk(WORKSPACE_ID),
            tags: [],
          },
        }),
      )

    await pendingFile('obj-bury-poison', longAgo)
    await pendingFile('obj-bury-after', new Date(Date.parse(longAgo) + 1_000).toISOString())

    // The tag listing one burial begins with, refused for one file only — by
    // the partition it asks for, which is the only thing in the request that
    // says which file it is about.
    refuse(
      (event) =>
        event.operation === 'Query' &&
        event.table === tableName('ObjectTag', suffix) &&
        JSON.stringify(event.body ?? {}).includes(
          workspaceObjectId(WORKSPACE_ID, 'obj-bury-poison'),
        ),
    )

    const result = await handler()

    const row = async (objectId: string) => {
      const { Item } = await db.send(
        new GetCommand({
          TableName: tableName('Object', suffix),
          Key: { workspaceId: WORKSPACE_ID, objectId },
          ConsistentRead: true,
        }),
      )
      return Item
    }

    // Still pending, still in the work list, and still nobody's: the next hour
    // tries it again, which is what a finite list makes safe.
    expect((await row('obj-bury-poison'))?.deletedAt).toBeUndefined()
    expect((await row('obj-bury-poison'))?.pendingUntil).toBe(longAgo)
    expect((await row('obj-bury-after'))?.deletedAt).toBeTruthy()
    expect(Number(result.pendingRowsFailed)).toBeGreaterThanOrEqual(1)
    expect(result.failedPasses).toEqual([])
  }, 120_000)

  it('leaves a tally row it cannot remove and removes the ones after it', async () => {
    const stat = (tag: string) =>
      db.send(
        new PutCommand({
          TableName: tableName('TagStat', suffix),
          Item: {
            workspaceId: WORKSPACE_ID,
            tag,
            count: 0,
            lastUsedAt: longAgo,
            namespace: 'topic',
          },
        }),
      )

    // The walk is in key order, so the poisoned row is met before the other.
    await stat('topic:zz-row-poison')
    await stat('topic:zz-row-after')

    refuse(
      (event) =>
        event.operation === 'DeleteItem' &&
        event.table === tableName('TagStat', suffix) &&
        keyAttribute(event, 'tag') === 'topic:zz-row-poison',
    )

    const result = await handler()

    const statRow = async (tag: string) => {
      const { Item } = await db.send(
        new GetCommand({
          TableName: tableName('TagStat', suffix),
          Key: { workspaceId: WORKSPACE_ID, tag },
          ConsistentRead: true,
        }),
      )
      return Item
    }

    expect(await statRow('topic:zz-row-poison')).toBeDefined()
    // The row after it in the same walk, which is the point: the place the walk
    // keeps is a key, so a row it could not take is passed rather than
    // returned to.
    expect(await statRow('topic:zz-row-after')).toBeUndefined()
    expect(Number(result.vocabularyRowsFailed)).toBeGreaterThanOrEqual(1)
    expect(result.failedPasses).toEqual([])

    await db.send(
      new DeleteCommand({
        TableName: tableName('TagStat', suffix),
        Key: { workspaceId: WORKSPACE_ID, tag: 'topic:zz-row-poison' },
      }),
    )
  }, 120_000)

  it('leaves a version it cannot settle and settles the ones after it', async () => {
    const poison = 'committed/row-poison'
    const after = 'committed/row-after'
    await write(poison)
    await write(after)
    fake.backdate(poison, longAgo)
    fake.backdate(after, longAgo)

    // The artifact row every version is judged against, refused for one
    // version's key only. The id is the key without its prefix, which is the
    // only thing in that request that says which version it is about.
    refuse(
      (event) =>
        event.operation === 'GetItem' &&
        event.table === tableName('Artifact', suffix) &&
        keyAttribute(event, 'artifactId') === 'row-poison',
    )

    const result = await handler()

    // Left where it is, and examined again next hour: the place this pass saves
    // is a key rather than a verdict about one, and the walk is a full pass
    // over the prefix every time.
    expect(fake.versions(poison)).toHaveLength(1)
    expect(fake.versions(after)).toEqual([])
    expect(Number(result.committedRowsFailed)).toBeGreaterThanOrEqual(1)
    expect(Number(result.ownerless)).toBeGreaterThan(0)
    expect(result.failedPasses).toEqual([])
  }, 120_000)

  it('leaves an inbox task it cannot read and puts away the one behind it', async () => {
    await forgetInboxPlace()
    // In walk order, so the poisoned one is met before the other and the
    // question is really whether anything behind it is reached at all.
    await aTask({
      objectId: 'inbox-row-poison',
      createdAt: '2018-01-01T00:00:00.000Z',
      updatedAt: longAgo,
    })
    await aTask({
      objectId: 'inbox-row-after',
      createdAt: '2018-01-02T00:00:00.000Z',
      updatedAt: longAgo,
    })

    // The object read every row is judged by, refused for one task only — by
    // the key, which is the only thing in that request that says which task it
    // is about.
    refuse(
      (event) =>
        event.operation === 'GetItem' &&
        event.table === tableName('Object', suffix) &&
        keyAttribute(event, 'objectId') === 'inbox-row-poison',
    )

    const result = await handler()

    const status = async (objectId: string) => {
      const { Item } = await db.send(
        new GetCommand({
          TableName: tableName('TaskFacet', suffix),
          Key: { workspaceId: WORKSPACE_ID, objectId },
          ConsistentRead: true,
        }),
      )
      return Item?.status
    }

    // Still in the inbox, still in the work list, and examined again next hour:
    // the place this walk keeps is a key rather than a verdict about one.
    expect(await status('inbox-row-poison')).toBe('inbox')
    expect(await status('inbox-row-after')).toBe('someday')
    expect(Number(result.inboxRowsFailed)).toBeGreaterThanOrEqual(1)
    expect(result.failedPasses).toEqual([])
  }, 120_000)
})
