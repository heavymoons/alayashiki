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
 */
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import type { CreateTableCommandInput } from '@aws-sdk/client-dynamodb'

type Index = { name: string; pk: string; sk?: string; keysOnly?: boolean }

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
    model: 'Bookmark',
    pk: 'workspaceId',
    sk: 'bookmarkKey',
    indexes: [{ name: 'byMemberCreated', pk: 'bookmarkMemberPk', sk: 'bookmarkMemberSk' }],
  },
  { model: 'WebhookDestination', pk: 'workspaceId', sk: 'destinationId' },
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
      { name: 'byTypeActive', pk: 'typeStatusPk', sk: 'typeActiveSk' },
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
      { name: 'byCommentId', pk: 'commentId', sk: 'workspacePageId', keysOnly: true },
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

export const tableName = (model: string, suffix: string): string => `${model}-${suffix}`

/** Creates one deployment's worth of tables, isolated from other runs by the suffix. */
export const createTables = async (client: DynamoDBClient, suffix: string): Promise<void> => {
  for (const definition of DEFINITIONS) {
    await client.send(
      new CreateTableCommand({
        TableName: tableName(definition.model, suffix),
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
              Projection: { ProjectionType: index.keysOnly ? 'KEYS_ONLY' as const : 'ALL' as const },
            }))
          : undefined,
      }),
    )
  }
}

export const dropTables = async (client: DynamoDBClient, suffix: string): Promise<void> => {
  for (const definition of DEFINITIONS) {
    await client
      .send(new DeleteTableCommand({ TableName: tableName(definition.model, suffix) }))
      .catch(() => undefined)
  }
}

/** The environment the handlers read their table names from. */
export const tableEnvironment = (suffix: string): Record<string, string> => ({
  BOOTSTRAP_TABLE: tableName('Bootstrap', suffix),
  WORKSPACE_TABLE: tableName('Workspace', suffix),
  MEMBER_TABLE: tableName('Member', suffix),
  BOOKMARK_TABLE: tableName('Bookmark', suffix),
  WEBHOOK_DESTINATION_TABLE: tableName('WebhookDestination', suffix),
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
