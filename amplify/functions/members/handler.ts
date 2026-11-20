import {
  AdminDisableUserCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
} from '@aws-sdk/client-cognito-identity-provider'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'

import {
  MAX_MEMBER_PAGE_SIZE,
  MAX_PENDING_PAGE_SIZE,
  MEMBER_PAGE_SIZE,
  PENDING_PAGE_SIZE,
  WORKSPACE_ID,
} from '../../shared/constants'
import { openCursor, sealCursor } from '../../shared/decisions'
import { newId } from '../../shared/ids'
import { apiKeyMemberPk } from '../../shared/keys'
import { readApplicant } from '../shared/applicant'
import type { VerifiedApplicant } from '../shared/applicant'
import { cancelledGuard } from '../shared/conflict'
import { ensureWorkspaceRef } from '../shared/workspace'

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const cognito = new CognitoIdentityProviderClient({})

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

type Member = { memberId: string; role: string; status: string }

const loadMember = async (memberId: string): Promise<Member | null> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: table('MEMBER_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, memberId },
      ConsistentRead: true,
    }),
  )
  if (!Item) return null
  return { memberId, role: String(Item.role), status: String(Item.status) }
}

/**
 * Administration requires the row to say so, read strongly consistent.
 *
 * The token's group claim is not consulted: a demotion has to take effect
 * immediately, not when the token that carried the old claim expires.
 */
const requireAdmin = async (event: ResolverEvent<unknown>): Promise<Member> => {
  const memberId = event.identity?.sub
  if (!memberId) throw new Error('unauthenticated')
  const member = await loadMember(memberId)
  if (!member || member.status !== 'active') throw new Error('not an active member of this workspace')
  if (member.role !== 'admin') throw new Error('this operation is for administrators')
  return member
}

/** Written in the same transaction as the change it describes, wherever a transaction exists. */
const membershipEvent = (args: {
  actorId: string
  targetMemberId: string
  action: string
  occurredAt: string
}) => ({
  Put: {
    TableName: table('MEMBERSHIP_EVENT_TABLE'),
    Item: {
      workspaceId: WORKSPACE_ID,
      eventSk: `${args.occurredAt}#${newId()}`,
      eventId: newId(),
      occurredAt: args.occurredAt,
      actorId: args.actorId,
      targetMemberId: args.targetMemberId,
      action: args.action,
      __typename: 'MembershipEvent',
    },
  },
})

/**
 * This deployment's ref, resolved once per container.
 *
 * The cursors below are sealed with it, so that one issued by a different
 * alayashiki is refused rather than read as a position in this one. It never
 * changes after the first write; cached at module scope, as the objects
 * function caches it.
 */
let cachedRef: string | undefined
const workspaceRef = async (): Promise<string> => {
  cachedRef ??= await ensureWorkspaceRef(db, table('WORKSPACE_TABLE'))
  return cachedRef
}

/**
 * Opens a cursor for one of the listings here, refusing what that listing did
 * not issue.
 *
 * **An unsealed cursor is refused, not restarted.** `openCursor` restarts on
 * one because older listings did hand out unsealed cursors, and a caller still
 * holding one has done nothing wrong. None of these listings ever issued
 * one, so no honest caller can hold one — and restarting would be worse than
 * wrong here: the screen appends what comes back, so a restart would show the
 * first page a second time beneath itself.
 *
 * **Another listing's cursor is refused too**, told apart by the shape of
 * `k`: `{memberKey}` for the members, `{pendingToken}` for the sign-ups,
 * `{eventKey}` for the membership events, `{auditKey}` for the destructions.
 * All are sealed with the same ref, so the ref alone cannot tell them apart, and
 * any one handed to the wrong listing would otherwise reach DynamoDB or Cognito
 * as a position it never was. Each listing reads only its own key out of `k` and
 * refuses a `k` without it. **The two event lists are told apart by the name
 * alone**: both tables are keyed `(workspaceId, eventSk)`, so their
 * `LastEvaluatedKey`s have the same shape, and a membership event's position
 * would read as a well-formed position among the destructions. Only the name it
 * is sealed under says which table it came from.
 */
const openListingCursor = (
  ref: string,
  cursor: string | null | undefined,
  listing: string,
): Record<string, unknown> | undefined => {
  // Through `openCursor`, so a cursor from a different deployment is refused
  // here exactly as it is by every other listing.
  const opened = openCursor(ref, cursor)
  if (opened.kind === 'none') return undefined
  if (opened.kind === 'legacy') {
    throw new Error(
      `this cursor was not issued by ${listing}; ask again without one to start from the beginning`,
    )
  }
  return typeof opened.k === 'object' && opened.k !== null
    ? (opened.k as Record<string, unknown>)
    : {}
}

const foreignCursor = (listing: string): Error =>
  new Error(`this cursor belongs to a different listing; pass back the one ${listing} gave you`)

type PageArgs = { limit?: number | null; cursor?: string | null }

/**
 * Everyone in the workspace, a page at a time.
 *
 * Ordered by `memberId`, which is a UUID, so the order means nothing; what it
 * promises is that the pages do not overlap and, followed to the end, leave
 * nobody out. **The end is the absence of a cursor and nothing else.** A page
 * that stopped exactly on the last row still carries `LastEvaluatedKey`, and
 * the page after it is empty — deciding the end from how many rows came back
 * would drop the rows of every page that happened to come back short.
 */
const listMembers = async (event: ResolverEvent<PageArgs>) => {
  await requireAdmin(event)
  const limit = Math.min(event.arguments?.limit ?? MEMBER_PAGE_SIZE, MAX_MEMBER_PAGE_SIZE)

  const ref = await workspaceRef()
  const k = openListingCursor(ref, event.arguments?.cursor, 'listMembers')
  const memberKey = k?.memberKey
  if (k && (typeof memberKey !== 'object' || memberKey === null)) {
    throw foreignCursor('listMembers')
  }

  const { Items, LastEvaluatedKey } = await db.send(
    new QueryCommand({
      TableName: table('MEMBER_TABLE'),
      KeyConditionExpression: 'workspaceId = :ws',
      ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
      Limit: limit,
      ExclusiveStartKey: memberKey as Record<string, unknown> | undefined,
    }),
  )

  return {
    items: (Items ?? []).map((item) => ({
      memberId: String(item.memberId),
      email: item.email ? String(item.email) : undefined,
      role: String(item.role),
      status: String(item.status),
      createdAt: String(item.createdAt),
    })),
    cursor: LastEvaluatedKey ? sealCursor(ref, { memberKey: LastEvaluatedKey }) : undefined,
  }
}

/** How many times a `BatchGetItem` is sent before keys it left unread are reported. */
const BATCH_GET_ATTEMPTS = 4

/**
 * Which of these Cognito subjects already have a `Member` row, of any status.
 *
 * At most sixty keys — one `ListUsers` page — so one `BatchGetItem` holds
 * them; what DynamoDB leaves in `UnprocessedKeys` is asked again, with a short
 * wait, a bounded number of times, and then reported rather than dropped: a
 * key left unread would put somebody already admitted, or banned, back in the
 * list.
 */
const admittedAmong = async (subs: string[]): Promise<Set<string>> => {
  const found = new Set<string>()
  const memberTable = table('MEMBER_TABLE')
  let keys: Record<string, unknown>[] = [...new Set(subs)].map((memberId) => ({
    workspaceId: WORKSPACE_ID,
    memberId,
  }))
  for (let attempt = 0; keys.length > 0; attempt += 1) {
    if (attempt >= BATCH_GET_ATTEMPTS) {
      console.error(JSON.stringify({ event: 'membership.pending.unprocessed', keys: keys.length }))
      throw new Error('the member rows could not all be read; ask again')
    }
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt))
    const { Responses, UnprocessedKeys } = await db.send(
      new BatchGetCommand({
        RequestItems: {
          [memberTable]: { Keys: keys, ConsistentRead: true, ProjectionExpression: 'memberId' },
        },
      }),
    )
    for (const item of Responses?.[memberTable] ?? []) found.add(String(item.memberId))
    keys = (UnprocessedKeys?.[memberTable]?.Keys ?? []) as Record<string, unknown>[]
  }
  return found
}

const attributeOf = (
  user: { Attributes?: { Name?: string; Value?: string }[] },
  name: string,
): string | undefined => user.Attributes?.find((attribute) => attribute.Name === name)?.Value ?? undefined

/**
 * Everyone waiting to be let in, a page at a time (#114).
 *
 * The waiting ones are Cognito users in `CONFIRMED` — they confirmed the code
 * Cognito mailed, so they receive mail at the address — with no `Member` row.
 * They can sign in, and reach nothing: every request resolves that row.
 * Unconfirmed sign-ups are not listed at all; their address is unproven, and
 * `approveMember` would refuse them. A user with a row of any status is left
 * out, so a banned member never reappears here.
 *
 * **One `ListUsers` request per call**, with the token that came in passed on
 * and the token that came back handed out, and one `BatchGetItem` for that
 * page's subjects. A page with fewer users than `limit` may still have more
 * behind it — the `Limit` section of the ListUsers API reference says so, and
 * dropping the admitted makes it shorter still, down to empty — which is why
 * only the token decides whether there is a next page.
 */
const listPendingSignUps = async (event: ResolverEvent<PageArgs>) => {
  await requireAdmin(event)
  const limit = Math.min(event.arguments?.limit ?? PENDING_PAGE_SIZE, MAX_PENDING_PAGE_SIZE)

  const ref = await workspaceRef()
  const k = openListingCursor(ref, event.arguments?.cursor, 'listPendingSignUps')
  const pendingToken = k?.pendingToken
  if (k && typeof pendingToken !== 'string') throw foreignCursor('listPendingSignUps')

  const page = await cognito.send(
    new ListUsersCommand({
      UserPoolId: process.env.USER_POOL_ID,
      Filter: 'cognito:user_status = "CONFIRMED"',
      Limit: limit,
      PaginationToken: pendingToken as string | undefined,
    }),
  )

  const users = page.Users ?? []
  const admitted = await admittedAmong(
    users.map((user) => attributeOf(user, 'sub')).filter((sub): sub is string => Boolean(sub)),
  )

  return {
    items: users
      .filter((user) => {
        const sub = attributeOf(user, 'sub')
        return !sub || !admitted.has(sub)
      })
      .map((user) => ({
        username: String(user.Username),
        email: attributeOf(user, 'email'),
        emailVerified: attributeOf(user, 'email_verified') === 'true',
        requestedAt: user.UserCreateDate?.toISOString() ?? undefined,
      })),
    cursor: page.PaginationToken
      ? sealCursor(ref, { pendingToken: page.PaginationToken })
      : undefined,
  }
}

type ApproveArgs = { username: string; email: string }

/**
 * Approval is the `Member` row, written here and nowhere else (#114).
 *
 * Cognito has already had the applicant confirm the code it mailed; that is
 * theirs to do and proves only that they receive mail at the address. This
 * asks Cognito — not a token, not the list the administrator read — whether
 * the user is confirmed, enabled and verified *now*, and whether their address
 * is still the one the administrator was shown. Then one transaction:
 *
 * 0. the approver's own row is still an active admin — so a demotion or a ban
 *    landing meanwhile is serialised with this rather than raced past;
 * 1. the workspace exists;
 * 2. the `Member` row, conditioned on there being none — so a repeat, or two
 *    administrators approving at once, makes one member and cannot revive a
 *    banned one;
 * 3. the membership event, which is the only record of who approved.
 *
 * The guards lead, so `CancellationReasons` can say which one refused.
 */
const approveMember = async (event: ResolverEvent<ApproveArgs>) => {
  const admin = await requireAdmin(event)
  const { username, email } = event.arguments

  let applicant: VerifiedApplicant
  try {
    applicant = await readApplicant(cognito, username)
  } catch (error) {
    console.log(
      JSON.stringify({
        event: 'membership.approve.refused',
        username,
        actorId: admin.memberId,
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    throw error
  }
  if (applicant.email !== email) {
    console.log(
      JSON.stringify({
        event: 'membership.approve.refused',
        username,
        actorId: admin.memberId,
        message: 'address changed',
      }),
    )
    throw new Error(
      'this person’s address is not the one you were shown; it changed since the list was read — reload and check it again',
    )
  }

  const memberId = applicant.sub
  const now = new Date().toISOString()

  try {
    await db.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: table('MEMBER_TABLE'),
              Key: { workspaceId: WORKSPACE_ID, memberId: admin.memberId },
              ConditionExpression: '#role = :admin AND #status = :active',
              ExpressionAttributeNames: { '#role': 'role', '#status': 'status' },
              ExpressionAttributeValues: { ':admin': 'admin', ':active': 'active' },
            },
          },
          {
            ConditionCheck: {
              TableName: table('WORKSPACE_TABLE'),
              Key: { workspaceId: WORKSPACE_ID },
              ConditionExpression: 'attribute_exists(workspaceId)',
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
                email: applicant.email,
                createdAt: now,
                updatedAt: now,
                __typename: 'Member',
              },
              ConditionExpression: 'attribute_not_exists(memberId)',
            },
          },
          membershipEvent({
            actorId: admin.memberId,
            targetMemberId: memberId,
            action: 'approve',
            occurredAt: now,
          }),
        ],
      }),
    )
  } catch (error) {
    const name = error instanceof Error ? error.name : ''
    if (name !== 'TransactionCanceledException') throw error
    const refused = cancelledGuard(error, 3)

    if (refused === 0) {
      console.log(
        JSON.stringify({ event: 'membership.approve.approver_changed', username, actorId: admin.memberId }),
      )
      throw new Error('this operation is for administrators')
    }
    if (refused === 1) {
      console.error(JSON.stringify({ event: 'membership.approve.no_workspace', username }))
      throw new Error('the workspace does not exist')
    }
    if (refused === 2) {
      const existing = await loadMember(memberId)
      if (existing?.status === 'active') {
        // Approved already — a repeat, or another administrator got there
        // first. The same answer, and nothing written twice.
        console.log(
          JSON.stringify({ event: 'membership.approve.already', memberId, actorId: admin.memberId }),
        )
        return { memberId, action: 'approve' }
      }
      console.log(
        JSON.stringify({
          event: 'membership.approve.refused',
          memberId,
          actorId: admin.memberId,
          status: String(existing?.status ?? 'none'),
        }),
      )
      if (existing?.status === 'banned') {
        throw new Error('this person was banned, and approving them again does not let them back in')
      }
    }
    console.error(
      JSON.stringify({
        event: 'membership.approve.conflict',
        username,
        reasons: (error as { CancellationReasons?: { Code?: string }[] }).CancellationReasons?.map(
          (reason) => reason.Code,
        ),
      }),
    )
    throw new Error('the workspace changed while this was being applied; re-read and retry')
  }

  console.log(JSON.stringify({ event: 'membership.approved', memberId, actorId: admin.memberId }))
  return { memberId, action: 'approve' }
}

type RoleArgs = { memberId: string; role: string }

/**
 * Promotion and demotion, with the last administrator protected by a condition
 * rather than a check.
 *
 * Reading the count and then demoting lets two administrators demote each other
 * at the same time and leave the workspace with none. The count is decremented
 * in the same transaction, conditioned on staying above one — and on the target
 * still being an admin, so a repeated call cannot decrement twice.
 */
const setMemberRole = async (event: ResolverEvent<RoleArgs>) => {
  const admin = await requireAdmin(event)
  const { memberId, role } = event.arguments
  if (role !== 'admin' && role !== 'member') throw new Error('role must be admin or member')

  const target = await loadMember(memberId)
  if (!target) throw new Error('no such member')
  if (target.role === role) return { memberId, action: role === 'admin' ? 'promote' : 'demote' }
  if (memberId === admin.memberId && role === 'member') {
    throw new Error('an administrator cannot demote themselves')
  }

  const now = new Date().toISOString()
  const demoting = role === 'member'

  try {
    await db.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: table('MEMBER_TABLE'),
              Key: { workspaceId: WORKSPACE_ID, memberId },
              UpdateExpression: 'SET #role = :role, updatedAt = :now',
              // The target must still hold the role being changed, or a repeated
              // call would move the workspace's admin count twice.
              ConditionExpression: '#role = :from AND #status = :active',
              ExpressionAttributeNames: { '#role': 'role', '#status': 'status' },
              ExpressionAttributeValues: {
                ':role': role,
                ':from': target.role,
                ':now': now,
                ':active': 'active',
              },
            },
          },
          {
            Update: {
              TableName: table('WORKSPACE_TABLE'),
              Key: { workspaceId: WORKSPACE_ID },
              UpdateExpression: 'ADD adminCount :delta',
              ...(demoting
                ? {
                    ConditionExpression: 'adminCount > :one',
                    ExpressionAttributeValues: { ':delta': -1, ':one': 1 },
                  }
                : { ExpressionAttributeValues: { ':delta': 1 } }),
            },
          },
          membershipEvent({
            actorId: admin.memberId,
            targetMemberId: memberId,
            action: demoting ? 'demote' : 'promote',
            occurredAt: now,
          }),
        ],
      }),
    )
  } catch (error) {
    const name = error instanceof Error ? error.name : ''
    if (name === 'TransactionCanceledException') {
      throw new Error(
        demoting
          ? 'this would leave the workspace without an administrator, or the member changed meanwhile'
          : 'the member changed while this was being applied; re-read and retry',
      )
    }
    throw error
  }

  console.log(
    JSON.stringify({ event: 'membership.role', memberId, role, actorId: admin.memberId }),
  )
  return { memberId, action: demoting ? 'demote' : 'promote' }
}

type BanArgs = { memberId: string }

/**
 * How many times a ban reads the role again and asks again.
 *
 * The transaction below is bound to the role it read, so a promote or a demote
 * landing between the read and the write cancels the ban rather than letting it
 * commit against a stale assumption. Nothing about the request has changed when
 * that happens — whoever asked still wants this member banned — so the answer is
 * to read the role again and ask again, not to hand the caller a conflict.
 *
 * The bound is what keeps that from being unbounded. Each attempt costs a read
 * and a transaction, and a role that keeps moving under this one is another
 * administrator working against it rather than a race that settles: three
 * retries cover the interleavings that happen by accident, and a fourth
 * conflict is reported rather than fought.
 */
const BAN_ROLE_RETRIES = 3

/**
 * ① of a ban: the `Member` row marked banned, and the admin count moved with it.
 *
 * The count is decremented only when the row says `admin`, and *that decision is
 * part of the transaction* rather than something read beforehand. It has to be:
 * the decision is made from a read, and between that read and this write the
 * role can be anything. A ban that read `member` and committed after a promote
 * would leave an admin banned and the count still counting them, and
 * `adminCount > 1` — which is the whole of what keeps a workspace from reaching
 * zero administrators — is only as good as the number it compares.
 *
 * Answers with the timestamp it committed under, which ② records on the keys it
 * revokes.
 */
const markBanned = async (actorId: string, memberId: string): Promise<string> => {
  let target = await loadMember(memberId)
  if (!target) throw new Error('no such member')

  for (let attempt = 0; ; attempt += 1) {
    const now = new Date().toISOString()
    const wasAdmin = target.role === 'admin'

    try {
      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: table('MEMBER_TABLE'),
                Key: { workspaceId: WORKSPACE_ID, memberId },
                UpdateExpression: 'SET #status = :banned, updatedAt = :now',
                // The role as well as the status: the count beneath this action
                // is moved, or not moved, on the strength of the role this
                // transaction was built from, so the row has to still hold it.
                ConditionExpression: '#status = :active AND #role = :role',
                ExpressionAttributeNames: { '#status': 'status', '#role': 'role' },
                ExpressionAttributeValues: {
                  ':banned': 'banned',
                  ':active': 'active',
                  ':role': target.role,
                  ':now': now,
                },
              },
            },
            // Banning an admin removes an admin: the same condition that protects
            // the last one applies here too.
            ...(wasAdmin
              ? [
                  {
                    Update: {
                      TableName: table('WORKSPACE_TABLE'),
                      Key: { workspaceId: WORKSPACE_ID },
                      UpdateExpression: 'ADD adminCount :minusOne',
                      ConditionExpression: 'adminCount > :one',
                      ExpressionAttributeValues: { ':minusOne': -1, ':one': 1 },
                    },
                  },
                ]
              : []),
            membershipEvent({
              actorId,
              targetMemberId: memberId,
              action: 'ban',
              occurredAt: now,
            }),
          ],
        }),
      )
      return now
    } catch (error) {
      const name = error instanceof Error ? error.name : ''
      if (name !== 'TransactionCanceledException') throw error

      /*
       * Which action refused decides whether asking again can help, and the two
       * must not be confused. The `Member` update leads the transaction, so
       * `cancelledGuard` names it as 0; anything else is the `adminCount > 1`
       * beneath it, which says this is the last administrator — an answer that
       * does not change however many times it is asked.
       */
      const movedUnderneath = cancelledGuard(error, 1) === 0
      const again =
        movedUnderneath && attempt < BAN_ROLE_RETRIES ? await loadMember(memberId) : null

      // A row that is gone, or already banned, is not a role that moved: there
      // is nothing left for another attempt to do differently.
      if (again && again.status === 'active') {
        console.log(
          JSON.stringify({
            event: 'membership.ban.role_moved',
            memberId,
            from: target.role,
            to: again.role,
            attempt: attempt + 1,
          }),
        )
        target = again
        continue
      }

      throw new Error(
        movedUnderneath
          ? 'the member changed while this was being applied; re-read and retry'
          : 'this would leave the workspace without an administrator, or the member changed meanwhile',
      )
    }
  }
}

/**
 * A ban in three steps, in this order.
 *
 * ① marks the `Member` row banned — the ban takes effect here, because every
 * request resolves that row. ② revokes the member's API keys and ③ disables the
 * Cognito user; both are retryable cleanup. If either fails after ① has landed,
 * the keys that remain authorise nothing.
 */
const banMember = async (event: ResolverEvent<BanArgs>) => {
  const admin = await requireAdmin(event)
  const { memberId } = event.arguments
  if (memberId === admin.memberId) throw new Error('an administrator cannot ban themselves')

  const now = await markBanned(admin.memberId, memberId)

  // ② and ③: retryable cleanup, logged rather than allowed to undo ①.
  const revoked = await revokeKeysOf(memberId, now)
  try {
    await cognito.send(
      new AdminDisableUserCommand({ UserPoolId: process.env.USER_POOL_ID, Username: memberId }),
    )
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'membership.ban.disable_failed',
        memberId,
        message: error instanceof Error ? error.message : String(error),
      }),
    )
  }

  console.log(
    JSON.stringify({ event: 'membership.banned', memberId, revokedKeys: revoked, actorId: admin.memberId }),
  )
  return { memberId, action: 'ban' }
}

/** Idempotent: a key already revoked stays as it was. */
const revokeKeysOf = async (memberId: string, now: string): Promise<number> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: table('API_KEY_TABLE'),
      IndexName: 'byMemberCreated',
      KeyConditionExpression: 'apiKeyMemberPk = :pk',
      ExpressionAttributeValues: { ':pk': apiKeyMemberPk(WORKSPACE_ID, memberId) },
    }),
  )

  let revoked = 0
  for (const item of Items ?? []) {
    if (item.revokedAt) continue
    try {
      await db.send(
        new UpdateCommand({
          TableName: table('API_KEY_TABLE'),
          Key: { tokenHash: String(item.tokenHash) },
          UpdateExpression: 'SET revokedAt = :now',
          ExpressionAttributeValues: { ':now': now },
        }),
      )
      revoked += 1
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'membership.ban.revoke_failed',
          keyId: String(item.keyId),
          message: error instanceof Error ? error.message : String(error),
        }),
      )
    }
  }
  return revoked
}

/**
 * Every membership change, newest first, a page at a time.
 *
 * Without somewhere to show it, "who banned whom" is not visible as a product;
 * and a record that stops partway without saying so cannot tell "this did not
 * happen" from "this is not on the screen". So the page carries a cursor, sealed
 * as `{eventKey}` so that none of the other listings' cursors is read as a
 * position here.
 *
 * **The end is the absence of a cursor and nothing else.** A page that stopped
 * exactly on the oldest row still carries `LastEvaluatedKey`, and the page after
 * it is empty — deciding the end from how many rows came back would drop the
 * rows of every page that happened to come back short.
 */
const listMembershipEvents = async (event: ResolverEvent<PageArgs>) => {
  await requireAdmin(event)
  const limit = Math.min(event.arguments?.limit ?? 50, 100)

  const ref = await workspaceRef()
  const k = openListingCursor(ref, event.arguments?.cursor, 'listMembershipEvents')
  const eventKey = k?.eventKey
  if (k && (typeof eventKey !== 'object' || eventKey === null)) {
    throw foreignCursor('listMembershipEvents')
  }

  const { Items, LastEvaluatedKey } = await db.send(
    new QueryCommand({
      TableName: table('MEMBERSHIP_EVENT_TABLE'),
      KeyConditionExpression: 'workspaceId = :ws',
      ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
      ScanIndexForward: false,
      Limit: limit,
      ExclusiveStartKey: eventKey as Record<string, unknown> | undefined,
    }),
  )

  return {
    items: (Items ?? []).map((item) => ({
      occurredAt: String(item.occurredAt),
      actorId: String(item.actorId),
      targetMemberId: String(item.targetMemberId),
      action: String(item.action),
    })),
    cursor: LastEvaluatedKey ? sealCursor(ref, { eventKey: LastEvaluatedKey }) : undefined,
  }
}

/**
 * What has been destroyed here, read the way membership changes are read.
 *
 * The same shape as `listMembershipEvents` above — the same `requireAdmin`, the
 * same newest-first query, the same `limit` ceiling — because it answers the
 * same kind of question and one screen asks both. A second idiom for that is
 * how two answers to one question drift apart. The same cursor too, sealed as
 * `{auditKey}` rather than `{eventKey}`: the two tables share a key shape, so
 * the name is the only thing that keeps a membership event's position from being
 * read as one here, or this one's there.
 *
 * **The end is the absence of a cursor and nothing else.** A page that stopped
 * exactly on the oldest row still carries `LastEvaluatedKey`, and the page after
 * it is empty — deciding the end from how many rows came back would drop the
 * rows of every page that happened to come back short.
 *
 * **Read-only, and read-only at the grant.** The canon says the record of a
 * purge cannot itself be purged; this function holds `grantReadData` on the
 * table, so that is enforced by IAM rather than by nobody having written the
 * call that would delete a row.
 */
const listAuditEvents = async (event: ResolverEvent<PageArgs>) => {
  await requireAdmin(event)
  const limit = Math.min(event.arguments?.limit ?? 50, 100)

  const ref = await workspaceRef()
  const k = openListingCursor(ref, event.arguments?.cursor, 'listAuditEvents')
  const auditKey = k?.auditKey
  if (k && (typeof auditKey !== 'object' || auditKey === null)) {
    throw foreignCursor('listAuditEvents')
  }

  const { Items, LastEvaluatedKey } = await db.send(
    new QueryCommand({
      TableName: table('AUDIT_EVENT_TABLE'),
      KeyConditionExpression: 'workspaceId = :ws',
      ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
      ScanIndexForward: false,
      Limit: limit,
      ExclusiveStartKey: auditKey as Record<string, unknown> | undefined,
    }),
  )

  return {
    items: (Items ?? []).map((item) => ({
      occurredAt: String(item.occurredAt),
      actorId: String(item.actorId),
      action: String(item.action),
      objectId: item.objectId ? String(item.objectId) : undefined,
      jobId: item.jobId ? String(item.jobId) : undefined,
    })),
    cursor: LastEvaluatedKey ? sealCursor(ref, { auditKey: LastEvaluatedKey }) : undefined,
  }
}

export const handler = async (event: ResolverEvent<never>) => {
  switch (event.fieldName) {
    case 'listMembers':
      return listMembers(event as unknown as ResolverEvent<PageArgs>)
    case 'listPendingSignUps':
      return listPendingSignUps(event as unknown as ResolverEvent<PageArgs>)
    case 'approveMember':
      return approveMember(event as unknown as ResolverEvent<ApproveArgs>)
    case 'setMemberRole':
      return setMemberRole(event as unknown as ResolverEvent<RoleArgs>)
    case 'banMember':
      return banMember(event as unknown as ResolverEvent<BanArgs>)
    case 'listMembershipEvents':
      return listMembershipEvents(event as unknown as ResolverEvent<PageArgs>)
    case 'listAuditEvents':
      return listAuditEvents(event as unknown as ResolverEvent<PageArgs>)
    default:
      throw new Error(`unsupported field ${event.fieldName}`)
  }
}
