import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'
import { WORKSPACE_ID } from '../../shared/constants'

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))

/** The invocation payload Amplify's resolver sends; `identity` is a top-level field. */
type ResolverEvent = {
  fieldName: string
  identity?: { sub?: string } | null
}

type Viewer = {
  memberId: string
  role: string
  status: string
  displayName?: string
  email?: string
  locale?: string
}

/**
 * Who is calling, according to the `Member` row rather than the token.
 *
 * The row is read **strongly consistent and by primary key**. A ban or a
 * demotion has to take effect without waiting for a token to expire, so the
 * claims in the caller's token are never the authority — and an index read
 * could not answer this safely either, since a GSI cannot be read consistently.
 * That works because `memberId` is the Cognito subject: identity and key are
 * the same value, so no lookup hop is needed.
 *
 * A caller with no row, or one whose row is not active, is not a member. The
 * query returns null rather than an error: the token is valid, the membership
 * is not, and the two disagreeing fails closed.
 */
export const handler = async (event: ResolverEvent): Promise<Viewer | null> => {
  const memberId = event.identity?.sub
  if (!memberId) {
    console.error(JSON.stringify({ event: 'viewer.no-identity' }))
    return null
  }

  const result = await client.send(
    new GetCommand({
      TableName: process.env.MEMBER_TABLE,
      Key: { workspaceId: WORKSPACE_ID, memberId },
      ConsistentRead: true,
    }),
  )

  const member = result.Item
  if (!member) {
    console.log(JSON.stringify({ event: 'viewer.not-a-member', memberId }))
    return null
  }
  if (member.status !== 'active') {
    console.log(JSON.stringify({ event: 'viewer.inactive', memberId, status: member.status }))
    return null
  }

  return {
    memberId: String(member.memberId),
    role: String(member.role),
    status: String(member.status),
    displayName: member.displayName ? String(member.displayName) : undefined,
    email: member.email ? String(member.email) : undefined,
    locale: member.locale ? String(member.locale) : undefined,
  }
}
