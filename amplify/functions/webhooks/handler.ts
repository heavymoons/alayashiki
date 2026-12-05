/**
 * The webhook destinations an administrator manages (#323).
 *
 * **The signing secret is written once and never read back here.** It is
 * drawn when a destination is registered, returned in that one answer, and
 * stored for the delivery function to sign with. Every read this function
 * makes names its attributes, and the role it runs under may read only those
 * (`backend.ts`), so a listing cannot carry the secret even by mistake. It is
 * never logged.
 *
 * **Who may call.** A signed-in person whose `Member` row, read strongly, is
 * an active administrator. A caller with no Cognito subject — an IAM caller,
 * which is what the MCP function is — is refused before anything is read.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'

import { WORKSPACE_ID } from '../../shared/constants'
import { newId } from '../../shared/ids'
import {
  MAX_WEBHOOK_DESTINATIONS,
  WEBHOOK_COUNTER_ID,
  WEBHOOK_LISTED_ATTRIBUTES,
  newSigningSecret,
  parseDescription,
  parseDestinationUrl,
} from '../../shared/webhooks'
import { cancelledGuard, isCollision, retryingCollisions } from '../shared/conflict'

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

type ResolverEvent<Args> = {
  fieldName: string
  arguments: Args
  identity?: { sub?: string; userArn?: string } | null
}

const refuse = (code: 'forbidden' | 'invalid' | 'notFound', message: string): Error => new Error(`${code}: ${message}`)

/**
 * The caller, an active administrator, or a refusal.
 *
 * Only a Cognito subject is accepted: an IAM caller carries `userArn` and no
 * `sub`, and is refused here as well as by the deny on the MCP role.
 */
const requireAdmin = async (event: ResolverEvent<unknown>): Promise<string> => {
  const memberId = event.identity?.sub
  if (!memberId) throw refuse('forbidden', 'webhooks are managed by a signed-in administrator only')
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('MEMBER_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, memberId },
      ConsistentRead: true,
    }),
  )
  if (!Item || Item.status !== 'active') throw refuse('forbidden', 'not an active member of this workspace')
  if (Item.role !== 'admin') throw refuse('forbidden', 'webhooks are managed by an administrator only')
  return memberId
}

type Row = Record<string, unknown>

const summary = (row: Row) => ({
  destinationId: String(row.destinationId),
  url: String(row.url),
  description: typeof row.description === 'string' ? row.description : undefined,
  enabled: row.enabled === true,
  createdAt: String(row.createdAt),
  createdBy: typeof row.createdBy === 'string' ? row.createdBy : undefined,
  updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : undefined,
})

/** Every destination, without its secret, strongly read. At most `MAX_WEBHOOK_DESTINATIONS` + 1 rows exist to read. */
const readDestinations = async (): Promise<Row[]> => {
  const names = Object.fromEntries(WEBHOOK_LISTED_ATTRIBUTES.map((name, index) => [`#a${index}`, name]))
  const { Items } = await client.send(
    new QueryCommand({
      TableName: table('WEBHOOK_DESTINATION_TABLE'),
      KeyConditionExpression: '#a0 = :ws AND #a1 < :counterId',
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: { ':ws': WORKSPACE_ID, ':counterId': WEBHOOK_COUNTER_ID },
      ProjectionExpression: Object.keys(names).join(', '),
      Select: 'SPECIFIC_ATTRIBUTES',
      ConsistentRead: true,
    }),
  )
  return Items ?? []
}

const listWebhookDestinations = async (event: ResolverEvent<unknown>) => {
  await requireAdmin(event)
  const rows = await readDestinations()
  return { items: rows.map(summary).sort((a, b) => a.createdAt.localeCompare(b.createdAt)) }
}

type CreateArgs = { url: string; description?: string | null }

/**
 * Registers a destination, enabled, and answers with its signing secret — the
 * one time the secret leaves the table.
 *
 * The count and destination are written together, so concurrent registrations
 * cannot exceed the limit or leave a slot taken without a destination.
 */
const createWebhookDestination = async (event: ResolverEvent<CreateArgs>) => {
  const memberId = await requireAdmin(event)
  const parsed = parseDestinationUrl(event.arguments.url ?? '')
  if (typeof parsed === 'string') throw refuse('invalid', parsed)
  const description = parseDescription(event.arguments.description)
  if (typeof description === 'object') throw refuse('invalid', description.refused)

  const destinationId = newId()
  const signingSecret = newSigningSecret()
  const createdAt = new Date().toISOString()
  const tableName = table('WEBHOOK_DESTINATION_TABLE')
  const registration = new TransactWriteCommand({
    ClientRequestToken: destinationId,
    TransactItems: [
      { Put: {
        TableName: tableName,
        Item: {
          workspaceId: WORKSPACE_ID,
          destinationId,
          url: parsed.href,
          ...(description !== undefined ? { description } : {}),
          signingSecret,
          enabled: true,
          createdAt,
          createdBy: memberId,
          __typename: 'WebhookDestination',
        },
        ConditionExpression: 'attribute_not_exists(destinationId)',
      } },
      { Update: {
        TableName: tableName,
        Key: { workspaceId: WORKSPACE_ID, destinationId: WEBHOOK_COUNTER_ID },
        UpdateExpression: 'SET #count = if_not_exists(#count, :zero) + :one',
        ConditionExpression: 'attribute_not_exists(#count) OR #count < :max',
        ExpressionAttributeNames: { '#count': 'count' },
        ExpressionAttributeValues: { ':zero': 0, ':one': 1, ':max': MAX_WEBHOOK_DESTINATIONS },
      } },
    ],
  })
  try {
    await retryingCollisions('register webhook destination', isCollision, () => client.send(registration))
  } catch (error) {
    if (cancelledGuard(error, 2) === 1) {
      throw refuse('invalid', `a workspace can have at most ${MAX_WEBHOOK_DESTINATIONS} webhook destinations; remove one first`)
    }
    throw error
  }
  // The host only: the path and query can carry the receiver's own token, and the secret is never logged.
  console.log(JSON.stringify({ event: 'webhook.destination_created', destinationId, host: parsed.url.hostname, memberId }))
  return {
    destinationId,
    url: parsed.href,
    description,
    enabled: true,
    createdAt,
    createdBy: memberId,
    signingSecret,
  }
}

type EnabledArgs = { destinationId: string; enabled: boolean }

const isConditionFailure = (error: unknown): boolean =>
  error instanceof Error && error.name === 'ConditionalCheckFailedException'

/** Disables a destination, which keeps it and its secret, or enables it again. */
const setWebhookDestinationEnabled = async (event: ResolverEvent<EnabledArgs>) => {
  const memberId = await requireAdmin(event)
  const destinationId = event.arguments.destinationId ?? ''
  if (destinationId.trim() === '' || destinationId === WEBHOOK_COUNTER_ID) {
    throw refuse('invalid', 'name the destination by its destinationId')
  }
  const enabled = event.arguments.enabled === true
  const updatedAt = new Date().toISOString()
  try {
    await client.send(
      new UpdateCommand({
        TableName: table('WEBHOOK_DESTINATION_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, destinationId },
        UpdateExpression: 'SET #enabled = :enabled, #updatedAt = :now',
        ConditionExpression: 'attribute_exists(#destinationId)',
        ExpressionAttributeNames: { '#enabled': 'enabled', '#updatedAt': 'updatedAt', '#destinationId': 'destinationId' },
        ExpressionAttributeValues: { ':enabled': enabled, ':now': updatedAt },
        ReturnValues: 'NONE',
      }),
    )
  } catch (error) {
    if (isConditionFailure(error)) throw refuse('notFound', `there is no webhook destination ${destinationId}`)
    throw error
  }
  console.log(JSON.stringify({ event: 'webhook.destination_toggled', destinationId, enabled, memberId }))
  return { destinationId, enabled, updatedAt }
}

type RemoveArgs = { destinationId: string }

/** Removes a destination and its secret, and frees its slot. */
const removeWebhookDestination = async (event: ResolverEvent<RemoveArgs>) => {
  const memberId = await requireAdmin(event)
  const destinationId = event.arguments.destinationId ?? ''
  if (destinationId.trim() === '' || destinationId === WEBHOOK_COUNTER_ID) {
    throw refuse('invalid', 'name the destination by its destinationId')
  }
  const tableName = table('WEBHOOK_DESTINATION_TABLE')
  const removal = new TransactWriteCommand({
    ClientRequestToken: newId(),
    TransactItems: [
      { Delete: {
        TableName: tableName,
        Key: { workspaceId: WORKSPACE_ID, destinationId },
        ConditionExpression: 'attribute_exists(destinationId)',
      } },
      { Update: {
        TableName: tableName,
        Key: { workspaceId: WORKSPACE_ID, destinationId: WEBHOOK_COUNTER_ID },
        UpdateExpression: 'SET #count = #count - :one',
        ConditionExpression: '#count > :zero',
        ExpressionAttributeNames: { '#count': 'count' },
        ExpressionAttributeValues: { ':zero': 0, ':one': 1 },
      } },
    ],
  })
  try {
    await retryingCollisions('remove webhook destination', isCollision, () => client.send(removal))
  } catch (error) {
    if (cancelledGuard(error, 2) === 0) throw refuse('notFound', `there is no webhook destination ${destinationId}`)
    throw error
  }
  console.log(JSON.stringify({ event: 'webhook.destination_removed', destinationId, memberId }))
  return { destinationId, removed: true }
}

export const handler = async (event: ResolverEvent<never>) => {
  switch (event.fieldName) {
    case 'listWebhookDestinations':
      return listWebhookDestinations(event)
    case 'createWebhookDestination':
      return createWebhookDestination(event as unknown as ResolverEvent<CreateArgs>)
    case 'setWebhookDestinationEnabled':
      return setWebhookDestinationEnabled(event as unknown as ResolverEvent<EnabledArgs>)
    case 'removeWebhookDestination':
      return removeWebhookDestination(event as unknown as ResolverEvent<RemoveArgs>)
    default:
      throw new Error(`unsupported field ${event.fieldName}`)
  }
}
