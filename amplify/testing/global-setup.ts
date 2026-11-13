/**
 * Whether this run of the integration suite may keep its tables between runs.
 *
 * Kept tables (see `tables.ts`, and #194 for why) have the same names from one
 * run to the next, so two runs at once against the same DynamoDB Local — two
 * agents, each running the suite — would empty each other's tables in the
 * middle of a test, and a run would empty tables a process of the previous one
 * could still be writing to. Only one run at a time may keep them, and only
 * once nothing of the run before can write. Which run that is, is decided
 * here, before any worker starts: a row in a table of its own, written only if
 * nobody else's live run holds it.
 *
 * Holding it is what turns keeping on, by environment variables the workers
 * inherit — Vitest builds the workers' environment from this process after the
 * global setup has run. Anything else — the database not answering, another
 * run holding the lock, the lock itself failing, watch mode, which runs a file
 * again within the same run — leaves it off, and the run creates and deletes
 * tables under its own suffixes exactly as the suite always did. Slower, and
 * stalled the way #194 measured, but never wrong.
 *
 * The row is held by a heartbeat, not by a fixed expiry: this process renews
 * it every twenty seconds for two minutes more, so a run keeps the lock however
 * long it takes, and a lock nobody renews is stale within two minutes of its
 * run dying. Another run may take over a lock only if it is stale, or if the
 * process that took it is gone from this machine.
 *
 * Releasing it waits for the workers. Vitest runs this teardown before it
 * closes its pool, and starts stopping a file's worker without waiting for it,
 * so when the teardown begins a worker may still be running a write. Every
 * worker that is handed a kept name has first written its pid into a directory
 * named in the row, and the lock is only deleted once each of those processes
 * has exited. If they have not within the wait, the row is left to go stale.
 *
 * A run that takes over a lock — from a run that died, or stopped renewing —
 * does not keep tables, because that run's workers may still be alive: it
 * creates per file, and carries their pids forward in the row. Its own
 * teardown deletes the row only once those have exited too, and the run after
 * it, taking the lock cleanly, keeps tables again.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CreateTableCommand,
  DeleteItemCommand,
  DescribeTableCommand,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb'
import type { AttributeValue, DynamoDBClient } from '@aws-sdk/client-dynamodb'

import { localAvailable, localClient } from './local'

/** Set for the workers, and only when this run holds the lock cleanly. */
export const TABLE_REUSE_ENV = 'ALAYASHIKI_TABLE_REUSE'
/** The directory each worker that is handed a kept name writes its pid into. */
export const TABLE_WORKERS_ENV = 'ALAYASHIKI_TABLE_REUSE_WORKERS'

export type LockOptions = {
  table: string
  key: string
  /** How long one heartbeat holds the lock. */
  lifetimeMs: number
  heartbeatMs: number
  /** How long the teardown waits for the run's workers to exit before leaving the row to go stale. */
  workersExitMs: number
}

/**
 * The suite's own lock.
 *
 * The wait for workers is longer than Vitest gives a worker to stop before it
 * kills it (sixty seconds and a half); `vitest.integration.config.ts` gives the
 * teardown room for it.
 */
export const SUITE_LOCK: LockOptions = {
  table: 'TestRunLock',
  key: 'integration-suite',
  lifetimeMs: 2 * 60 * 1000,
  heartbeatMs: 20 * 1000,
  workersExitMs: 75 * 1000,
}

type Holder = { host: string; pid: number }

const errorName = (error: unknown): string | undefined => (error as { name?: string } | undefined)?.name
const conditionFailed = (error: unknown): boolean => errorName(error) === 'ConditionalCheckFailedException'

const ensureLockTable = async (client: DynamoDBClient, table: string): Promise<void> => {
  try {
    await client.send(new DescribeTableCommand({ TableName: table }))
    return
  } catch (error) {
    if (errorName(error) !== 'ResourceNotFoundException') throw error
  }
  try {
    await client.send(
      new CreateTableCommand({
        TableName: table,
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

/**
 * Whether a process is known to have exited.
 *
 * Only a process on this machine can be asked; one elsewhere, or a pid that
 * does not parse, is taken to be alive, because guessing it dead is the
 * mistake that would let two runs write to the same tables.
 */
const gone = ({ host, pid }: Holder): boolean => {
  if (host !== hostname() || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/** The pids the run's workers wrote, on this machine. */
const registered = (directory: string | undefined): Holder[] => {
  if (!directory) return []
  try {
    return readdirSync(directory)
      .map(Number)
      .filter((pid) => Number.isInteger(pid) && pid > 0)
      .map((pid) => ({ host: hostname(), pid }))
  } catch {
    return []
  }
}

/**
 * What a run that takes over a lock must wait for before the next run keeps
 * tables: the previous holder, its workers, and whatever it had inherited.
 *
 * Workers on another machine cannot be listed, so a lock left there carries an
 * entry that never counts as gone, and keeping stays off until somebody
 * deletes the row.
 */
const inheritedFrom = (row: Record<string, AttributeValue>): Holder[] => {
  const host = row.host?.S ?? ''
  const previous: Holder[] = (() => {
    try {
      return JSON.parse(row.pending?.S ?? '[]') as Holder[]
    } catch {
      return [{ host: '', pid: -1 }]
    }
  })()
  const workers = host === hostname() ? registered(row.workers?.S) : [{ host, pid: -1 }]
  return [...previous, { host, pid: Number(row.pid?.S) }, ...workers]
}

export type Acquired =
  | { held: true; clean: true }
  | { held: true; clean: false; from: string; why: string; pending: Holder[] }
  | { held: false; reason: string }

/** Takes the lock if nobody holds it, or if its holder has stopped renewing it or is gone. */
export const acquireLock = async (
  client: DynamoDBClient,
  runId: string,
  workers: string,
  options: LockOptions,
): Promise<Acquired> => {
  await ensureLockTable(client, options.table)
  const key = { pk: { S: options.key } }
  const row = (pending: Holder[]): Record<string, AttributeValue> => ({
    ...key,
    runId: { S: runId },
    host: { S: hostname() },
    pid: { S: String(process.pid) },
    expiresAt: { N: String(Date.now() + options.lifetimeMs) },
    workers: { S: workers },
    pending: { S: JSON.stringify(pending) },
  })
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await client.send(
        new PutItemCommand({ TableName: options.table, Item: row([]), ConditionExpression: 'attribute_not_exists(pk)' }),
      )
      return { held: true, clean: true }
    } catch (error) {
      if (!conditionFailed(error)) throw error
    }
    const { Item: current } = await client.send(new GetItemCommand({ TableName: options.table, Key: key, ConsistentRead: true }))
    // Released between the two requests: try for it again.
    if (!current) continue
    const from = `run ${current.runId?.S} (pid ${current.pid?.S} on ${current.host?.S})`
    const why =
      Number(current.expiresAt?.N) < Date.now()
        ? 'whose heartbeat stopped'
        : gone({ host: current.host?.S ?? '', pid: Number(current.pid?.S) })
          ? 'whose process is gone'
          : undefined
    if (!why) return { held: false, reason: `held by ${from}` }
    const pending = inheritedFrom(current)
    try {
      await client.send(
        new PutItemCommand({
          TableName: options.table,
          Item: row(pending),
          // The expiry as read, too: a holder that renewed in between is alive.
          ConditionExpression: 'runId = :previous AND expiresAt = :seen',
          ExpressionAttributeValues: {
            ':previous': { S: current.runId?.S ?? '' },
            ':seen': { N: current.expiresAt?.N ?? '0' },
          },
        }),
      )
      return { held: true, clean: false, from, why, pending }
    } catch (error) {
      if (conditionFailed(error)) return { held: false, reason: 'taken or renewed by another run just now' }
      throw error
    }
  }
  return { held: false, reason: 'changing hands too fast to take' }
}

/** Renews the lock for as long as this process runs, until stopped or until it finds the lock is no longer its own. */
export const heartbeat = (client: DynamoDBClient, runId: string, options: LockOptions): { stop: () => void } => {
  let beating = false
  const beat = async () => {
    if (beating) return
    beating = true
    try {
      await client.send(
        new UpdateItemCommand({
          TableName: options.table,
          Key: { pk: { S: options.key } },
          UpdateExpression: 'SET expiresAt = :next',
          ConditionExpression: 'runId = :runId',
          ExpressionAttributeValues: {
            ':next': { N: String(Date.now() + options.lifetimeMs) },
            ':runId': { S: runId },
          },
        }),
      )
    } catch (error) {
      if (conditionFailed(error)) {
        console.error(`[integration] run ${runId} no longer holds the table lock; another run took it over`)
        clearInterval(timer)
      } else {
        console.error('[integration] could not renew the table lock; trying again', error)
      }
    } finally {
      beating = false
    }
  }
  const timer = setInterval(() => void beat(), options.heartbeatMs)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}

/**
 * Lets go of the lock once every process that could still write to a kept
 * table has exited: this run's workers and whatever it inherited. Until then
 * it keeps renewing; if they outlast the wait, the row is left to go stale,
 * and the run that takes it over carries them forward.
 */
export const releaseLock = async (
  client: DynamoDBClient,
  runId: string,
  workers: string,
  pending: Holder[],
  options: LockOptions,
): Promise<'released' | 'left'> => {
  const deadline = Date.now() + options.workersExitMs
  let alive: Holder[]
  for (;;) {
    alive = [...pending, ...registered(workers)].filter((holder) => !gone(holder))
    if (alive.length === 0 || Date.now() >= deadline) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (alive.length > 0) {
    const list = alive.map(({ host, pid }) => `${pid} on ${host || 'an unknown machine'}`).join(', ')
    console.error(`[integration] left the table lock to go stale: still running after ${options.workersExitMs} ms: ${list}`)
    return 'left'
  }
  try {
    await client.send(
      new DeleteItemCommand({
        TableName: options.table,
        Key: { pk: { S: options.key } },
        ConditionExpression: 'runId = :runId',
        ExpressionAttributeValues: { ':runId': { S: runId } },
      }),
    )
  } catch (error) {
    if (!conditionFailed(error)) throw error
    // Taken over while this run was paused; whoever holds it now waits for us.
    return 'left'
  }
  rmSync(workers, { recursive: true, force: true })
  return 'released'
}

export type Run = {
  /** Whether this run keeps its tables. */
  keep: boolean
  /** The worker directory, set only when `keep` is. */
  workers?: string
  /** One line saying which way the run went. */
  line: string
  end: () => Promise<'released' | 'left' | 'not held'>
}

/** Decides one run: takes the lock, starts renewing it, and says whether to keep tables. */
export const beginRun = async (client: DynamoDBClient, options: LockOptions): Promise<Run> => {
  const runId = randomUUID()
  const workers = mkdtempSync(join(tmpdir(), 'alayashiki-kept-tables-'))
  let acquired: Acquired
  try {
    acquired = await acquireLock(client, runId, workers, options)
  } catch (error) {
    console.error('[integration] the table lock failed; tables are created per file in this run', error)
    acquired = { held: false, reason: 'the lock failed' }
  }
  if (!acquired.held) {
    rmSync(workers, { recursive: true, force: true })
    return {
      keep: false,
      line: `[integration] tables: created per file (lock ${acquired.reason})`,
      end: async () => 'not held',
    }
  }
  const beating = heartbeat(client, runId, options)
  const end = async () => {
    try {
      return await releaseLock(client, runId, workers, acquired.clean ? [] : acquired.pending, options)
    } finally {
      beating.stop()
    }
  }
  if (acquired.clean) {
    return { keep: true, workers, line: `[integration] tables: kept per test file (lock held by run ${runId})`, end }
  }
  return {
    keep: false,
    line:
      `[integration] tables: created per file (took over the table lock from ${acquired.from}, ${acquired.why}; ` +
      'kept tables resume once its processes are gone)',
    end,
  }
}

export default async function setup(project?: { config?: { watch?: boolean } }): Promise<(() => Promise<void>) | undefined> {
  // Only a lock taken here turns keeping on; an inherited value must not.
  delete process.env[TABLE_REUSE_ENV]
  delete process.env[TABLE_WORKERS_ENV]

  if (project?.config?.watch) {
    console.log('[integration] tables: created per file (watch mode runs a file again within one run; no lock taken)')
    return undefined
  }
  if (!(await localAvailable())) {
    console.log('[integration] tables: created per file (DynamoDB Local not reachable, no lock taken)')
    return undefined
  }
  const client = localClient()
  const run = await beginRun(client, SUITE_LOCK)
  console.log(run.line)
  if (run.keep && run.workers) {
    process.env[TABLE_REUSE_ENV] = '1'
    process.env[TABLE_WORKERS_ENV] = run.workers
  }
  return async () => {
    try {
      await run.end()
    } catch (error) {
      console.error('[integration] could not release the table lock; it goes stale on its own', error)
    } finally {
      client.destroy()
    }
  }
}
