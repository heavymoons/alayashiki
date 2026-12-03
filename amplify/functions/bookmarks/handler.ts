import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb'

import { bookmarkLimit, bookmarkSearchTerm, isPageId, parseBookmarkCursor, titleMatches } from '../../shared/bookmarks'
import { WORKSPACE_ID } from '../../shared/constants'
import { bookmarkKey, bookmarkMemberPk, bookmarkMemberSk } from '../../shared/keys'
import { cancelledGuard, isCollision, retryingCollisions } from '../shared/conflict'

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))

const table = (name: 'BOOKMARK_TABLE' | 'MEMBER_TABLE' | 'PAGE_TABLE'): string => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not configured`)
  return value
}

/** The invocation payload Amplify's resolver sends; `identity` is a top-level field. */
type ResolverEvent = {
  fieldName: string
  arguments: {
    pageId?: string | null
    bookmarked?: boolean | null
    contains?: string | null
    limit?: number | null
    cursor?: string | null
  }
  identity?: { sub?: string } | null
}

export type BookmarkRow = {
  pageId: string
  title: string
  type: string | null
  status: string | null
  issueNumber: number | null
  deleted: boolean
  /** Purged, or no longer in this workspace at all (an import, a bogus row): nothing left to open. */
  gone: boolean
  bookmarkedAt: string
}

/**
 * Each member's own bookmarks (#307).
 *
 * **Whose bookmarks is never an argument.** Every key is built from the
 * caller's Cognito subject, the same value as their `memberId`, so there is no
 * way to name somebody else's — not by argument and not by cursor, which
 * carries only a position within the caller's own partition.
 *
 * A valid token is not a live membership, so every call also requires an
 * active `Member` row: on a write as a condition of the same transaction, so a
 * ban that lands in between still stops it; on a read as a consistent `Get`
 * first. The MCP role is denied every field not in `MCP_OPERATIONS`, so this is
 * the web's alone.
 *
 * **Titles are never copied here.** A listing reads each page's current row,
 * so a rename shows at once and a purge, which empties the title on the page,
 * leaves nothing behind in a bookmark.
 */
export const handler = async (event: ResolverEvent): Promise<unknown> => {
  const memberId = event.identity?.sub
  if (!memberId) {
    console.error(JSON.stringify({ event: 'bookmarks.no-identity', fieldName: event.fieldName }))
    throw new Error('unauthenticated')
  }

  switch (event.fieldName) {
    case 'setPageBookmark':
      return setPageBookmark(memberId, event)
    case 'pageBookmarked':
      return pageBookmarked(memberId, event)
    case 'listMyBookmarks':
      return listMyBookmarks(memberId, event)
    default:
      console.error(JSON.stringify({ event: 'bookmarks.unknown-field', fieldName: event.fieldName }))
      throw new Error(`bookmarks cannot answer ${event.fieldName}`)
  }
}

const pageIdOf = (event: ResolverEvent): string => {
  const pageId = event.arguments.pageId
  if (!isPageId(pageId)) throw new Error('invalid: pageId is not a page id')
  return pageId
}

const notActive = (memberId: string): Error => {
  console.log(JSON.stringify({ event: 'bookmarks.not-active', memberId }))
  return new Error('not an active member of this workspace')
}

/** A consistent read of the caller's row: a ban takes effect on the next request, not after replication. */
const requireActive = async (memberId: string): Promise<void> => {
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('MEMBER_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, memberId },
      ProjectionExpression: '#status',
      ExpressionAttributeNames: { '#status': 'status' },
      ConsistentRead: true,
    }),
  )
  if (Item?.status !== 'active') throw notActive(memberId)
}

const memberGuard = (memberId: string) => ({
  ConditionCheck: {
    TableName: table('MEMBER_TABLE'),
    Key: { workspaceId: WORKSPACE_ID, memberId },
    ConditionExpression: 'attribute_exists(memberId) AND #status = :active',
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: { ':active': 'active' },
  },
})

/**
 * Adds or removes the caller's bookmark of a page; true when it is now
 * bookmarked. Either is idempotent.
 *
 * Adding is for a page that is there to be read: not one never made, deleted
 * or purged. Removing is always allowed, so a bookmark of a page that has since
 * gone can still be cleared.
 */
const setPageBookmark = async (memberId: string, event: ResolverEvent): Promise<boolean> => {
  const pageId = pageIdOf(event)
  if (typeof event.arguments.bookmarked !== 'boolean') throw new Error('invalid: bookmarked must be true or false')
  const key = { workspaceId: WORKSPACE_ID, bookmarkKey: bookmarkKey(memberId, pageId) }

  if (!event.arguments.bookmarked) {
    try {
      await retryingCollisions('bookmark-remove', isCollision, () =>
        client.send(
          new TransactWriteCommand({
            TransactItems: [memberGuard(memberId), { Delete: { TableName: table('BOOKMARK_TABLE'), Key: key } }],
          }),
        ),
      )
    } catch (error) {
      if (cancelledGuard(error, 1) === 0) throw notActive(memberId)
      logFailure('remove', memberId, error)
      throw error
    }
    console.log(JSON.stringify({ event: 'bookmarks.removed', memberId, pageId }))
    return false
  }

  const createdAt = new Date().toISOString()
  try {
    await retryingCollisions('bookmark-add', isCollision, () =>
      client.send(
        new TransactWriteCommand({
          TransactItems: [
            memberGuard(memberId),
            {
              ConditionCheck: {
                TableName: table('PAGE_TABLE'),
                Key: { workspaceId: WORKSPACE_ID, pageId },
                ConditionExpression:
                  'attribute_exists(pageId) AND attribute_not_exists(deletedAt) AND attribute_not_exists(purgeState)',
              },
            },
            {
              Put: {
                TableName: table('BOOKMARK_TABLE'),
                Item: {
                  ...key,
                  memberId,
                  pageId,
                  bookmarkMemberPk: bookmarkMemberPk(WORKSPACE_ID, memberId),
                  bookmarkMemberSk: bookmarkMemberSk(createdAt, pageId),
                  createdAt,
                },
                ConditionExpression: 'attribute_not_exists(bookmarkKey)',
              },
            },
          ],
        }),
      ),
    )
  } catch (error) {
    const guard = cancelledGuard(error, 3)
    if (guard === 0) throw notActive(memberId)
    if (guard === 1) {
      console.log(JSON.stringify({ event: 'bookmarks.page-unavailable', memberId, pageId }))
      throw new Error('notFound: there is no page with this id to bookmark, or it was deleted')
    }
    // Already bookmarked: the existing row and its place in the list stand.
    if (guard === 2) return true
    logFailure('add', memberId, error)
    throw error
  }
  console.log(JSON.stringify({ event: 'bookmarks.added', memberId, pageId }))
  return true
}

const pageBookmarked = async (memberId: string, event: ResolverEvent): Promise<boolean> => {
  const pageId = pageIdOf(event)
  await requireActive(memberId)
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('BOOKMARK_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, bookmarkKey: bookmarkKey(memberId, pageId) },
      ProjectionExpression: 'bookmarkKey',
      // The row's own table, read consistently: right after a toggle the answer is the toggle's.
      ConsistentRead: true,
    }),
  )
  return Item !== undefined
}

type PageRow = {
  pageId: string
  title?: string
  type?: string
  status?: string
  issueNumber?: number
  deletedAt?: string
  purgeState?: string
}

/**
 * The caller's bookmarks, newest first, `limit` at a time.
 *
 * With `contains`, only those whose current title contains it. The filter runs
 * after the read, so a page of answers can be short — even empty — and still
 * carry a cursor; the caller keeps asking until none comes back, as with
 * `listDerivedPages`' `contains`.
 */
const listMyBookmarks = async (
  memberId: string,
  event: ResolverEvent,
): Promise<{ items: BookmarkRow[]; cursor: string | null }> => {
  const limit = bookmarkLimit(event.arguments.limit)
  const term = bookmarkSearchTerm(event.arguments.contains)
  const after = parseBookmarkCursor(event.arguments.cursor)
  await requireActive(memberId)

  const pk = bookmarkMemberPk(WORKSPACE_ID, memberId)
  const { Items = [], LastEvaluatedKey } = await client.send(
    new QueryCommand({
      TableName: table('BOOKMARK_TABLE'),
      IndexName: 'byMemberCreated',
      KeyConditionExpression: 'bookmarkMemberPk = :pk',
      ExpressionAttributeValues: { ':pk': pk },
      ScanIndexForward: false,
      Limit: limit,
      ...(after
        ? {
            ExclusiveStartKey: {
              bookmarkMemberPk: pk,
              bookmarkMemberSk: bookmarkMemberSk(after.createdAt, after.pageId),
              workspaceId: WORKSPACE_ID,
              bookmarkKey: bookmarkKey(memberId, after.pageId),
            },
          }
        : {}),
    }),
  )

  const marks = Items.filter((item) => isPageId(item.pageId)).map((item) => ({
    pageId: String(item.pageId),
    createdAt: String(item.createdAt),
  }))
  const pages = await readPages(marks.map((mark) => mark.pageId))

  const items: BookmarkRow[] = []
  for (const mark of marks) {
    const page = pages.get(mark.pageId)
    const gone = !page || page.purgeState !== undefined
    const title = gone ? '' : (page.title ?? '')
    if (term !== null && (gone || !titleMatches(title, term))) continue
    items.push({
      pageId: mark.pageId,
      title,
      type: page?.type ?? null,
      status: page?.status ?? null,
      issueNumber: page?.issueNumber ?? null,
      deleted: page?.deletedAt !== undefined,
      gone,
      bookmarkedAt: mark.createdAt,
    })
  }

  const last = Items.at(-1)
  return {
    items,
    cursor: LastEvaluatedKey && last ? String(last.bookmarkMemberSk) : null,
  }
}

/** The pages' current rows. Missing ids are simply absent from the map. */
const readPages = async (ids: string[]): Promise<Map<string, PageRow>> => {
  const found = new Map<string, PageRow>()
  let keys: Record<string, unknown>[] = [...new Set(ids)].map((pageId) => ({ workspaceId: WORKSPACE_ID, pageId }))
  for (let attempt = 0; keys.length > 0; attempt += 1) {
    if (attempt >= 4) {
      console.error(JSON.stringify({ event: 'bookmarks.pages-unprocessed', count: keys.length }))
      throw new Error('could not read the bookmarked pages; try again')
    }
    const { Responses, UnprocessedKeys } = await client.send(
      new BatchGetCommand({
        RequestItems: {
          [table('PAGE_TABLE')]: {
            Keys: keys,
            ProjectionExpression: 'pageId, title, #type, #status, issueNumber, deletedAt, purgeState',
            ExpressionAttributeNames: { '#type': 'type', '#status': 'status' },
          },
        },
      }),
    )
    for (const row of Responses?.[table('PAGE_TABLE')] ?? []) found.set(String(row.pageId), row as PageRow)
    keys = (UnprocessedKeys?.[table('PAGE_TABLE')]?.Keys as Record<string, unknown>[] | undefined) ?? []
    if (keys.length > 0) await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt))
  }
  return found
}

const logFailure = (doing: string, memberId: string, error: unknown): void => {
  console.error(
    JSON.stringify({
      event: 'bookmarks.write-failed',
      doing,
      memberId,
      error: error instanceof Error ? error.name : String(error),
    }),
  )
}
