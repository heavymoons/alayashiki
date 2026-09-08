/**
 * Whether the rows laid down before `ObjectBlob` existed have caught up.
 *
 * Two callers ask it, for the same reason and with the same consequence if the
 * answer is wrong. The sweep for ownerless `committed/` versions deletes bytes
 * nothing names, and a purge destroys what an object's revisions named by
 * walking the relation — so both are acting on an *absence*, and an absence is
 * only evidence once everything that should have written a row has done so.
 * Before the backfill, a file stored when nothing wrote these rows names
 * nothing: the sweep would leave its bytes for ever, and the purge would read
 * zero and finish with them still in the bucket.
 *
 * It lives here rather than in either function because it is one decision. Two
 * spellings of "has the backfill settled" is the shape of a bug fixed in one of
 * them, and this one is not a rounding error: the two disagreeing means the
 * gate is open for a purge and shut for the sweep, or the other way round.
 */
import { GetCommand } from '@aws-sdk/lib-dynamodb'
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'

import { BACKFILL_COMPLETE_PHASE } from '../../shared/constants'

/**
 * When the backfill said it was finished, if it has.
 *
 * Read strongly consistent and never cached: a sweeper that had been running
 * for a week would otherwise still be acting on what was true when it started.
 *
 * The moment is returned rather than a yes, because the flag is not usable the
 * instant it goes up — see `backfillHasSettled`.
 */
export const backfillFinishedAt = async (
  client: DynamoDBDocumentClient,
  tableName: string,
): Promise<string | undefined> => {
  const { Item } = await client.send(
    new GetCommand({
      TableName: tableName,
      Key: { phase: BACKFILL_COMPLETE_PHASE },
      ConsistentRead: true,
    }),
  )
  return Item?.finishedAt ? String(Item.finishedAt) : undefined
}

/**
 * Whether that moment is old enough to be acted on.
 *
 * Not "is the flag up". The backfill verifies against the base table and raises
 * the flag the moment that agrees, while the rows it wrote seconds earlier may
 * not be in the index a reader asks — and those rows name exactly the keys
 * nothing else does. So the flag has to have stood for the same grace period
 * the callers apply to everything else, which is what `cutoff` carries.
 */
export const backfillHasSettled = (finishedAt: string | undefined, cutoff: string): boolean =>
  finishedAt !== undefined && finishedAt <= cutoff
