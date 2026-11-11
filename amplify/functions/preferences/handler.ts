import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb'

import { WORKSPACE_ID } from '../../shared/constants'
import { utf8ByteLength } from '../../shared/content'
import { validateDisplayName, validateLocale } from '../../shared/decisions'

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))

/** The invocation payload Amplify's resolver sends; `identity` is a top-level field. */
type ResolverEvent = {
  fieldName: string
  arguments: { locale?: string | null; displayName?: string | null }
  identity?: { sub?: string } | null
}

/**
 * The reader's own preferences: their language, and the name others see them
 * by (#157).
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
export const handler = async (event: ResolverEvent): Promise<string | null> => {
  const memberId = event.identity?.sub
  if (!memberId) {
    console.error(JSON.stringify({ event: 'preferences.no-identity', fieldName: event.fieldName }))
    throw new Error('unauthenticated')
  }

  switch (event.fieldName) {
    case 'setMyLocale':
      return setMyLocale(memberId, event)
    case 'setMyDisplayName':
      return setMyDisplayName(memberId, event)
    default:
      console.error(JSON.stringify({ event: 'preferences.unknown-field', fieldName: event.fieldName }))
      throw new Error(`preferences cannot answer ${event.fieldName}`)
  }
}

/** One conditioned `UpdateItem` on the caller's own row, refused unless the membership is active. */
const updateOwnRow = async (
  memberId: string,
  update: { expression: string; names?: Record<string, string>; values?: Record<string, unknown> },
): Promise<void> => {
  try {
    await client.send(
      new UpdateCommand({
        TableName: process.env.MEMBER_TABLE,
        Key: { workspaceId: WORKSPACE_ID, memberId },
        UpdateExpression: update.expression,
        ConditionExpression: 'attribute_exists(memberId) AND #status = :active',
        ExpressionAttributeNames: { ...update.names, '#status': 'status' },
        ExpressionAttributeValues: {
          ...update.values,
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
    console.error(
      JSON.stringify({
        event: 'preferences.write-failed',
        memberId,
        error: error instanceof Error ? error.name : String(error),
      }),
    )
    throw error
  }
}

const setMyLocale = async (memberId: string, event: ResolverEvent): Promise<string> => {
  const locale = validateLocale(String(event.arguments.locale ?? ''))
  await updateOwnRow(memberId, {
    expression: 'SET #locale = :locale, updatedAt = :now',
    names: { '#locale': 'locale' },
    values: { ':locale': locale },
  })
  console.log(JSON.stringify({ event: 'preferences.locale-set', memberId, locale }))
  return locale
}

/**
 * The name other members see on what this one wrote (#157).
 *
 * Empty after trimming removes the attribute rather than storing `""`, so "no
 * name" has one representation and every reader falls back the same way.
 *
 * **The name itself is never logged**, only its length: it is somebody's
 * chosen name, personal data, and the log has no use for it that the row does
 * not already serve.
 */
const setMyDisplayName = async (memberId: string, event: ResolverEvent): Promise<string | null> => {
  let name: string | undefined
  try {
    name = validateDisplayName(String(event.arguments.displayName ?? ''))
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'preferences.display-name-invalid',
        memberId,
        // The message names the rule and a count, never the text.
        reason: error instanceof Error ? error.message : String(error),
      }),
    )
    throw error
  }

  if (name === undefined) {
    await updateOwnRow(memberId, { expression: 'REMOVE displayName SET updatedAt = :now' })
    console.log(JSON.stringify({ event: 'preferences.display-name-removed', memberId }))
    return null
  }

  await updateOwnRow(memberId, {
    expression: 'SET displayName = :name, updatedAt = :now',
    values: { ':name': name },
  })
  console.log(
    JSON.stringify({
      event: 'preferences.display-name-set',
      memberId,
      length: [...name].length,
      bytes: utf8ByteLength(name),
    }),
  )
  return name
}
