/**
 * Reading pages: opening one, resolving a name, and the listings #118 §4 names.
 *
 * Kept apart from `pages.ts` because nothing here writes, and because the two
 * are held to different standards. A name is resolved by a strongly consistent
 * read of `PageName`, since whether a document exists is identity and not a
 * search. Everything else is an index, which may be a moment behind and is
 * allowed to be: these answer "what might be relevant", never "may I".
 *
 * Every listing pages with a sealed cursor, so a cursor from another
 * deployment is refused rather than quietly read against this one (R2b).
 */
import { BatchGetCommand, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'

import {
  ACTIVE_ORDER_FILLED,
  UNLINKED_DEADLINE_MS,
  UNLINKED_PAGE_SIZE,
  PLACEMENT_KEYWORDS_READ,
  PLACEMENT_KEYWORDS_SHOWN,
  PLACEMENT_SHARED_AFTER,
  PLACEMENT_TITLES_SHOWN,
  COMMENTS_SINCE_BODY_DEADLINE_MS,
  COMMENTS_SINCE_BODY_PAGES,
  COMMENTS_SINCE_BODY_ROWS_PER_PAGE,
  DRIVE_PAGE_SIZE,
  MAX_DRIVE_PAGES,
  PAGE_READ_BUDGET_BYTES,
  WORKSPACE_ID,
} from '../../shared/constants'
import type { PageStatus, PageType } from '../../shared/constants'
import { utf8ByteLength } from '../../shared/content'
import { openCursor, sealCursor } from '../../shared/decisions'
import {
  activeCommentPk,
  documentName,
  issueName,
  keywordPk,
  normalizeName,
  pageSizePk,
  pageTitlePk,
  pageTypeStatusPk,
  vocabularyPk,
  wantedPk,
  workspacePageId,
  wsUpdatedPk,
} from '../../shared/keys'
import { anchorMerge } from './anchors'
import type { AnchorPager, AnchorPositions, DrivenItem } from './anchors'
import { batchGetAll } from './batches'
import { PageRefusal } from './pages'

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

type Item = Record<string, unknown>

/** Where a listing left off, if the caller handed one back. A cursor from before sealing restarts. */
const startOf = (workspaceRef: string, cursor: string | null | undefined): Item | undefined => {
  const opened = openCursor(workspaceRef, cursor)
  return opened.kind === 'ours' ? (opened.k as Item) : undefined
}

const cursorOf = (workspaceRef: string, last: Item | undefined): string | undefined =>
  last ? sealCursor(workspaceRef, last) : undefined

/** The page a name answers to, read strongly: identity is not a search. */
const resolveName = async (client: DynamoDBDocumentClient, name: string): Promise<string | undefined> => {
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('PAGE_NAME_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, name },
      ConsistentRead: true,
    }),
  )
  return typeof Item?.pageId === 'string' ? Item.pageId : undefined
}

/** `[[X]]`: the document titled X, normalised the way every title is. */
export const resolveDocument = (client: DynamoDBDocumentClient, title: string) =>
  resolveName(client, documentName(normalizeName(title)))

/** `#12`: the page that issue 12 was, whatever it is now. */
export const resolveIssue = (client: DynamoDBDocumentClient, issueNumber: number) =>
  resolveName(client, issueName(issueNumber))

/** Serialised bytes: what a row adds to an answer, escaping included. */
const jsonBytes = (value: unknown): number => utf8ByteLength(JSON.stringify(value))

/**
 * How many active comments a page has from the given revision on (#176): the
 * progress posted since the body last said what is true.
 *
 * Read from the `Comment` table itself, strongly, and not from `byPageActive`:
 * that index is eventually consistent, and a count taken from it right after a
 * comment can miss the comment just written — the third would read as two and
 * the suggestion it should carry would be lost. Filtered to the rows that are
 * active comments, so events and hidden comments are not in it.
 *
 * From the revision's own instant, inclusive. A comment's time is never
 * before the page's last change (`notBefore`), so every comment written after
 * the revision is at or after its time — including one stamped with the very
 * same millisecond, by a fast writer or a clock that went back. The one
 * comment that belongs to the revision rather than after it is the summary
 * posted with it, which says so in `postedWithRevisionId`; that one is left
 * out by what it names, not by its time. What this cannot tell apart is a
 * comment written before the edit in that same millisecond: it is counted,
 * which errs toward suggesting a fold that may not be needed rather than
 * missing one that is.
 */
export type CommentsAfter = {
  /** How many were found. The whole count only when `complete`; otherwise a floor. */
  count: number
  /** False when a bound stopped it: more rows were left, or time ran out. */
  complete: boolean
}

/**
 * Bounds for one count, a parameter so a test can make them small; the
 * defaults are the constants. `deadline` is an instant, so a caller that reads
 * something before the count can spend its time out of the same allowance.
 */
export type CountBounds = { rowsPerPage?: number; pages?: number; deadline?: number }

/** Out of time: what a bounded step answers instead of its result. */
export const OUT_OF_TIME = Symbol('count.out_of_time')

/**
 * One request under the count's deadline: not sent when none is left, and
 * aborted — the SDK's own retries with it — when it is still in flight at the
 * deadline. Any other failure is the caller's to handle.
 */
export const beforeDeadline = async <T>(
  deadline: number,
  send: (abortSignal: AbortSignal) => Promise<T>,
): Promise<T | typeof OUT_OF_TIME> => {
  const left = deadline - Date.now()
  if (left <= 0) return OUT_OF_TIME
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), left)
  try {
    return await send(abort.signal)
  } catch (error) {
    if (abort.signal.aborted) return OUT_OF_TIME
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The count's allowance — placement's too, which shares it — or a test's own:
 * a suite sharing one DynamoDB Local with every other file is slower than a
 * deployment, and a deadline tuned for the second would make the first measure
 * the machine rather than the count (#178). Never set in a deployment.
 */
const allowanceMs = (): number => {
  const override = process.env.COMMENTS_SINCE_BODY_DEADLINE_MS_OVERRIDE
  if (override === undefined) return COMMENTS_SINCE_BODY_DEADLINE_MS
  const ms = Number(override)
  return Number.isFinite(ms) && ms > 0 ? ms : COMMENTS_SINCE_BODY_DEADLINE_MS
}

// An explicit deadline wins: it carries an allowance already started.
const deadlineOf = (bounds: CountBounds): number => bounds.deadline ?? Date.now() + allowanceMs()

export const activeCommentsAfter = async (
  client: DynamoDBDocumentClient,
  pageId: string,
  revision: { revisionId: string; createdAt: string },
  bounds: CountBounds = {},
): Promise<CommentsAfter> => {
  const rowsPerPage = bounds.rowsPerPage ?? COMMENTS_SINCE_BODY_ROWS_PER_PAGE
  const pages = bounds.pages ?? COMMENTS_SINCE_BODY_PAGES
  const deadline = deadlineOf(bounds)
  let count = 0
  let start: Record<string, unknown> | undefined
  for (let page = 0; page < pages; page += 1) {
    const result = await beforeDeadline(deadline, (abortSignal) =>
      client.send(
        new QueryCommand({
          TableName: table('COMMENT_TABLE'),
          KeyConditionExpression: 'workspacePageId = :wp AND commentSk >= :from',
          FilterExpression:
            'attribute_exists(activeCommentPk) AND (attribute_not_exists(postedWithRevisionId) OR postedWithRevisionId <> :revision)',
          ExpressionAttributeValues: {
            ':wp': workspacePageId(WORKSPACE_ID, pageId),
            ':from': revision.createdAt,
            ':revision': revision.revisionId,
          },
          Select: 'COUNT',
          ConsistentRead: true,
          Limit: rowsPerPage,
          ...(start ? { ExclusiveStartKey: start } : {}),
        }),
        { abortSignal },
      ),
    )
    if (result === OUT_OF_TIME) return { count, complete: false }
    count += result.Count ?? 0
    start = result.LastEvaluatedKey as Record<string, unknown> | undefined
    if (!start) return { count, complete: true }
  }
  return { count, complete: false }
}

/**
 * The same, for the page as it stands: its current revision's time read
 * strongly, then the count. For a caller that has not read the revision.
 *
 * The two reads come out of the count's own allowance (#177 review): this
 * runs after a comment is written, and a read held up there — throttled, or
 * retried by the SDK — must end the count, not the invocation, whose timeout
 * would lose the comment's answer and invite a retry that posts it twice.
 */
export const activeCommentsSinceBody = async (
  client: DynamoDBDocumentClient,
  pageId: string,
  bounds: CountBounds = {},
): Promise<CommentsAfter> => {
  const deadline = deadlineOf(bounds)
  const stopped: CommentsAfter = { count: 0, complete: false }
  const read = await beforeDeadline(deadline, (abortSignal) =>
    client.send(
      new GetCommand({
        TableName: table('PAGE_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, pageId },
        ProjectionExpression: 'currentRevisionId',
        ConsistentRead: true,
      }),
      { abortSignal },
    ),
  )
  if (read === OUT_OF_TIME) return stopped
  const page = read.Item
  if (!page) throw new Error(`page ${pageId} is not there`)
  const opened = await beforeDeadline(deadline, (abortSignal) =>
    client.send(
      new GetCommand({
        TableName: table('PAGE_REVISION_TABLE'),
        Key: { workspacePageId: workspacePageId(WORKSPACE_ID, pageId), revisionId: String(page.currentRevisionId) },
        ProjectionExpression: 'createdAt',
        ConsistentRead: true,
      }),
      { abortSignal },
    ),
  )
  if (opened === OUT_OF_TIME) return stopped
  const revision = opened.Item
  if (!revision) throw new Error(`page ${pageId} names a revision that is not there`)
  return activeCommentsAfter(
    client,
    pageId,
    { revisionId: String(page.currentRevisionId), createdAt: String(revision.createdAt) },
    { ...bounds, deadline },
  )
}

/**
 * Where a document just created might belong, said back to whoever made it
 * (#179) — or `undefined` when there is nothing to say, and `null` when it
 * could not be worked out in time or at all.
 *
 * Two things a writer cannot see from the page they are writing:
 *
 * - **Its subject may already have pages.** A keyword it links that at least
 *   `PLACEMENT_SHARED_AFTER` other pages already link is named, with the
 *   newest of them by title: a record of work belongs as a comment on that
 *   subject's document, and a subject written twice belongs in one page.
 *   Real use had twenty one-off records under a repository keyword.
 * - **Nothing leads to it.** A page no other page links is found only by
 *   search, so it is said, with where a line for it goes.
 *
 * **Every claim is read from the posting list, never from a tally** (#180
 * review). `KeywordStat` is moved after a write by a step that logs and
 * carries on when it fails, and may have taken some of a page's keywords and
 * not others, whatever the write reported as `indexed`; so whether this page
 * is in a count cannot be known from the count. The tally only chooses which
 * few keywords to look at. The claim is the posting rows themselves —
 * this page's own and deleted pages' left out — which are what pages_linking
 * reads, and it is said as that.
 *
 * **And said as what the index showed at that moment, never as a fact** (#180
 * re-review). `byKeyword` is a global secondary index, eventually consistent:
 * a link written a moment ago may not be in it yet, and one just removed may
 * still be. So the number is "found when this was written", with "at least"
 * when the read stopped first, and the absence of links is "none found yet",
 * with the suggestion conditional on nothing leading here — never a claim that
 * nothing does.
 *
 * **Nor as the whole picture.** Only a few of the page's keywords are read,
 * chosen by tallies that can be off, so a keyword with more pages than the ones
 * named may not be named at all: the subjects said are candidates found, not
 * the busiest ones, and not every one.
 *
 * Under one deadline, like the comment count: it rides on a write that has
 * committed, and must not be what times it out.
 */
export const placementOf = async (
  client: DynamoDBDocumentClient,
  page: { pageId: string; title: string; keywords: readonly string[] },
  bounds: { deadline?: number } = {},
): Promise<string | undefined | null> => {
  const deadline = deadlineOf(bounds)
  const titleKeyword = normalizeName(page.title)
  const linked = page.keywords.filter((keyword) => keyword !== titleKeyword).slice(0, PLACEMENT_KEYWORDS_READ)

  /** The other live pages the posting list says link a keyword, newest first, read up to `want` of them. */
  const linking = async (keyword: string, want: number) => {
    const rows = await beforeDeadline(deadline, (abortSignal) =>
      client.send(
        new QueryCommand({
          TableName: table('PAGE_KEYWORD_TABLE'),
          IndexName: 'byKeyword',
          KeyConditionExpression: 'keywordPk = :pk',
          ExpressionAttributeValues: { ':pk': keywordPk(WORKSPACE_ID, keyword) },
          ScanIndexForward: false,
          // This page's own row may be among them, so one more than wanted.
          Limit: want + 1,
        }),
        { abortSignal },
      ),
    )
    if (rows === OUT_OF_TIME) return OUT_OF_TIME
    const ids = [...new Set((rows.Items ?? []).map((row) => String(row.pageId)))].filter((id) => id !== page.pageId)
    let live: Item[] = []
    if (ids.length > 0) {
      const found = await beforeDeadline(deadline, (abortSignal) =>
        client.send(
          new BatchGetCommand({
            RequestItems: {
              [table('PAGE_TABLE')]: {
                Keys: ids.map((pageId) => ({ workspaceId: WORKSPACE_ID, pageId })),
                ProjectionExpression: 'pageId, title, deletedAt',
              },
            },
          }),
          { abortSignal },
        ),
      )
      if (found === OUT_OF_TIME) return OUT_OF_TIME
      // A key left unprocessed is a page not known to be live: the count is then not known either.
      if (Object.keys(found.UnprocessedKeys ?? {}).length > 0) return OUT_OF_TIME
      const byId = new Map((found.Responses?.[table('PAGE_TABLE')] ?? []).map((row) => [String(row.pageId), row]))
      live = ids.map((id) => byId.get(id)).filter((row): row is Item => row !== undefined && row.deletedAt === undefined)
    }
    // Ran out inside the read only when nothing was left past it.
    return { pages: live, exhausted: rows.LastEvaluatedKey === undefined }
  }

  // The tally, to choose which keywords are worth a read, and nothing more.
  let ranked = linked
  if (linked.length > PLACEMENT_KEYWORDS_SHOWN) {
    const stats = await beforeDeadline(deadline, (abortSignal) =>
      client.send(
        new BatchGetCommand({
          RequestItems: {
            [table('KEYWORD_STAT_TABLE')]: { Keys: linked.map((keyword) => ({ workspaceId: WORKSPACE_ID, keyword })) },
          },
        }),
        { abortSignal },
      ),
    )
    if (stats === OUT_OF_TIME) return null
    const tally = new Map(
      (stats.Responses?.[table('KEYWORD_STAT_TABLE')] ?? []).map((row) => [String(row.keyword), Number(row.count ?? 0)]),
    )
    ranked = [...linked].sort((a, b) => (tally.get(b) ?? 0) - (tally.get(a) ?? 0))
  }

  const said: string[] = []
  const want = Math.max(PLACEMENT_SHARED_AFTER, PLACEMENT_TITLES_SHOWN) * 2
  let named = 0
  for (const keyword of ranked.slice(0, PLACEMENT_KEYWORDS_SHOWN + 1)) {
    if (named >= PLACEMENT_KEYWORDS_SHOWN) break
    const found = await linking(keyword, want)
    if (found === OUT_OF_TIME) return null
    if (found.pages.length < PLACEMENT_SHARED_AFTER) continue
    named += 1
    const titles = found.pages.slice(0, PLACEMENT_TITLES_SHOWN).map((row) => JSON.stringify(String(row.title)))
    const howMany = found.exhausted ? `${found.pages.length}` : `at least ${found.pages.length}`
    said.push(
      `When this was written, pages_linking found ${howMany} other pages linking [[${keyword}]]` +
        ` (newest: ${titles.join(', ')}).`,
    )
  }
  if (said.length > 0) {
    said.push(
      'The index catches up a moment behind writes, so the real number can differ, and only a few of this' +
        " page's keywords were checked, so these are not necessarily its busiest subjects." +
        ' If this page records a piece of work on that subject, it belongs as a comment on the document for the' +
        ' subject instead, and if it is a subject one of those already covers, in that page: a page per piece of' +
        ' work leaves the subject in pieces nobody indexes.',
    )
  }
  if (titleKeyword !== normalizeName('Home')) {
    const toIt = await linking(titleKeyword, 1)
    if (toIt === OUT_OF_TIME) return null
    if (toIt.pages.length === 0 && toIt.exhausted) {
      said.push(
        'When this was written, pages_linking found no page linking this one — a link made a moment ago may not' +
          ' show yet. If nothing does lead here, only a search finds it: add a line for it to Home, or to the index' +
          ' page for its area.',
      )
    }
  }
  return said.length > 0 ? said.join(' ') : undefined
}

/**
 * Whether anything in this page's history was ever redacted (#231), from the
 * page row read strongly.
 *
 * A redaction empties the rows themselves, but an index — `byPageTime` with a
 * revision's title, `byPageActive` with a comment's body — or an eventually
 * consistent query of the table may still answer with what was there a moment
 * before. For an ordinary write that is a moment behind and allowed to be;
 * for a redaction it is the removed text shown again. So a read that could
 * carry such text asks this first, and only for a page that says yes does it
 * check what it is about to return against the table (`redactedNow`). The
 * marker is set in the redaction's own transaction, so a strong read of the
 * page that does not see it was made before the redaction committed, and
 * what the read returns is what the history was when it began.
 */
const historyRedacted = async (
  client: DynamoDBDocumentClient,
  pageId: string,
): Promise<{ redacted: boolean; deletedAt?: string }> => {
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('PAGE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, pageId },
      ProjectionExpression: 'historyRedactedAt, purgeState, deletedAt',
      ConsistentRead: true,
    }),
  )
  // The same strong read answers whether the page is being purged (#231), so
  // a history asked for after the purge's mark committed reads nothing of it.
  if (Item?.purgeState !== undefined) throw purgedRefusal()
  return {
    redacted: typeof Item?.historyRedactedAt === 'string',
    ...(typeof Item?.deletedAt === 'string' ? { deletedAt: Item.deletedAt } : {}),
  }
}

/**
 * What a page an administrator is purging, or has purged, answers to every
 * read of it (#231), from the moment the purge's mark committed.
 *
 * Asked on the page row read strongly, before anything else of the page is
 * read. A read that read the row before the mark committed may still answer
 * with what was there — the same limit a file's download URL has.
 */
export const purgedRefusal = (): PageRefusal =>
  new PageRefusal('gone', 'this page was purged by an administrator; nothing of what it said is kept')

/**
 * The redaction each row has in the table now, read strongly by key: what an
 * index offered is a candidate, and this is what is returned (#231).
 *
 * Keyed by `revisionId` or `commentSk`. A key DynamoDB will not read fails the
 * call (`batchGetAll`) rather than letting a row through unchecked.
 */
const redactedNow = async (
  client: DynamoDBDocumentClient,
  tableVariable: 'PAGE_REVISION_TABLE' | 'COMMENT_TABLE',
  pageId: string,
  ids: readonly string[],
): Promise<Map<string, { redactedAt: string; redactedByActorId?: string }>> => {
  const idName = tableVariable === 'PAGE_REVISION_TABLE' ? 'revisionId' : 'commentSk'
  const partition = workspacePageId(WORKSPACE_ID, pageId)
  const found = await batchGetAll(
    [...new Set(ids)].map((id) => ({ workspacePageId: partition, [idName]: id })),
    async (keys) => {
      const response = await client.send(
        new BatchGetCommand({
          RequestItems: {
            [table(tableVariable)]: {
              Keys: keys,
              ConsistentRead: true,
              ProjectionExpression: `${idName}, redactedAt, redactedByActorId`,
            },
          },
        }),
      )
      return {
        found: response.Responses?.[table(tableVariable)] ?? [],
        unprocessed: (response.UnprocessedKeys?.[table(tableVariable)]?.Keys ?? []) as Item[],
      }
    },
    'rows checked for redaction',
  )
  const redacted = new Map<string, { redactedAt: string; redactedByActorId?: string }>()
  for (const row of found) {
    if (typeof row.redactedAt !== 'string') continue
    redacted.set(String(row[idName]), {
      redactedAt: row.redactedAt,
      ...(typeof row.redactedByActorId === 'string' ? { redactedByActorId: row.redactedByActorId } : {}),
    })
  }
  return redacted
}

/**
 * A page as it opens: its row, a revision's body, and its active comments —
 * as many of those as fit in `PAGE_READ_BUDGET_BYTES`, and a cursor to the rest.
 *
 * The hidden ones are not read — `byPageActive` holds only the active — and are
 * reported as a number, so a settled discussion costs a page nothing to carry.
 * The active ones are not bounded by anything but this: a page may gather any
 * number of them, and before the budget a page whose discussion had grown past
 * six megabytes could not be opened at all, the body included.
 *
 * The body counts against the budget first, so a large body leaves less room
 * for comments rather than pushing the answer over. At least one comment comes
 * back whenever any are left, whatever the body weighs, so that following the
 * cursor always gets somewhere; one comment is at most `MAX_COMMENT_BYTES`.
 *
 * `revisionId` opens that revision's body instead of the current one — read in
 * place of it rather than beside it, since the current body would only be
 * thrown away and would have taken room from the comments. It is fetched by
 * its full key inside this page's partition, so another page's revision misses
 * rather than crossing over, and a miss is `notFound`. A miss on the current
 * revision is something else, and is not answered as an empty body.
 *
 * The cursor names the last comment returned — not the last one read, since a
 * DynamoDB page can hold more than there was room for — and the page it
 * belongs to. Resuming is a query from just after that comment's `commentSk`,
 * which is `byPageActive`'s sort key, so a comment hidden in between costs
 * nothing and one added since arrives in its place in the order. A cursor
 * handed back for a different page is refused, as `pageHistory` refuses one.
 */
export const readPage = async (
  client: DynamoDBDocumentClient,
  args: { workspaceRef: string; pageId: string; revisionId?: string; commentsCursor?: string | null },
): Promise<
  | {
      page: Item
      /** The revision whose body this is: the current one, or the one asked for. */
      revision: Item
      content: string
      activeComments: Item[]
      /** Where the rest of the active comments start. Absent when every one is here. */
      commentsCursor?: string
      inactiveCommentCount: number
    }
  | undefined
> => {
  const { pageId } = args
  let after: string | undefined
  const opened = openCursor(args.workspaceRef, args.commentsCursor)
  if (opened.kind === 'ours') {
    const k = opened.k as { pageId?: unknown; commentSk?: unknown }
    if (k.pageId !== pageId || typeof k.commentSk !== 'string') {
      throw new PageRefusal('invalid', "this cursor is for a different page's comments; pass back the one this page gave you")
    }
    after = k.commentSk
  }

  const { Item: page } = await client.send(
    new GetCommand({
      TableName: table('PAGE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, pageId },
      ConsistentRead: true,
    }),
  )
  if (!page) return undefined
  // Before any revision is read, whichever one was asked for (#231).
  if (page.purgeState !== undefined) throw purgedRefusal()
  const current = String(page.currentRevisionId)
  const revisionId = args.revisionId ?? current
  const { Item: revision } = await client.send(
    new GetCommand({
      TableName: table('PAGE_REVISION_TABLE'),
      Key: { workspacePageId: workspacePageId(WORKSPACE_ID, pageId), revisionId },
      // Strongly, like the page: a revision committed with it is a revision
      // that must be visible with it, and an eventually consistent read could
      // answer "no such revision" for the one the page has just named.
      ConsistentRead: true,
    }),
  )
  if (!revision) {
    if (revisionId !== current) throw new PageRefusal('notFound', `this page has no revision ${revisionId}`)
    // The page names a revision that is not there. That is never an empty
    // body: answering one would hand a reader a revision id to edit against
    // and nothing in it (#118 §8-13).
    console.error(JSON.stringify({ event: 'page.revision_missing', pageId, revisionId }))
    throw new Error(`page ${pageId} names revision ${revisionId}, which is not there`)
  }

  // The rows as read, which hold everything the answer shows of them and more.
  let used = jsonBytes(page) + jsonBytes(revision)
  const activeComments: Item[] = []
  let cutShort = false
  let start: Item | undefined =
    after === undefined
      ? undefined
      : {
          activeCommentPk: activeCommentPk(WORKSPACE_ID, pageId),
          workspacePageId: workspacePageId(WORKSPACE_ID, pageId),
          commentSk: after,
        }
  reading: do {
    const result = await client.send(
      new QueryCommand({
        TableName: table('COMMENT_TABLE'),
        IndexName: 'byPageActive',
        KeyConditionExpression: 'activeCommentPk = :pk',
        ExpressionAttributeValues: { ':pk': activeCommentPk(WORKSPACE_ID, pageId) },
        ...(start ? { ExclusiveStartKey: start } : {}),
      }),
    )
    for (const comment of result.Items ?? []) {
      const bytes = jsonBytes(comment)
      if (activeComments.length > 0 && used + bytes > PAGE_READ_BUDGET_BYTES) {
        cutShort = true
        break reading
      }
      activeComments.push(comment)
      used += bytes
    }
    start = result.LastEvaluatedKey
  } while (start)

  // The cursor is the last row read for this answer, before the check below
  // takes any out, so that following it always moves past them.
  const last = activeComments[activeComments.length - 1]
  // `byPageActive` may still hold a comment redacted a moment ago, body and
  // all (#231): on a page that has had a redaction, each is checked against
  // the table, and one redacted there is not returned.
  if (typeof page.historyRedactedAt === 'string' && activeComments.length > 0) {
    const redacted = await redactedNow(
      client,
      'COMMENT_TABLE',
      pageId,
      activeComments.map((comment) => String(comment.commentSk)),
    )
    if (redacted.size > 0) {
      console.log(JSON.stringify({ event: 'page.redacted_held_back', pageId, from: 'byPageActive', rows: redacted.size }))
    }
    for (let index = activeComments.length - 1; index >= 0; index -= 1) {
      if (redacted.has(String(activeComments[index]!.commentSk))) activeComments.splice(index, 1)
    }
  }
  return {
    page,
    revision,
    content: String(revision.content ?? ''),
    activeComments,
    ...(cutShort && last
      ? { commentsCursor: sealCursor(args.workspaceRef, { pageId, commentSk: String(last.commentSk) }) }
      : {}),
    inactiveCommentCount: Math.max(
      0,
      Number(page.commentCount ?? 0) - Number(page.activeCommentCount ?? 0),
    ),
  }
}

/** A page's whole thread, comments and events, in the order it happened. */
export const readTimeline = async (
  client: DynamoDBDocumentClient,
  pageId: string,
): Promise<Item[]> => {
  const items: Item[] = []
  let start: Item | undefined
  do {
    const result = await client.send(
      new QueryCommand({
        TableName: table('COMMENT_TABLE'),
        KeyConditionExpression: 'workspacePageId = :k',
        ExpressionAttributeValues: { ':k': workspacePageId(WORKSPACE_ID, pageId) },
        ...(start ? { ExclusiveStartKey: start } : {}),
      }),
    )
    items.push(...(result.Items ?? []))
    start = result.LastEvaluatedKey
  } while (start)
  return items
}

/**
 * What a revision row says about itself, without its body.
 *
 * A history is read as a list, and a list never carries bodies (Requirements
 * R1): a page edited fifty times would otherwise answer with fifty copies of
 * itself. A body is opened one at a time, by naming the revision to `readPage`'s
 * caller. `workspacePageId` is asked for because it is half of the row's key,
 * and the cursor resumes after a row by its key.
 */
const REVISION_FIELDS: Record<string, string> = {
  '#wp': 'workspacePageId',
  '#rev': 'revisionId',
  '#parent': 'parentRevisionId',
  '#at': 'createdAt',
  '#actor': 'createdByActorId',
  '#agent': 'createdByAgent',
  '#title': 'title',
  '#type': 'type',
  '#bytes': 'contentBytes',
  '#redactedAt': 'redactedAt',
  '#redactedBy': 'redactedByActorId',
}
const REVISION_PROJECTION = Object.keys(REVISION_FIELDS).join(', ')

/** One page of `byPageTime`, which orders a page's revisions by when they were written. */
const revisionPage = async (
  client: DynamoDBDocumentClient,
  pageId: string,
  descending: boolean,
  limit: number,
  start: Item | undefined,
): Promise<{ items: Item[]; next?: Item }> => {
  const result = await client.send(
    new QueryCommand({
      TableName: table('PAGE_REVISION_TABLE'),
      IndexName: 'byPageTime',
      KeyConditionExpression: '#wp = :k',
      ExpressionAttributeNames: REVISION_FIELDS,
      ExpressionAttributeValues: { ':k': workspacePageId(WORKSPACE_ID, pageId) },
      ProjectionExpression: REVISION_PROJECTION,
      ScanIndexForward: !descending,
      Limit: limit,
      ...(start ? { ExclusiveStartKey: start } : {}),
    }),
  )
  return {
    items: result.Items ?? [],
    ...(result.LastEvaluatedKey ? { next: result.LastEvaluatedKey as Item } : {}),
  }
}

/**
 * A page's revisions, oldest first unless asked otherwise, without their bodies.
 *
 * This is how an old revision is found at all. The page row names only the
 * current one, and every revision before it — a body edited three times over
 * with no comment on the way — is reachable only from here: its `revisionId`
 * is what opens it.
 */
export const listRevisions = async (
  client: DynamoDBDocumentClient,
  args: {
    workspaceRef: string
    pageId: string
    descending?: boolean
    limit?: number
    cursor?: string | null
  },
): Promise<{ revisions: Item[]; cursor?: string }> => {
  const { items, next } = await revisionPage(
    client,
    args.pageId,
    args.descending === true,
    Math.min(Math.max(args.limit ?? DRIVE_PAGE_SIZE, 1), DRIVE_PAGE_SIZE),
    startOf(args.workspaceRef, args.cursor),
  )
  const cursor = cursorOf(args.workspaceRef, next)
  return { revisions: items, ...(cursor ? { cursor } : {}) }
}

/**
 * One row of a page's history: a revision, a comment, or an event.
 *
 * A revision carries what was written and by whom, never the body. A comment
 * carries its body and its status, hidden ones included — this is where a
 * hidden comment is read, since a page opens with only the active ones — and
 * who last hid it and who last showed it again, with when. Showing one again
 * removes what hiding recorded and hiding keeps what showing recorded, so a
 * comment hidden, shown and hidden again has both, and the later of
 * `hiddenAt` and `restoredAt` is the one its `status` follows. An event is a
 * status change, from and to.
 *
 * A revision or a comment an administrator redacted (#231) says so, with
 * who and when: its body — and a revision's title — is empty, and that is
 * what it now says rather than what was written.
 */
export type HistoryEntry =
  | {
      entry: 'revision'
      at: string
      revisionId: string
      parentRevisionId?: string
      title: string
      type: PageType
      contentBytes: number
      createdByActorId: string
      createdByAgent?: string
      redactedAt?: string
      redactedByActorId?: string
    }
  | {
      entry: 'comment' | 'event'
      at: string
      commentId: string
      commentSk: string
      body: string
      status?: PageStatus
      resolvedRevisionId?: string
      postedWithRevisionId?: string
      hiddenAt?: string
      hiddenByActorId?: string
      restoredAt?: string
      restoredByActorId?: string
      fromStatus?: PageStatus
      toStatus?: PageStatus
      createdByActorId: string
      createdByAgent?: string
      redactedAt?: string
      redactedByActorId?: string
    }

const optional = (item: Item, field: string): string | undefined =>
  typeof item[field] === 'string' ? (item[field] as string) : undefined

const historyEntry = (item: Item, from: 'revisions' | 'comments'): HistoryEntry => {
  const agent = optional(item, 'createdByAgent')
  if (from === 'revisions') {
    const parent = optional(item, 'parentRevisionId')
    const redactedAt = optional(item, 'redactedAt')
    const redactedBy = optional(item, 'redactedByActorId')
    return {
      entry: 'revision',
      at: String(item.createdAt),
      revisionId: String(item.revisionId),
      ...(parent ? { parentRevisionId: parent } : {}),
      title: String(item.title),
      type: item.type as PageType,
      contentBytes: Number(item.contentBytes ?? 0),
      createdByActorId: String(item.createdByActorId),
      ...(agent ? { createdByAgent: agent } : {}),
      ...(redactedAt ? { redactedAt } : {}),
      ...(redactedBy ? { redactedByActorId: redactedBy } : {}),
    }
  }
  const pick = (field: string) => {
    const value = optional(item, field)
    return value === undefined ? {} : { [field]: value }
  }
  return {
    entry: item.kind === 'event' ? 'event' : 'comment',
    at: String(item.createdAt),
    commentId: String(item.commentId),
    commentSk: String(item.commentSk),
    body: String(item.body ?? ''),
    ...pick('status'),
    ...pick('resolvedRevisionId'),
    ...pick('postedWithRevisionId'),
    ...pick('hiddenAt'),
    ...pick('hiddenByActorId'),
    ...pick('restoredAt'),
    ...pick('restoredByActorId'),
    ...pick('fromStatus'),
    ...pick('toStatus'),
    ...pick('redactedAt'),
    ...pick('redactedByActorId'),
    createdByActorId: String(item.createdByActorId),
    ...(agent ? { createdByAgent: agent } : {}),
  } as HistoryEntry
}

/**
 * A page's whole history as one list: its revisions and its thread, in time
 * order, with one cursor.
 *
 * Two tables, so two streams — `PageRevision.byPageTime` and the page's
 * `Comment` partition — and `anchorMerge` reads them as one, as it reads two
 * anchors in `find_context`. Each row is merged under a key that is its time
 * followed by its own id, and named by an id of its own kind (`r:` and `c:`),
 * never by the page's: the merge treats two rows with one id as one row seen
 * twice and drops the second, which with the page's id on every row would
 * return one row of the whole history.
 *
 * One call returns at most `limit` rows and at most `PAGE_READ_BUDGET_BYTES`
 * of them, serialised: a comment row carries its whole body, so a hundred rows
 * may weigh six megabytes and more, and an answer that cannot be sent hands
 * back no cursor to read the rest with either. At least one row comes back
 * whenever any are left, so the cursor always moves.
 *
 * The cursor carries where each stream stopped, and the page it belongs to. A
 * cursor handed back for a different page is refused: its positions are keys
 * in another page's partition, and resuming from them would answer with that
 * page's rows, or with an error from DynamoDB about a key it did not expect.
 */
export const pageHistory = async (
  client: DynamoDBDocumentClient,
  args: {
    workspaceRef: string
    pageId: string
    descending?: boolean
    limit?: number
    cursor?: string | null
  },
): Promise<{ entries: HistoryEntry[]; cursor?: string; deletedAt?: string }> => {
  const descending = args.descending === true
  const limit = Math.min(Math.max(args.limit ?? 50, 1), DRIVE_PAGE_SIZE)
  const opened = openCursor(args.workspaceRef, args.cursor)
  let from: AnchorPositions | undefined
  if (opened.kind === 'ours') {
    const k = opened.k as { pageId?: unknown; positions?: unknown }
    if (k.pageId !== args.pageId) {
      throw new PageRefusal('invalid', 'this cursor is for the history of a different page; pass back the one this page gave you')
    }
    from = k.positions as AnchorPositions
  }
  // Asked before either stream is read (#231): see `historyRedacted`.
  // And refused, by the same read, for a page being purged.
  const { redacted: redactedPage, deletedAt } = await historyRedacted(client, args.pageId)

  const read = new Map<string, { item: Item; from: 'revisions' | 'comments' }>()
  const pager: AnchorPager = async (stream, startKey) => {
    if (stream === 'revisions') {
      const { items, next } = await revisionPage(client, args.pageId, descending, DRIVE_PAGE_SIZE, startKey)
      return {
        items: items.map((item): DrivenItem => {
          const id = `r:${String(item.revisionId)}`
          read.set(id, { item, from: 'revisions' })
          return {
            objectId: id,
            sortKey: `${String(item.createdAt)}#${String(item.revisionId)}`,
            key: {
              workspacePageId: item.workspacePageId,
              revisionId: item.revisionId,
              createdAt: item.createdAt,
            },
          }
        }),
        ...(next ? { nextStartKey: next } : {}),
      }
    }
    const result = await client.send(
      new QueryCommand({
        TableName: table('COMMENT_TABLE'),
        KeyConditionExpression: 'workspacePageId = :k',
        ExpressionAttributeValues: { ':k': workspacePageId(WORKSPACE_ID, args.pageId) },
        ScanIndexForward: !descending,
        Limit: DRIVE_PAGE_SIZE,
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
        // The table itself, so strongly when it matters: on a page that has
        // had a redaction, a comment's body is returned as the table has it now.
        ...(redactedPage ? { ConsistentRead: true } : {}),
      }),
    )
    return {
      items: (result.Items ?? []).map((item): DrivenItem => {
        const id = `c:${String(item.commentId)}`
        read.set(id, { item, from: 'comments' })
        return {
          objectId: id,
          sortKey: String(item.commentSk),
          key: { workspacePageId: item.workspacePageId, commentSk: item.commentSk },
        }
      }),
      ...(result.LastEvaluatedKey ? { nextStartKey: result.LastEvaluatedKey as Item } : {}),
    }
  }

  const merge = anchorMerge({
    anchors: ['revisions', 'comments'],
    pager,
    budget: MAX_DRIVE_PAGES,
    order: descending ? 'descending' : 'ascending',
    ...(from ? { from } : {}),
  })
  // Rows are kept in the order taken until the next would pass the budget.
  // Nothing else is dropped after the merge, so the positions the last row
  // kept carries — each taken row carries its own, for exactly this — are where
  // the next call starts; the merge's own positions are past rows that were
  // read and not returned. Laid over the positions this call started from,
  // because the merge names only the streams it took a row from: a stream that
  // gave nothing to this page would otherwise be left out of the cursor, and
  // read again from its first row on the next call.
  const taken = await merge.take(limit)
  const entries: HistoryEntry[] = []
  let used = 0
  for (const row of taken) {
    const found = read.get(row.objectId)!
    const entry = historyEntry(found.item, found.from)
    const bytes = jsonBytes(entry)
    if (entries.length > 0 && used + bytes > PAGE_READ_BUDGET_BYTES) break
    entries.push(entry)
    used += bytes
  }
  // `byPageTime` carries each revision's title, and may still carry one that
  // was redacted a moment ago (#231). On a page that has had a redaction, each
  // revision returned is checked against the table, and one redacted there is
  // returned as redacted, whatever the index said.
  const revisionEntries = entries.filter(
    (entry): entry is Extract<HistoryEntry, { entry: 'revision' }> => entry.entry === 'revision',
  )
  if (redactedPage && revisionEntries.length > 0) {
    const redacted = await redactedNow(
      client,
      'PAGE_REVISION_TABLE',
      args.pageId,
      revisionEntries.map((entry) => entry.revisionId),
    )
    let held = 0
    for (const entry of revisionEntries) {
      const now = redacted.get(entry.revisionId)
      if (!now) continue
      if (entry.redactedAt === undefined) held += 1
      entry.title = ''
      entry.contentBytes = 0
      entry.redactedAt = now.redactedAt
      if (now.redactedByActorId) entry.redactedByActorId = now.redactedByActorId
    }
    if (held > 0) {
      console.log(JSON.stringify({ event: 'page.redacted_held_back', pageId: args.pageId, from: 'byPageTime', rows: held }))
    }
  }
  const cutShort = entries.length < taken.length
  const after = {
    ...(from ?? {}),
    ...(entries.length > 0 ? taken[entries.length - 1]!.positions : merge.positions()),
  }
  // The merge may have reached the end of both streams while the budget left
  // rows of it unreturned; those are still owed, and the cursor is how.
  return {
    entries,
    ...(merge.exhausted && !cutShort
      ? {}
      : { cursor: sealCursor(args.workspaceRef, { pageId: args.pageId, positions: after }) }),
    // When the page was deleted, as the same strong read saw it: what lets a
    // screen offer a deleted page's purge (#231) without reading the page again.
    ...(deletedAt ? { deletedAt } : {}),
  }
}

/**
 * A comment as `readComments` returns it (#334): what `page_history` says of
 * one, without the revisions and status changes around it. `status` is the
 * comment's own — `inactive` is hidden — and a comment an administrator
 * redacted has an empty body and `redactedAt`, as it has in the history.
 */
export type CommentEntry = {
  commentId: string
  commentSk: string
  body: string
  status: PageStatus
  createdAt: string
  createdByActorId: string
  createdByAgent?: string
  postedWithRevisionId?: string
  resolvedRevisionId?: string
  hiddenAt?: string
  hiddenByActorId?: string
  restoredAt?: string
  restoredByActorId?: string
  redactedAt?: string
  redactedByActorId?: string
}

const commentEntry = (item: Item): CommentEntry => {
  const pick = (field: string) => {
    const value = optional(item, field)
    return value === undefined ? {} : { [field]: value }
  }
  return {
    commentId: String(item.commentId),
    commentSk: String(item.commentSk),
    body: String(item.body ?? ''),
    status: (item.status === 'inactive' ? 'inactive' : 'active') as PageStatus,
    createdAt: String(item.createdAt),
    createdByActorId: String(item.createdByActorId),
    ...pick('createdByAgent'),
    ...pick('postedWithRevisionId'),
    ...pick('resolvedRevisionId'),
    ...pick('hiddenAt'),
    ...pick('hiddenByActorId'),
    ...pick('restoredAt'),
    ...pick('restoredByActorId'),
    ...pick('redactedAt'),
    ...pick('redactedByActorId'),
  } as CommentEntry
}

/**
 * A page's comments alone (#334): one by its `commentId`, or a page of them
 * in order, with a cursor to the rest.
 *
 * **One, by id.** What a receiver of `comment.created` or
 * `comment.status_changed` asks for, with the `pageId` and `commentId` the
 * event carried. The index locates the row without reading the thread, and
 * a strong read of that row returns its current status and body. A new row
 * may take a moment to appear in the index. Hidden and redacted ones are returned
 * as they are, with their status; an event, a status change, is not a comment
 * and is refused as `invalid:`.
 *
 * **A page of them.** Active ones only by default, from `byPageActive` — the
 * comments `readPage` opens with. `includeHidden` reads the partition itself
 * instead, hidden comments and their bodies included, as `pageHistory` reads
 * it: strongly on a page that has had a redaction, so a redacted body is
 * never shown. At most `limit` and at most `PAGE_READ_BUDGET_BYTES` of them,
 * at least one whenever any are left. The cursor names the last row passed
 * and how the listing was asked for; it is refused for another page, or with
 * the order or `includeHidden` changed.
 *
 * A deleted page's comments are read as its history is, by `pageId`; one
 * being purged is `gone:` as every read of it is.
 */
export const readComments = async (
  client: DynamoDBDocumentClient,
  args: {
    workspaceRef: string
    pageId: string
    commentId?: string
    includeHidden?: boolean
    descending?: boolean
    limit?: number
    cursor?: string | null
  },
): Promise<{ comments: CommentEntry[]; cursor?: string; deletedAt?: string }> => {
  const { pageId } = args
  const includeHidden = args.includeHidden === true
  const descending = args.descending === true
  const limit = Math.min(Math.max(args.limit ?? 50, 1), DRIVE_PAGE_SIZE)

  let after: string | undefined
  if (args.commentId === undefined) {
    const opened = openCursor(args.workspaceRef, args.cursor)
    if (opened.kind === 'legacy') throw new PageRefusal('invalid', 'this is not a comments cursor; pass back the one read_comments gave you')
    if (opened.kind === 'ours') {
      const k = opened.k as { of?: unknown; pageId?: unknown; commentSk?: unknown; hidden?: unknown; desc?: unknown }
      if (k.of !== 'comments' || typeof k.commentSk !== 'string') {
        throw new PageRefusal('invalid', 'this is not a comments cursor; pass back the one read_comments gave you')
      }
      if (k.pageId !== pageId) {
        throw new PageRefusal('invalid', "this cursor is for a different page's comments; pass back the one this page gave you")
      }
      if (k.hidden !== includeHidden || k.desc !== descending) {
        throw new PageRefusal('invalid', 'this cursor was given for another includeHidden or order; ask the same way again')
      }
      after = k.commentSk
    }
  } else if (args.cursor) {
    throw new PageRefusal('invalid', 'a comment named by commentId has no cursor; pass one or the other')
  }

  const { Item: page } = await client.send(
    new GetCommand({
      TableName: table('PAGE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, pageId },
      ProjectionExpression: 'pageId, historyRedactedAt, purgeState, deletedAt',
      ConsistentRead: true,
    }),
  )
  if (!page) throw new PageRefusal('notFound', `no page has the id ${pageId}`)
  if (page.purgeState !== undefined) throw purgedRefusal()
  const redactedPage = typeof page.historyRedactedAt === 'string'
  const deleted = typeof page.deletedAt === 'string' ? { deletedAt: page.deletedAt } : {}
  const partition = workspacePageId(WORKSPACE_ID, pageId)

  if (args.commentId !== undefined) {
    const commentId = args.commentId.trim()
    if (commentId === '') throw new PageRefusal('invalid', 'commentId is empty; pass the id a comment event or read gave you')
    const TableName = table('COMMENT_TABLE')
    const { Items } = await client.send(
      new QueryCommand({
        TableName,
        IndexName: 'byCommentId',
        KeyConditionExpression: 'commentId = :id AND workspacePageId = :page',
        ExpressionAttributeValues: { ':id': commentId, ':page': partition },
        Limit: 1,
      }),
    )
    const commentSk = Items?.[0]?.commentSk
    if (typeof commentSk !== 'string') throw new PageRefusal('notFound', `this page has no comment ${commentId}`)
    const { Item: found } = await client.send(
      new GetCommand({
        TableName,
        Key: { workspacePageId: partition, commentSk },
        ConsistentRead: true,
      }),
    )
    if (!found) throw new PageRefusal('notFound', `this page has no comment ${commentId}`)
    if (found.kind === 'event') {
      throw new PageRefusal('invalid', `${commentId} is an event, a status change, and not a comment`)
    }
    return { comments: [commentEntry(found)], ...deleted }
  }

  const fromIndex = !includeHidden
  const comments: CommentEntry[] = []
  let used = 0
  /** The last row this call passed — returned, or skipped as an event — which is where the next one starts. */
  let passed: string | undefined
  let more = false
  let queries = 0
  let start: Item | undefined =
    after === undefined
      ? undefined
      : fromIndex
        ? { activeCommentPk: activeCommentPk(WORKSPACE_ID, pageId), workspacePageId: partition, commentSk: after }
        : { workspacePageId: partition, commentSk: after }
  reading: do {
    const result = await client.send(
      new QueryCommand({
        TableName: table('COMMENT_TABLE'),
        ...(fromIndex
          ? {
              IndexName: 'byPageActive',
              KeyConditionExpression: 'activeCommentPk = :pk',
              ExpressionAttributeValues: { ':pk': activeCommentPk(WORKSPACE_ID, pageId) },
            }
          : {
              KeyConditionExpression: 'workspacePageId = :k',
              ExpressionAttributeValues: { ':k': partition },
              // As `pageHistory` reads it: the table as it is now, where a redaction has been.
              ...(redactedPage ? { ConsistentRead: true } : {}),
            }),
        ScanIndexForward: !descending,
        Limit: DRIVE_PAGE_SIZE,
        ...(start ? { ExclusiveStartKey: start } : {}),
      }),
    )
    queries += 1
    for (const item of result.Items ?? []) {
      if (comments.length >= limit) {
        more = true
        break reading
      }
      if (item.kind === 'event') {
        passed = String(item.commentSk)
        continue
      }
      const entry = commentEntry(item)
      const bytes = jsonBytes(entry)
      if (comments.length > 0 && used + bytes > PAGE_READ_BUDGET_BYTES) {
        more = true
        break reading
      }
      comments.push(entry)
      used += bytes
      passed = entry.commentSk
    }
    start = result.LastEvaluatedKey
    if (start && (comments.length >= limit || queries >= MAX_DRIVE_PAGES)) {
      more = true
      break
    }
  } while (start)

  // `byPageActive` may still hold a comment redacted a moment ago, body and
  // all (#231): on a page that has had a redaction, each is checked against
  // the table, and one redacted there is not returned — as `readPage` does.
  if (fromIndex && redactedPage && comments.length > 0) {
    const redacted = await redactedNow(client, 'COMMENT_TABLE', pageId, comments.map((entry) => entry.commentSk))
    if (redacted.size > 0) {
      console.log(JSON.stringify({ event: 'page.redacted_held_back', pageId, from: 'byPageActive', rows: redacted.size }))
      for (let index = comments.length - 1; index >= 0; index -= 1) {
        if (redacted.has(comments[index]!.commentSk)) comments.splice(index, 1)
      }
    }
  }

  const stoppedAt = start?.commentSk
  const position = passed ?? (typeof stoppedAt === 'string' ? stoppedAt : undefined)
  return {
    comments,
    ...(more && position !== undefined
      ? {
          cursor: sealCursor(args.workspaceRef, {
            of: 'comments',
            pageId,
            commentSk: position,
            hidden: includeHidden,
            desc: descending,
          }),
        }
      : {}),
    ...deleted,
  }
}

/** The listings that are one index and one partition each. */
export type PageListing =
  | { by: 'typeStatus'; type: PageType; status: PageStatus }
  | { by: 'typeActive'; type: PageType; status: PageStatus }
  | { by: 'size' }
  | { by: 'titlePrefix'; type: PageType; prefix: string }
  | { by: 'titleContains'; type: PageType; text: string }
  | { by: 'updated' }

const listingQuery = (listing: PageListing) => {
  switch (listing.by) {
    case 'typeStatus':
      return {
        IndexName: 'byTypeStatus',
        KeyConditionExpression: 'typeStatusPk = :pk',
        ExpressionAttributeValues: {
          ':pk': pageTypeStatusPk(WORKSPACE_ID, listing.type, listing.status),
        },
      }
    case 'typeActive':
      // The same partition as `byTypeStatus`, ordered by activity (#266).
      return {
        IndexName: 'byTypeActive',
        KeyConditionExpression: 'typeStatusPk = :pk',
        ExpressionAttributeValues: {
          ':pk': pageTypeStatusPk(WORKSPACE_ID, listing.type, listing.status),
        },
      }
    case 'size':
      return {
        IndexName: 'bySize',
        KeyConditionExpression: 'sizePk = :pk',
        ExpressionAttributeValues: { ':pk': pageSizePk(WORKSPACE_ID) },
      }
    case 'titlePrefix':
      return {
        IndexName: 'byTitle',
        KeyConditionExpression: 'titlePk = :pk AND begins_with(normalizedTitle, :prefix)',
        ExpressionAttributeValues: {
          ':pk': pageTitlePk(WORKSPACE_ID, listing.type),
          ':prefix': normalizeName(listing.prefix),
        },
      }
    case 'titleContains':
      // The whole partition: `listPages` keeps the titles that contain the
      // text, since a FilterExpression may not name the index's sort key.
      return {
        IndexName: 'byTitle',
        KeyConditionExpression: 'titlePk = :pk',
        ExpressionAttributeValues: { ':pk': pageTitlePk(WORKSPACE_ID, listing.type) },
      }
    case 'updated':
      return {
        IndexName: 'byWorkspaceUpdated',
        KeyConditionExpression: 'wsUpdatedPk = :pk',
        ExpressionAttributeValues: { ':pk': wsUpdatedPk(WORKSPACE_ID) },
      }
  }
}

/**
 * One page of a listing.
 *
 * - open issues: `typeStatus` issue/active, `descending`
 * - the `active` list (#266): `typeActive` document/active, `descending` —
 *   chosen with its fallback by `listActiveDocuments`
 * - `AncientPages`: `typeStatus` document/active, ascending
 * - `LongPages`: `size`, `descending`
 * - title completion: `titlePrefix`
 * - titles containing a string (#196): `titleContains`, the same partition in
 *   title order, the titles read kept only if they contain it — here, not in a
 *   FilterExpression, which DynamoDB refuses on the index's own sort key. The
 *   limit counts the titles read, so a page of answers can be short or empty
 *   and still carry a cursor, and `scanned` says how many were read
 * - `RecentChanges`: `updated`, `descending` — tombstones included, since a
 *   feed that leaves out removals is not one a reader can keep up with
 */
export const listPages = async (
  client: DynamoDBDocumentClient,
  args: {
    workspaceRef: string
    listing: PageListing
    descending?: boolean
    limit?: number
    cursor?: string | null
  },
): Promise<{ pages: Item[]; scanned?: number; cursor?: string }> => {
  const start = startOf(args.workspaceRef, args.cursor)
  const result = await client.send(
    new QueryCommand({
      TableName: table('PAGE_TABLE'),
      ...listingQuery(args.listing),
      ScanIndexForward: !args.descending,
      Limit: Math.min(Math.max(args.limit ?? DRIVE_PAGE_SIZE, 1), DRIVE_PAGE_SIZE),
      ...(start ? { ExclusiveStartKey: start } : {}),
    }),
  )
  const cursor = cursorOf(args.workspaceRef, result.LastEvaluatedKey)
  const rows = result.Items ?? []
  if (args.listing.by !== 'titleContains') return { pages: rows, ...(cursor ? { cursor } : {}) }
  const text = normalizeName(args.listing.text)
  return {
    pages: rows.filter((row) => String(row.normalizedTitle).includes(text)),
    scanned: rows.length,
    ...(cursor ? { cursor } : {}),
  }
}

/**
 * Whether every live page has its place in `byTypeActive` (#266): the mark
 * the sweep leaves on the `Workspace` row once a whole pass found none
 * without one (`ACTIVE_ORDER_FILLED`).
 *
 * Remembered once seen, per table, for the life of the container: the mark is
 * never taken away, so a look that saw it is good for good, and only the
 * deployments still waiting for the sweep pay a read per listing. Per table
 * rather than once, so tests that each make their own tables do not inherit
 * each other's answer.
 */
const activeOrderFilledIn = new Set<string>()

export const activeOrderFilled = async (client: DynamoDBDocumentClient): Promise<boolean> => {
  const workspaces = table('WORKSPACE_TABLE')
  if (activeOrderFilledIn.has(workspaces)) return true
  const { Item } = await client.send(
    new GetCommand({
      TableName: workspaces,
      Key: { workspaceId: WORKSPACE_ID },
      ProjectionExpression: '#filled',
      ExpressionAttributeNames: { '#filled': ACTIVE_ORDER_FILLED },
    }),
  )
  const filled = typeof Item?.[ACTIVE_ORDER_FILLED] === 'string'
  if (filled) activeOrderFilledIn.add(workspaces)
  return filled
}

/**
 * The `active` list (#266): the active documents, most recently active first —
 * created, given a new body, or marked useful.
 *
 * Read from `byTypeActive` once the sweep has given every page written before
 * #266 its place there; until then from `byTypeStatus`, newest change first,
 * which holds every live page. The coarser order for a while is the price of
 * not leaving a single page out: a page with no `typeActiveSk` is not in
 * `byTypeActive` at all, and a list that silently drops pages is one nobody
 * can trust.
 *
 * **A cursor stays on the index it came from.** The two indexes' keys differ
 * — `typeActiveSk` against `typeStatusSk` — so the cursor says which one
 * issued it, and a list begun on the old index before the sweep finished is
 * walked to its end there, rather than handed to an index whose order it is
 * not a place in. Only a list started afresh asks which index to read.
 */
export const listActiveDocuments = async (
  client: DynamoDBDocumentClient,
  args: { workspaceRef: string; limit?: number; cursor?: string | null },
): Promise<{ pages: Item[]; cursor?: string; by: 'typeActive' | 'typeStatus' }> => {
  const start = startOf(args.workspaceRef, args.cursor)
  const by: 'typeActive' | 'typeStatus' = start
    ? 'typeActiveSk' in start
      ? 'typeActive'
      : 'typeStatus'
    : (await activeOrderFilled(client))
      ? 'typeActive'
      : 'typeStatus'
  const answer = await listPages(client, {
    workspaceRef: args.workspaceRef,
    listing: { by, type: 'document', status: 'active' },
    descending: true,
    ...(args.limit !== undefined ? { limit: args.limit } : {}),
    cursor: args.cursor ?? null,
  })
  return { pages: answer.pages, ...(answer.cursor ? { cursor: answer.cursor } : {}), by }
}

/**
 * The active documents no page links, newest change first (#183): candidates a
 * reorganisation has to find a place for, by cursor.
 *
 * **Candidates, not a census** (#184 review). The documents come from
 * `byTypeStatus`, an eventually consistent index ordered by when each page
 * last changed: a page closed or retyped a moment ago can still be in its
 * active-documents partition, and the cursor is a place in that order, not a
 * snapshot — a page changed while the list is walked moves, and can be passed
 * twice or not at all. So every page the index offers is read again from the
 * `Page` table, strongly, and kept only while it really is an active
 * document; and the list is said to be candidates, worth walking again later,
 * never every one.
 *
 * Reads up to `limit` active documents from `byTypeStatus` and checks each
 * title against the posting list `pages_linking` reads — this page's own row
 * and deleted pages' left out — all at once, under one deadline. Only the
 * ones with no link found are returned, so a page of answers can be short or
 * empty and still carry a cursor: the cursor is the place in the documents,
 * and `scanned` how many were checked.
 *
 * Every document read is checked, or the call is refused: one left unchecked
 * would be either dropped, which the cursor would skip for good, or listed as
 * unlinked without being known to be. And what is said is what the index
 * showed — `byKeyword` lags writes a moment, so a link made just now may not
 * show yet.
 */
export const unlinkedDocuments = async (
  client: DynamoDBDocumentClient,
  args: { workspaceRef: string; limit?: number; cursor?: string | null; deadlineMs?: number },
): Promise<{ pages: Item[]; scanned: number; cursor?: string }> => {
  const limit = Math.min(Math.max(args.limit ?? UNLINKED_PAGE_SIZE, 1), UNLINKED_PAGE_SIZE)
  const start = startOf(args.workspaceRef, args.cursor)
  // From the first read: an index query held up by throttling or the SDK's
  // retries spends this call's time like any other (#184 review).
  const deadline = Date.now() + (args.deadlineMs ?? UNLINKED_DEADLINE_MS)
  const refuse = (unchecked: number, read: number): never => {
    console.error(JSON.stringify({ event: 'pages.unlinked_unchecked', read, unchecked }))
    throw new PageRefusal(
      'invalid',
      'not every document read could be checked for links in time, so none are listed; call again with the same cursor',
    )
  }
  const result = await beforeDeadline(deadline, (abortSignal) =>
    client.send(
      new QueryCommand({
        TableName: table('PAGE_TABLE'),
        ...listingQuery({ by: 'typeStatus', type: 'document', status: 'active' }),
        ScanIndexForward: false,
        Limit: limit,
        ...(start ? { ExclusiveStartKey: start } : {}),
      }),
      { abortSignal },
    ),
  )
  if (result === OUT_OF_TIME) return refuse(0, 0)
  const offered = [...new Set((result.Items ?? []).map((row) => String(row.pageId)))]

  // What the index offered, as the table has it now. A key DynamoDB leaves
  // unprocessed is asked again while there is time; one still not read is a
  // page not known to be what the index says, and the call is refused.
  const current = new Map<string, Item>()
  let left = offered.map((pageId) => ({ workspaceId: WORKSPACE_ID, pageId }))
  for (let attempt = 0; left.length > 0; attempt += 1) {
    if (attempt > 0) {
      const pause = Math.min(50 * 2 ** (attempt - 1), 400)
      if (Date.now() + pause >= deadline) return refuse(left.length, offered.length)
      await new Promise((done) => setTimeout(done, pause))
    }
    const read = await beforeDeadline(deadline, (abortSignal) =>
      client.send(
        new BatchGetCommand({ RequestItems: { [table('PAGE_TABLE')]: { Keys: left, ConsistentRead: true } } }),
        { abortSignal },
      ),
    )
    if (read === OUT_OF_TIME) return refuse(left.length, offered.length)
    for (const row of read.Responses?.[table('PAGE_TABLE')] ?? []) current.set(String(row.pageId), row)
    left = (read.UnprocessedKeys?.[table('PAGE_TABLE')]?.Keys ?? []) as typeof left
  }
  const documents = offered
    .map((pageId) => current.get(pageId))
    .filter(
      (page): page is Item =>
        page !== undefined && page.deletedAt === undefined && page.type === 'document' && page.status === 'active',
    )

  /**
   * Whether the posting list shows a live page, other than this one, linking
   * its title — reading on, page by page, past its own row and deleted pages'
   * while the deadline allows (#184 review). Stopping at the first few rows
   * would leave a title whose first rows are all dead unanswerable, and the
   * same call again would stop at the same rows.
   */
  const linked = async (page: Item): Promise<boolean | typeof OUT_OF_TIME> => {
    let from: Item | undefined
    for (;;) {
      const rows = await beforeDeadline(deadline, (abortSignal) =>
        client.send(
          new QueryCommand({
            TableName: table('PAGE_KEYWORD_TABLE'),
            IndexName: 'byKeyword',
            KeyConditionExpression: 'keywordPk = :pk',
            ExpressionAttributeValues: { ':pk': keywordPk(WORKSPACE_ID, String(page.normalizedTitle)) },
            ScanIndexForward: false,
            Limit: 5,
            ...(from ? { ExclusiveStartKey: from } : {}),
          }),
          { abortSignal },
        ),
      )
      if (rows === OUT_OF_TIME) return OUT_OF_TIME
      const others = [...new Set((rows.Items ?? []).map((row) => String(row.pageId)))].filter(
        (id) => id !== page.pageId,
      )
      if (others.length > 0) {
        const found = await beforeDeadline(deadline, (abortSignal) =>
          client.send(
            new BatchGetCommand({
              RequestItems: {
                [table('PAGE_TABLE')]: {
                  Keys: others.map((pageId) => ({ workspaceId: WORKSPACE_ID, pageId })),
                  ProjectionExpression: 'pageId, deletedAt',
                },
              },
            }),
            { abortSignal },
          ),
        )
        if (found === OUT_OF_TIME || Object.keys(found.UnprocessedKeys ?? {}).length > 0) return OUT_OF_TIME
        if ((found.Responses?.[table('PAGE_TABLE')] ?? []).some((row) => row.deletedAt === undefined)) return true
      }
      from = rows.LastEvaluatedKey as Item | undefined
      if (!from) return false
    }
  }

  const checked = await Promise.all(documents.map((page) => linked(page)))
  if (checked.some((answer) => answer === OUT_OF_TIME)) {
    return refuse(checked.filter((answer) => answer === OUT_OF_TIME).length, documents.length)
  }
  const cursor = cursorOf(args.workspaceRef, result.LastEvaluatedKey)
  return {
    pages: documents.filter((_, index) => checked[index] === false),
    scanned: documents.length,
    ...(cursor ? { cursor } : {}),
  }
}

/**
 * The pages that declare one keyword — and so, with a title or `#n` as the
 * keyword, a page's backlinks.
 *
 * The posting list carries no status (copying it there would rewrite a hundred
 * rows on every close), so the pages are fetched and, if asked, the inactive
 * ones dropped after reading. That costs rows read for nothing when a keyword
 * has many closed pages; the read stops at `MAX_DRIVE_PAGES` index pages and
 * hands back a cursor, and how many rows were read per page returned is logged,
 * which is the number that will say whether a sparse index on active rows is
 * worth adding (#118 §4.1).
 */
export const pagesByKeyword = async (
  client: DynamoDBDocumentClient,
  args: {
    workspaceRef: string
    keyword: string
    activeOnly?: boolean
    descending?: boolean
    limit?: number
    cursor?: string | null
  },
): Promise<{ pages: Item[]; cursor?: string; rowsRead: number }> => {
  const keyword = normalizeName(args.keyword)
  const limit = Math.min(Math.max(args.limit ?? DRIVE_PAGE_SIZE, 1), DRIVE_PAGE_SIZE)
  let start = startOf(args.workspaceRef, args.cursor)
  const pages: Item[] = []
  let rowsRead = 0

  for (let read = 0; read < MAX_DRIVE_PAGES; read += 1) {
    // Never more rows than there is room left for, so stopping at the limit
    // stops at a row boundary the cursor can name.
    const result = await client.send(
      new QueryCommand({
        TableName: table('PAGE_KEYWORD_TABLE'),
        IndexName: 'byKeyword',
        KeyConditionExpression: 'keywordPk = :pk',
        ExpressionAttributeValues: { ':pk': keywordPk(WORKSPACE_ID, keyword) },
        ScanIndexForward: !args.descending,
        Limit: limit - pages.length,
        ...(start ? { ExclusiveStartKey: start } : {}),
      }),
    )
    const rows = result.Items ?? []
    rowsRead += rows.length
    start = result.LastEvaluatedKey

    const found = await batchGetAll(
      rows.map((row) => ({ workspaceId: WORKSPACE_ID, pageId: String(row.pageId) })),
      async (keys) => {
        const response = await client.send(
          new BatchGetCommand({ RequestItems: { [table('PAGE_TABLE')]: { Keys: keys } } }),
        )
        return {
          found: response.Responses?.[table('PAGE_TABLE')] ?? [],
          unprocessed: (response.UnprocessedKeys?.[table('PAGE_TABLE')]?.Keys ?? []) as Item[],
        }
      },
      'pages for a keyword',
    )
    const byId = new Map(found.map((page) => [String(page.pageId), page]))
    for (const row of rows) {
      const page = byId.get(String(row.pageId))
      // A deleted page's rows go with its catch-up; until then it is skipped.
      if (!page || page.deletedAt) continue
      if (args.activeOnly && page.status !== 'active') continue
      pages.push(page)
    }
    if (!start || pages.length >= limit) break
  }

  console.log(
    JSON.stringify({
      event: 'pages.keyword_read',
      rowsRead,
      returned: pages.length,
      activeOnly: args.activeOnly === true,
    }),
  )
  const cursor = cursorOf(args.workspaceRef, start)
  return { pages, rowsRead, ...(cursor ? { cursor } : {}) }
}

/**
 * The vocabulary, most recently linked first, or the keywords linked and not
 * written up — `WantedPages`.
 */
export const listKeywords = async (
  client: DynamoDBDocumentClient,
  args: { workspaceRef: string; which: 'vocabulary' | 'wanted'; limit?: number; cursor?: string | null },
): Promise<{ keywords: Item[]; cursor?: string }> => {
  const start = startOf(args.workspaceRef, args.cursor)
  const result = await client.send(
    new QueryCommand({
      TableName: table('KEYWORD_STAT_TABLE'),
      ...(args.which === 'vocabulary'
        ? {
            IndexName: 'byRecentUse',
            KeyConditionExpression: 'vocabularyPk = :pk',
            ExpressionAttributeValues: { ':pk': vocabularyPk(WORKSPACE_ID) },
          }
        : {
            IndexName: 'byWanted',
            KeyConditionExpression: 'wantedPk = :pk',
            ExpressionAttributeValues: { ':pk': wantedPk(WORKSPACE_ID) },
          }),
      ScanIndexForward: false,
      Limit: Math.min(Math.max(args.limit ?? DRIVE_PAGE_SIZE, 1), DRIVE_PAGE_SIZE),
      ...(start ? { ExclusiveStartKey: start } : {}),
    }),
  )
  const cursor = cursorOf(args.workspaceRef, result.LastEvaluatedKey)
  return { keywords: result.Items ?? [], ...(cursor ? { cursor } : {}) }
}
