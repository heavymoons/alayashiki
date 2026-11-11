import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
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

type MemberName = { memberId: string; displayName?: string }

export const handler = async (event: ResolverEvent): Promise<Viewer | null | { names: MemberName[] }> => {
  switch (event.fieldName) {
    case 'getViewer':
      return getViewer(event)
    case 'listMemberNames':
      return listMemberNames(event)
    default:
      console.error(JSON.stringify({ event: 'viewer.unknown-field', fieldName: event.fieldName }))
      throw new Error(`viewer cannot answer ${event.fieldName}`)
  }
}

/**
 * The caller's active `Member` row, or null with the reason logged.
 *
 * The row is read **strongly consistent and by primary key**. A ban or a
 * demotion has to take effect without waiting for a token to expire, so the
 * claims in the caller's token are never the authority — and an index read
 * could not answer this safely either, since a GSI cannot be read consistently.
 * That works because `memberId` is the Cognito subject: identity and key are
 * the same value, so no lookup hop is needed.
 */
const activeMember = async (
  event: ResolverEvent,
): Promise<Record<string, unknown> | null> => {
  const memberId = event.identity?.sub
  if (!memberId) {
    console.error(JSON.stringify({ event: 'viewer.no-identity', fieldName: event.fieldName }))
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
    console.log(JSON.stringify({ event: 'viewer.not-a-member', fieldName: event.fieldName, memberId }))
    return null
  }
  if (member.status !== 'active') {
    console.log(
      JSON.stringify({ event: 'viewer.inactive', fieldName: event.fieldName, memberId, status: member.status }),
    )
    return null
  }
  return member
}

/**
 * Who is calling, according to the `Member` row rather than the token.
 *
 * A caller with no row, or one whose row is not active, is not a member. The
 * query returns null rather than an error: the token is valid, the membership
 * is not, and the two disagreeing fails closed.
 */
const getViewer = async (event: ResolverEvent): Promise<Viewer | null> => {
  const member = await activeMember(event)
  if (!member) return null

  return {
    memberId: String(member.memberId),
    role: String(member.role),
    status: String(member.status),
    displayName: member.displayName ? String(member.displayName) : undefined,
    email: member.email ? String(member.email) : undefined,
    locale: member.locale ? String(member.locale) : undefined,
  }
}

/**
 * Every member's id and display name, for saying who wrote something (#157).
 *
 * Any active member may ask, and what comes back is the two attributes a
 * byline needs — never the address, the role or the status. The projection is
 * what enforces that, not a mapping after the read: the attributes are not
 * read, so there is nothing to leak by a later change to the mapping.
 *
 * **Banned members are included.** What they wrote is still in the history,
 * and a ban is not a reason for their name to turn back into an id there.
 * Which of them is banned is exactly what is left out.
 *
 * **The whole partition, in one answer.** A cursor would have to be sealed
 * like every other listing's, and sealing needs the workspace's ref — a write
 * to the `Workspace` table this function has no other reason to be granted.
 * The rows are two short attributes each, so a workspace would need tens of
 * thousands of members before the answer grew large; the pages DynamoDB hands
 * back are followed here instead, to the end. Strongly consistent, so a name
 * set a moment ago is in it.
 */
const listMemberNames = async (event: ResolverEvent): Promise<{ names: MemberName[] }> => {
  const caller = await activeMember(event)
  if (!caller) throw new Error('not an active member of this workspace')

  const names: MemberName[] = []
  let startKey: Record<string, unknown> | undefined
  let pages = 0
  do {
    const { Items, LastEvaluatedKey } = await client.send(
      new QueryCommand({
        TableName: process.env.MEMBER_TABLE,
        KeyConditionExpression: 'workspaceId = :ws',
        ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
        ProjectionExpression: '#memberId, #displayName',
        ExpressionAttributeNames: { '#memberId': 'memberId', '#displayName': 'displayName' },
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }),
    )
    for (const item of Items ?? []) {
      names.push({
        memberId: String(item.memberId),
        displayName: typeof item.displayName === 'string' && item.displayName ? item.displayName : undefined,
      })
    }
    startKey = LastEvaluatedKey
    pages += 1
  } while (startKey)

  console.log(
    JSON.stringify({
      event: 'viewer.member-names',
      memberId: String(caller.memberId),
      count: names.length,
      named: names.filter((name) => name.displayName !== undefined).length,
      pages,
    }),
  )
  return { names }
}
