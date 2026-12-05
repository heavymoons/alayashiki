import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'

import { WORKSPACE_ID } from '../../shared/constants'
import { newId } from '../../shared/ids'
import { apiKeyIdPk, apiKeyMemberPk, apiKeyMemberSk } from '../../shared/keys'
import { hashApiKey, isReadOnlyKey, newApiKey } from '../../shared/token'

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

type ResolverEvent<Args> = {
  fieldName: string
  arguments: Args
  identity?: { sub?: string } | null
}

const requireMember = async (event: ResolverEvent<unknown>): Promise<string> => {
  const memberId = event.identity?.sub
  if (!memberId) throw new Error('unauthenticated')
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('MEMBER_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, memberId },
      ConsistentRead: true,
    }),
  )
  if (!Item || Item.status !== 'active') throw new Error('not an active member of this workspace')
  return memberId
}

type CreateArgs = { agentLabel: string; expiresInDays?: number | null; readOnly?: boolean | null }

/**
 * The plaintext key exists in this response and nowhere else, ever again.
 */
const createApiKey = async (event: ResolverEvent<CreateArgs>) => {
  const memberId = await requireMember(event)
  const token = newApiKey()
  const keyId = newId()
  const createdAt = new Date().toISOString()
  const days = event.arguments.expiresInDays ?? null
  // Only an explicit true makes a read-only key; leaving it out issues the
  // key every client issued before the choice existed.
  const readOnly = event.arguments.readOnly === true

  await client.send(
    new PutCommand({
      TableName: table('API_KEY_TABLE'),
      Item: {
        // The hash is the primary key, so authentication is a strongly
        // consistent GetItem with no index hop.
        tokenHash: hashApiKey(token),
        keyId,
        workspaceId: WORKSPACE_ID,
        memberId,
        agentLabel: event.arguments.agentLabel,
        createdAt,
        expiresAt: days ? new Date(Date.now() + days * 86_400_000).toISOString() : undefined,
        readOnly,
        apiKeyMemberPk: apiKeyMemberPk(WORKSPACE_ID, memberId),
        apiKeyMemberSk: apiKeyMemberSk(createdAt, keyId),
        apiKeyIdPk: apiKeyIdPk(WORKSPACE_ID, keyId),
        __typename: 'ApiKey',
      },
      ConditionExpression: 'attribute_not_exists(tokenHash)',
    }),
  )

  console.log(JSON.stringify({ event: 'apikey.created', keyId, memberId, readOnly }))
  // Never logged, never stored: this is the only time the plaintext exists.
  return { keyId, token, agentLabel: event.arguments.agentLabel, createdAt, readOnly }
}

const listApiKeys = async (event: ResolverEvent<unknown>) => {
  const memberId = await requireMember(event)
  const { Items } = await client.send(
    new QueryCommand({
      TableName: table('API_KEY_TABLE'),
      IndexName: 'byMemberCreated',
      KeyConditionExpression: 'apiKeyMemberPk = :pk',
      ExpressionAttributeValues: { ':pk': apiKeyMemberPk(WORKSPACE_ID, memberId) },
      ScanIndexForward: false,
    }),
  )

  return {
    items: (Items ?? []).map((item) => ({
      keyId: String(item.keyId),
      agentLabel: item.agentLabel ? String(item.agentLabel) : undefined,
      createdAt: String(item.createdAt),
      expiresAt: item.expiresAt ? String(item.expiresAt) : undefined,
      revokedAt: item.revokedAt ? String(item.revokedAt) : undefined,
      lastUsedAt: item.lastUsedAt ? String(item.lastUsedAt) : undefined,
      readOnly: isReadOnlyKey(item),
    })),
  }
}

type RevokeArgs = { keyId: string }

/**
 * Revocation reads `byKeyId` to find the row, then writes by `tokenHash`.
 * Without that index this would be a `Scan`; without the primary-key write it
 * would need the plaintext, which nobody has.
 */
const revokeApiKey = async (event: ResolverEvent<RevokeArgs>) => {
  const memberId = await requireMember(event)
  const { Items } = await client.send(
    new QueryCommand({
      TableName: table('API_KEY_TABLE'),
      IndexName: 'byKeyId',
      KeyConditionExpression: 'apiKeyIdPk = :pk',
      ExpressionAttributeValues: { ':pk': apiKeyIdPk(WORKSPACE_ID, event.arguments.keyId) },
    }),
  )
  const row = Items?.[0]
  if (!row) throw new Error('key not found')
  // A member revokes their own keys. Someone else's is not theirs to touch.
  if (String(row.memberId) !== memberId) throw new Error('key not found')

  const revokedAt = new Date().toISOString()
  await client.send(
    new UpdateCommand({
      TableName: table('API_KEY_TABLE'),
      Key: { tokenHash: String(row.tokenHash) },
      UpdateExpression: 'SET revokedAt = :now',
      ExpressionAttributeValues: { ':now': revokedAt },
    }),
  )

  console.log(JSON.stringify({ event: 'apikey.revoked', keyId: event.arguments.keyId, memberId }))
  return { keyId: event.arguments.keyId, revokedAt }
}

export const handler = async (event: ResolverEvent<never>) => {
  switch (event.fieldName) {
    case 'createApiKey':
      return createApiKey(event as unknown as ResolverEvent<CreateArgs>)
    case 'listApiKeys':
      return listApiKeys(event)
    case 'revokeApiKey':
      return revokeApiKey(event as unknown as ResolverEvent<RevokeArgs>)
    default:
      throw new Error(`unsupported field ${event.fieldName}`)
  }
}
