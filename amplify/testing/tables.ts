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
    model: 'Object',
    pk: 'workspaceId',
    sk: 'objectId',
    indexes: [
      { name: 'byWorkspaceUpdated', pk: 'wsUpdatedPk', sk: 'wsUpdatedSk' },
      { name: 'byKindUpdated', pk: 'kindUpdatedPk', sk: 'kindUpdatedSk' },
      { name: 'byKindTitle', pk: 'kindTitlePk', sk: 'normalizedTitle' },
      { name: 'byPending', pk: 'pendingPk', sk: 'pendingUntil' },
    ],
  },
  {
    model: 'ObjectRevision',
    pk: 'workspaceObjectId',
    sk: 'revisionId',
    indexes: [
      { name: 'byActor', pk: 'actorPk', sk: 'actorSk' },
      { name: 'byObjectTime', pk: 'workspaceObjectId', sk: 'createdAt' },
    ],
  },
  {
    model: 'TaskFacet',
    pk: 'workspaceId',
    sk: 'objectId',
    indexes: [{ name: 'byStatusDue', pk: 'statusDuePk', sk: 'statusDueSk' }],
  },
  {
    model: 'FileFacet',
    pk: 'workspaceId',
    sk: 'objectId',
    indexes: [{ name: 'byParentName', pk: 'parentNamePk', sk: 'parentNameSk' }],
  },
  {
    model: 'ObjectTag',
    pk: 'workspaceObjectId',
    sk: 'tag',
    indexes: [{ name: 'byTag', pk: 'tagPk', sk: 'tagSk' }],
  },
  // No index, and that is the design: the question is what is current under one
  // anchor, and only the base table's own partition can be read strongly.
  { model: 'FindingCurrent', pk: 'findingPk', sk: 'objectId' },
  { model: 'TagPair', pk: 'workspaceId', sk: 'pair' },
  {
    model: 'TagStat',
    pk: 'workspaceId',
    sk: 'tag',
    indexes: [{ name: 'byNamespaceUsed', pk: 'tagNamespacePk', sk: 'tagNamespaceSk' }],
  },
  { model: 'Artifact', pk: 'artifactId' },
  {
    model: 'ObjectBlob',
    pk: 'workspaceObjectId',
    sk: 's3Key',
    indexes: [
      { name: 'byStateReserved', pk: 'blobStatePk', sk: 'reservedUntil' },
      { name: 'byKey', pk: 's3Key' },
      { name: 'byExpiry', pk: 'blobExpiryPk', sk: 'expiresAt' },
    ],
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
  // No index, and that is the design: the open jobs are one partition of the
  // base table, so that reading none of them proves there are none.
  { model: 'CleanupJob', pk: 'jobPk', sk: 'jobId' },
  { model: 'SweepCursor', pk: 'sweep' },
  { model: 'BackfillState', pk: 'phase' },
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
              Projection: { ProjectionType: 'ALL' as const },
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
  APPROVAL_TABLE: tableName('Approval', suffix),
  WORKSPACE_TABLE: tableName('Workspace', suffix),
  MEMBER_TABLE: tableName('Member', suffix),
  OBJECT_TABLE: tableName('Object', suffix),
  REVISION_TABLE: tableName('ObjectRevision', suffix),
  TASK_FACET_TABLE: tableName('TaskFacet', suffix),
  FILE_FACET_TABLE: tableName('FileFacet', suffix),
  OBJECT_TAG_TABLE: tableName('ObjectTag', suffix),
  FINDING_CURRENT_TABLE: tableName('FindingCurrent', suffix),
  TAG_PAIR_TABLE: tableName('TagPair', suffix),
  TAG_STAT_TABLE: tableName('TagStat', suffix),
  ARTIFACT_TABLE: tableName('Artifact', suffix),
  OBJECT_BLOB_TABLE: tableName('ObjectBlob', suffix),
  API_KEY_TABLE: tableName('ApiKey', suffix),
  MEMBERSHIP_EVENT_TABLE: tableName('MembershipEvent', suffix),
  SWEEP_CURSOR_TABLE: tableName('SweepCursor', suffix),
  BACKFILL_STATE_TABLE: tableName('BackfillState', suffix),
  CLEANUP_JOB_TABLE: tableName('CleanupJob', suffix),
  AUDIT_EVENT_TABLE: tableName('AuditEvent', suffix),
  PAGE_TABLE: tableName('Page', suffix),
  PAGE_NAME_TABLE: tableName('PageName', suffix),
  PAGE_REVISION_TABLE: tableName('PageRevision', suffix),
  PAGE_KEYWORD_TABLE: tableName('PageKeyword', suffix),
  COMMENT_TABLE: tableName('Comment', suffix),
  KEYWORD_STAT_TABLE: tableName('KeywordStat', suffix),
  SEQUENCE_TABLE: tableName('Sequence', suffix),
})
