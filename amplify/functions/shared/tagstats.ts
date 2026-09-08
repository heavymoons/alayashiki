/**
 * The two tallies that follow a tag around, kept where more than one function
 * can reach them.
 *
 * They live here rather than beside the writes because the daily sweep changes
 * tags too: burying an upload nobody finished removes its rows, and a count
 * that was not lowered with them says the workspace still uses a word nothing
 * carries.
 *
 * The two functions are best-effort — a failure is logged and swallowed, and a
 * count that reaches zero keeps its row. That is what a create or an edit gets,
 * where the cost of being exact is two transaction actions per tag against a
 * budget already spent. **Deletion no longer comes here**: it is the case where
 * the counts are certain to be wrong and the rows certain to be dead, and it
 * goes through `cleanup.ts`, which records what it owes and can be resumed. The
 * expression builders below are shared with it, so both spell the same
 * arithmetic.
 *
 * **They are best-effort and they are fenced, which are not the same thing.**
 * These writes run *after* the transaction that ordered them, so one can still
 * be on its way when something else changes the object it belongs to. For an
 * ordinary delete that is harmless by construction: the cleanup leaves the row
 * with a negative in it, and the late add is what that negative is waiting for.
 * A purge cannot be absorbed that way — what it destroys is the tag *string*,
 * and the string is in the row's key, so the row has to go and a late add would
 * write the secret straight back. Hence the fence, and hence its shape: the
 * condition is about the object and the write is about a tally, two different
 * items, so the only place the two can be decided together is one
 * `TransactWriteItems` carrying a `ConditionCheck` beside the corrections.
 */
import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb'
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb'

import { TALLY_CHUNK_ITEMS, WORKSPACE_ID } from '../../shared/constants'
import { WEEKS_KEPT, isoWeek, namespaceOf, topicPairs, weekAttribute } from '../../shared/vocabulary'

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

type Action = NonNullable<TransactWriteCommandInput['TransactItems']>[number]

/**
 * Which object these corrections are owed by, so a purge of it can refuse them.
 *
 * Stated rather than defaulted. A caller with one object names it; a caller
 * with none says why in a sentence, and there is exactly one of those — so a
 * new caller has to decide rather than inherit whichever answer was easier to
 * type.
 */
export type TallyFence = { objectId: string } | { unfenced: string }

/**
 * The condition that makes a tally write refusable, as an action.
 *
 * `attribute_not_exists(purgeState)` and not `attribute_not_exists(deletedAt)`,
 * and the difference is the whole point: an ordinary delete *must* let a late
 * add land, because the negative left behind is what cancels it. Only a purge
 * needs the write stopped, so only a purge's mark is asked about.
 *
 * An object that is not there satisfies it, which is what keeps every other
 * caller behaving exactly as it did.
 */
const fenceActions = (fence: TallyFence): Action[] =>
  'objectId' in fence
    ? [
        {
          ConditionCheck: {
            TableName: table('OBJECT_TABLE'),
            Key: { workspaceId: WORKSPACE_ID, objectId: fence.objectId },
            ConditionExpression: 'attribute_not_exists(purgeState)',
          },
        },
      ]
    : []

/**
 * Sends the corrections in fenced batches, and reports what did not land.
 *
 * Best-effort as before: a write that succeeded is never reported as failed
 * because a counter could not be nudged. What changed is the unit — a chunk
 * rather than a single row — so a cancelled transaction loses its whole chunk,
 * which is why the chunk is small.
 *
 * **Two things a later reader should not assume from the fence being here.**
 * A bare `ADD` collided with nothing; a transaction collides with every other
 * transaction touching the same tally row, which now includes the cleanup
 * worker's own corrections and every other write's tally — so
 * `TransactionConflict` is a more ordinary outcome than it was, and it is
 * swallowed exactly as a failed `ADD` was. And the fence is per chunk rather
 * than per call: these go out together, so a purge landing between two of them
 * refuses the rest and lets the first land. Neither puts a tag string back —
 * what lands is accounted for by the job, and what does not leaves a count one
 * short that goes negative and is removed with the row — but both mean the
 * ledger a purge's vocabulary phase reads is *not* guaranteed exact by the
 * existence of this fence. It stops the strings coming back; it does not make
 * the counts right.
 */
const applyTally = async (
  client: DynamoDBDocumentClient,
  corrections: readonly Action[],
  fence: TallyFence,
  report: (failed: number, reasons: string[]) => void,
): Promise<void> => {
  if (corrections.length === 0) return
  const guard = fenceActions(fence)

  const chunks: Action[][] = []
  for (let from = 0; from < corrections.length; from += TALLY_CHUNK_ITEMS) {
    chunks.push([...guard, ...corrections.slice(from, from + TALLY_CHUNK_ITEMS)])
  }

  const results = await Promise.allSettled(
    chunks.map((TransactItems) => client.send(new TransactWriteCommand({ TransactItems }))),
  )
  const rejected = results.filter((r) => r.status === 'rejected')
  if (rejected.length > 0) {
    report(
      rejected.length,
      rejected.slice(0, 3).map((r) => {
        const error = (r as PromiseRejectedResult).reason
        return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      }),
    )
  }
}

/** What an `Update` needs beyond the table and the key. */
export type Delta = {
  UpdateExpression: string
  ExpressionAttributeNames: Record<string, string>
  ExpressionAttributeValues: Record<string, unknown>
}

/**
 * Moving a pair's count, as an expression rather than as a call.
 *
 * The cleanup worker makes the same change inside a transaction, where a
 * command object is no use to it. Written once and shared, because two spellings
 * of one arithmetic is the shape of a bug that gets fixed in one of them: the
 * row this creates carries `__typename` and `lastSeenAt`, and a second copy
 * that forgot either would leave rows the first would not recognise.
 */
export const tagPairDelta = (delta: number, now: string): Delta => ({
  UpdateExpression: 'ADD #count :delta SET lastSeenAt = :now, #typename = :type',
  ExpressionAttributeNames: { '#count': 'count', '#typename': '__typename' },
  ExpressionAttributeValues: { ':delta': delta, ':now': now, ':type': 'TagPair' },
})

/**
 * Moving a tag's count and this week's bucket, as an expression.
 *
 * The week is the run's own, not the tag's last use, which is what keeps the
 * buckets finite: a horizon that moved with the data would leave one attribute
 * per week the workspace has ever seen. `REMOVE` on an attribute that is not
 * there is a no-op, so pruning the bucket falling out of the window needs no
 * read.
 */
export const tagStatDelta = (tag: string, delta: number, now: string): Delta => {
  const at = new Date(now)
  const thisWeek = weekAttribute(isoWeek(at))
  const expired = weekAttribute(isoWeek(new Date(at.getTime() - WEEKS_KEPT * 7 * 86_400_000)))

  return {
    // Weekly counts are flat attributes rather than a map: `ADD` creates one
    // that does not exist yet, while a nested path would need the map
    // initialised in a separate write first.
    UpdateExpression:
      'ADD #count :delta, #week :delta SET lastUsedAt = :now, #namespace = :ns,' +
      ' tagNamespacePk = :nsPk, tagNamespaceSk = :nsSk, #typename = :type' +
      (expired === thisWeek ? '' : ' REMOVE #expired'),
    // `__typename` cannot appear in an expression directly: an identifier there
    // has to start with a letter, so it needs a name alias like the reserved
    // words beside it.
    ExpressionAttributeNames: {
      '#count': 'count',
      '#namespace': 'namespace',
      '#typename': '__typename',
      '#week': thisWeek,
      ...(expired === thisWeek ? {} : { '#expired': expired }),
    },
    ExpressionAttributeValues: {
      ':delta': delta,
      ':now': now,
      ':ns': namespaceOf(tag),
      ':nsPk': `WS#${WORKSPACE_ID}#NS#${namespaceOf(tag)}`,
      ':nsSk': `${now}#${tag}`,
      ':type': 'TagStat',
    },
  }
}

/**
 * How many objects currently carry both of these subjects.
 *
 * Counted as a difference, not an occurrence. The alternative — a tally of
 * times two topics were seen together — reads well until something divides it
 * by a tag count, which is a number of objects: adding a third topic would
 * re-count a pair that already existed, removing one would leave it standing,
 * and redundancy would find tags that "never appear alone" because the
 * numerator had been counting something else.
 *
 * So a pair rises when a write forms it and falls when a write breaks it, and
 * every path that changes tags goes through here — including deletion, which
 * breaks every pair an object held.
 */
export const bumpTagPairs = async (
  client: DynamoDBDocumentClient,
  beforeTags: readonly string[],
  afterTags: readonly string[],
  now: string,
  fence: TallyFence,
): Promise<void> => {
  const before = new Set(topicPairs(beforeTags))
  const after = new Set(topicPairs(afterTags))
  const added = [...after].filter((pair) => !before.has(pair))
  const removed = [...before].filter((pair) => !after.has(pair))
  if (added.length === 0 && removed.length === 0) return

  const bump = (pair: string, delta: number): Action => ({
    Update: {
      TableName: table('TAG_PAIR_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, pair },
      ...tagPairDelta(delta, now),
    },
  })

  await applyTally(
    client,
    [...added.map((pair) => bump(pair, 1)), ...removed.map((pair) => bump(pair, -1))],
    fence,
    (failed, reasons) => {
      console.error(JSON.stringify({ event: 'tagpairs.partial', failed, reasons }))
    },
  )
}

export const updateTagStats = async (
  client: DynamoDBDocumentClient,
  added: readonly string[],
  removed: readonly string[],
  now: string,
  fence: TallyFence,
): Promise<void> => {
  const bump = (tag: string, delta: number): Action => ({
    Update: {
      TableName: table('TAG_STAT_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, tag },
      ...tagStatDelta(tag, delta, now),
    },
  })

  await applyTally(
    client,
    [...added.map((tag) => bump(tag, 1)), ...removed.map((tag) => bump(tag, -1))],
    fence,
    (failed, reasons) => {
      // The reason matters more than the count: these failures are swallowed,
      // so the log is the only place the cause survives.
      console.error(
        JSON.stringify({
          event: 'tagstats.partial',
          failed,
          added: added.length,
          removed: removed.length,
          reasons,
        }),
      )
    },
  )
}
