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
 * So in a full run the sets are reused. The suffix a test passes is a logical
 * name; the tables it maps to are named after the worker slot the file runs in
 * (`VITEST_POOL_ID`) and the lowest slot index nobody in this process holds.
 * Vitest gives each file running at a given moment a different pool id, and a
 * file's sets are released by `dropTables` when it is done, so the next file in
 * that slot finds the tables already there and `createTables` only empties
 * them. Creating happens once per slot per database, not once per file. A table
 * whose shape no longer matches its definition is deleted and created again,
 * so a changed index is not tested against the old one.
 *
 * Deterministic names have one hazard: two suites run at once against the same
 * database — two agents, each running the tests — would empty each other's
 * tables mid-test. `global-setup.ts` takes a lock in the database before the
 * workers start, and only a run holding it reuses tables. A run that cannot
 * take it, or that runs without that setup at all, behaves exactly as before:
 * the suffix is the table name, and dropping deletes.
 */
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

/** Set by `global-setup.ts` for the workers, and only when this run holds the lock. */
export const TABLE_REUSE_ENV = 'ALAYASHIKI_TABLE_REUSE'

const reusing = (): boolean => process.env[TABLE_REUSE_ENV] === '1'

type Slots = { bySuffix: Map<string, number>; held: Set<number> }

/**
 * Which logical suffix holds which slot in this process.
 *
 * On `globalThis` rather than in a module variable because a suite may call
 * `vi.resetModules()` between two uses of the same suffix — the import fixture
 * does — and a fresh copy of this module must not hand the second use a
 * different set of tables.
 */
const slots = (): Slots => {
  const key = Symbol.for('alayashiki.testing.tableSlots')
  const store = globalThis as unknown as Record<symbol, Slots | undefined>
  return (store[key] ??= { bySuffix: new Map(), held: new Set() })
}

/**
 * The name the tables for a logical suffix actually have.
 *
 * Assigned on first sight, synchronously, because some files build their
 * environment at module top, before `createTables` has run.
 */
const physicalSuffix = (suffix: string): string => {
  if (!reusing()) return suffix
  const { bySuffix, held } = slots()
  let slot = bySuffix.get(suffix)
  if (slot === undefined) {
    slot = 0
    while (held.has(slot)) slot += 1
    held.add(slot)
    bySuffix.set(suffix, slot)
  }
  return `reuse-p${process.env.VITEST_POOL_ID ?? '0'}-k${slot}`
}

export const tableName = (model: string, suffix: string): string => `${model}-${physicalSuffix(suffix)}`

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
 * Without reuse that is creating them, under the suffix, as it always was. With
 * it, a table already there in the right shape is emptied instead, and one in
 * the wrong shape is replaced.
 */
export const createTables = async (client: DynamoDBClient, suffix: string): Promise<void> => {
  const reuse = reusing()
  for (const definition of DEFINITIONS) {
    const name = tableName(definition.model, suffix)
    if (reuse) {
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
 * With reuse the tables stay: the slot is released so the next suffix in this
 * process takes it, and the next `createTables` there empties them.
 */
export const dropTables = async (client: DynamoDBClient, suffix: string): Promise<void> => {
  if (reusing()) {
    const { bySuffix, held } = slots()
    const slot = bySuffix.get(suffix)
    if (slot !== undefined) {
      bySuffix.delete(suffix)
      held.delete(slot)
    }
    return
  }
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
