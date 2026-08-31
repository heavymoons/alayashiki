import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { randomUUID } from 'node:crypto'

import { WORKSPACE_ID } from '../../shared/constants'

/**
 * The deployment's own identity, created on first need.
 *
 * `workspaceId` is a compiled-in constant, so every alayashiki calls itself
 * `ws-default` and nothing distinguishes one from another — which is what lets
 * a cursor from one be accepted by the next. This ref is what actually names a
 * deployment: generated once, never changed, and the only thing machines use.
 * The label an admin sets is for people and may change.
 *
 * `if_not_exists` rather than a conditional write: a condition would make every
 * caller but one fail, and the point is not to pick a winner but to have every
 * caller leave with the same ref. `ALL_NEW` returns whatever is there
 * afterwards, which is the winner's value.
 */
export const ensureWorkspaceRef = async (
  client: DynamoDBDocumentClient,
  tableName: string,
): Promise<string> => {
  const { Attributes } = await client.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { workspaceId: WORKSPACE_ID },
      UpdateExpression: 'SET workspaceRef = if_not_exists(workspaceRef, :candidate)',
      ExpressionAttributeValues: { ':candidate': randomUUID() },
      ReturnValues: 'ALL_NEW',
    }),
  )

  const ref = Attributes?.workspaceRef
  if (typeof ref !== 'string') throw new Error('the workspace has no ref and one could not be made')
  return ref
}
