import { createHash } from 'node:crypto'

import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'

import {
  ACTIVE_ORDER_FILLED,
  ACTIVE_ORDER_PLACE,
  KEYWORD_RECOUNT_GRACE_MS,
  KEYWORD_RECOUNT_PLACE,
  PAGE_STATUSES,
  PAGE_TYPES,
  WORKSPACE_ID,
  WRITE_REQUEST_TIMEOUT_SECONDS,
} from '../../shared/constants'
import { isItemCollision, retryingCollisions } from '../shared/conflict'
import { PageRefusal, convergeKeywords, importGate, settleKeywordStat } from '../shared/pages'
import { ISSUE_KEYWORD, indexPendingPk, keywordPk, pageTypeActiveSk, pageTypeStatusPk } from '../../shared/keys'

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}))

/**
 * A keyword as a log line names it (#231): the first twelve hex digits of its
 * SHA-256, never the name.
 *
 * A keyword is a page's title or a link in its body, and a log is kept for a
 * month where no purge reaches; a page purged after its name was logged would
 * leave the name there. The hash still says that two lines are about the same
 * keyword, and whoever knows a name can find its lines. Lines written before
 * this name the keyword as they did.
 */
export const keywordHash = (keyword: string): string => createHash('sha256').update(keyword).digest('hex').slice(0, 12)

/**
 * How the invocation is divided, and why it is divided by time.
 *
 * Both passes drain a work list, and nothing caps how long a list is. A cap
 * counted in rows looks like a bound and is not one — it bounds neither the
 * time a run spends nor the backlog it leaves. So each pass gets a share of the
 * clock, named here rather than left to fall out of the order they run in, and
 * the shares sum to less than the run's, so a pass can never eat the share of
 * the one behind it.
 *
 * What is *not* guaranteed is the boundary to the millisecond: a pass checks
 * the clock between rows, and one row can run past it. The overshoot is one
 * row, and the headroom below is what absorbs it.
 *
 * The passes that swept the old model's bytes, tallies and tasks are gone with
 * it (#159); these are the ones the wiki needs.
 */
const RUN_BUDGET_MS = 260 * 1000

/**
 * Pages whose keyword rows were left behind by a writer that did not finish
 * catching them up. Usually none: every write catches up in its own request,
 * and only one that died, or ran into an import, leaves a page here. Each is a
 * query and a transaction or three, so ten seconds is a great many of them —
 * and the sum above stays under the run's.
 */
const PAGE_INDEX_BUDGET_MS = 10 * 1000
/**
 * How long a page has to have been waiting before the sweep takes its catch-up
 * over: the longest the request that wrote it can still be doing it itself.
 * Not a correctness bound — two catch-ups of one page are safe, since both
 * work from the rows that are there and each batch is refused whole once the
 * page has moved on — but there is no point racing a writer that is about to
 * finish.
 */
const PAGE_INDEX_GRACE_MS = WRITE_REQUEST_TIMEOUT_SECONDS * 1000
/**
 * The keyword tallies counted again against their rows. A partition read in
 * key order and one count per keyword, with a place kept between runs, so a
 * run that does not reach the end loses nothing but the hour.
 */
const KEYWORD_RECOUNT_BUDGET_MS = 10 * 1000

/**
 * The pages written before #266 given their place in `byTypeActive`. Once,
 * after the deploy that adds the index — every write since carries the key —
 * and then nothing but one read of the mark per run. A page is one update, so
 * thirty seconds is thousands of them; a workspace larger than that finishes
 * over a few runs, and the `active` list reads its fallback until it has.
 */
const ACTIVE_ORDER_BUDGET_MS = 30 * 1000

/** One query's worth of work list. Not a cap on the run — the run is capped by the clock. */
const WORK_PAGE = 200

/**
 * One row's failure, written down and counted instead of ending its pass.
 *
 * Every pass here drains a work list, and a list is not a transaction: a row
 * that cannot be settled — a transaction cancelled by something no condition
 * here anticipates — used to
 * end the invocation and take every row behind it with it. On an hourly
 * schedule that is not a delay but a stop: the same row comes back first next
 * hour and fails again, and the rest of the list is never reached.
 *
 * **There is deliberately no persisted attempt counter on a row.** One would
 * need a new attribute or a new table, and nothing here would read it: every
 * list is finite, a row this skips is skipped in key or deadline order rather
 * than ahead of the others, and the rows behind it are reached in the same
 * invocation. What the original complaint actually asked for is that later rows
 * and later passes make progress, and that is what this gives. A row failing
 * for ever is visible — this line and the alarm on it are what make it so —
 * which is the half that was missing. A counter is what to add if "visible for
 * ever" turns out not to be enough, not before.
 */
const rowFailed = (pass: string, row: Record<string, string>, error: unknown): void => {
  console.error(
    JSON.stringify({
      event: 'reconcile.row_failed',
      pass,
      ...row,
      error: error instanceof Error ? error.name : 'Error',
      message: error instanceof Error ? error.message : String(error),
    }),
  )
}

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

/**
 * Pages whose keyword index never caught up with their current revision.
 *
 * A write brings its page's `PageKeyword` rows up to date straight after its
 * transaction, in the same request. If that request died, or an import held
 * the workspace, the page stays in `byIndexPending` — the transaction that
 * committed the revision put it there — and this is where it is found.
 *
 * The catch-up is the same one the writer runs, told to follow a newer
 * revision rather than stop at one: here nobody else may be coming. A page it
 * could not finish stays in the index and is counted, and a page of nothing
 * but those ends the pass rather than being read again until the budget is
 * gone.
 */
export const collectPendingIndexes = async (
  cutoff: string,
  deadline: number,
): Promise<{ indexed: number; rowsFailed: number; drained: boolean }> => {
  let indexed = 0
  let rowsFailed = 0
  /*
   * One look at the import hold, shared by every page of the pass and asked
   * again whenever it is older than `IMPORT_CHECK_FRESH_MS`. The pass can run
   * far longer than a request, and the fence is sound only for a transaction
   * sent within a writer's life of a look that saw no hold (#121) — so the
   * catch-up asks the gate before every batch, and the gate reads again once
   * its last look is too old to vouch for one.
   */
  const gate = importGate(db)

  for (;;) {
    const { Items } = await db.send(
      new QueryCommand({
        TableName: table('PAGE_TABLE'),
        IndexName: 'byIndexPending',
        // `~` sorts after `#`, so every page that began waiting at or before
        // the cutoff, whatever its id.
        KeyConditionExpression: 'indexPendingPk = :pk AND indexPendingSk <= :cutoff',
        ExpressionAttributeValues: {
          ':pk': indexPendingPk(WORKSPACE_ID),
          ':cutoff': `${cutoff}~`,
        },
        Limit: WORK_PAGE,
      }),
    )
    const page = (Items ?? []).map((item) => String(item.pageId))
    if (page.length === 0) break
    let taken = 0

    for (const pageId of page) {
      try {
        const result = await convergeKeywords(db, pageId, { attempts: 3, followNewer: true, gate })
        if (result.outcome === 'indexed' || result.outcome === 'missing') {
          indexed += 1
          taken += 1
          console.log(
            JSON.stringify({
              event: 'reconcile.page_indexed',
              pageId,
              added: result.added.length,
              removed: result.removed.length,
            }),
          )
        } else {
          rowsFailed += 1
          rowFailed('pages', { pageId }, new Error(`the catch-up ended ${result.outcome}`))
        }
      } catch (error) {
        rowsFailed += 1
        rowFailed('pages', { pageId }, error)
      }
      if (Date.now() >= deadline) return { indexed, rowsFailed, drained: false }
    }

    if (taken === 0) break
  }

  return { indexed, rowsFailed, drained: true }
}

/**
 * Where the keyword recount carries on from (`KEYWORD_RECOUNT_PLACE`, on the
 * `Workspace` row). Both writes name that attribute and nothing else, are
 * conditioned on the row existing so neither can create one, and are never a
 * `PutItem`: the row also holds `adminCount` and the transfer hold, which the
 * sweep must never write — and `backend.ts` grants it no more than this.
 */
const readKeywordRecountPlace = async (): Promise<string | undefined> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: table('WORKSPACE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID },
      ProjectionExpression: '#place',
      ExpressionAttributeNames: { '#place': KEYWORD_RECOUNT_PLACE },
      ConsistentRead: true,
    }),
  )
  const place = Item?.[KEYWORD_RECOUNT_PLACE]
  return typeof place === 'string' && place ? place : undefined
}

/** `SET` the place to `keyword`, or `REMOVE` it when there is none. */
const writeKeywordRecountPlace = async (keyword: string | undefined): Promise<void> => {
  try {
    await retryingCollisions('keep the keyword recount place', isItemCollision, () =>
      db.send(
        new UpdateCommand({
          TableName: table('WORKSPACE_TABLE'),
          Key: { workspaceId: WORKSPACE_ID },
          UpdateExpression: keyword === undefined ? 'REMOVE #place' : 'SET #place = :place',
          ConditionExpression: 'attribute_exists(workspaceId)',
          ExpressionAttributeNames: { '#place': KEYWORD_RECOUNT_PLACE },
          ...(keyword === undefined ? {} : { ExpressionAttributeValues: { ':place': keyword } }),
          // Said rather than left to the default: the grant requires it to be one
          // that hands back nothing but what this names.
          ReturnValues: 'NONE',
        }),
      ),
    )
  } catch (error) {
    // No workspace row: nothing to keep the place on, and nothing to create.
    // The tallies this run looked at are done; the next run starts from the top.
    if (error instanceof Error && error.name === 'ConditionalCheckFailedException') {
      console.error(
        JSON.stringify({ event: 'reconcile.keyword_place_unkept', keywordHash: keyword === undefined ? null : keywordHash(keyword) }),
      )
      return
    }
    throw error
  }
}

/** How many `PageKeyword` rows name a keyword, counted on `byKeyword`. */
const keywordRowCount = async (keyword: string): Promise<number> => {
  let count = 0
  let start: Record<string, unknown> | undefined
  do {
    const page = await db.send(
      new QueryCommand({
        TableName: table('PAGE_KEYWORD_TABLE'),
        IndexName: 'byKeyword',
        KeyConditionExpression: 'keywordPk = :pk',
        ExpressionAttributeValues: { ':pk': keywordPk(WORKSPACE_ID, keyword) },
        Select: 'COUNT',
        ...(start ? { ExclusiveStartKey: start } : {}),
      }),
    )
    count += page.Count ?? 0
    start = page.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (start)
  return count
}

/**
 * The `KeywordStat` counts, counted again against the rows they count (#121).
 *
 * A count moves after its rows, best-effort, so it can be lost — an add that
 * collided with a rename's transaction, a request killed between its catch-up
 * and its tally — and nothing else would ever notice. A count too high keeps a
 * keyword in the vocabulary and in `WantedPages` after the last link to it is
 * gone; one too low can take a keyword out while it is still linked.
 *
 * **Never corrected on one look.** A count that differs from its rows may only
 * be waiting for an add still on its way, and writing the rows' number over it
 * would then count that add twice when it lands. So a disagreement is first
 * written down on the row — how many rows, the row's `version`, and when —
 * conditioned on that `version` and without moving it. A later run corrects
 * only if all three still hold:
 *
 * - the look is older than `cutoff`, which is `KEYWORD_RECOUNT_GRACE_MS` ago:
 *   longer than anything that adds to a count can live, the sweep included;
 * - the `version` is the one the look saw, so nothing has moved the count
 *   since — and after that long, nothing that was on its way then is coming;
 * - the rows number the same again, so they had settled too.
 *
 * The correction sets the count, moves `version` on — conditioned on the one
 * it read, so a tally landing in between wins and the next run looks again —
 * and then settles `byWanted` and `byRecentUse` exactly as a tally does.
 *
 * `#12` is not vocabulary and has no row here (#118 §8-5); a row of that shape
 * is passed over rather than counted, so this can never give one a count. And
 * every write here requires the row to exist, so none of them creates one.
 *
 * The rows are counted on `byKeyword`, which is eventually consistent. That
 * is one more reason for two looks, not a hole in them: an index that lags
 * shows fewer rows than there are, never a count that moved without
 * `version` moving.
 *
 * **A run carries on where the last one stopped.** A run that runs out of time
 * keeps the last keyword it finished in `KEYWORD_RECOUNT_PLACE` and says so —
 * `drained: false`, `keywordsDrained` in `reconcile.finished`; the next run
 * starts after it, and the one that reaches the end takes the place away, so
 * the run after that starts from the top again. Without it, a vocabulary larger
 * than one share would have every run start from the top and the keywords late
 * in key order never looked at. The place is a key, not a row: a keyword
 * deleted since is still a place to start after, and one added before it is
 * reached the next time round.
 *
 * Exported so a test can hand it a clock, a cutoff and a deadline of its own,
 * since the boundaries worth pinning are otherwise only reachable by waiting.
 */
export const recountKeywordStats = async (
  now: string,
  cutoff: string,
  deadline: number,
): Promise<{ examined: number; observed: number; corrected: number; rowsFailed: number; drained: boolean }> => {
  let examined = 0
  let observed = 0
  let corrected = 0
  let rowsFailed = 0

  const from = await readKeywordRecountPlace()
  let startKey: Record<string, unknown> | undefined = from
    ? { workspaceId: WORKSPACE_ID, keyword: from }
    : undefined
  let suspended = false

  do {
    const page = await db.send(
      new QueryCommand({
        TableName: table('KEYWORD_STAT_TABLE'),
        KeyConditionExpression: 'workspaceId = :ws',
        ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
        ExclusiveStartKey: startKey,
        Limit: WORK_PAGE,
      }),
    )

    for (const row of page.Items ?? []) {
      const keyword = String(row.keyword)
      examined += 1
      try {
        if (!ISSUE_KEYWORD.test(keyword)) {
          const outcome = await recountOne(row, now, cutoff)
          if (outcome === 'observed') observed += 1
          if (outcome === 'corrected') corrected += 1
        }
      } catch (error) {
        rowsFailed += 1
        rowFailed('keywords', { keywordHash: keywordHash(keyword) }, error)
      }

      // After the row, so a run with any budget at all advances by one.
      if (Date.now() >= deadline) {
        await writeKeywordRecountPlace(keyword)
        suspended = true
        break
      }
    }

    startKey = suspended ? undefined : (page.LastEvaluatedKey as Record<string, unknown> | undefined)
  } while (startKey)

  if (!suspended && from) await writeKeywordRecountPlace(undefined)
  return { examined, observed, corrected, rowsFailed, drained: !suspended }
}

/**
 * One row of the recount: leave it, write down what was seen, or correct it.
 *
 * Every write is conditioned on the `version` the row was read at and on the
 * row existing, and a write refused by either is passed over — a tally landed
 * in between, and the next run looks at the row afresh.
 */
const recountOne = async (
  row: Record<string, unknown>,
  now: string,
  cutoff: string,
): Promise<'agreed' | 'observed' | 'waiting' | 'corrected' | 'moved'> => {
  const keyword = String(row.keyword)
  const count = Number(row.count ?? 0)
  const version = typeof row.version === 'number' ? row.version : undefined
  const rows = await keywordRowCount(keyword)

  const look =
    typeof row.observedCount === 'number' &&
    typeof row.observedVersion === 'number' &&
    typeof row.observedAt === 'string'
      ? { count: row.observedCount, version: row.observedVersion, at: row.observedAt }
      : undefined

  const held = {
    condition:
      'attribute_exists(keyword) AND ' +
      (version === undefined ? 'attribute_not_exists(#version)' : '#version = :version'),
    values: version === undefined ? {} : { ':version': version },
  }
  const update = async (input: {
    UpdateExpression: string
    ExpressionAttributeValues?: Record<string, unknown>
    ReturnValues?: 'ALL_NEW'
  }): Promise<Record<string, unknown> | undefined | 'moved'> => {
    const values = { ...held.values, ...(input.ExpressionAttributeValues ?? {}) }
    try {
      const { Attributes } = await retryingCollisions('recount a keyword', isItemCollision, () =>
        db.send(
          new UpdateCommand({
            TableName: table('KEYWORD_STAT_TABLE'),
            Key: { workspaceId: WORKSPACE_ID, keyword },
            UpdateExpression: input.UpdateExpression,
            ConditionExpression: held.condition,
            ExpressionAttributeNames: {
              '#version': 'version',
              ...(input.UpdateExpression.includes('#count') ? { '#count': 'count' } : {}),
            },
            ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
            ...(input.ReturnValues ? { ReturnValues: input.ReturnValues } : {}),
          }),
        ),
      )
      return Attributes
    } catch (error) {
      if (error instanceof Error && error.name === 'ConditionalCheckFailedException') {
        console.log(JSON.stringify({ event: 'reconcile.keyword_moved', keywordHash: keywordHash(keyword) }))
        return 'moved'
      }
      throw error
    }
  }

  if (rows === count) {
    // Agrees. A look left from an earlier disagreement is stale now.
    if (look) await update({ UpdateExpression: 'REMOVE observedCount, observedVersion, observedAt' })
    return 'agreed'
  }

  if (look && look.version === (version ?? 0) && look.count === rows) {
    if (look.at > cutoff) return 'waiting'
    const corrected = await update({
      UpdateExpression:
        'SET #count = :rows REMOVE observedCount, observedVersion, observedAt ADD #version :one',
      ExpressionAttributeValues: { ':rows': rows, ':one': 1 },
      ReturnValues: 'ALL_NEW',
    })
    if (corrected === 'moved') return 'moved'
    console.log(
      JSON.stringify({
        event: 'reconcile.keyword_recounted',
        keywordHash: keywordHash(keyword),
        from: count,
        to: rows,
        observedAt: look.at,
      }),
    )
    if (corrected) await settleKeywordStat(db, corrected)
    return 'corrected'
  }

  // A first look, or one the row has moved on from: write down this one.
  const written = await update({
    UpdateExpression: 'SET observedCount = :rows, observedVersion = :seen, observedAt = :now',
    ExpressionAttributeValues: { ':rows': rows, ':seen': version ?? 0, ':now': now },
  })
  if (written === 'moved') return 'moved'
  console.log(JSON.stringify({ event: 'reconcile.keyword_observed', keywordHash: keywordHash(keyword), count, rows }))
  return 'observed'
}

/** Every partition of `byTypeStatus`, in the order a walk reads them. Together they hold every live page. */
const ACTIVE_ORDER_PARTITIONS = PAGE_TYPES.flatMap((type) => PAGE_STATUSES.map((status) => ({ type, status })))

/**
 * Where a walk of those partitions is (`ACTIVE_ORDER_PLACE`): the partition,
 * the key the last read stopped at, and whether this walk has given any page
 * its key or failed on one. Kept as JSON on the `Workspace` row; anything
 * there that does not read as a place starts a walk at the top, which costs
 * reads and nothing else.
 */
type ActiveOrderPlace = { partition: number; key?: Record<string, unknown>; dirty: boolean }

const TOP: ActiveOrderPlace = { partition: 0, dirty: false }

/** The mark, or where the walk is, read together. */
const readActiveOrder = async (): Promise<{ filled: boolean; place: ActiveOrderPlace }> => {
  const { Item } = await db.send(
    new GetCommand({
      TableName: table('WORKSPACE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID },
      ProjectionExpression: '#filled, #place',
      ExpressionAttributeNames: { '#filled': ACTIVE_ORDER_FILLED, '#place': ACTIVE_ORDER_PLACE },
      ConsistentRead: true,
    }),
  )
  const filled = typeof Item?.[ACTIVE_ORDER_FILLED] === 'string'
  const raw = Item?.[ACTIVE_ORDER_PLACE]
  if (typeof raw !== 'string') return { filled, place: TOP }
  try {
    const parsed = JSON.parse(raw) as Partial<ActiveOrderPlace>
    const partition = parsed.partition
    if (typeof partition !== 'number' || !Number.isInteger(partition) || partition < 0) return { filled, place: TOP }
    return {
      filled,
      place: {
        partition,
        ...(parsed.key && typeof parsed.key === 'object' ? { key: parsed.key } : {}),
        dirty: parsed.dirty === true,
      },
    }
  } catch {
    return { filled, place: TOP }
  }
}

/**
 * Writes the place, or — once a walk has read every partition and touched
 * nothing — the mark with the place removed. Naming those attributes and
 * nothing else, on a row that exists, as `writeKeywordRecountPlace` does and
 * for its reasons; the grant allows no more. Answers whether it was written;
 * no workspace row is nothing to keep a place on.
 */
const writeActiveOrder = async (state: { place: ActiveOrderPlace } | { filledAt: string }): Promise<boolean> => {
  try {
    await retryingCollisions('keep the active order place', isItemCollision, () =>
      db.send(
        new UpdateCommand({
          TableName: table('WORKSPACE_TABLE'),
          Key: { workspaceId: WORKSPACE_ID },
          UpdateExpression: 'place' in state ? 'SET #place = :place' : 'SET #filled = :filled REMOVE #place',
          ConditionExpression: 'attribute_exists(workspaceId)',
          ExpressionAttributeNames:
            'place' in state ? { '#place': ACTIVE_ORDER_PLACE } : { '#filled': ACTIVE_ORDER_FILLED, '#place': ACTIVE_ORDER_PLACE },
          ExpressionAttributeValues:
            'place' in state ? { ':place': JSON.stringify(state.place) } : { ':filled': state.filledAt },
          ReturnValues: 'NONE',
        }),
      ),
    )
    return true
  } catch (error) {
    if (error instanceof Error && error.name === 'ConditionalCheckFailedException') {
      console.error(JSON.stringify({ event: 'reconcile.active_order_unkept' }))
      return false
    }
    throw error
  }
}

/**
 * Gives every live page written before #266 its place in `byTypeActive`
 * (#266), and says so on the `Workspace` row once none is left.
 *
 * The work list is `byTypeStatus`, partition by partition — every live page
 * is in exactly one of them, and nothing deleted is in any — read for the
 * rows with no `typeActiveSk`. A `Query`, not a `Scan`: the grant allows
 * none, and the index already holds the pages and nothing else.
 *
 * Each page is given `lastActiveAt = updatedAt`, as the index read it: the
 * last time anything happened to it is the best estimate there is of when it
 * was last of use, and an import gives a page from an older archive the same.
 * One it already has is kept, and the key built from it. The update is
 * conditioned on the page still being live and still having no key, so a
 * page edited or marked useful meanwhile keeps what that write gave it.
 * `writeCount` is not moved — see `COUNT_WRITE` in `shared/pages.ts`.
 *
 * **The place is kept between runs** (`ACTIVE_ORDER_PLACE`). A filter is
 * applied after the rows are read, so without it every run would read the
 * pages already done again from the top, and a workspace too large to read
 * in one share would never reach the end. Each run goes on from the key the
 * last one stopped at; rows of a page read again after a stop have their key
 * by then and no longer match.
 *
 * **The mark is left only by a walk that wrote nothing and failed on nothing.**
 * A page can move into a partition the walk has already passed — a status
 * change of a page not yet reached — and a page that failed is still without
 * its key. So a walk that did either is followed by another from the top, and
 * only a walk that found every partition already done leaves the mark. That
 * converges: every writer from #266 on writes the key, so the pages without
 * one only ever become fewer. A page that keeps failing keeps the mark away,
 * which keeps the `active` list on its fallback rather than dropping that
 * page, and is logged each time.
 *
 * Asked before every update whether an import holds the workspace, as every
 * page write is; a hold ends the run with the place kept.
 */
export const fillActiveOrder = async (
  now: string,
  deadline: number,
): Promise<{ filled: number; rowsFailed: number; drained: boolean; complete: boolean }> => {
  const state = await readActiveOrder()
  if (state.filled) return { filled: 0, rowsFailed: 0, drained: true, complete: true }
  let place = state.place
  let filled = 0
  let rowsFailed = 0
  const gate = importGate(db)
  const stop = async () => {
    await writeActiveOrder({ place })
    return { filled, rowsFailed, drained: false, complete: false }
  }

  for (;;) {
    while (place.partition < ACTIVE_ORDER_PARTITIONS.length) {
      const { type, status } = ACTIVE_ORDER_PARTITIONS[place.partition]!
      const page = await db.send(
        new QueryCommand({
          TableName: table('PAGE_TABLE'),
          IndexName: 'byTypeStatus',
          KeyConditionExpression: 'typeStatusPk = :pk',
          FilterExpression: 'attribute_not_exists(typeActiveSk)',
          ExpressionAttributeValues: { ':pk': pageTypeStatusPk(WORKSPACE_ID, type, status) },
          Limit: WORK_PAGE,
          ...(place.key ? { ExclusiveStartKey: place.key } : {}),
        }),
      )
      for (const row of page.Items ?? []) {
        const pageId = String(row.pageId)
        const at = typeof row.lastActiveAt === 'string' ? row.lastActiveAt : String(row.updatedAt)
        try {
          await gate()
          await retryingCollisions('give a page its active order', isItemCollision, () =>
            db.send(
              new UpdateCommand({
                TableName: table('PAGE_TABLE'),
                Key: { workspaceId: WORKSPACE_ID, pageId },
                UpdateExpression: 'SET lastActiveAt = :at, typeActiveSk = :sk',
                ConditionExpression: 'attribute_exists(typeStatusPk) AND attribute_not_exists(typeActiveSk)',
                ExpressionAttributeValues: { ':at': at, ':sk': pageTypeActiveSk(at, pageId) },
              }),
            ),
          )
          filled += 1
          place = { ...place, dirty: true }
        } catch (error) {
          // A write landed first and gave it its key, or deleted it: done either way.
          if (!(error instanceof Error && error.name === 'ConditionalCheckFailedException')) {
            // An import's hold: nothing more is written this run.
            if (error instanceof PageRefusal) {
              console.log(JSON.stringify({ event: 'reconcile.active_order_held' }))
              return await stop()
            }
            rowsFailed += 1
            place = { ...place, dirty: true }
            rowFailed('activeOrder', { pageId }, error)
          }
        }
        // Out of time part-way through a read: go on from where that read began.
        if (Date.now() >= deadline) return await stop()
      }
      const next = page.LastEvaluatedKey as Record<string, unknown> | undefined
      place = next ? { ...place, key: next } : { partition: place.partition + 1, dirty: place.dirty }
      // A partition read past its filtered-out rows costs time too.
      if (Date.now() >= deadline) return await stop()
    }

    if (!place.dirty) {
      const complete = await writeActiveOrder({ filledAt: now })
      if (complete) console.log(JSON.stringify({ event: 'reconcile.active_order_complete', filled }))
      return { filled, rowsFailed, drained: true, complete }
    }
    // This walk changed something or failed on something: walk again to see
    // that nothing is left, in this run if there is time, else the next.
    place = TOP
    if (Date.now() >= deadline) return await stop()
  }
}

/**
 * The hourly sweep: three passes, and none is about anything being unwanted.
 *
 * The first finishes work rather than undoing it. A page's keyword rows are
 * caught up by the request that wrote the page, after its transaction; a
 * request that died first leaves the page in `byIndexPending`, and this is the
 * one place that looks there.
 *
 * The second checks the keyword tallies those catch-ups move against the rows
 * they count, and corrects one only when two looks a grace window apart agree
 * that it is wrong and nothing has moved it in between.
 *
 * The third gives the pages written before #266 their place in the `active`
 * list's index, and after it has once found none left, only looks at its mark.
 *
 * **No pass may end the invocation.** Whichever threw first would take every
 * pass behind it with it — and on an hourly schedule a cause that does not go
 * away is not a delay but a stop. Each one is wrapped, and a pass that fails
 * gives back a zero-valued result and its name, so the shape of what this logs
 * and returns is the same whether or not something went wrong.
 *
 * **What that costs is visibility, and it is bought back in the alarms.** A
 * pass that throws no longer reaches the Lambda runtime, so it no longer counts
 * as an invocation error. `backend.ts` puts a metric filter on
 * `reconcile.pass_failed` for that reason, and it is not an optional extra.
 */
export const handler = async () => {
  const runDeadline = Date.now() + RUN_BUDGET_MS

  // Each pass gets its own slice, declared rather than implied by the order.
  const share = (ms: number) => Math.min(Date.now() + ms, runDeadline)

  /*
   * One pass, and whatever it fails at belongs to it alone.
   *
   * The fallback is the pass's own result shape with nothing in it, so a failed
   * pass is reported as having done nothing rather than as having not been
   * asked. `drained` is false in each for the same reason: a pass that threw did
   * not empty its work list. The names collected here are what says which pass
   * it was — zero is also what an ordinary quiet hour looks like.
   */
  const failedPasses: string[] = []
  const runPass = async <T>(name: string, fallback: T, pass: () => Promise<T>): Promise<T> => {
    try {
      return await pass()
    } catch (error) {
      failedPasses.push(name)
      console.error(
        JSON.stringify({
          event: 'reconcile.pass_failed',
          pass: name,
          error: error instanceof Error ? error.name : 'Error',
          message: error instanceof Error ? error.message : String(error),
        }),
      )
      return fallback
    }
  }

  // Keyword indexes a writer left behind.
  const pages = await runPass(
    'pages',
    { indexed: 0, rowsFailed: 0, drained: false },
    () =>
      collectPendingIndexes(
        new Date(Date.now() - PAGE_INDEX_GRACE_MS).toISOString(),
        share(PAGE_INDEX_BUDGET_MS),
      ),
  )

  // The keyword tallies, against their rows. After the catch-up pass, so the
  // rows it counts are as caught up as this run can make them; and with a
  // place kept, so whatever it does not reach this hour it reaches the next.
  const keywords = await runPass(
    'keywords',
    { examined: 0, observed: 0, corrected: 0, rowsFailed: 0, drained: false },
    () =>
      recountKeywordStats(
        new Date().toISOString(),
        new Date(Date.now() - KEYWORD_RECOUNT_GRACE_MS).toISOString(),
        share(KEYWORD_RECOUNT_BUDGET_MS),
      ),
  )

  // The pages from before #266, into `byTypeActive`. Last, because nothing
  // else waits on it: the `active` list reads its fallback until it is done.
  const activeOrder = await runPass(
    'activeOrder',
    { filled: 0, rowsFailed: 0, drained: false, complete: false },
    () => fillActiveOrder(new Date().toISOString(), share(ACTIVE_ORDER_BUDGET_MS)),
  )

  const result = {
    failedPasses,
    pagesIndexed: pages.indexed,
    pagesDrained: pages.drained,
    pagesRowsFailed: pages.rowsFailed,
    keywordsExamined: keywords.examined,
    keywordsObserved: keywords.observed,
    keywordsCorrected: keywords.corrected,
    keywordsDrained: keywords.drained,
    keywordsRowsFailed: keywords.rowsFailed,
    activeOrderFilled: activeOrder.filled,
    activeOrderDrained: activeOrder.drained,
    activeOrderComplete: activeOrder.complete,
    activeOrderRowsFailed: activeOrder.rowsFailed,
  }
  console.log(JSON.stringify({ event: 'reconcile.finished', ...result }))
  return result
}
