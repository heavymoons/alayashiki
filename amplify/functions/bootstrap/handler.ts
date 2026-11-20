import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { randomUUID } from 'node:crypto'
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb'
import { BOOTSTRAP_PK, WORKSPACE_ID } from '../../shared/constants'
import { readApplicant } from '../shared/applicant'
import type { VerifiedApplicant } from '../shared/applicant'

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const cognito = new CognitoIdentityProviderClient({})

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

const isConditionalCheckFailure = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false
  if (error.name === 'ConditionalCheckFailedException') return true
  // TransactWriteItems reports a failed condition on the cancellation reasons of
  // a TransactionCanceledException rather than as the exception's own name.
  return (
    error.name === 'TransactionCanceledException' &&
    /ConditionalCheckFailed/.test(
      JSON.stringify((error as { CancellationReasons?: unknown }).CancellationReasons ?? []),
    )
  )
}

/**
 * What Amplify's resolver actually sends a custom operation's function.
 *
 * `typeName` and `fieldName` are top-level fields of the invocation payload —
 * there is no `info` object here, unlike a direct Lambda resolver's event.
 */
type ResolverEvent = {
  typeName: string
  fieldName: string
  arguments: Record<string, never>
  identity?: { sub?: string; userArn?: string } | null
}

type Outcome = { outcome: 'admin' | 'member' | 'waiting' }

export const handler = async (event: ResolverEvent): Promise<Outcome> => {
  switch (event.fieldName) {
    case 'claimWorkspace':
      return claimWorkspace(event)
    default:
      throw new Error(`unsupported field ${event.fieldName}`)
  }
}

const memberExists = async (memberId: string): Promise<boolean> => {
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('MEMBER_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, memberId },
      ConsistentRead: true,
    }),
  )
  return Boolean(Item)
}

/**
 * The first person to claim the workspace becomes its administrator (#114):
 * on a new deployment, whoever confirms their address and signs in first — not
 * whoever registered first.
 *
 * Called by a signed-in person, after Cognito has had them confirm the code it
 * mailed. Confirmation alone writes nothing anywhere: this is where the first
 * administrator is made, and `approveMember` is where everyone after is.
 *
 * **The claim is a conditional write, not an observation.** Reading `Member`
 * and deciding on the result would let two simultaneous first claims both see
 * nothing and both become administrators. The `Bootstrap` row, the workspace
 * and the admin are written in one transaction, and its conditions decide.
 *
 * - The caller is `identity.sub`; an IAM caller (the MCP function) has none
 *   and is refused.
 * - An existing `Member` row answers `member` before Cognito is asked. That
 *   makes a retry after a lost response harmless, and keeps working for
 *   members admitted before #114, whose addresses were never verified.
 * - Otherwise Cognito, not the token, must say the caller is confirmed,
 *   enabled and verified; the verified address is what the row records.
 */
const claimWorkspace = async (event: ResolverEvent): Promise<Outcome> => {
  const caller = event.identity?.sub
  if (!caller) throw new Error('unauthenticated')

  if (await memberExists(caller)) {
    console.log(JSON.stringify({ event: 'bootstrap.claim.member', memberId: caller }))
    return { outcome: 'member' }
  }

  let applicant: VerifiedApplicant
  try {
    applicant = await readApplicant(cognito, caller)
  } catch (error) {
    console.log(
      JSON.stringify({
        event: 'bootstrap.claim.refused',
        memberId: caller,
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    throw error
  }
  // In this pool the user name is the subject, so these agree. If they ever
  // did not, the row would be keyed by one person and the token be another's.
  if (applicant.sub !== caller) {
    console.error(
      JSON.stringify({ event: 'bootstrap.claim.subject_mismatch', memberId: caller, poolSub: applicant.sub }),
    )
    throw new Error('Cognito answered for a different person than the caller')
  }

  const nowIso = new Date().toISOString()
  try {
    await client.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: table('BOOTSTRAP_TABLE'),
              Item: {
                pk: BOOTSTRAP_PK,
                state: 'completed',
                completedBy: caller,
                completedAt: nowIso,
                __typename: 'Bootstrap',
              },
              // Never claimed: the first verified person to get here is the
              // administrator. Or a reservation the sign-up triggers before #114
              // wrote and never finished — nothing completes those any more. It
              // is taken over only by the person who held it, or by anyone once
              // it has lapsed, so an upgrade landing mid-sign-up cannot hand the
              // workspace to somebody else. `completed` matches none of these:
              // a finished bootstrap is closed for good.
              ConditionExpression:
                'attribute_not_exists(pk) OR (#state = :reserved AND (claimedBy = :caller OR expiresAt < :now))',
              ExpressionAttributeNames: { '#state': 'state' },
              ExpressionAttributeValues: { ':reserved': 'reserved', ':caller': caller, ':now': nowIso },
            },
          },
          {
            Put: {
              TableName: table('WORKSPACE_TABLE'),
              Item: {
                workspaceId: WORKSPACE_ID,
                // Named here rather than backfilled later, so a deployment has
                // an identity from its first row onwards.
                workspaceRef: randomUUID(),
                adminCount: 1,
                // Nothing reads it since the tree went (#159), but the model
                // still declares it required, and a row that disagreed with
                // its own schema would be a surprise to whoever reads it next.
                treeVersion: 0,
                createdAt: nowIso,
                __typename: 'Workspace',
              },
              ConditionExpression: 'attribute_not_exists(workspaceId)',
            },
          },
          {
            Put: {
              TableName: table('MEMBER_TABLE'),
              Item: {
                workspaceId: WORKSPACE_ID,
                memberId: caller,
                cognitoSub: caller,
                role: 'admin',
                status: 'active',
                email: applicant.email,
                createdAt: nowIso,
                updatedAt: nowIso,
                __typename: 'Member',
              },
              ConditionExpression: 'attribute_not_exists(memberId)',
            },
          },
        ],
      }),
    )
  } catch (error) {
    if (isConditionalCheckFailure(error)) {
      // Somebody else completed the claim, or this caller did in a request
      // whose answer was lost. Only the row can say which.
      const outcome = (await memberExists(caller)) ? 'member' : 'waiting'
      console.log(JSON.stringify({ event: 'bootstrap.claim.declined', memberId: caller, outcome }))
      return { outcome }
    }
    console.error(
      JSON.stringify({
        event: 'bootstrap.claim.error',
        memberId: caller,
        errorName: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    throw error
  }

  console.log(JSON.stringify({ event: 'bootstrap.completed', memberId: caller }))
  return { outcome: 'admin' }
}
