import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb'

import { WORKSPACE_ID } from '../../shared/constants'
import { validateLocale } from '../../shared/decisions'

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))

/** The invocation payload Amplify's resolver sends; `identity` is a top-level field. */
type ResolverEvent = {
  fieldName: string
  arguments: { locale?: string | null }
  identity?: { sub?: string } | null
}

/**
 * The reader's own choice of language.
 *
 * The key is the Cognito subject, so there is no argument naming whose row to
 * write and no way to name somebody else's. That alone is not the boundary,
 * though: a token can be valid while the membership behind it is not, and an
 * `UpdateItem` with no condition is an upsert — an account that was never
 * admitted, or was banned, would create a row holding a key and a language and
 * nothing else, which every reader of `Member` would then have to defend
 * against.
 *
 * So the row's existence and its status are conditions on the write itself,
 * not a `GetItem` before it. Reading first and writing after leaves a window
 * where a ban lands in between, and the write still succeeds.
 */
export const handler = async (event: ResolverEvent): Promise<string> => {
  const memberId = event.identity?.sub
  if (!memberId) {
    console.error(JSON.stringify({ event: 'preferences.no-identity' }))
    throw new Error('unauthenticated')
  }

  const locale = validateLocale(String(event.arguments.locale ?? ''))

  try {
    await client.send(
      new UpdateCommand({
        TableName: process.env.MEMBER_TABLE,
        Key: { workspaceId: WORKSPACE_ID, memberId },
        UpdateExpression: 'SET #locale = :locale, updatedAt = :now',
        ConditionExpression: 'attribute_exists(memberId) AND #status = :active',
        ExpressionAttributeNames: { '#locale': 'locale', '#status': 'status' },
        ExpressionAttributeValues: {
          ':locale': locale,
          ':now': new Date().toISOString(),
          ':active': 'active',
        },
      }),
    )
  } catch (error) {
    if (error instanceof Error && error.name === 'ConditionalCheckFailedException') {
      console.error(JSON.stringify({ event: 'preferences.not-active', memberId }))
      throw new Error('not an active member of this workspace')
    }
    throw error
  }

  console.log(JSON.stringify({ event: 'preferences.locale-set', memberId, locale }))
  return locale
}
