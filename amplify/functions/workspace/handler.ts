import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'

import { WORKSPACE_ID } from '../../shared/constants'
import { validateWorkspaceDescription } from '../../shared/decisions'
import type { MemberCount } from '../../shared/decisions'
import { countActiveMembers } from '../shared/members'
import { ensureWorkspaceRef } from '../shared/workspace'

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

type ResolverEvent<Args> = {
  typeName: string
  fieldName: string
  arguments: Args
  identity?: { sub?: string; claims?: Record<string, unknown> } | null
}

type DescribeArgs = {
  label: string
  purpose: string
  projectScope: string[]
  actorId?: string | null
}

/**
 * The caller, as a member of this workspace.
 *
 * Read strongly consistently: an approval or a ban that landed a moment ago
 * must be visible here, or the boundary is advisory.
 */
const requireMember = async (event: ResolverEvent<unknown>) => {
  const memberId = event.identity?.sub ?? (event.arguments as { actorId?: string })?.actorId
  if (!memberId) throw new Error('this operation requires a signed-in caller')

  const { Item } = await client.send(
    new GetCommand({
      TableName: table('MEMBER_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, memberId },
      ConsistentRead: true,
    }),
  )
  if (!Item || Item.status !== 'active') throw new Error('you are not a member of this workspace')
  return Item as { memberId: string; role: string }
}

const identityOf = (
  item: Record<string, unknown> | undefined,
  workspaceRef: string,
  members: MemberCount | undefined,
) => ({
  workspaceRef,
  // Reported so a person can see the mismatch that would otherwise show up as
  // passkeys simply not working, at sign-in, with nothing saying why.
  relyingPartyId: process.env.WEBAUTHN_RP_ID ?? 'localhost',
  label: (item?.label as string | undefined) ?? undefined,
  purpose: (item?.purpose as string | undefined) ?? undefined,
  // Always an array. An empty one means "all work", and is told apart from
  // never having been described by `describedAt`.
  projectScope: (item?.projectScope as string[] | undefined) ?? [],
  describedBy: (item?.describedBy as string | undefined) ?? undefined,
  describedAt: (item?.describedAt as string | undefined) ?? undefined,
  /**
   * Counted, never read from a row. Absent means the count could not be
   * obtained, which is a different answer from any number at all — see
   * `countActiveMembers`.
   */
  members,
})

/**
 * Say who this workspace is shared with and what work belongs in it.
 *
 * All three at once rather than field by field: the placement advice reads
 * purpose and scope as a pair, and a partial update would leave a pair that
 * says something nobody meant while the second call was on its way.
 */
const describeWorkspace = async (event: ResolverEvent<DescribeArgs>) => {
  const member = await requireMember(event)
  if (member.role !== 'admin') throw new Error('this operation is for administrators')

  // Throws rather than dropping a blank: an empty scope means "all work", so a
  // stray empty row in a form must not quietly widen this workspace to
  // everything.
  const { label, purpose, projectScope } = validateWorkspaceDescription(event.arguments)

  const workspaceRef = await ensureWorkspaceRef(client, table('WORKSPACE_TABLE'))
  const now = new Date().toISOString()

  const { Attributes } = await client.send(
    new UpdateCommand({
      TableName: table('WORKSPACE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID },
      UpdateExpression:
        'SET #label = :label, #purpose = :purpose, projectScope = :scope,' +
        ' describedBy = :by, describedAt = :at',
      ExpressionAttributeNames: { '#label': 'label', '#purpose': 'purpose' },
      ExpressionAttributeValues: {
        ':label': label,
        ':purpose': purpose,
        ':scope': projectScope,
        ':by': member.memberId,
        ':at': now,
      },
      ReturnValues: 'ALL_NEW',
    }),
  )

  console.log(
    JSON.stringify({
      event: 'workspace.described',
      label,
      purpose,
      projectScope,
      actorId: member.memberId,
    }),
  )
  return identityOf(Attributes, workspaceRef, await countActiveMembers(client, table('MEMBER_TABLE')))
}

/**
 * What this workspace says it is. Open to every member: which alayashiki you
 * are connected to is not an administrative secret.
 */
const readWorkspaceIdentity = async (event: ResolverEvent<{ actorId?: string | null }>) => {
  await requireMember(event)
  const workspaceRef = await ensureWorkspaceRef(client, table('WORKSPACE_TABLE'))
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('WORKSPACE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID },
      // An admin saving and then reconnecting an agent is the ordinary case, and
      // an eventually consistent read there hands back the label they just
      // replaced.
      ConsistentRead: true,
    }),
  )
  return identityOf(Item, workspaceRef, await countActiveMembers(client, table('MEMBER_TABLE')))
}

export const handler = async (event: ResolverEvent<unknown>) => {
  switch (event.fieldName) {
    case 'describeWorkspace':
      return describeWorkspace(event as ResolverEvent<DescribeArgs>)
    case 'readWorkspaceIdentity':
      return readWorkspaceIdentity(event as ResolverEvent<{ actorId?: string | null }>)
    default:
      throw new Error(`unsupported field ${event.fieldName}`)
  }
}
