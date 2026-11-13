/**
 * Whether this run of the integration suite may reuse its tables.
 *
 * Reusing tables (see `tables.ts`, and #194 for why) means their names no
 * longer differ from one run to the next, so two runs at once against the same
 * DynamoDB Local — two agents, each running the suite — would empty each
 * other's tables in the middle of a test. Only one run at a time may do it, and
 * which one is decided here, before any worker starts: a row in a table of its
 * own, written only if nobody else's live run holds it.
 *
 * Holding it is what turns reuse on, by an environment variable the workers
 * inherit — Vitest takes the workers' environment from this process after the
 * global setup has run. Anything else — the database not answering, another
 * run holding the lock, the lock itself failing — leaves reuse off, and the run
 * creates and deletes tables under its own suffixes exactly as the suite always
 * did. Slower, and stalled the way #194 measured, but never wrong.
 *
 * A lock left by a run that died without its teardown would turn reuse off for
 * everyone until it expires. So it records the process that took it, and a lock
 * whose process is gone from this machine is taken over rather than waited out.
 */
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'

import {
  ConditionalCheckFailedException,
  CreateTableCommand,
  DeleteItemCommand,
  DescribeTableCommand,
  GetItemCommand,
  PutItemCommand,
} from '@aws-sdk/client-dynamodb'
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb'

import { localAvailable, localClient } from './local'
import { TABLE_REUSE_ENV } from './tables'

const LOCK_TABLE = 'TestRunLock'
const LOCK_KEY = { pk: { S: 'integration-suite' } }
/** Longer than any full run has taken, by a wide margin. */
const LOCK_LIFETIME_MS = 3 * 60 * 60 * 1000

const errorName = (error: unknown): string | undefined => (error as { name?: string } | undefined)?.name

const ensureLockTable = async (client: DynamoDBClient): Promise<void> => {
  try {
    await client.send(new DescribeTableCommand({ TableName: LOCK_TABLE }))
    return
  } catch (error) {
    if (errorName(error) !== 'ResourceNotFoundException') throw error
  }
  try {
    await client.send(
      new CreateTableCommand({
        TableName: LOCK_TABLE,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
      }),
    )
  } catch (error) {
    // Another run creating it at the same moment is as good as creating it.
    if (errorName(error) !== 'ResourceInUseException') throw error
  }
}

/** Whether a lock was left by a process on this machine that no longer runs. */
const abandoned = (item: Record<string, { S?: string }> | undefined): boolean => {
  if (!item || item.host?.S !== hostname()) return false
  const pid = Number(item.pid?.S)
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

type Held = { held: true } | { held: false; reason: string }

const takeLock = async (client: DynamoDBClient, runId: string): Promise<Held> => {
  const now = Date.now()
  const item = {
    ...LOCK_KEY,
    runId: { S: runId },
    host: { S: hostname() },
    pid: { S: String(process.pid) },
    expiresAt: { N: String(now + LOCK_LIFETIME_MS) },
  }
  try {
    await client.send(
      new PutItemCommand({
        TableName: LOCK_TABLE,
        Item: item,
        ConditionExpression: 'attribute_not_exists(pk) OR expiresAt < :now',
        ExpressionAttributeValues: { ':now': { N: String(now) } },
      }),
    )
    return { held: true }
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException) && errorName(error) !== 'ConditionalCheckFailedException') {
      throw error
    }
  }
  const { Item: current } = await client.send(new GetItemCommand({ TableName: LOCK_TABLE, Key: LOCK_KEY, ConsistentRead: true }))
  const holder = `run ${current?.runId?.S} (pid ${current?.pid?.S} on ${current?.host?.S})`
  if (!abandoned(current)) return { held: false, reason: `held by ${holder}` }
  try {
    await client.send(
      new PutItemCommand({
        TableName: LOCK_TABLE,
        Item: item,
        ConditionExpression: 'runId = :previous',
        ExpressionAttributeValues: { ':previous': { S: current?.runId?.S ?? '' } },
      }),
    )
    console.log(`[integration] took over the table lock from ${holder}, whose process is gone`)
    return { held: true }
  } catch (error) {
    if (errorName(error) === 'ConditionalCheckFailedException') return { held: false, reason: 'taken by another run just now' }
    throw error
  }
}

export default async function setup(): Promise<(() => Promise<void>) | undefined> {
  // Only a lock taken here turns reuse on; an inherited value must not.
  delete process.env[TABLE_REUSE_ENV]

  if (!(await localAvailable())) {
    console.log('[integration] tables: created per file (DynamoDB Local not reachable, no lock taken)')
    return undefined
  }
  const client = localClient()
  const runId = randomUUID()
  let outcome: Held
  try {
    await ensureLockTable(client)
    outcome = await takeLock(client, runId)
  } catch (error) {
    console.error('[integration] the table lock failed; reuse is off for this run', error)
    outcome = { held: false, reason: 'the lock failed' }
  }
  if (!outcome.held) {
    console.log(`[integration] tables: created per file (lock ${outcome.reason})`)
    client.destroy()
    return undefined
  }
  process.env[TABLE_REUSE_ENV] = '1'
  console.log(`[integration] tables: reused per worker slot (lock held by run ${runId})`)

  return async () => {
    try {
      await client.send(
        new DeleteItemCommand({
          TableName: LOCK_TABLE,
          Key: LOCK_KEY,
          ConditionExpression: 'runId = :runId',
          ExpressionAttributeValues: { ':runId': { S: runId } },
        }),
      )
    } catch (error) {
      if (errorName(error) !== 'ConditionalCheckFailedException') {
        console.error('[integration] could not release the table lock; it expires on its own', error)
      }
    } finally {
      client.destroy()
    }
  }
}
