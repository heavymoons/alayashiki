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

import { DRIVE_PAGE_SIZE, MAX_DRIVE_PAGES, WORKSPACE_ID } from '../../shared/constants'
import type { PageStatus, PageType } from '../../shared/constants'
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

/**
 * A page as it opens: its row, its current body, and its active comments.
 *
 * The hidden ones are not read — `byPageActive` holds only the active — and are
 * reported as a number, so a settled discussion costs a page nothing to carry.
 */
export const readPage = async (
  client: DynamoDBDocumentClient,
  pageId: string,
): Promise<
  | { page: Item; content: string; activeComments: Item[]; inactiveCommentCount: number }
  | undefined
> => {
  const { Item: page } = await client.send(
    new GetCommand({
      TableName: table('PAGE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, pageId },
      ConsistentRead: true,
    }),
  )
  if (!page) return undefined
  const [revision, activeComments] = await Promise.all([
    client.send(
      new GetCommand({
        TableName: table('PAGE_REVISION_TABLE'),
        Key: {
          workspacePageId: workspacePageId(WORKSPACE_ID, pageId),
          revisionId: String(page.currentRevisionId),
        },
        // Strongly, like the page: a revision committed with it is a revision
        // that must be visible with it, and an eventually consistent read could
        // answer "no such revision" for the one the page has just named.
        ConsistentRead: true,
      }),
    ),
    (async () => {
      const comments: Item[] = []
      let start: Item | undefined
      do {
        const result = await client.send(
          new QueryCommand({
            TableName: table('COMMENT_TABLE'),
            IndexName: 'byPageActive',
            KeyConditionExpression: 'activeCommentPk = :pk',
            ExpressionAttributeValues: { ':pk': activeCommentPk(WORKSPACE_ID, pageId) },
            ...(start ? { ExclusiveStartKey: start } : {}),
          }),
        )
        comments.push(...(result.Items ?? []))
        start = result.LastEvaluatedKey
      } while (start)
      return comments
    })(),
  ])
  if (!revision.Item) {
    // The page names a revision that is not there. That is never an empty
    // body: answering one would hand a reader a revision id to edit against
    // and nothing in it (#118 §8-13).
    console.error(
      JSON.stringify({
        event: 'page.revision_missing',
        pageId,
        revisionId: String(page.currentRevisionId),
      }),
    )
    throw new Error(`page ${pageId} names revision ${String(page.currentRevisionId)}, which is not there`)
  }
  return {
    page,
    content: String(revision.Item.content ?? ''),
    activeComments,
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
 * hidden comment is read, since a page opens with only the active ones. An
 * event is a status change, from and to.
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
    }
  | {
      entry: 'comment' | 'event'
      at: string
      commentId: string
      commentSk: string
      body: string
      status?: PageStatus
      resolvedRevisionId?: string
      hiddenAt?: string
      hiddenByActorId?: string
      fromStatus?: PageStatus
      toStatus?: PageStatus
      createdByActorId: string
      createdByAgent?: string
    }

const optional = (item: Item, field: string): string | undefined =>
  typeof item[field] === 'string' ? (item[field] as string) : undefined

const historyEntry = (item: Item, from: 'revisions' | 'comments'): HistoryEntry => {
  const agent = optional(item, 'createdByAgent')
  if (from === 'revisions') {
    const parent = optional(item, 'parentRevisionId')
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
    ...pick('hiddenAt'),
    ...pick('hiddenByActorId'),
    ...pick('fromStatus'),
    ...pick('toStatus'),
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
): Promise<{ entries: HistoryEntry[]; cursor?: string }> => {
  const descending = args.descending === true
  const limit = Math.min(Math.max(args.limit ?? 50, 1), DRIVE_PAGE_SIZE)
  const opened = openCursor(args.workspaceRef, args.cursor)
  let from: AnchorPositions | undefined
  if (opened.kind === 'ours') {
    const k = opened.k as { pageId?: unknown; positions?: unknown }
    if (k.pageId !== args.pageId) {
      throw new Error('this cursor is for the history of a different page; pass back the one this page gave you')
    }
    from = k.positions as AnchorPositions
  }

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
  // Nothing is filtered after the merge, so the position after the last row
  // taken is exactly where the next call starts. Laid over the positions this
  // call started from, because the merge names only the streams it took a row
  // from: a stream that gave nothing to this page would otherwise be left out
  // of the cursor, and read again from its first row on the next call.
  const taken = await merge.take(limit)
  const after = {
    ...(from ?? {}),
    ...(taken.length > 0 ? taken[taken.length - 1]!.positions : merge.positions()),
  }
  const entries = taken.map((row) => {
    const found = read.get(row.objectId)!
    return historyEntry(found.item, found.from)
  })
  return {
    entries,
    ...(merge.exhausted ? {} : { cursor: sealCursor(args.workspaceRef, { pageId: args.pageId, positions: after }) }),
  }
}

/** The listings that are one index and one partition each. */
export type PageListing =
  | { by: 'typeStatus'; type: PageType; status: PageStatus }
  | { by: 'size' }
  | { by: 'titlePrefix'; type: PageType; prefix: string }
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
 * - `AncientPages`: `typeStatus` document/active, ascending
 * - `LongPages`: `size`, `descending`
 * - title completion: `titlePrefix`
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
): Promise<{ pages: Item[]; cursor?: string }> => {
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
  return { pages: result.Items ?? [], ...(cursor ? { cursor } : {}) }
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
