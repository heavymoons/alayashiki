/**
 * The two tallies that follow a tag around, kept where more than one function
 * can reach them.
 *
 * They live here rather than beside the writes because the daily sweep changes
 * tags too: burying an upload nobody finished removes its rows, and a count
 * that was not lowered with them says the workspace still uses a word nothing
 * carries. Both are best-effort — a failure is logged and swallowed — which is
 * the behaviour every ordinary write already had, and the reason a purge will
 * need something stronger than this.
 */
import { UpdateCommand } from '@aws-sdk/lib-dynamodb'
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'

import { WORKSPACE_ID } from '../../shared/constants'
import { WEEKS_KEPT, isoWeek, namespaceOf, topicPairs, weekAttribute } from '../../shared/vocabulary'

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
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
): Promise<void> => {
  const before = new Set(topicPairs(beforeTags))
  const after = new Set(topicPairs(afterTags))
  const added = [...after].filter((pair) => !before.has(pair))
  const removed = [...before].filter((pair) => !after.has(pair))
  if (added.length === 0 && removed.length === 0) return

  const bump = (pair: string, delta: number) =>
    client.send(
      new UpdateCommand({
        TableName: table('TAG_PAIR_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, pair },
        UpdateExpression: 'ADD #count :delta SET lastSeenAt = :now, #typename = :type',
        ExpressionAttributeNames: { '#count': 'count', '#typename': '__typename' },
        ExpressionAttributeValues: { ':delta': delta, ':now': now, ':type': 'TagPair' },
      }),
    )

  const results = await Promise.allSettled([
    ...added.map((pair) => bump(pair, 1)),
    ...removed.map((pair) => bump(pair, -1)),
  ])
  const rejected = results.filter((r) => r.status === 'rejected')
  if (rejected.length > 0) {
    console.error(
      JSON.stringify({
        event: 'tagpairs.partial',
        failed: rejected.length,
        reasons: rejected.slice(0, 3).map((r) => {
          const error = (r as PromiseRejectedResult).reason
          return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        }),
      }),
    )
  }
}

export const updateTagStats = async (
  client: DynamoDBDocumentClient,
  added: readonly string[],
  removed: readonly string[],
  now: string,
): Promise<void> => {
  const at = new Date(now)
  const thisWeek = weekAttribute(isoWeek(at))
  // The bucket that falls out of the window as this one enters it. REMOVE on an
  // absent attribute is a no-op, so pruning needs no read.
  const expired = weekAttribute(
    isoWeek(new Date(at.getTime() - WEEKS_KEPT * 7 * 86_400_000)),
  )

  const bump = async (tag: string, delta: number) => {
    await client.send(
      new UpdateCommand({
        TableName: table('TAG_STAT_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, tag },
        // Weekly counts are flat attributes rather than a map: `ADD` creates one
        // that does not exist yet, while a nested path would need the map
        // initialised in a separate write first.
        UpdateExpression:
          'ADD #count :delta, #week :delta SET lastUsedAt = :now, #namespace = :ns,' +
          ' tagNamespacePk = :nsPk, tagNamespaceSk = :nsSk, #typename = :type' +
          (expired === thisWeek ? '' : ' REMOVE #expired'),
        // `__typename` cannot appear in an expression directly: an identifier
        // there has to start with a letter, so it needs a name alias like the
        // reserved words beside it.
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
      }),
    )
  }

  const results = await Promise.allSettled([
    ...added.map((tag) => bump(tag, 1)),
    ...removed.map((tag) => bump(tag, -1)),
  ])
  const rejected = results.filter((r) => r.status === 'rejected')
  if (rejected.length > 0) {
    // The reason matters more than the count: these failures are swallowed, so
    // the log is the only place the cause survives.
    console.error(
      JSON.stringify({
        event: 'tagstats.partial',
        failed: rejected.length,
        added: added.length,
        removed: removed.length,
        reasons: rejected.slice(0, 3).map((r) => {
          const error = (r as PromiseRejectedResult).reason
          return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        }),
      }),
    )
  }
}
