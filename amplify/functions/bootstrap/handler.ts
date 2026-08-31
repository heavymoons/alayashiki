import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { randomUUID } from 'node:crypto'
import { DynamoDBDocumentClient, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb'
import { BOOTSTRAP_EXPIRY_MS, BOOTSTRAP_PK, ROOT_OBJECT_ID, WORKSPACE_ID } from '../../shared/constants'
import {
  actorPk,
  actorSk,
  kindTitlePk,
  kindUpdatedPk,
  kindUpdatedSk,
  normalizeName,
  workspaceObjectId,
  wsUpdatedPk,
  wsUpdatedSk,
} from '../../shared/keys'

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))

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
type ResolverEvent<Args> = {
  typeName: string
  fieldName: string
  arguments: Args
}

type ClaimArgs = { userName: string }
type CompleteArgs = { userName: string; memberId: string; email?: string | null }
type MemberArgs = { memberId: string; email?: string | null; userName: string }

/**
 * Every write the sign-up path performs. The Cognito triggers call these as
 * custom mutations; nothing else may.
 */
export const handler = async (
  event: ResolverEvent<ClaimArgs | CompleteArgs | MemberArgs>,
): Promise<{ outcome: string }> => {
  switch (event.fieldName) {
    case 'claimBootstrap':
      return claimBootstrap(event.arguments as ClaimArgs)
    case 'completeBootstrap':
      return completeBootstrap(event.arguments as CompleteArgs)
    case 'createApprovedMember':
      return createApprovedMember(event.arguments as MemberArgs)
    default:
      throw new Error(`unsupported field ${event.fieldName}`)
  }
}

/**
 * The first registration is claimed, not observed.
 *
 * Reading `Member` and deciding on the result cannot work: two simultaneous
 * first sign-ups would both see nothing and both be auto-confirmed. The claim
 * is this conditional write, and the caller's decision *is* its outcome.
 */
const claimBootstrap = async ({ userName }: ClaimArgs): Promise<{ outcome: string }> => {
  const now = Date.now()
  const nowIso = new Date(now).toISOString()

  try {
    await client.send(
      new PutCommand({
        TableName: table('BOOTSTRAP_TABLE'),
        Item: {
          pk: BOOTSTRAP_PK,
          state: 'reserved',
          // Records which sign-up holds the reservation. Deliberately not part of
          // the condition: at pre sign-up the caller is unauthenticated, so a user
          // name proves nothing and anyone who learned it could present it.
          claimedBy: userName,
          claimedAt: nowIso,
          expiresAt: new Date(now + BOOTSTRAP_EXPIRY_MS).toISOString(),
          __typename: 'Bootstrap',
        },
        // Claimable when never claimed, or when a previous claim was stranded and
        // has lapsed. `completed` matches neither, so a finished bootstrap is
        // closed permanently.
        ConditionExpression: 'attribute_not_exists(pk) OR (#state = :reserved AND expiresAt < :now)',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: { ':reserved': 'reserved', ':now': nowIso },
      }),
    )
  } catch (error) {
    if (isConditionalCheckFailure(error)) {
      // The ordinary path for everyone after the first. Not an error.
      console.log(JSON.stringify({ event: 'bootstrap.claim.declined', userName }))
      return { outcome: 'declined' }
    }
    console.error(
      JSON.stringify({
        event: 'bootstrap.claim.error',
        userName,
        errorName: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    throw error
  }

  console.log(JSON.stringify({ event: 'bootstrap.claim.reserved', userName }))
  return { outcome: 'reserved' }
}

/**
 * One `TransactWriteItems`: the workspace, its first admin, the root directory
 * in full, and the `Bootstrap` row moving to `completed`.
 *
 * The root is three rows, not one. A root whose `FileFacet` is missing passes
 * the parent `ConditionCheck` on its `Object` and then fails the child counter
 * update forever, so nothing could ever be created at the top of the tree.
 */
const completeBootstrap = async ({
  userName,
  memberId,
  email,
}: CompleteArgs): Promise<{ outcome: string }> => {
  const nowIso = new Date().toISOString()
  const revisionId = `${ROOT_OBJECT_ID}-initial`
  const rootTitle = 'root'

  try {
    await client.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: table('WORKSPACE_TABLE'),
              Item: {
                workspaceId: WORKSPACE_ID,
                // Named here rather than backfilled later, so a deployment has
                // an identity from its first row onwards.
                workspaceRef: randomUUID(),
                adminCount: 1,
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
                memberId,
                cognitoSub: memberId,
                role: 'admin',
                status: 'active',
                email: email ?? undefined,
                createdAt: nowIso,
                updatedAt: nowIso,
                __typename: 'Member',
              },
              ConditionExpression: 'attribute_not_exists(memberId)',
            },
          },
          {
            Put: {
              TableName: table('OBJECT_TABLE'),
              Item: {
                workspaceId: WORKSPACE_ID,
                objectId: ROOT_OBJECT_ID,
                kind: 'directory',
                title: rootTitle,
                normalizedTitle: normalizeName(rootTitle),
                currentRevisionId: revisionId,
                snippet: '',
                createdByActorId: memberId,
                lastEditedByActorId: memberId,
                createdAt: nowIso,
                updatedAt: nowIso,
                wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID),
                wsUpdatedSk: wsUpdatedSk(nowIso, ROOT_OBJECT_ID),
                kindUpdatedPk: kindUpdatedPk(WORKSPACE_ID, 'directory'),
                kindUpdatedSk: kindUpdatedSk(nowIso, ROOT_OBJECT_ID),
                kindTitlePk: kindTitlePk(WORKSPACE_ID, 'directory'),
                __typename: 'Object',
              },
              ConditionExpression: 'attribute_not_exists(objectId)',
            },
          },
          {
            Put: {
              TableName: table('REVISION_TABLE'),
              Item: {
                workspaceObjectId: workspaceObjectId(WORKSPACE_ID, ROOT_OBJECT_ID),
                revisionId,
                workspaceId: WORKSPACE_ID,
                objectId: ROOT_OBJECT_ID,
                content: '',
                createdByActorId: memberId,
                createdAt: nowIso,
                actorPk: actorPk(WORKSPACE_ID, memberId),
                actorSk: actorSk(nowIso, revisionId),
                __typename: 'ObjectRevision',
              },
              ConditionExpression: 'attribute_not_exists(revisionId)',
            },
          },
          {
            Put: {
              TableName: table('FILE_FACET_TABLE'),
              Item: {
                workspaceId: WORKSPACE_ID,
                objectId: ROOT_OBJECT_ID,
                normalizedName: normalizeName(rootTitle),
                childCount: 0,
                // No `parentObjectId`, and no `parentNamePk/Sk`. Giving the root a
                // parent key would list the root among its own children.
                __typename: 'FileFacet',
              },
              ConditionExpression: 'attribute_not_exists(objectId)',
            },
          },
          {
            Update: {
              TableName: table('BOOTSTRAP_TABLE'),
              Key: { pk: BOOTSTRAP_PK },
              UpdateExpression: 'SET #state = :completed',
              // `claimedBy` is checked here, where it is safe: post confirmation
              // receives the user name from Cognito, not from the client. Without
              // it, a delayed confirmation from a lapsed attempt could complete a
              // reservation that now belongs to somebody else.
              ConditionExpression:
                '#state = :reserved AND expiresAt >= :now AND claimedBy = :claimedBy',
              ExpressionAttributeNames: { '#state': 'state' },
              ExpressionAttributeValues: {
                ':completed': 'completed',
                ':reserved': 'reserved',
                ':now': nowIso,
                ':claimedBy': userName,
              },
            },
          },
        ],
      }),
    )
  } catch (error) {
    if (isConditionalCheckFailure(error)) {
      // The reservation lapsed, or another sign-up completed it. No admin is
      // created, which is the safe outcome.
      console.error(JSON.stringify({ event: 'bootstrap.complete.declined', userName, memberId }))
      return { outcome: 'declined' }
    }
    console.error(
      JSON.stringify({
        event: 'bootstrap.complete.error',
        userName,
        memberId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    throw error
  }

  console.log(JSON.stringify({ event: 'bootstrap.completed', userName, memberId }))
  return { outcome: 'completed' }
}

/**
 * The `Member` row for someone an admin approved with `AdminConfirmSignUp`.
 *
 * The audit record for the approval is written by the mutation the admin
 * called, which is the only place that knows who the actor was.
 */
const createApprovedMember = async ({
  memberId,
  email,
  userName,
}: MemberArgs): Promise<{ outcome: string }> => {
  const nowIso = new Date().toISOString()

  try {
    await client.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            // The member is worthless without the workspace it belongs to, and a
            // completed bootstrap is not by itself proof the row is there.
            ConditionCheck: {
              TableName: table('WORKSPACE_TABLE'),
              Key: { workspaceId: WORKSPACE_ID },
              ConditionExpression: 'attribute_exists(workspaceId)',
            },
          },
          {
            // Deleting the approval is what proves one existed. Cognito's event
            // looks the same for an approved sign-up and for a stale
            // confirmation from a bootstrap claimant whose reservation lapsed;
            // this row is the only thing that separates them, and consuming it
            // here means one approval admits one person, once.
            Delete: {
              TableName: table('APPROVAL_TABLE'),
              Key: { workspaceId: WORKSPACE_ID, username: userName },
              ConditionExpression: 'attribute_exists(username)',
            },
          },
          {
            Put: {
              TableName: table('MEMBER_TABLE'),
              Item: {
                workspaceId: WORKSPACE_ID,
                memberId,
                cognitoSub: memberId,
                role: 'member',
                status: 'active',
                email: email ?? undefined,
                createdAt: nowIso,
                updatedAt: nowIso,
                __typename: 'Member',
              },
              // Idempotence: a repeated call for the same subject writes nothing,
              // and cannot reset a role or revive a banned member.
              ConditionExpression: 'attribute_not_exists(memberId)',
            },
          },
        ],
      }),
    )
  } catch (error) {
    if (isConditionalCheckFailure(error)) {
      // No approval, no workspace, or a member that already exists. In each of
      // those cases nothing is created, and a confirmed user without a `Member`
      // row reaches nothing.
      console.log(JSON.stringify({ event: 'membership.create.declined', memberId, userName }))
      return { outcome: 'noop' }
    }
    console.error(
      JSON.stringify({
        event: 'membership.create.error',
        memberId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    throw error
  }

  console.log(JSON.stringify({ event: 'membership.created', memberId, role: 'member' }))
  return { outcome: 'created' }
}
