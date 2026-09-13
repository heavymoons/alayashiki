/**
 * How many people this workspace is kept for, counted when somebody asks.
 *
 * No counter is stored. A counter is what you keep when counting is expensive,
 * and what is counted here is the member rows of one partition, once per
 * connection — while a counter would cost three transactions restructured, a
 * backfill of every deployment that already exists, a gate on the writers, and
 * the standing possibility of being wrong. A counter can drift. A count cannot.
 *
 * It lives here rather than in either function because both of the Lambdas that
 * answer with a workspace identity need it and they share no other code: the
 * `workspace` resolver builds one through `identityOf`, and `orient` assembles
 * the same fields again inside `objects`. The client and the table name are
 * arguments for that reason — each caller already has its own — which is the
 * shape `ensureWorkspaceRef` and `backfillFinishedAt` are in.
 */
import { QueryCommand } from '@aws-sdk/lib-dynamodb'
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'

import { MEMBER_COUNT_MAX_PAGES, WORKSPACE_ID } from '../../shared/constants'
import type { MemberCount } from '../../shared/decisions'

/**
 * One page of the count, as DynamoDB answered it.
 *
 * `more` is `LastEvaluatedKey` being present and nothing else. It is not "there
 * are more active members": a page filtered down to nothing still carries one,
 * and that is exactly the case the accumulation has to survive.
 */
export type MemberCountPage = { count: number; more: boolean }

/**
 * What a run of pages adds up to, and whether it reached the end.
 *
 * Separated from the requests so it can be asked directly, because the two
 * things that can go wrong here are both decisions rather than queries: adding
 * up wrongly, and calling an answer final that is not. The second is the
 * dangerous one — `Select: 'COUNT'` with a `FilterExpression` returns the
 * matches *on that page*, so a first page of nothing but banned rows answers
 * `Count = 0` with a key still to follow. Stopping there reports a workspace
 * with nobody in it, and a `personal` workspace that four people read then
 * raises no warning at all.
 *
 * So a page never ends the walk by being empty. Only the absence of a
 * continuation ends it, and running out of pages first is reported as what it
 * is: at least this many.
 */
export const countedOver = (
  pages: readonly MemberCountPage[],
  maxPages: number = MEMBER_COUNT_MAX_PAGES,
): MemberCount => {
  let count = 0
  let read = 0
  for (const page of pages) {
    if (read >= maxPages) return { count, complete: false }
    count += page.count
    read += 1
    if (!page.more) return { count, complete: true }
  }
  return { count, complete: false }
}

/**
 * The active members of this workspace, counted now.
 *
 * Strongly consistent: an approval or a ban that landed a moment ago is the
 * interesting case — somebody is looking at this number *because* the
 * membership changed — and an eventually consistent read is allowed to answer
 * with the workspace as it was.
 *
 * Banned rows are excluded here rather than by whoever renders the number.
 * They are members of nothing: they cannot read, they cannot write, and
 * counting them would say a `personal` workspace is shared with people who
 * were shown the door.
 *
 * A failure answers `undefined`, which means *unknown* — not zero and not one.
 * Every caller of this is on a path that has something else to say: the
 * workspace's identity is worth answering with the count missing, and an
 * `initialize` that failed because a count failed would be an agent unable to
 * connect over a line of prose. The failure is logged rather than swallowed,
 * because nothing else will notice it.
 */
export const countActiveMembers = async (
  client: DynamoDBDocumentClient,
  tableName: string,
): Promise<MemberCount | undefined> => {
  const pages: MemberCountPage[] = []
  try {
    let startKey: Record<string, unknown> | undefined
    for (let page = 0; page < MEMBER_COUNT_MAX_PAGES; page += 1) {
      const { Count, LastEvaluatedKey } = await client.send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: 'workspaceId = :ws',
          // `status` is a reserved word, and a filter rather than a key
          // condition because membership is not indexed by it — there is one
          // partition, and this reads it.
          FilterExpression: '#status = :active',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':ws': WORKSPACE_ID, ':active': 'active' },
          Select: 'COUNT',
          ConsistentRead: true,
          ExclusiveStartKey: startKey,
        }),
      )
      pages.push({ count: Count ?? 0, more: Boolean(LastEvaluatedKey) })
      startKey = LastEvaluatedKey as Record<string, unknown> | undefined
      if (!startKey) break
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'members.count.failed',
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    return undefined
  }

  return countedOver(pages)
}
