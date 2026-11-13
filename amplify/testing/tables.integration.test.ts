import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'

import { DeleteItemCommand, DeleteTableCommand, DescribeTableCommand, PutItemCommand, ScanCommand } from '@aws-sdk/client-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { beginRun, SUITE_LOCK, TABLE_REUSE_ENV, TABLE_WORKERS_ENV } from './global-setup'
import type { LockOptions } from './global-setup'
import { localAvailable, localClient } from './local'
import { createTables, dropTables, tableName, tableNamesForTesting } from './tables'

/**
 * How kept tables are named and who may keep them (#194).
 *
 * A kept set must never be handed to two users in one run: a write the first
 * one left running would land in tables the second has just emptied. And a
 * run may keep tables only while it is the one live run, however long it runs.
 * These stand for test files and runs through the seams the two modules
 * export, on tables and lock rows of their own — one table per set, not
 * fifteen, so that this file does not stall the rest of the suite the way
 * creating whole sets does — and remove what they made.
 */
const available = await localAvailable()
const client = localClient()
const token = randomUUID().slice(0, 8)
const ONE = ['Bootstrap']
const made = new Set<string>()
const lockKeys: string[] = []
const saved = { reuse: process.env[TABLE_REUSE_ENV], workers: process.env[TABLE_WORKERS_ENV] }
let ownWorkers: string | undefined

/** Ready one kept table for a suffix, as a file's `beforeAll` would. */
const ready = async (suffix: string): Promise<string> => {
  await createTables(client, suffix, ONE)
  const name = tableName('Bootstrap', suffix)
  made.add(name)
  return name
}

const items = async (name: string) =>
  (await client.send(new ScanCommand({ TableName: name, ConsistentRead: true }))).Items ?? []

/** A write that starts now and lands only when told to: one a test left running. */
const lateWrite = (name: string) => {
  let land = () => {}
  const landed = new Promise<void>((resolve) => (land = resolve)).then(() =>
    client.send(new PutItemCommand({ TableName: name, Item: { pk: { S: 'late' } } })),
  )
  return { land, landed }
}

const lock = (name: string, overrides: Partial<LockOptions> = {}): LockOptions => {
  const key = `test-${token}-${name}`
  lockKeys.push(key)
  return { ...SUITE_LOCK, key, lifetimeMs: 2000, heartbeatMs: 100, workersExitMs: 300, ...overrides }
}

const putLock = (options: LockOptions, row: { expiresAt: number; pid: number; workers?: string }) =>
  client.send(
    new PutItemCommand({
      TableName: options.table,
      Item: {
        pk: { S: options.key },
        runId: { S: `earlier-${token}` },
        host: { S: hostname() },
        pid: { S: String(row.pid) },
        expiresAt: { N: String(row.expiresAt) },
        workers: { S: row.workers ?? '/nonexistent' },
        pending: { S: '[]' },
      },
    }),
  )

/** A pid that has exited. */
const deadPid = (): number => {
  const { pid } = spawnSync(process.execPath, ['-e', ''])
  if (!pid) throw new Error('could not start a process to get a dead pid')
  return pid
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

beforeAll(() => {
  if (!available) return
  // Keep tables in this file whichever way the run went, in a worker directory
  // of its own unless the run has one already.
  process.env[TABLE_REUSE_ENV] = '1'
  if (!process.env[TABLE_WORKERS_ENV]) {
    ownWorkers = mkdtempSync(join(tmpdir(), 'alayashiki-kept-tables-test-'))
    process.env[TABLE_WORKERS_ENV] = ownWorkers
  }
})

afterAll(async () => {
  tableNamesForTesting.standFor(undefined)
  tableNamesForTesting.forget()
  if (saved.reuse === undefined) delete process.env[TABLE_REUSE_ENV]
  else process.env[TABLE_REUSE_ENV] = saved.reuse
  if (saved.workers === undefined) delete process.env[TABLE_WORKERS_ENV]
  else process.env[TABLE_WORKERS_ENV] = saved.workers
  if (ownWorkers) rmSync(ownWorkers, { recursive: true, force: true })
  if (!available) return
  for (const name of made) await client.send(new DeleteTableCommand({ TableName: name })).catch(() => undefined)
  for (const key of lockKeys) {
    await client.send(new DeleteItemCommand({ TableName: SUITE_LOCK.table, Key: { pk: { S: key } } })).catch(() => undefined)
  }
})

describe.skipIf(!available)('kept tables, within one run', () => {
  it('does not hand the next file in the process the tables a late write of the previous one lands in', async () => {
    tableNamesForTesting.forget()
    tableNamesForTesting.standFor(`first-${token}.integration.test.ts`)
    const first = await ready(`first${token}`)
    const write = lateWrite(first)
    await dropTables(client, `first${token}`)

    tableNamesForTesting.standFor(`second-${token}.integration.test.ts`)
    const second = await ready(`second${token}`)
    write.land()
    await write.landed

    expect(await items(second)).toEqual([])
    expect(second).not.toBe(first)
  })

  it('does not hand a later describe in the same file the tables an earlier one dropped', async () => {
    tableNamesForTesting.forget()
    tableNamesForTesting.standFor(`describes-${token}.integration.test.ts`)
    const earlier = await ready(`earlier${token}`)
    const write = lateWrite(earlier)
    await dropTables(client, `earlier${token}`)

    const later = await ready(`later${token}`)
    write.land()
    await write.landed

    expect(await items(later)).toEqual([])
    expect(later).not.toBe(earlier)
  })

  it('names tables per file and per first sight, and the same suffix keeps its tables', () => {
    tableNamesForTesting.forget()
    tableNamesForTesting.standFor(`a-${token}.integration.test.ts`)
    const a0 = tableName('Page', 'one')
    const a1 = tableName('Page', 'two')
    tableNamesForTesting.standFor(`b-${token}.integration.test.ts`)
    const b0 = tableName('Page', 'one')
    tableNamesForTesting.standFor(`a-${token}.integration.test.ts`)

    expect(a0).toMatch(/^Page-r[0-9a-f]{10}-k0$/)
    expect(a1).toBe(a0.replace(/-k0$/, '-k1'))
    expect(b0).not.toBe(a0)
    expect(tableName('Page', 'one')).toBe(a0)
  })

  it('creates per file, under the suffix, when the run does not keep tables', () => {
    tableNamesForTesting.forget()
    tableNamesForTesting.standFor(`plain-${token}.integration.test.ts`)
    delete process.env[TABLE_REUSE_ENV]
    try {
      expect(tableName('Page', `plain${token}`)).toBe(`Page-plain${token}`)
    } finally {
      process.env[TABLE_REUSE_ENV] = '1'
    }
  })
})

describe.skipIf(!available)('kept tables, from one run to the next', () => {
  it('gives a file the same tables in the next run, emptied rather than created again', async () => {
    tableNamesForTesting.forget()
    tableNamesForTesting.standFor(`again-${token}.integration.test.ts`)
    const before = await ready(`run1${token}`)
    await client.send(new PutItemCommand({ TableName: before, Item: { pk: { S: 'left-behind' } } }))
    const createdAt = (await client.send(new DescribeTableCommand({ TableName: before }))).Table?.CreationDateTime

    // The next run: a new process, which has handed out nothing, and a new suffix.
    tableNamesForTesting.forget()
    const after = await ready(`run2${token}`)

    expect(after).toBe(before)
    expect(await items(after)).toEqual([])
    expect((await client.send(new DescribeTableCommand({ TableName: after }))).Table?.CreationDateTime).toEqual(createdAt)
  })
})

describe.skipIf(!available)('the lock', () => {
  it('stays with a run that keeps renewing it, long past one lifetime', async () => {
    const options = lock('heartbeat')
    const holder = await beginRun(client, options)
    expect(holder.keep).toBe(true)

    await sleep(options.lifetimeMs * 2.5)
    const second = await beginRun(client, options)
    expect(second.keep).toBe(false)
    expect(second.line).toMatch(/lock held by run/)

    expect(await holder.end()).toBe('released')
    const next = await beginRun(client, options)
    expect(next.keep).toBe(true)
    expect(await next.end()).toBe('released')
  })

  it('is taken over once its heartbeat stops, and the run that takes it does not keep tables', async () => {
    const options = lock('stale')
    const workers = mkdtempSync(join(tmpdir(), 'alayashiki-kept-tables-test-'))
    try {
      writeFileSync(join(workers, String(deadPid())), '')
      await putLock(options, { expiresAt: Date.now() - 1000, pid: deadPid(), workers })

      const taker = await beginRun(client, options)
      expect(taker.keep).toBe(false)
      expect(taker.line).toMatch(/took over the table lock .* whose heartbeat stopped/)
      expect(await taker.end()).toBe('released')

      // Everything of the earlier run has exited, so the run after keeps tables again.
      const next = await beginRun(client, options)
      expect(next.keep).toBe(true)
      expect(await next.end()).toBe('released')
    } finally {
      rmSync(workers, { recursive: true, force: true })
    }
  })

  it('is taken over from a holder whose process is gone, however fresh its expiry', async () => {
    const options = lock('gone')
    await putLock(options, { expiresAt: Date.now() + 60_000, pid: deadPid() })

    const taker = await beginRun(client, options)
    expect(taker.keep).toBe(false)
    expect(taker.line).toMatch(/whose process is gone/)
    expect(await taker.end()).toBe('released')
  })

  it('is left to go stale, and not kept by the next run, while a process it inherited is alive', async () => {
    // This process stands for a run that stopped renewing but is still running.
    const options = lock('inherited', { lifetimeMs: 500 })
    await putLock(options, { expiresAt: Date.now() - 1000, pid: process.pid })

    const taker = await beginRun(client, options)
    expect(taker.keep).toBe(false)
    expect(await taker.end()).toBe('left')

    await sleep(options.lifetimeMs + 200)
    const next = await beginRun(client, options)
    expect(next.keep).toBe(false)
    expect(next.line).toMatch(/whose heartbeat stopped/)
    expect(await next.end()).toBe('left')
  })
})
