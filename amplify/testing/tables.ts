/**
 * The tables, as DynamoDB sees them.
 *
 * Amplify generates these from the schema in `amplify/data/resource.ts`; this
 * restates the parts the handlers depend on — key schemas and the indexes they
 * query — so the transaction paths can be exercised without AWS. It is a
 * duplicate, and the risk that comes with one is real: if an index moves in the
 * schema and not here, these tests pass against a shape production does not
 * have. The alternative was leaving conditional writes and transactions
 * untested, which is worse.
 *
 * How a suite gets its tables is the other thing this file decides, and it does
 * not decide it the obvious way. The obvious way — every file creates a fresh
 * set under a suffix of its own and deletes it afterwards — is what the suite
 * did until #194 measured what it costs: while DynamoDB Local creates a table,
 * every request to every other table waits. A `GetItem` that answers in under a
 * millisecond took 105 ms at the median and 754 ms at worst for the 3.8 s one
 * set of tables takes to create, and a full run created around a hundred sets.
 * The database was stalled for most of the run, and tests with a wall-clock
 * budget ran out of it with nothing wrong in the code.
 *
 * So in a run that holds the lock `global-setup.ts` takes, a set is kept from
 * one run to the next. The suffix a test passes is a logical name; the tables
 * it maps to are named after the test file — a hash of its path in the
 * repository — and the order in which that file's suffixes are first seen:
 * `<Model>-r<hash>-k<n>`. The next run of the same file asks for the same
 * names, finds the tables there, and `createTables` only empties them. Creating
 * happens once per file per database, not once per run. A table whose shape no
 * longer matches its definition is deleted and created again, so a changed
 * index is not tested against the old one.
 *
 * Within one run no two users ever share a set. Each file runs once, and inside
 * a process `n` only counts up: a suffix one `describe` has dropped is not
 * handed to the next, and nothing is handed from one file to whichever file
 * runs next in its worker slot. That matters because a write can outlive the
 * test that started it — one not awaited, or one still running in a test that
 * timed out — and Vitest frees a slot while the previous file's process is
 * still being stopped. A late write lands in tables nobody else is using.
 *
 * Across runs the same names are safe only once nothing from the earlier run
 * can still write, and that is what the lock is for: two suites at once would
 * empty each other's tables, and a run's teardown keeps the lock until every
 * worker that used a kept set has exited. A run that does not hold the lock
 * cleanly, or that runs without that setup at all, behaves exactly as before:
 * the suffix is the table name, and dropping deletes. So does a call made where
 * the test file cannot be told — Vitest's `expect.getState().testPath`, which
 * is set before the file's module body runs — rather than guess one.
 */
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  BatchWriteItemCommand,
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
  ResourceNotFoundException,
  ScanCommand,
} from '@aws-sdk/client-dynamodb'
import type { AttributeValue, CreateTableCommandInput, TableDescription, WriteRequest } from '@aws-sdk/client-dynamodb'
import { expect } from 'vitest'

import { TABLE_REUSE_ENV, TABLE_WORKERS_ENV } from './global-setup'

type Index = { name: string; pk: string; sk?: string }

type Definition = {
  model: string
  pk: string
  sk?: string
  indexes?: Index[]
}

export const DEFINITIONS: Definition[] = [
  { model: 'Bootstrap', pk: 'pk' },
  { model: 'Approval', pk: 'workspaceId', sk: 'username' },
  { model: 'Workspace', pk: 'workspaceId' },
  {
    model: 'Member',
    pk: 'workspaceId',
    sk: 'memberId',
    indexes: [{ name: 'byCognitoSub', pk: 'cognitoSub', sk: 'workspaceId' }],
  },
  {
    model: 'ApiKey',
    pk: 'tokenHash',
    indexes: [
      { name: 'byMemberCreated', pk: 'apiKeyMemberPk', sk: 'apiKeyMemberSk' },
      { name: 'byKeyId', pk: 'apiKeyIdPk' },
    ],
  },
  { model: 'MembershipEvent', pk: 'workspaceId', sk: 'eventSk' },
  { model: 'AuditEvent', pk: 'workspaceId', sk: 'eventSk' },
  {
    model: 'Page',
    pk: 'workspaceId',
    sk: 'pageId',
    indexes: [
      { name: 'byWorkspaceUpdated', pk: 'wsUpdatedPk', sk: 'wsUpdatedSk' },
      { name: 'byTypeStatus', pk: 'typeStatusPk', sk: 'typeStatusSk' },
      { name: 'byTitle', pk: 'titlePk', sk: 'normalizedTitle' },
      { name: 'bySize', pk: 'sizePk', sk: 'sizeSk' },
      { name: 'byIndexPending', pk: 'indexPendingPk', sk: 'indexPendingSk' },
    ],
  },
  { model: 'PageName', pk: 'workspaceId', sk: 'name' },
  {
    model: 'PageRevision',
    pk: 'workspacePageId',
    sk: 'revisionId',
    indexes: [
      { name: 'byActor', pk: 'actorPk', sk: 'actorSk' },
      { name: 'byPageTime', pk: 'workspacePageId', sk: 'createdAt' },
    ],
  },
  {
    model: 'PageKeyword',
    pk: 'workspacePageId',
    sk: 'keyword',
    indexes: [{ name: 'byKeyword', pk: 'keywordPk', sk: 'linkedSk' }],
  },
  {
    model: 'Comment',
    pk: 'workspacePageId',
    sk: 'commentSk',
    indexes: [
      { name: 'byPageActive', pk: 'activeCommentPk', sk: 'commentSk' },
      { name: 'byActor', pk: 'actorPk', sk: 'actorSk' },
    ],
  },
  {
    model: 'KeywordStat',
    pk: 'workspaceId',
    sk: 'keyword',
    indexes: [
      { name: 'byRecentUse', pk: 'vocabularyPk', sk: 'vocabularySk' },
      { name: 'byWanted', pk: 'wantedPk', sk: 'wantedSk' },
    ],
  },
  { model: 'Sequence', pk: 'workspaceId', sk: 'name' },
  {
    model: 'PageFile',
    pk: 'workspaceId',
    sk: 'fileId',
    indexes: [{ name: 'byPage', pk: 'pageId', sk: 'createdAt' }],
  },
]

const attributes = (definition: Definition): CreateTableCommandInput['AttributeDefinitions'] => {
  const names = new Set<string>([definition.pk, ...(definition.sk ? [definition.sk] : [])])
  for (const index of definition.indexes ?? []) {
    names.add(index.pk)
    if (index.sk) names.add(index.sk)
  }
  // Every key attribute is a string here, as it is in the deployed tables:
  // ids, composite sort keys and timestamps alike.
  return Array.from(names).map((name) => ({ AttributeName: name, AttributeType: 'S' }))
}

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

const reusing = (): boolean => process.env[TABLE_REUSE_ENV] === '1'

type Assigned = { physical: string; kept: boolean }

type Names = {
  /** By test file and logical suffix. Never emptied: a kept name is handed out once per process. */
  assigned: Map<string, Assigned>
  /** The next `n` for each test file. */
  next: Map<string, number>
  /** Set only through `tableNamesForTesting`; `undefined` asks Vitest. */
  standingFor: string | undefined
  /** Whether this process has written itself into the run's worker directory. */
  registered: boolean
}

/**
 * Which names this process has handed out.
 *
 * On `globalThis` rather than in a module variable because a suite may call
 * `vi.resetModules()` between two uses of the same suffix — the import fixture
 * does — and a fresh copy of this module must not hand the second use a
 * different set of tables.
 */
const names = (): Names => {
  const key = Symbol.for('alayashiki.testing.tableNames')
  const store = globalThis as unknown as Record<symbol, Names | undefined>
  return (store[key] ??= { assigned: new Map(), next: new Map(), standingFor: undefined, registered: false })
}

/** The running test file, relative to the repository, or `undefined` where Vitest cannot say. */
const testFile = (): string | undefined => {
  const { standingFor } = names()
  if (standingFor !== undefined) return standingFor
  try {
    const path = expect.getState().testPath
    return path ? relative(repositoryRoot, path) : undefined
  } catch {
    // Not inside a Vitest worker: there is no file to name the tables after.
    return undefined
  }
}

/**
 * Writes this process into the run's worker directory, once.
 *
 * Synchronously, and before the first kept name is handed out, so there is no
 * moment at which this process could write to a kept table without the run's
 * teardown knowing to wait for it to exit.
 */
const register = (): boolean => {
  const state = names()
  if (state.registered) return true
  const directory = process.env[TABLE_WORKERS_ENV]
  if (!directory) return false
  try {
    writeFileSync(join(directory, String(process.pid)), `${process.pid}\n`)
    state.registered = true
    return true
  } catch (error) {
    console.error('[integration] could not register this worker for kept tables; its tables are created per file', error)
    return false
  }
}

const shortHash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 10)

/**
 * The tables a logical suffix actually has.
 *
 * Assigned on first sight, synchronously, because some files build their
 * environment at module top, before `createTables` has run.
 */
const assign = (suffix: string): Assigned => {
  const state = names()
  const file = testFile()
  const key = `${file ?? ''}\u0000${suffix}`
  let assigned = state.assigned.get(key)
  if (!assigned) {
    if (file !== undefined && reusing() && register()) {
      const n = state.next.get(file) ?? 0
      state.next.set(file, n + 1)
      assigned = { physical: `r${shortHash(file)}-k${n}`, kept: true }
    } else {
      assigned = { physical: suffix, kept: false }
    }
    state.assigned.set(key, assigned)
  }
  return assigned
}

/**
 * For `tables.integration.test.ts` only: stand for another test file, or be
 * the fresh process the next run would be.
 */
export const tableNamesForTesting = {
  /** Hands out names as if `file` were the running test file; `undefined` asks Vitest again. */
  standFor(file: string | undefined): void {
    names().standingFor = file
  },
  /** Forgets every name handed out, as the next run's process would not know them. */
  forget(): void {
    names().assigned.clear()
    names().next.clear()
  },
}

export const tableName = (model: string, suffix: string): string => `${model}-${assign(suffix).physical}`

const createTableInput = (definition: Definition, name: string): CreateTableCommandInput => ({
  TableName: name,
  BillingMode: 'PAY_PER_REQUEST',
  AttributeDefinitions: attributes(definition),
  KeySchema: [
    { AttributeName: definition.pk, KeyType: 'HASH' },
    ...(definition.sk ? [{ AttributeName: definition.sk, KeyType: 'RANGE' as const }] : []),
  ],
  GlobalSecondaryIndexes: definition.indexes?.length
    ? definition.indexes.map((index) => ({
        IndexName: index.name,
        KeySchema: [
          { AttributeName: index.pk, KeyType: 'HASH' as const },
          ...(index.sk ? [{ AttributeName: index.sk, KeyType: 'RANGE' as const }] : []),
        ],
        Projection: { ProjectionType: 'ALL' as const },
      }))
    : undefined,
})

/** A key schema as a comparable string: `pk` alone, or `pk/sk`. */
const keyShape = (schema: { AttributeName?: string; KeyType?: string }[] | undefined): string =>
  [
    ...(schema ?? []).filter((key) => key.KeyType === 'HASH'),
    ...(schema ?? []).filter((key) => key.KeyType === 'RANGE'),
  ]
    .map((key) => key.AttributeName)
    .join('/')

/** Whether an existing table is the one the definition would create. */
const sameShape = (definition: Definition, table: TableDescription): boolean => {
  const wanted = createTableInput(definition, '')
  if (keyShape(table.KeySchema) !== keyShape(wanted.KeySchema)) return false
  const shapes = (
    indexes: { IndexName?: string; KeySchema?: { AttributeName?: string; KeyType?: string }[]; Projection?: { ProjectionType?: string } }[] | undefined,
  ) =>
    (indexes ?? [])
      .map((index) => `${index.IndexName}:${keyShape(index.KeySchema)}:${index.Projection?.ProjectionType}`)
      .sort()
      .join(',')
  return shapes(table.GlobalSecondaryIndexes) === shapes(wanted.GlobalSecondaryIndexes)
}

const describeTable = async (client: DynamoDBClient, name: string): Promise<TableDescription | undefined> => {
  try {
    return (await client.send(new DescribeTableCommand({ TableName: name }))).Table
  } catch (error) {
    if (error instanceof ResourceNotFoundException || (error as { name?: string }).name === 'ResourceNotFoundException') {
      return undefined
    }
    throw error
  }
}

/** Deletes every item in a table, reading only its key attributes. */
const emptyTable = async (client: DynamoDBClient, definition: Definition, name: string): Promise<void> => {
  const keys = [definition.pk, ...(definition.sk ? [definition.sk] : [])]
  // Placeholders, because a key may be a reserved word — `name` is one.
  const names = Object.fromEntries(keys.map((key, i) => [`#k${i}`, key]))
  let start: Record<string, AttributeValue> | undefined
  do {
    const page = await client.send(
      new ScanCommand({
        TableName: name,
        ProjectionExpression: Object.keys(names).join(', '),
        ExpressionAttributeNames: names,
        ExclusiveStartKey: start,
        ConsistentRead: true,
      }),
    )
    const items = page.Items ?? []
    for (let at = 0; at < items.length; at += 25) {
      let pending: WriteRequest[] = items.slice(at, at + 25).map((item) => ({ DeleteRequest: { Key: item } }))
      for (let attempt = 0; pending.length > 0; attempt += 1) {
        if (attempt >= 10) throw new Error(`could not empty ${name}: ${pending.length} deletes left unprocessed`)
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 50 * attempt))
        const { UnprocessedItems } = await client.send(new BatchWriteItemCommand({ RequestItems: { [name]: pending } }))
        pending = UnprocessedItems?.[name] ?? []
      }
    }
    start = page.LastEvaluatedKey
  } while (start)
}

/**
 * Gives a suffix one deployment's worth of empty tables.
 *
 * For a suffix created per file that is creating them, under the suffix, as it
 * always was. For a kept set, a table already there in the right shape is
 * emptied instead, and one in the wrong shape is replaced.
 *
 * `models` narrows it to some of the tables, for the tests of this file, which
 * would otherwise create a whole set — and stall everyone — to look at one.
 */
export const createTables = async (client: DynamoDBClient, suffix: string, models?: readonly string[]): Promise<void> => {
  const { kept } = assign(suffix)
  for (const definition of DEFINITIONS) {
    if (models && !models.includes(definition.model)) continue
    const name = tableName(definition.model, suffix)
    if (kept) {
      const existing = await describeTable(client, name)
      if (existing && sameShape(definition, existing)) {
        await emptyTable(client, definition, name)
        continue
      }
      if (existing) await client.send(new DeleteTableCommand({ TableName: name }))
    }
    await client.send(new CreateTableCommand(createTableInput(definition, name)))
  }
}

/**
 * Lets go of a suffix's tables.
 *
 * A kept set stays where it is, for the next run of the same file to empty; it
 * is not handed to anyone else in this one. A set created per file is deleted.
 */
export const dropTables = async (client: DynamoDBClient, suffix: string): Promise<void> => {
  if (assign(suffix).kept) return
  for (const definition of DEFINITIONS) {
    await client
      .send(new DeleteTableCommand({ TableName: tableName(definition.model, suffix) }))
      .catch(() => undefined)
  }
}

/** The environment the handlers read their table names from. */
export const tableEnvironment = (suffix: string): Record<string, string> => ({
  BOOTSTRAP_TABLE: tableName('Bootstrap', suffix),
  APPROVAL_TABLE: tableName('Approval', suffix),
  WORKSPACE_TABLE: tableName('Workspace', suffix),
  MEMBER_TABLE: tableName('Member', suffix),
  API_KEY_TABLE: tableName('ApiKey', suffix),
  MEMBERSHIP_EVENT_TABLE: tableName('MembershipEvent', suffix),
  AUDIT_EVENT_TABLE: tableName('AuditEvent', suffix),
  PAGE_TABLE: tableName('Page', suffix),
  PAGE_NAME_TABLE: tableName('PageName', suffix),
  PAGE_REVISION_TABLE: tableName('PageRevision', suffix),
  PAGE_KEYWORD_TABLE: tableName('PageKeyword', suffix),
  COMMENT_TABLE: tableName('Comment', suffix),
  KEYWORD_STAT_TABLE: tableName('KeywordStat', suffix),
  SEQUENCE_TABLE: tableName('Sequence', suffix),
  PAGE_FILE_TABLE: tableName('PageFile', suffix),
})
