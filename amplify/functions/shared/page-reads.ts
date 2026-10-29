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
