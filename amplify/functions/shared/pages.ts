/**
 * Writing pages: the transactions, the keyword catch-up after them, and the
 * tallies after that.
 *
 * The key design is #118 and this is that design, written down once. Each
 * write is one `TransactWriteItems` of two to eight actions — the page, its
 * revision, its comment or both, the names it takes or gives up, and whether
 * those titles now have a document — sent only after asking whether an import
 * holds the workspace, and then, in the same request, the keyword rows are
 * brought up to the revision that committed (§3.2). They are not in the
 * transaction because a hundred of them do not fit beside the page, and they
 * do not need to be: the posting list answers "what might be relevant" and
 * never "may I".
 *
 * **Nothing here is reachable through a tool yet.** The old surface and this
 * one may not be exposed side by side (Requirements R1), so stage 1 is the
 * library and its tests, stage 2a puts GraphQL fields over it
 * (`objects/page-resolvers.ts`), and stage 2b swaps the tools onto those.
 *
 * Every function takes its client, as `tagstats.ts` does, so the reconcile
 * sweep can drive the catch-up with its own.
 */
import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb'

import {
  COLLISION_ATTEMPTS,
  IMPORT_CHECK_FRESH_MS,
  ISSUE_SEQUENCE,
  KEYWORD_BATCH_ACTIONS,
  MAX_COMMENT_BYTES,
  MAX_PAGE_CONTENT_BYTES,
  MAX_REDACTION_TARGETS,
  MAX_TRANSACT_ACTIONS,
  TALLY_CHUNK_ITEMS,
  WORKSPACE_ID,
} from '../../shared/constants'
import type { PageFormat, PageStatus, PageType } from '../../shared/constants'
import { utf8ByteLength } from '../../shared/content'
import { newId, snippetOf } from '../../shared/ids'
import {
  ISSUE_KEYWORD,
  actorPk,
  actorSk,
  activeCommentPk,
  commentSk,
  documentName,
  indexPendingPk,
  indexPendingSk,
  issueName,
  keywordPk,
  linkedSk,
  normalizeName,
  pageSizePk,
  pageSizeSk,
  pageTitlePk,
  pageTypeActiveSk,
  pageTypeStatusPk,
  pageTypeStatusSk,
  workspacePageId,
  wsUpdatedPk,
  wsUpdatedSk,
  titleProblem,
} from '../../shared/keys'
import type { RedactionCaller } from '../../shared/decisions'
import { keywordStatIndexKeys } from '../../shared/keyword-stats'
import { formatOf, formatProblem, keywordsOf, snippetSourceOf } from '../../shared/page-format'
import { keywordRefusal } from '../../shared/wikitext'
import { isCollision, isItemCollision, retryingCollisions } from './conflict'
import { heldTransfer, importInProgressMessage } from './transfer'

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

export type Action = NonNullable<TransactWriteCommandInput['TransactItems']>[number]

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

/**
 * Why a page write did not happen, in a form a caller can branch on.
 *
 * `conflict` is the compare-and-swap losing: somebody wrote first, so read
 * again and decide again. `nameTaken` is a document title some other page
 * already answers to, which reading again will not change. `gone` is a page
 * that was deleted or purged, `notFound` one that never was, and `importing`
 * an import restoring the workspace. `forbidden` is a caller this operation is
 * not for: only redaction and the purges (#231) are held to more than an
 * active membership.
 */
export type PageRefusalCode = 'invalid' | 'conflict' | 'nameTaken' | 'notFound' | 'gone' | 'importing' | 'forbidden'

export class PageRefusal extends Error {
  constructor(
    readonly code: PageRefusalCode,
    message: string,
  ) {
    super(message)
    this.name = 'PageRefusal'
  }
}

/**
 * Which action of a transaction it is, so a cancellation can be read.
 *
 * `CancellationReasons` is positional. Rather than counting positions at each
 * call site, every action carries its role, and the first one whose condition
 * failed says what happened.
 */
export type Role =
  | 'revision'
  | 'page'
  | 'newName'
  | 'oldName'
  | 'event'
  | 'comment'
  | 'keywordStat'
  // Redaction's checks (#231): who asks, with which key, and that no transfer holds the workspace.
  | 'member'
  | 'apiKey'
  | 'workspace'
  | 'audit'
  // A file's purge (#231): the `PageFile` row it marks.
  | 'file'
export type Step = { role: Role; action: Action }

/**
 * The transaction, checked against the limit it is actually held to.
 *
 * The page writes are two to eight actions and could not reach the limit; the
 * catch-up batches are sized to meet it exactly. Counting the assembled list is
 * the count that cannot be out of step with what is sent, and refusing in
 * words beats DynamoDB's `Member must have length less than or equal to 100`.
 */
export const pageBudgetRefusal = (actions: number, doing: string): string | null =>
  actions <= MAX_TRANSACT_ACTIONS
    ? null
    : `${doing} needs ${actions} actions in one transaction, and one transaction takes at most` +
      ` ${MAX_TRANSACT_ACTIONS}`

const withinBudget = (items: readonly Action[], doing: string): Action[] => {
  const refusal = pageBudgetRefusal(items.length, doing)
  if (refusal) {
    console.error(JSON.stringify({ event: 'page.over_budget', doing, actions: items.length }))
    throw new Error(refusal)
  }
  return [...items]
}

// ---------------------------------------------------------------------------
// The import fence, asked before sending
// ---------------------------------------------------------------------------

/**
 * Refuses, with `PageRefusal('importing')`, while an import holds the
 * workspace. Called before every page transaction is sent.
 */
export type ImportGate = () => Promise<void>

/**
 * The import fence for page writes: a strongly consistent read of the
 * `Workspace` row before sending, never a `ConditionCheck` inside the
 * transaction (#118 §8, #121).
 *
 * Inside the transaction it made every page write name the same row, and
 * DynamoDB refuses transactions that touch one item at the same moment with
 * `TransactionConflict` — so writes to unrelated pages refused each other, a
 * third of them at four writers. Asked before, the question touches nothing a
 * write could collide on. It is the shape `assertNotImporting` in
 * `objects/handler.ts` already takes, and it is sound for the same reason:
 * an import takes its hold and then waits `IMPORT_SETTLE_MS`, twice a writer's
 * life, before it reads or writes anything, so a transaction sent within
 * `WRITE_REQUEST_TIMEOUT_SECONDS` of a look that saw no hold cannot overlap it.
 *
 * In a request, that bound holds by itself: the function is killed at the
 * timeout, so every send is within it of the look the request began with. The
 * sweep lives ten times as long, so a look is trusted for
 * `IMPORT_CHECK_FRESH_MS` and then asked again — which is why this is a gate a
 * whole request or pass shares rather than one read: inside a request it costs
 * one `GetItem`, however many transactions follow.
 *
 * A look is dated from before its read was sent, so the time the read took is
 * counted against it rather than given to it.
 */
export const importGate = (
  client: DynamoDBDocumentClient,
  clock: () => number = Date.now,
): ImportGate => {
  let clearedAt: number | undefined
  return async () => {
    const at = clock()
    if (clearedAt !== undefined && at - clearedAt < IMPORT_CHECK_FRESH_MS) return
    const { Item } = await client.send(
      new GetCommand({
        TableName: table('WORKSPACE_TABLE'),
        Key: { workspaceId: WORKSPACE_ID },
        ConsistentRead: true,
      }),
    )
    const held = heldTransfer(Item)
    if (held?.transferKind === 'import') {
      clearedAt = undefined
      console.log(JSON.stringify({ event: 'page.import_held', importId: held.transferId }))
      throw new PageRefusal('importing', importInProgressMessage(held))
    }
    clearedAt = at
  }
}

type Reason = { Code?: string; Item?: Record<string, unknown> }

const reasonsOf = (error: unknown): Reason[] | undefined =>
  error instanceof Error && error.name === 'TransactionCanceledException'
    ? ((error as { CancellationReasons?: Reason[] }).CancellationReasons ?? [])
    : undefined

/**
 * What a write is told when every attempt collided with somebody else's.
 *
 * Not "this page changed": nothing it read was wrong, and reading again would
 * find the same. It met other writes to the same rows at the same moment, as
 * many times as it was allowed to try, and wrote nothing.
 */
const collidedMessage = (doing: string): string =>
  `could not ${doing}: it met other writes to the same rows at the same moment` +
  ` ${COLLISION_ATTEMPTS} times running, and nothing was written. Send it again`

/**
 * Sends one page transaction and turns a cancellation into a `PageRefusal`.
 *
 * The gate is asked before every attempt, so no attempt goes out on a look at
 * the import hold older than the gate allows. `explain` is asked about the
 * first action whose condition failed — that is an answer, and is never sent
 * again. A `TransactionConflict` with no failed condition is only a collision,
 * and is sent again after a wait (`retryingCollisions`); a write that collided
 * every time says so.
 */
export const sendSteps = async (
  client: DynamoDBDocumentClient,
  gate: ImportGate,
  steps: readonly Step[],
  doing: string,
  explain: (role: Role, item: Record<string, unknown> | undefined) => PageRefusal,
): Promise<void> => {
  const items = withinBudget(
    steps.map((step) => step.action),
    doing,
  )
  try {
    await retryingCollisions(doing, isCollision, async () => {
      await gate()
      await client.send(new TransactWriteCommand({ TransactItems: items }))
    })
  } catch (error) {
    if (error instanceof PageRefusal) throw error
    const reasons = reasonsOf(error)
    if (!reasons) throw error
    const failed = reasons.findIndex((reason) => reason.Code === 'ConditionalCheckFailed')
    if (failed >= 0 && failed < steps.length) {
      throw explain(steps[failed]!.role, reasons[failed]!.Item)
    }
    if (isCollision(error)) {
      console.error(JSON.stringify({ event: 'page.collided_out', doing, attempts: COLLISION_ATTEMPTS }))
      throw new PageRefusal('conflict', collidedMessage(doing))
    }
    throw error
  }
}

/**
 * One attribute of the row a failed condition saw.
 *
 * The Document Client does not unmarshall an error's contents, so
 * `CancellationReasons[i].Item` arrives as `{ kind: { S: 'comment' } }`; both
 * shapes are read, as `heldTransfer` reads them, rather than betting on one.
 */
const textOf = (item: Record<string, unknown> | undefined, name: string): string | undefined => {
  const value = item?.[name]
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && typeof (value as { S?: unknown }).S === 'string') {
    return (value as { S: string }).S
  }
  return undefined
}

const stale = (item: Record<string, unknown> | undefined): PageRefusal =>
  textOf(item, 'deletedAt') !== undefined
    ? new PageRefusal('gone', 'this page has been deleted')
    : new PageRefusal(
        'conflict',
        'this page changed since you read it: somebody wrote first. Read it again, and write' +
          ' against the revision it has now',
      )

/**
 * `updatedAt` never goes backwards (#118 §8-15).
 *
 * A write fixes its time before it reads, so one that read, stalled, and
 * committed after somebody else's later write would put the page's time — and
 * its place in `RecentChanges` and `AncientPages` — back to before that write.
 * Every write that sets `updatedAt` therefore holds it at or below its own, and
 * its own is never earlier than the `updatedAt` it read.
 */
const NOT_BACKWARDS = '(attribute_not_exists(updatedAt) OR updatedAt <= :now)'

/** The time a write uses: the clock, or the page's own time if that is later. */
const notBefore = (clock: string, updatedAt: string | undefined): string =>
  updatedAt !== undefined && updatedAt > clock ? updatedAt : clock

/**
 * A redaction's time (#231): the clock, or a millisecond past the page's own
 * time if the clock is not already later.
 *
 * `notBefore` lets a write keep the page's time, and so its `wsUpdatedSk`,
 * when it lands in the same millisecond or the clock has stepped back; a
 * reader of `get_updates` whose cursor is that very row (`> since`) would then
 * not hear of it. For an edit that is a known edge; for a redaction it is the
 * notice a reader keeping a copy gets, so the page's own row always moves.
 * Held in the transaction by `STRICTLY_FORWARD`. It does not order this row
 * after another page's written by a clock that runs ahead, or one an index has
 * not caught up with: the feed is time-ordered, not a sequence.
 */
export const strictlyAfter = (clock: string, updatedAt: string | undefined): string => {
  if (updatedAt === undefined || clock > updatedAt) return clock
  const at = Date.parse(updatedAt)
  return Number.isNaN(at) ? clock : new Date(at + 1).toISOString()
}

/** `NOT_BACKWARDS`, but never the same time either: what makes `strictlyAfter` hold. */
export const STRICTLY_FORWARD = '(attribute_not_exists(updatedAt) OR updatedAt < :now)'

/**
 * How a write refused by its time alone is told apart from a real conflict.
 *
 * Losing on time is not losing on content: the revision, status and type the
 * write holds are as it read them, and only a later write's time is in the
 * way. So it is read and sent again, up to `CLOCK_ATTEMPTS` times in all,
 * rather than handed back to the caller as somebody having written first.
 */
const BEHIND =
  'another write to this page landed at a later time while this one was on its way; write it again'
const CLOCK_ATTEMPTS = 3

/**
 * Whether the row that refused a page write differs from what the write read
 * only in being later — judged from `ALL_OLD`, against the conditions that
 * write actually held. A row that is gone, deleted, or moved on in anything
 * held is a conflict as before.
 */
const onlyBehind = (
  item: Record<string, unknown> | undefined,
  held: { revisionId?: string; status?: PageStatus; type?: PageType },
  now: string,
): boolean => {
  if (!item || textOf(item, 'deletedAt') !== undefined || item.purgeState !== undefined) return false
  if (held.revisionId !== undefined && textOf(item, 'currentRevisionId') !== held.revisionId) return false
  if (held.status !== undefined && textOf(item, 'status') !== held.status) return false
  if (held.type !== undefined && textOf(item, 'type') !== held.type) return false
  const updatedAt = textOf(item, 'updatedAt')
  return updatedAt !== undefined && updatedAt > now
}

const behind = (): PageRefusal => new PageRefusal('conflict', BEHIND)

/** Runs one read-and-write until it is not refused by time alone, or the attempts are spent. */
const retryingBehind = async <T>(doing: string, write: () => Promise<T>): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await write()
    } catch (error) {
      const isBehind = error instanceof PageRefusal && error.message === BEHIND
      if (!isBehind || attempt >= CLOCK_ATTEMPTS) throw error
      console.log(JSON.stringify({ event: 'page.clock_behind', doing, attempt }))
    }
  }
}

// ---------------------------------------------------------------------------
// What a write may be
// ---------------------------------------------------------------------------

/** A title, normalised and checked. A document's is its identity; an issue's may repeat. */
export const validateTitle = (type: PageType, title: string): string => {
  const problem = titleProblem(type, title)
  if (problem !== undefined) throw new PageRefusal('invalid', problem)
  return normalizeName(title)
}

/**
 * A body, measured and read for its keywords — as its format says (#339): a
 * drawing declares them in its `<title>` and `<desc>` only. The limit is the
 * same for both, on the source as written.
 */
export const validateContent = (
  content: string,
  format: PageFormat = 'markdown',
): { keywords: string[]; contentBytes: number } => {
  const contentBytes = utf8ByteLength(content)
  if (contentBytes > MAX_PAGE_CONTENT_BYTES) {
    throw new PageRefusal(
      'invalid',
      `a page body may be at most ${MAX_PAGE_CONTENT_BYTES} bytes; this one is ${contentBytes}.` +
        ' Split it into pages that link each other',
    )
  }
  const keywords = keywordsOf(content, format)
  const refusal = keywordRefusal(keywords)
  if (refusal) throw new PageRefusal('invalid', refusal)
  return { keywords, contentBytes }
}

/** A format the page's type may have: an issue is Markdown (#339). */
const validateFormat = (type: PageType, format: PageFormat): void => {
  const problem = formatProblem(type, format)
  if (problem !== undefined) throw new PageRefusal('invalid', problem)
}

/** A comment body held to its limit, whichever write carries it. */
const checkCommentBytes = (body: string): void => {
  const bytes = utf8ByteLength(body)
  if (bytes > MAX_COMMENT_BYTES) {
    throw new PageRefusal(
      'invalid',
      `a comment may be at most ${MAX_COMMENT_BYTES} bytes; this one is ${bytes}`,
    )
  }
}

/**
 * The comment a page write carries, or none (#131).
 *
 * Blank is none rather than a refusal: the field is a summary of the write
 * offered beside the body, and a form or an agent that left it empty meant to
 * say nothing, not to ask for an error. One with something in it is held to
 * the limit a comment has anywhere, before anything is written — an edit is
 * not half-done because its comment was too long.
 */
export const validateWriteComment = (comment: string | null | undefined): string | undefined => {
  if (comment === null || comment === undefined || comment.trim() === '') return undefined
  checkCommentBytes(comment)
  return comment
}

// ---------------------------------------------------------------------------
// The actions
// ---------------------------------------------------------------------------

type Who = { actorId: string; agent?: string | null }

const attribution = (who: Who, createdAt: string, id: string) => ({
  createdByActorId: who.actorId,
  ...(who.agent ? { createdByAgent: who.agent } : {}),
  createdAt,
  actorPk: actorPk(WORKSPACE_ID, who.actorId),
  actorSk: actorSk(createdAt, id),
})

export const revisionStep = (args: {
  pageId: string
  revisionId: string
  parentRevisionId?: string
  content: string
  contentBytes: number
  /** Recorded only when it is not Markdown: a revision with none is Markdown (#339). */
  format?: PageFormat
  title: string
  type: PageType
  who: Who
  now: string
}): Step => ({
  role: 'revision',
  action: {
    Put: {
      TableName: table('PAGE_REVISION_TABLE'),
      Item: {
        workspacePageId: workspacePageId(WORKSPACE_ID, args.pageId),
        revisionId: args.revisionId,
        workspaceId: WORKSPACE_ID,
        pageId: args.pageId,
        ...(args.parentRevisionId ? { parentRevisionId: args.parentRevisionId } : {}),
        content: args.content,
        contentBytes: args.contentBytes,
        ...(args.format === 'svg' ? { format: args.format } : {}),
        title: args.title,
        type: args.type,
        ...attribution(args.who, args.now, args.revisionId),
        __typename: 'PageRevision',
      },
      ConditionExpression: 'attribute_not_exists(revisionId)',
    },
  },
})

/** A status change, as the timeline records it. Never active: it is not a discussion. */
export const eventStep = (args: {
  pageId: string
  from: PageStatus
  to: PageStatus
  who: Who
  now: string
}): Step => {
  const commentId = newId()
  return {
    role: 'event',
    action: {
      Put: {
        TableName: table('COMMENT_TABLE'),
        Item: {
          workspacePageId: workspacePageId(WORKSPACE_ID, args.pageId),
          commentSk: commentSk(args.now, commentId),
          commentId,
          workspaceId: WORKSPACE_ID,
          pageId: args.pageId,
          kind: 'event',
          body: `status: ${args.from} → ${args.to}`,
          fromStatus: args.from,
          toStatus: args.to,
          ...attribution(args.who, args.now, commentId),
          __typename: 'Comment',
        },
        ConditionExpression: 'attribute_not_exists(commentSk)',
      },
    },
  }
}

const nameKey = (name: string) => ({ workspaceId: WORKSPACE_ID, name })

const takeName = (name: string, pageId: string, now: string): Step => ({
  role: 'newName',
  action: {
    Put: {
      TableName: table('PAGE_NAME_TABLE'),
      Item: { ...nameKey(name), pageId, createdAt: now, __typename: 'PageName' },
      // The whole of uniqueness. A second document with this title, or a rename
      // onto it, fails here, in the transaction, whoever read what first.
      ConditionExpression: 'attribute_not_exists(#name)',
      ExpressionAttributeNames: { '#name': 'name' },
    },
  },
})

const giveUpName = (name: string, pageId: string): Step => ({
  role: 'oldName',
  action: {
    Delete: {
      TableName: table('PAGE_NAME_TABLE'),
      Key: nameKey(name),
      // Only this page's own row. A name that has meanwhile come to mean another
      // page is not this write's to take away.
      ConditionExpression: 'pageId = :me',
      ExpressionAttributeValues: { ':me': pageId },
    },
  },
})

/**
 * Whether a document now has this keyword as its title, written in the
 * transaction that takes or gives up the title's `PageName` row (#118 §8-12).
 *
 * Transactions on one item are serialised, so `hasDocument` moves in the same
 * order the name's owner does: a rename that gave a title up can no longer
 * land its `false` after a create that took the title again. The index keys
 * are not written here — they depend on the count as well — but afterwards,
 * by `settleKeywordDocuments`, conditioned on the `version` this moves.
 */
const keywordDocumentStep = (keyword: string, hasDocument: boolean): Step => ({
  role: 'keywordStat',
  action: {
    Update: {
      TableName: table('KEYWORD_STAT_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, keyword },
      UpdateExpression: 'SET hasDocument = :has, #typename = :type ADD #version :one',
      ExpressionAttributeNames: { '#version': 'version', '#typename': '__typename' },
      ExpressionAttributeValues: { ':has': hasDocument, ':one': 1, ':type': 'KeywordStat' },
    },
  },
})

const pageKey = (pageId: string) => ({ workspaceId: WORKSPACE_ID, pageId })

/** Every write that moves a revision leaves the page owing a catch-up, until one finishes. */
const PENDING_SET =
  'pendingSince = if_not_exists(pendingSince, :now), indexPendingPk = :ipPk,' +
  ' indexPendingSk = if_not_exists(indexPendingSk, :ipSk)'
const pendingValues = (pageId: string, now: string) => ({
  ':now': now,
  ':ipPk': indexPendingPk(WORKSPACE_ID),
  ':ipSk': indexPendingSk(now, pageId),
})

/** Writable: not deleted, and not on its way to being purged. */
const LIVE = 'attribute_not_exists(deletedAt) AND attribute_not_exists(purgeState)'

/**
 * Every transaction that writes the page row counts itself on it (#124 §2).
 *
 * The export reads a page, then its revisions, comments and keyword rows, then
 * the page again, and keeps what it read only if no page transaction committed
 * in between. Nothing else on the row can say that: hiding a comment and
 * showing it again moves `activeCommentCount` down and back up and leaves
 * `updatedAt` alone, so the row reads the same before and after although a
 * comment changed underneath. A counter that only ever goes up cannot come back
 * to a value it had, so two equal readings mean nothing committed between them.
 *
 * Added by all nine transactions that carry a `page` step — create, edit,
 * status, comment, hide, restore, delete, redact (#231) and marking a page
 * useful (#266), which changes `lastActiveAt`, a field the archive carries —
 * and by the transactions of a page's purge that mark it and empty its rows
 * (`page-purge.ts`), and by nothing else. The keyword
 * catch-up leaves it alone: it writes `indexedRevisionId` and the posting rows,
 * neither of which an archive carries, so reading across one is harmless. So
 * does the sweep that gives a page from before #266 its `lastActiveAt`
 * (`fillActiveOrder` in the reconcile handler): it writes the page's
 * `updatedAt` there, which is exactly what an import gives a page the archive
 * has no `lastActiveAt` for, so an export that read across it carries the same
 * page either way. A row written before this existed has none, which counts
 * as zero.
 */
const COUNT_WRITE = 'writeCount :one'

/**
 * A comment, as its row is put: active, and in the index a page opens from.
 *
 * Shared by `commentOnPage` and by a page write that carries a comment, so the
 * two cannot drift into rows a reader tells apart. `postedWithRevisionId` is
 * the revision written in the same transaction, when there is one: the
 * comment's time is that revision's too, but which of the two the history
 * lists first is the merge's to decide, so the link is recorded rather than
 * left to be inferred from the times (#131 §2-2).
 */
const commentStep = (args: {
  pageId: string
  commentId: string
  body: string
  postedWithRevisionId?: string
  who: Who
  now: string
}): Step => ({
  role: 'comment',
  action: {
    Put: {
      TableName: table('COMMENT_TABLE'),
      Item: {
        workspacePageId: workspacePageId(WORKSPACE_ID, args.pageId),
        commentSk: commentSk(args.now, args.commentId),
        commentId: args.commentId,
        workspaceId: WORKSPACE_ID,
        pageId: args.pageId,
        kind: 'comment',
        body: args.body,
        status: 'active',
        activeCommentPk: activeCommentPk(WORKSPACE_ID, args.pageId),
        ...(args.postedWithRevisionId ? { postedWithRevisionId: args.postedWithRevisionId } : {}),
        ...attribution(args.who, args.now, args.commentId),
        __typename: 'Comment',
      },
      ConditionExpression: 'attribute_not_exists(commentSk)',
    },
  },
})

/** What a page write carries to say what it changed, posted beside the revision (#131). */
export type WriteComment = { commentId: string; body: string }

export const createSteps = (args: {
  pageId: string
  revisionId: string
  type: PageType
  title: string
  normalizedTitle: string
  issueNumber?: number
  content: string
  contentBytes: number
  /** Markdown when left out. */
  format?: PageFormat
  keywords: readonly string[]
  /** Posted with the page, in the same transaction, saying what it is for. */
  comment?: WriteComment
  who: Who
  now: string
}): Step[] => {
  const { pageId, now } = args
  const name =
    args.type === 'document' ? documentName(args.normalizedTitle) : issueName(args.issueNumber!)
  return [
    {
      role: 'page',
      action: {
        Put: {
          TableName: table('PAGE_TABLE'),
          Item: {
            ...pageKey(pageId),
            type: args.type,
            status: 'active',
            title: args.title,
            normalizedTitle: args.normalizedTitle,
            ...(args.issueNumber !== undefined ? { issueNumber: args.issueNumber } : {}),
            currentRevisionId: args.revisionId,
            // The current revision's format, as `snippet` is its text: what an
            // edit that names none keeps (#339). Absent is Markdown.
            ...(args.format === 'svg' ? { format: args.format } : {}),
            snippet: snippetOf(snippetSourceOf(args.content, args.format ?? 'markdown')),
            contentBytes: args.contentBytes,
            keywords: [...args.keywords],
            // A page created with a comment is born with it: the Put is the
            // page's one action here, so the comment's count is its first value.
            commentCount: args.comment ? 1 : 0,
            activeCommentCount: args.comment ? 1 : 0,
            createdByActorId: args.who.actorId,
            lastEditedByActorId: args.who.actorId,
            createdAt: now,
            updatedAt: now,
            wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID),
            wsUpdatedSk: wsUpdatedSk(now, pageId),
            typeStatusPk: pageTypeStatusPk(WORKSPACE_ID, args.type, 'active'),
            typeStatusSk: pageTypeStatusSk(now, pageId),
            // Created is active (#266): the page enters `byTypeActive` with itself.
            lastActiveAt: now,
            typeActiveSk: pageTypeActiveSk(now, pageId),
            titlePk: pageTitlePk(WORKSPACE_ID, args.type),
            sizePk: pageSizePk(WORKSPACE_ID),
            sizeSk: pageSizeSk(args.contentBytes, pageId),
            pendingSince: now,
            indexPendingPk: indexPendingPk(WORKSPACE_ID),
            indexPendingSk: indexPendingSk(now, pageId),
            writeCount: 1,
            __typename: 'Page',
          },
          ConditionExpression: 'attribute_not_exists(pageId)',
        },
      },
    },
    takeName(name, pageId, now),
    revisionStep({
      pageId,
      revisionId: args.revisionId,
      content: args.content,
      contentBytes: args.contentBytes,
      ...(args.format ? { format: args.format } : {}),
      title: args.title,
      type: args.type,
      who: args.who,
      now,
    }),
    ...(args.type === 'document' ? [keywordDocumentStep(args.normalizedTitle, true)] : []),
    ...(args.comment
      ? [
          commentStep({
            pageId,
            ...args.comment,
            postedWithRevisionId: args.revisionId,
            who: args.who,
            now,
          }),
        ]
      : []),
  ]
}

/** What an edit reads before it writes: the page as it stands. */
export type PageRow = {
  pageId: string
  type: PageType
  status: PageStatus
  title: string
  normalizedTitle: string
  issueNumber?: number
  currentRevisionId: string
  /** The current revision's format: Markdown when the row records none (#339). */
  format?: PageFormat
  indexedRevisionId?: string
  keywords: string[]
  deletedAt?: string
  indexPendingPk?: string
  updatedAt?: string
}

export const editSteps = (args: {
  page: PageRow
  expectedRevisionId: string
  revisionId: string
  type: PageType
  title: string
  normalizedTitle: string
  /** The status the caller asked for, if it asked; left out, the page keeps the one it has. */
  status?: PageStatus
  /** Set when this edit is what gives the page a number. */
  newIssueNumber?: number
  content: string
  contentBytes: number
  /** The format of the body written: the page's own when the caller named none. Markdown when left out. */
  format?: PageFormat
  keywords: readonly string[]
  /** Posted with the revision, in the same transaction, saying what changed and why. */
  comment?: WriteComment
  who: Who
  now: string
}): Step[] => {
  const { page, now } = args
  const pageId = page.pageId
  const status = args.status ?? page.status
  const typeChanged = args.type !== page.type
  const statusChanged = status !== page.status

  const set = [
    'currentRevisionId = :rev',
    'title = :title',
    'normalizedTitle = :norm',
    '#type = :type',
    'snippet = :snip',
    'contentBytes = :bytes',
    'keywords = :keywords',
    'updatedAt = :now',
    'lastEditedByActorId = :actor',
    'wsUpdatedSk = :wsSk',
    'typeStatusSk = :tsSk',
    'sizeSk = :sizeSk',
    // A new body is activity (#266), whatever else the edit changes with it.
    'lastActiveAt = :active',
    'typeActiveSk = :taSk',
    PENDING_SET,
  ]
  const values: Record<string, unknown> = {
    ':rev': args.revisionId,
    ':title': args.title,
    ':norm': args.normalizedTitle,
    ':type': args.type,
    ':snip': snippetOf(snippetSourceOf(args.content, args.format ?? 'markdown')),
    ':bytes': args.contentBytes,
    ':keywords': [...args.keywords],
    ':actor': args.who.actorId,
    ':wsSk': wsUpdatedSk(now, pageId),
    ':tsSk': pageTypeStatusSk(now, pageId),
    ':sizeSk': pageSizeSk(args.contentBytes, pageId),
    ':active': now,
    ':taSk': pageTypeActiveSk(now, pageId),
    ':expected': args.expectedRevisionId,
    ':one': 1,
    ...pendingValues(pageId, now),
  }
  const names: Record<string, string> = { '#type': 'type', '#format': 'format' }
  let condition = `currentRevisionId = :expected AND ${LIVE} AND ${NOT_BACKWARDS}`
  // The row records the current revision's format as the revision does: only
  // when it is not Markdown, so a drawing turned back into Markdown loses it.
  const remove: string[] = []
  if (args.format === 'svg') {
    set.push('#format = :format')
    values[':format'] = args.format
  } else {
    remove.push('#format')
  }

  if (typeChanged || statusChanged) {
    set.push('typeStatusPk = :tsPk')
    values[':tsPk'] = pageTypeStatusPk(WORKSPACE_ID, args.type, status)
  }
  if (typeChanged || args.status !== undefined) {
    /*
     * The partition key is built from the status this edit read, and status is
     * changed without the compare-and-swap — so the edit holds the status it
     * read, or a close landing between the read and this write would be put
     * back in the open list's partition under a closed page. A status the
     * caller named is held even when it is the one read: otherwise a reopen
     * landing in between would leave the page open under an edit that said
     * closed, and report success (#118 §8-14).
     */
    names['#status'] = 'status'
    values[':readStatus'] = page.status
    condition += ' AND #status = :readStatus'
  }
  if (statusChanged) {
    set.push('#status = :status')
    values[':status'] = status
  }
  if (typeChanged) {
    set.push('titlePk = :titlePk')
    values[':titlePk'] = pageTitlePk(WORKSPACE_ID, args.type)
  }
  if (args.newIssueNumber !== undefined) {
    set.push('issueNumber = :issue')
    values[':issue'] = args.newIssueNumber
  }

  const oldDocument = page.type === 'document' ? page.normalizedTitle : undefined
  const newDocument = args.type === 'document' ? args.normalizedTitle : undefined

  return [
    revisionStep({
      pageId,
      revisionId: args.revisionId,
      parentRevisionId: args.expectedRevisionId,
      content: args.content,
      contentBytes: args.contentBytes,
      format: args.format,
      title: args.title,
      type: args.type,
      who: args.who,
      now,
    }),
    {
      role: 'page',
      action: {
        Update: {
          TableName: table('PAGE_TABLE'),
          Key: pageKey(pageId),
          // A comment carried with the edit is counted here rather than by an
          // update of its own: one transaction may name the page row once, as
          // a comment that closes shares the status change's (`statusUpdate`).
          UpdateExpression:
            `SET ${set.join(', ')}` +
            (remove.length > 0 ? ` REMOVE ${remove.join(', ')}` : '') +
            ' ADD ' +
            (args.comment ? 'commentCount :one, activeCommentCount :one, ' : '') +
            COUNT_WRITE,
          ConditionExpression: condition,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        },
      },
    },
    // A rename moves the name in the same transaction as the page: a title
    // never answers to nothing, and never to two pages.
    ...(oldDocument !== undefined && oldDocument !== newDocument
      ? [giveUpName(documentName(oldDocument), pageId), keywordDocumentStep(oldDocument, false)]
      : []),
    ...(newDocument !== undefined && newDocument !== oldDocument
      ? [takeName(documentName(newDocument), pageId, now), keywordDocumentStep(newDocument, true)]
      : []),
    ...(args.newIssueNumber !== undefined
      ? [takeName(issueName(args.newIssueNumber), pageId, now)]
      : []),
    ...(statusChanged
      ? [eventStep({ pageId, from: page.status, to: status, who: args.who, now })]
      : []),
    // Beside the event when the edit also closes: two rows of the thread, each
    // under its own id, so the same time does not make them one key.
    ...(args.comment
      ? [commentStep({ pageId, ...args.comment, postedWithRevisionId: args.revisionId, who: args.who, now })]
      : []),
  ]
}

/**
 * The status change on the page, as one `Update`.
 *
 * Shared by the status change on its own and by a comment that closes, because
 * one transaction may name the page once. It holds the type it read for the
 * same reason an edit holds the status: the partition key is made of both.
 */
const statusUpdate = (args: {
  page: PageRow
  to: PageStatus
  now: string
}): { set: string[]; condition: string; names: Record<string, string>; values: Record<string, unknown> } => ({
  set: ['#status = :to', 'typeStatusPk = :tsPk'],
  condition: '#type = :readType AND #status = :readStatus',
  names: { '#status': 'status', '#type': 'type' },
  values: {
    ':to': args.to,
    ':tsPk': pageTypeStatusPk(WORKSPACE_ID, args.page.type, args.to),
    ':readType': args.page.type,
    ':readStatus': args.page.status,
  },
})

/** What every change that is not a revision does to the page: it moves it up the feeds, never down. */
const touched = (pageId: string, now: string) => ({
  set: ['updatedAt = :now', 'wsUpdatedSk = :wsSk', 'typeStatusSk = :tsSk'],
  condition: NOT_BACKWARDS,
  values: {
    ':now': now,
    ':wsSk': wsUpdatedSk(now, pageId),
    ':tsSk': pageTypeStatusSk(now, pageId),
  },
})

export const statusSteps = (args: { page: PageRow; to: PageStatus; who: Who; now: string }): Step[] => {
  const { page, now } = args
  const status = statusUpdate(args)
  const touch = touched(page.pageId, now)
  return [
    {
      role: 'page',
      action: {
        Update: {
          TableName: table('PAGE_TABLE'),
          Key: pageKey(page.pageId),
          UpdateExpression: `SET ${[...status.set, ...touch.set].join(', ')} ADD ${COUNT_WRITE}`,
          // Not `currentRevisionId`: closing an issue does not conflict with
          // somebody editing its body, any more than it does on GitHub.
          ConditionExpression:
            `attribute_exists(pageId) AND ${LIVE} AND ${status.condition} AND ${touch.condition}`,
          ExpressionAttributeNames: status.names,
          ExpressionAttributeValues: { ...status.values, ...touch.values, ':one': 1 },
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        },
      },
    },
    eventStep({ pageId: page.pageId, from: page.status, to: args.to, who: args.who, now }),
  ]
}

export const commentSteps = (args: {
  page: PageRow
  commentId: string
  body: string
  /** A comment that also closes, or reopens, the page. */
  to?: PageStatus
  who: Who
  now: string
}): Step[] => {
  const { page, now } = args
  const touch = touched(page.pageId, now)
  const status = args.to !== undefined && args.to !== page.status ? statusUpdate({ ...args, to: args.to }) : undefined
  // A status named and already the page's changes nothing and leaves no event,
  // but is still held: the comment said the page is that, and a change landing
  // in between would make the comment wrong about it (#118 §8-14).
  const held = args.to !== undefined && status === undefined
  const names = status?.names ?? (held ? { '#status': 'status' } : undefined)
  return [
    commentStep({ pageId: page.pageId, commentId: args.commentId, body: args.body, who: args.who, now }),
    {
      role: 'page',
      action: {
        Update: {
          TableName: table('PAGE_TABLE'),
          Key: pageKey(page.pageId),
          UpdateExpression:
            `SET ${[...(status?.set ?? []), ...touch.set].join(', ')}` +
            ` ADD commentCount :one, activeCommentCount :one, ${COUNT_WRITE}`,
          ConditionExpression:
            `attribute_exists(pageId) AND ${LIVE} AND ${touch.condition}` +
            (status ? ` AND ${status.condition}` : held ? ' AND #status = :readStatus' : ''),
          ...(names ? { ExpressionAttributeNames: names } : {}),
          ExpressionAttributeValues: {
            ...(status?.values ?? {}),
            ...(held ? { ':readStatus': page.status } : {}),
            ...touch.values,
            ':one': 1,
          },
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        },
      },
    },
    ...(status
      ? [eventStep({ pageId: page.pageId, from: page.status, to: args.to!, who: args.who, now })]
      : []),
  ]
}

export const hideSteps = (args: {
  pageId: string
  commentSk: string
  resolvedRevisionId?: string
  who: Who
  now: string
}): Step[] => [
  {
    role: 'comment',
    action: {
      Update: {
        TableName: table('COMMENT_TABLE'),
        Key: { workspacePageId: workspacePageId(WORKSPACE_ID, args.pageId), commentSk: args.commentSk },
        UpdateExpression:
          'SET #status = :inactive, hiddenByActorId = :actor, hiddenAt = :now' +
          (args.resolvedRevisionId ? ', resolvedRevisionId = :resolved' : '') +
          ' REMOVE activeCommentPk',
        // Active, and a comment. The first is what makes hiding twice count
        // once; an event was never active and is not a discussion to settle.
        ConditionExpression: 'attribute_exists(commentSk) AND kind = :comment AND #status = :active',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':inactive': 'inactive',
          ':active': 'active',
          ':comment': 'comment',
          ':actor': args.who.actorId,
          ':now': args.now,
          ...(args.resolvedRevisionId ? { ':resolved': args.resolvedRevisionId } : {}),
        },
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      },
    },
  },
  {
    role: 'page',
    action: {
      Update: {
        TableName: table('PAGE_TABLE'),
        Key: pageKey(args.pageId),
        UpdateExpression: `ADD activeCommentCount :minus, ${COUNT_WRITE}`,
        ConditionExpression: 'attribute_exists(pageId) AND attribute_not_exists(purgeState)',
        ExpressionAttributeValues: { ':minus': -1, ':one': 1 },
      },
    },
  },
]

/**
 * Showing a hidden comment again: `hideSteps` the other way round.
 *
 * The comment goes back into `byPageActive` and the page counts it as active
 * again. What hiding recorded — who, when, and the revision that took the
 * discussion in — is removed rather than kept beside an active status, because
 * showing the comment again says the body did not take it in after all, and a
 * comment that reads as both active and resolved by a revision says two things.
 * Who showed it again, and when, is recorded in their place.
 */
export const restoreSteps = (args: { pageId: string; commentSk: string; who: Who; now: string }): Step[] => [
  {
    role: 'comment',
    action: {
      Update: {
        TableName: table('COMMENT_TABLE'),
        Key: { workspacePageId: workspacePageId(WORKSPACE_ID, args.pageId), commentSk: args.commentSk },
        UpdateExpression:
          'SET #status = :active, activeCommentPk = :activePk, restoredByActorId = :actor, restoredAt = :now' +
          ' REMOVE hiddenByActorId, hiddenAt, resolvedRevisionId',
        // Inactive, and a comment. The first is what makes showing twice count
        // once; an event was never active, so there is nothing to show again.
        // And not redacted (#231): its body is gone, and an empty comment
        // shown again would read as one somebody posted saying nothing.
        ConditionExpression:
          'attribute_exists(commentSk) AND kind = :comment AND #status = :inactive AND attribute_not_exists(redactedAt)',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':active': 'active',
          ':inactive': 'inactive',
          ':comment': 'comment',
          ':activePk': activeCommentPk(WORKSPACE_ID, args.pageId),
          ':actor': args.who.actorId,
          ':now': args.now,
        },
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      },
    },
  },
  {
    role: 'page',
    action: {
      Update: {
        TableName: table('PAGE_TABLE'),
        Key: pageKey(args.pageId),
        UpdateExpression: `ADD activeCommentCount :one, ${COUNT_WRITE}`,
        ConditionExpression: 'attribute_exists(pageId) AND attribute_not_exists(purgeState)',
        ExpressionAttributeValues: { ':one': 1 },
      },
    },
  },
]

export const deleteSteps = (args: {
  page: PageRow
  expectedRevisionId: string
  revisionId: string
  who: Who
  now: string
}): Step[] => {
  const { page, now } = args
  const pageId = page.pageId
  return [
    // The tombstone: the deletion is in the history, as every change is.
    revisionStep({
      pageId,
      revisionId: args.revisionId,
      parentRevisionId: args.expectedRevisionId,
      content: '',
      contentBytes: 0,
      title: page.title,
      type: page.type,
      who: args.who,
      now,
    }),
    {
      role: 'page',
      action: {
        Update: {
          TableName: table('PAGE_TABLE'),
          Key: pageKey(pageId),
          UpdateExpression:
            'SET deletedAt = :now, updatedAt = :now, wsUpdatedSk = :wsSk, currentRevisionId = :rev,' +
            ' keywords = :none, snippet = :empty, contentBytes = :zero, lastEditedByActorId = :actor, ' +
            PENDING_SET +
            // Out of every listing, and still in the feed: a feed that omits
            // removals makes every reader reconcile against a full listing.
            // `lastActiveAt` stays, as what it was; only the key goes (#266).
            ' REMOVE typeStatusPk, typeStatusSk, typeActiveSk, titlePk, sizePk, sizeSk' +
            ` ADD ${COUNT_WRITE}`,
          ConditionExpression: `currentRevisionId = :expected AND ${LIVE} AND ${NOT_BACKWARDS}`,
          ExpressionAttributeValues: {
            ':wsSk': wsUpdatedSk(now, pageId),
            ':rev': args.revisionId,
            ':none': [],
            ':empty': '',
            ':zero': 0,
            ':actor': args.who.actorId,
            ':expected': args.expectedRevisionId,
            ':one': 1,
            ...pendingValues(pageId, now),
          },
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        },
      },
    },
    // A document's title is free again. An issue's number is not: numbers are
    // never reused, so `#12` keeps answering with the page it always meant.
    ...(page.type === 'document'
      ? [
          giveUpName(documentName(page.normalizedTitle), pageId),
          keywordDocumentStep(page.normalizedTitle, false),
        ]
      : []),
  ]
}

// ---------------------------------------------------------------------------
// The keyword catch-up
// ---------------------------------------------------------------------------

/**
 * The batches that take the posting list from what is there to what revision
 * `revisionId` declares.
 *
 * **The starting point is the rows actually there, never the previous
 * revision's keywords.** That is what makes a catch-up that stopped halfway
 * harmless: whoever comes next compares against the rows, so a batch that
 * landed before the stop is simply not repeated, and one that did not is.
 *
 * Every batch carries the check that the page is still at this revision, and
 * the last one turns that check into the update that records it as indexed.
 * A batch sent after a newer revision committed is refused whole — none of its
 * rows land — and the newer revision's writer does the work instead.
 *
 * A new row is written only where none is (`attribute_not_exists`), so a
 * keyword the page goes on declaring keeps the `linkedAt` it was first given.
 * And a row is removed only where one is (`attribute_exists`): two catch-ups
 * of the same revision that both read the row would otherwise both remove it,
 * and both count the removal (#118 §8-11).
 */
export const convergenceBatches = (args: {
  pageId: string
  revisionId: string
  target: readonly string[]
  actual: readonly string[]
  linkedAt: string
}): { actions: Action[]; added: string[]; removed: string[] }[] => {
  const { pageId, revisionId } = args
  const key = workspacePageId(WORKSPACE_ID, pageId)
  const actual = new Set(args.actual)
  const target = new Set(args.target)

  const writes: { action: Action; added?: string; removed?: string }[] = [
    ...[...target]
      .filter((keyword) => !actual.has(keyword))
      .map((keyword) => ({
        added: keyword,
        action: {
          Put: {
            TableName: table('PAGE_KEYWORD_TABLE'),
            Item: {
              workspacePageId: key,
              keyword,
              workspaceId: WORKSPACE_ID,
              pageId,
              keywordPk: keywordPk(WORKSPACE_ID, keyword),
              linkedSk: linkedSk(args.linkedAt, pageId),
              linkedAt: args.linkedAt,
              __typename: 'PageKeyword',
            },
            ConditionExpression: 'attribute_not_exists(keyword)',
          },
        } satisfies Action,
      })),
    ...[...actual]
      .filter((keyword) => !target.has(keyword))
      .map((keyword) => ({
        removed: keyword,
        action: {
          Delete: {
            TableName: table('PAGE_KEYWORD_TABLE'),
            Key: { workspacePageId: key, keyword },
            ConditionExpression: 'attribute_exists(keyword)',
          },
        } satisfies Action,
      })),
  ]

  const chunks: (typeof writes)[] = []
  for (let from = 0; from < writes.length; from += KEYWORD_BATCH_ACTIONS) {
    chunks.push(writes.slice(from, from + KEYWORD_BATCH_ACTIONS))
  }
  // Nothing to write is still a batch: the page has to be marked indexed.
  if (chunks.length === 0) chunks.push([])

  return chunks.map((chunk, index) => {
    const last = index === chunks.length - 1
    const page: Action = last
      ? {
          Update: {
            TableName: table('PAGE_TABLE'),
            Key: pageKey(pageId),
            UpdateExpression:
              'SET indexedRevisionId = :rev REMOVE pendingSince, indexPendingPk, indexPendingSk',
            ConditionExpression: 'currentRevisionId = :rev',
            ExpressionAttributeValues: { ':rev': revisionId },
          },
        }
      : {
          ConditionCheck: {
            TableName: table('PAGE_TABLE'),
            Key: pageKey(pageId),
            ConditionExpression: 'currentRevisionId = :rev',
            ExpressionAttributeValues: { ':rev': revisionId },
          },
        }
    return {
      // The page last, so its reason is the transaction's last.
      actions: [...chunk.map((write) => write.action), page],
      added: chunk.flatMap((write) => (write.added ? [write.added] : [])),
      removed: chunk.flatMap((write) => (write.removed ? [write.removed] : [])),
    }
  })
}

const readPageRow = async (
  client: DynamoDBDocumentClient,
  pageId: string,
): Promise<PageRow | undefined> => {
  const { Item } = await client.send(
    new GetCommand({ TableName: table('PAGE_TABLE'), Key: pageKey(pageId), ConsistentRead: true }),
  )
  if (!Item) return undefined
  return {
    pageId: String(Item.pageId),
    type: Item.type as PageType,
    status: Item.status as PageStatus,
    title: String(Item.title),
    normalizedTitle: String(Item.normalizedTitle),
    ...(typeof Item.issueNumber === 'number' ? { issueNumber: Item.issueNumber } : {}),
    currentRevisionId: String(Item.currentRevisionId),
    format: formatOf(Item.format),
    ...(typeof Item.indexedRevisionId === 'string' ? { indexedRevisionId: Item.indexedRevisionId } : {}),
    keywords: Array.isArray(Item.keywords) ? Item.keywords.map(String) : [],
    ...(typeof Item.deletedAt === 'string' ? { deletedAt: Item.deletedAt } : {}),
    ...(typeof Item.indexPendingPk === 'string' ? { indexPendingPk: Item.indexPendingPk } : {}),
    ...(typeof Item.updatedAt === 'string' ? { updatedAt: Item.updatedAt } : {}),
  }
}

/** Every keyword row the page has, read strongly from the base table. */
const keywordRows = async (client: DynamoDBDocumentClient, pageId: string): Promise<string[]> => {
  const keywords: string[] = []
  let start: Record<string, unknown> | undefined
  do {
    const page = await client.send(
      new QueryCommand({
        TableName: table('PAGE_KEYWORD_TABLE'),
        KeyConditionExpression: 'workspacePageId = :k',
        ExpressionAttributeValues: { ':k': workspacePageId(WORKSPACE_ID, pageId) },
        ProjectionExpression: 'keyword',
        ConsistentRead: true,
        ...(start ? { ExclusiveStartKey: start } : {}),
      }),
    )
    for (const item of page.Items ?? []) keywords.push(String(item.keyword))
    start = page.LastEvaluatedKey
  } while (start)
  return keywords
}

/** When the revision being indexed was written, which is when its page declared what it declares. */
const revisionTime = async (
  client: DynamoDBDocumentClient,
  pageId: string,
  revisionId: string,
  fallback: string,
): Promise<string> => {
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('PAGE_REVISION_TABLE'),
      Key: { workspacePageId: workspacePageId(WORKSPACE_ID, pageId), revisionId },
      ProjectionExpression: 'createdAt',
    }),
  )
  return typeof Item?.createdAt === 'string' ? Item.createdAt : fallback
}

/**
 * How a catch-up ended.
 *
 * `indexed` — the rows match the current revision and the page left
 * `byIndexPending`. `superseded` — a newer revision committed while this was
 * working, and its writer owns the rest. `held` — an import has the workspace.
 * `missing` — no such page.
 */
export type ConvergenceOutcome = 'indexed' | 'superseded' | 'held' | 'missing'

export type Convergence = {
  outcome: ConvergenceOutcome
  added: string[]
  removed: string[]
  batches: number
}

/**
 * Brings the page's keyword rows up to its current revision.
 *
 * Run by every write straight after its transaction, and by the reconcile
 * sweep for a page whose writer did not get that far.
 *
 * Two different things can refuse a batch, and they are answered differently.
 * The page check failing means a newer revision committed: the writer stops,
 * because the newer one's writer will catch up from the rows as they are —
 * unless `followNewer` says to start over against the newer revision, which is
 * what the sweep wants, since nobody else may be coming. A row's own condition
 * failing means a second catch-up of the *same* revision wrote or removed that
 * row first; reading the rows again and carrying on is right in either case.
 * `attempts` bounds both. A batch that only collided is neither, and is sent
 * again as it was (`retryingCollisions`); one that collided every time is read
 * again like a row that raced.
 *
 * `gate` is asked before every batch, so a sweep that works through many pages
 * never sends one on a stale look at the import hold. A writer passes its own,
 * which it has just asked, so in a request this costs no further read.
 *
 * Whatever batches did land are counted into `KeywordStat` before returning,
 * best-effort, whichever way it ended.
 */
export const convergeKeywords = async (
  client: DynamoDBDocumentClient,
  pageId: string,
  options: { attempts?: number; followNewer?: boolean; now?: string; gate?: ImportGate } = {},
): Promise<Convergence> => {
  const attempts = options.attempts ?? 2
  const gate = options.gate ?? importGate(client)
  const now = options.now ?? new Date().toISOString()
  const added: string[] = []
  const removed: string[] = []
  let batches = 0
  let outcome: ConvergenceOutcome = 'superseded'

  try {
    attempt: for (let attempt = 0; attempt < attempts; attempt += 1) {
      const page = await readPageRow(client, pageId)
      if (!page) {
        outcome = 'missing'
        break
      }
      const revisionId = page.currentRevisionId
      if (page.indexedRevisionId === revisionId && page.indexPendingPk === undefined) {
        outcome = 'indexed'
        break
      }
      const [actual, linkedAt] = await Promise.all([
        keywordRows(client, pageId),
        revisionTime(client, pageId, revisionId, now),
      ])
      const target = page.deletedAt ? [] : page.keywords

      for (const batch of convergenceBatches({ pageId, revisionId, target, actual, linkedAt })) {
        const items = withinBudget(batch.actions, 'bringing the keyword index up to date')
        try {
          await retryingCollisions('bring the keyword index up to date', isCollision, async () => {
            await gate()
            await client.send(new TransactWriteCommand({ TransactItems: items }))
          })
        } catch (error) {
          if (error instanceof PageRefusal && error.code === 'importing') {
            console.log(JSON.stringify({ event: 'page.index_held', pageId }))
            outcome = 'held'
            break attempt
          }
          const reasons = reasonsOf(error)
          if (!reasons) throw error
          const pageAt = batch.actions.length - 1
          if (reasons[pageAt]?.Code === 'ConditionalCheckFailed') {
            console.log(JSON.stringify({ event: 'page.index_superseded', pageId, revisionId }))
            outcome = 'superseded'
            if (options.followNewer) continue attempt
            break attempt
          }
          // A row a concurrent catch-up of this revision wrote or removed, or a
          // batch that collided every time it was sent: read the rows again.
          console.log(
            JSON.stringify({
              event: 'page.index_raced',
              pageId,
              revisionId,
              codes: reasons.map((reason) => reason.Code ?? 'None'),
            }),
          )
          outcome = 'superseded'
          continue attempt
        }
        batches += 1
        added.push(...batch.added)
        removed.push(...batch.removed)
      }
      outcome = 'indexed'
      break
    }
  } finally {
    const deltas = new Map<string, number>()
    for (const keyword of added) deltas.set(keyword, (deltas.get(keyword) ?? 0) + 1)
    for (const keyword of removed) deltas.set(keyword, (deltas.get(keyword) ?? 0) - 1)
    await bumpKeywordStats(client, deltas, now)
  }

  return { outcome, added, removed, batches }
}

// ---------------------------------------------------------------------------
// KeywordStat
// ---------------------------------------------------------------------------

/**
 * Writes the row's index keys from the row as one writer saw it whole.
 *
 * The count moves by `ADD` and `hasDocument` by `SET`, and neither can decide
 * in the same expression whether the result belongs in `byWanted`. So the first
 * update returns the row, and this second one writes the keys that row calls
 * for — conditioned on `version` not having moved. If it has, another writer
 * changed the row after this one and is about to do the same for what it saw,
 * so standing aside is correct rather than lossy.
 */
export const settleKeywordStat = async (
  client: DynamoDBDocumentClient,
  row: Record<string, unknown>,
): Promise<void> => {
  const keyword = String(row.keyword)
  // The rule itself is shared with the import, which rebuilds these rows from
  // an archive and has to file them exactly as this would.
  const keys = keywordStatIndexKeys(WORKSPACE_ID, {
    keyword,
    count: Number(row.count ?? 0),
    ...(typeof row.lastLinkedAt === 'string' ? { lastLinkedAt: row.lastLinkedAt } : {}),
    hasDocument: row.hasDocument === true,
  })

  const set: string[] = []
  const remove = keys.remove
  const values: Record<string, unknown> = { ':version': row.version }
  for (const [name, value] of Object.entries(keys.set)) {
    set.push(`${name} = :${name}`)
    values[`:${name}`] = value
  }

  try {
    await retryingCollisions('settle a keyword tally', isItemCollision, () =>
      client.send(
        new UpdateCommand({
          TableName: table('KEYWORD_STAT_TABLE'),
          Key: { workspaceId: WORKSPACE_ID, keyword },
          UpdateExpression:
            (set.length ? `SET ${set.join(', ')} ` : '') + (remove.length ? `REMOVE ${remove.join(', ')}` : ''),
          ConditionExpression: '#version = :version',
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: values,
        }),
      ),
    )
  } catch (error) {
    if (error instanceof Error && error.name === 'ConditionalCheckFailedException') return
    throw error
  }
}

/** Runs best-effort tally work in small parallel chunks, and says what failed. */
const eachKeyword = async (
  keywords: readonly string[],
  work: (keyword: string) => Promise<void>,
  failed: (count: number, reasons: string[]) => void,
): Promise<void> => {
  const reasons: string[] = []
  let count = 0
  for (let from = 0; from < keywords.length; from += TALLY_CHUNK_ITEMS) {
    const results = await Promise.allSettled(keywords.slice(from, from + TALLY_CHUNK_ITEMS).map(work))
    for (const result of results) {
      if (result.status === 'rejected') {
        count += 1
        const error = result.reason
        if (reasons.length < 3) {
          reasons.push(error instanceof Error ? `${error.name}: ${error.message}` : String(error))
        }
      }
    }
  }
  if (count > 0) failed(count, reasons)
}

/**
 * Moves the counts of the keywords whose rows a catch-up wrote or removed.
 *
 * Counted from the rows that actually landed rather than from a diff of two
 * revisions, so a catch-up that stopped halfway, or two that raced, count what
 * happened. Best-effort, like `TagStat`: a failure is logged with its reason
 * and the write it followed stands.
 *
 * A `TransactionConflictException` is not a failure of that kind. It is this
 * row being inside a rename's transaction (`keywordDocumentStep`) at the same
 * moment, and an add dropped for it was an add lost for good (#121) — so it is
 * sent again after a wait, as a transaction that only collided is. What still
 * gets through is put right by the reconcile sweep's recount
 * (`recountKeywordStats`).
 *
 * `#12` is left out. It is in the posting list so that an issue's references
 * can be listed, but it is not vocabulary, and a number nobody can create a
 * page for is not a page anybody should be asked to write.
 */
export const bumpKeywordStats = async (
  client: DynamoDBDocumentClient,
  deltas: ReadonlyMap<string, number>,
  now: string,
): Promise<void> => {
  const moved = [...deltas].filter(([keyword, delta]) => delta !== 0 && !ISSUE_KEYWORD.test(keyword))
  const delta = new Map(moved)
  await eachKeyword(
    moved.map(([keyword]) => keyword),
    async (keyword) => {
      const by = delta.get(keyword)!
      const { Attributes } = await retryingCollisions('count a keyword', isItemCollision, () =>
        client.send(
          new UpdateCommand({
            TableName: table('KEYWORD_STAT_TABLE'),
            Key: { workspaceId: WORKSPACE_ID, keyword },
            UpdateExpression:
              'ADD #count :delta, #version :one SET #typename = :type' +
              (by > 0 ? ', lastLinkedAt = :now' : ''),
            ExpressionAttributeNames: { '#count': 'count', '#version': 'version', '#typename': '__typename' },
            ExpressionAttributeValues: {
              ':delta': by,
              ':one': 1,
              ':type': 'KeywordStat',
              ...(by > 0 ? { ':now': now } : {}),
            },
            ReturnValues: 'ALL_NEW',
          }),
        ),
      )
      if (Attributes) await settleKeywordStat(client, Attributes)
    },
    (failed, reasons) => {
      console.error(
        JSON.stringify({ event: 'keywordstats.partial', failed, keywords: moved.length, reasons }),
      )
    },
  )
}

/**
 * Writes the index keys of the keywords whose `hasDocument` a write's
 * transaction just moved.
 *
 * `hasDocument` itself is not written here: it moved in the transaction, beside
 * the title's `PageName` row (`keywordDocumentStep`). What is left is whether
 * the keyword belongs in `byWanted`, which this reads strongly and settles
 * conditioned on the `version` it read — so a later writer that moved the row
 * again settles it instead, and nothing here can put back an older answer.
 * Best-effort, for the same reason the counts are.
 */
export const settleKeywordDocuments = async (
  client: DynamoDBDocumentClient,
  keywords: readonly string[],
): Promise<void> => {
  await eachKeyword(
    [...new Set(keywords)],
    async (keyword) => {
      const { Item } = await client.send(
        new GetCommand({
          TableName: table('KEYWORD_STAT_TABLE'),
          Key: { workspaceId: WORKSPACE_ID, keyword },
          ConsistentRead: true,
        }),
      )
      if (Item) await settleKeywordStat(client, Item)
    },
    (failed, reasons) => {
      console.error(JSON.stringify({ event: 'keywordstats.document_partial', failed, reasons }))
    },
  )
}

// ---------------------------------------------------------------------------
// The writes
// ---------------------------------------------------------------------------

/**
 * Draws the next issue number.
 *
 * Before the page's transaction and outside it, so a transaction that fails
 * leaves the number unused — a gap, which is allowed. Never reused: the counter
 * only goes up, and a deleted issue keeps its `n:` row.
 *
 * **The import gate first, and it is not optional** (#124 §3.1). The draw is an
 * unconditional `UpdateItem` on `Sequence`, and an import restores that row
 * from the archive: a draw landing before the import writes it makes the
 * import's conditional `Put` collide, and one landing after moves the value the
 * import restored. The page's own transaction is refused by the gate, but only
 * after the number was drawn — so the gate is a parameter here, asked before
 * the draw, and a caller cannot draw without one. The writers pass the gate
 * they go on to send their transaction under, so asking costs no second read.
 */
export const nextIssueNumber = async (client: DynamoDBDocumentClient, gate: ImportGate): Promise<number> => {
  await gate()
  const { Attributes } = await client.send(
    new UpdateCommand({
      TableName: table('SEQUENCE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, name: ISSUE_SEQUENCE },
      UpdateExpression: 'ADD #value :one SET #typename = :type',
      ExpressionAttributeNames: { '#value': 'value', '#typename': '__typename' },
      ExpressionAttributeValues: { ':one': 1, ':type': 'Sequence' },
      ReturnValues: 'UPDATED_NEW',
    }),
  )
  const value = Attributes?.value
  if (typeof value !== 'number') throw new Error('the issue sequence returned no number')
  return value
}

/** Whether the request's own catch-up finished, so the caller can say so. */
export type WriteResult = {
  pageId: string
  revisionId: string
  updatedAt: string
  /** False when the keyword rows were left for the sweep. The page is written either way. */
  indexed: boolean
  /** The comment the write carried, when it carried one. */
  commentId?: string
  commentSk?: string
}

/** What a write that posted a comment says about it: the names `setCommentStatus` takes. */
const postedComment = (comment: WriteComment | undefined, now: string) =>
  comment ? { commentId: comment.commentId, commentSk: commentSk(now, comment.commentId) } : {}

/**
 * What a write does after its transaction: the catch-up, then the index keys
 * of the titles it took or gave up.
 *
 * Neither may undo the write, which has committed. A catch-up that throws is
 * logged and left to the sweep — the page is in `byIndexPending` until it is
 * done, which is exactly the state that sweep looks for.
 */
const afterWrite = async (
  client: DynamoDBDocumentClient,
  gate: ImportGate,
  pageId: string,
  now: string,
  titles: readonly string[],
): Promise<boolean> => {
  let indexed = false
  try {
    indexed = (await convergeKeywords(client, pageId, { now, gate })).outcome === 'indexed'
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'page.index_failed',
        pageId,
        error: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      }),
    )
  }
  if (titles.length > 0) await settleKeywordDocuments(client, titles)
  return indexed
}

/** The page as it stands, or a refusal saying why it cannot be written. */
const writablePage = async (client: DynamoDBDocumentClient, pageId: string): Promise<PageRow> => {
  const page = await readPageRow(client, pageId)
  if (!page) throw new PageRefusal('notFound', `no page has the id ${pageId}`)
  if (page.deletedAt) throw new PageRefusal('gone', 'this page has been deleted')
  return page
}

export const createPage = async (
  client: DynamoDBDocumentClient,
  args: {
    type: PageType
    title: string
    content: string
    /** Markdown when left out (#339): a new page is never guessed to be a drawing. */
    format?: PageFormat
    comment?: string | null
  } & Who & { now?: string },
): Promise<WriteResult & { issueNumber?: number }> => {
  const now = args.now ?? new Date().toISOString()
  const format = args.format ?? 'markdown'
  const normalizedTitle = validateTitle(args.type, args.title)
  validateFormat(args.type, format)
  const { keywords, contentBytes } = validateContent(args.content, format)
  const body = validateWriteComment(args.comment)
  const gate = importGate(client)
  const issueNumber = args.type === 'issue' ? await nextIssueNumber(client, gate) : undefined
  const pageId = newId()
  const revisionId = newId()
  const comment = body !== undefined ? { commentId: newId(), body } : undefined

  await sendSteps(
    client,
    gate,
    createSteps({
      pageId,
      revisionId,
      type: args.type,
      title: args.title,
      normalizedTitle,
      ...(issueNumber !== undefined ? { issueNumber } : {}),
      content: args.content,
      contentBytes,
      format,
      keywords,
      ...(comment ? { comment } : {}),
      who: args,
      now,
    }),
    'create the page',
    (role) =>
      role === 'newName' && args.type === 'document'
        ? new PageRefusal(
            'nameTaken',
            `a document titled "${args.title}" already exists; edit that one, or choose another title`,
          )
        : new PageRefusal('conflict', 'the page could not be created; create it again'),
  )

  const indexed = await afterWrite(client, gate, pageId, now, args.type === 'document' ? [normalizedTitle] : [])
  return {
    pageId,
    revisionId,
    updatedAt: now,
    indexed,
    ...(issueNumber !== undefined ? { issueNumber } : {}),
    ...postedComment(comment, now),
  }
}

const loadContent = async (
  client: DynamoDBDocumentClient,
  pageId: string,
  revisionId: string,
): Promise<string> => {
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('PAGE_REVISION_TABLE'),
      Key: { workspacePageId: workspacePageId(WORKSPACE_ID, pageId), revisionId },
      ConsistentRead: true,
    }),
  )
  if (!Item) throw new PageRefusal('notFound', `the page has no revision ${revisionId}`)
  return String(Item.content ?? '')
}

/**
 * An edit: the body, and with it — optionally — the title, the type and the
 * status.
 *
 * One compare-and-swap on the revision the caller read. A rename and a change
 * of type are edits rather than operations of their own, because both are part
 * of what the next revision records; what they add is the `PageName` rows that
 * move in the same transaction. Closing in the same call adds the timeline
 * event, and holds the status it read (see `editSteps`).
 *
 * A body left out is the current one, so a rename need not resend it. A
 * comment with it is posted in the same transaction (#131): both commit or
 * neither does, so a conflict leaves no comment about a revision that was
 * never written.
 */
export const editPage = async (
  client: DynamoDBDocumentClient,
  args: {
    pageId: string
    expectedRevisionId: string
    content?: string
    /** Left out, the page keeps the format it has (#339). */
    format?: PageFormat
    title?: string
    type?: PageType
    status?: PageStatus
    comment?: string | null
    now?: string
  } & Who,
): Promise<WriteResult & { issueNumber?: number }> => {
  // Measured before anything is read or drawn, as the body is on create.
  const body = validateWriteComment(args.comment)
  // An issue keeps its number for good, through any number of conversions; a
  // page becomes an issue for the first time with a new one — drawn once, and
  // kept if the write has to be sent again.
  let drawn: number | undefined
  const gate = importGate(client)

  const written = await retryingBehind('edit the page', async () => {
    const page = await writablePage(client, args.pageId)
    // Caught here as well as by the condition, so a stale caller is told before
    // an issue number is drawn for nothing.
    if (page.currentRevisionId !== args.expectedRevisionId) throw stale(undefined)
    const now = notBefore(args.now ?? new Date().toISOString(), page.updatedAt)

    const type = args.type ?? page.type
    const title = args.title ?? page.title
    const content = args.content ?? (await loadContent(client, page.pageId, args.expectedRevisionId))
    const format = args.format ?? page.format ?? 'markdown'
    const normalizedTitle = validateTitle(type, title)
    validateFormat(type, format)
    const { keywords, contentBytes } = validateContent(content, format)
    if (type === 'issue' && page.issueNumber === undefined) drawn ??= await nextIssueNumber(client, gate)
    const newIssueNumber = type === 'issue' && page.issueNumber === undefined ? drawn : undefined
    const revisionId = newId()
    const comment = body !== undefined ? { commentId: newId(), body } : undefined

    await sendSteps(
      client,
      gate,
      editSteps({
        page,
        expectedRevisionId: args.expectedRevisionId,
        revisionId,
        type,
        title,
        normalizedTitle,
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(newIssueNumber !== undefined ? { newIssueNumber } : {}),
        content,
        contentBytes,
        format,
        keywords,
        ...(comment ? { comment } : {}),
        who: args,
        now,
      }),
      'edit the page',
      (role, item) => {
        if (role === 'newName') {
          return new PageRefusal(
            'nameTaken',
            `a document titled "${title}" already exists; choose another title`,
          )
        }
        if (role === 'oldName') {
          // The page's own title row is not its own: only a write that left the
          // name table and the page disagreeing could do that.
          console.error(JSON.stringify({ event: 'page.name_mismatch', pageId: page.pageId }))
        }
        const held = {
          revisionId: args.expectedRevisionId,
          ...(type !== page.type || args.status !== undefined ? { status: page.status } : {}),
        }
        if (role === 'page' && onlyBehind(item, held, now)) return behind()
        return stale(item)
      },
    )

    const oldDocument = page.type === 'document' ? page.normalizedTitle : undefined
    const newDocument = type === 'document' ? normalizedTitle : undefined
    const titles =
      oldDocument === newDocument
        ? []
        : [...(oldDocument !== undefined ? [oldDocument] : []), ...(newDocument !== undefined ? [newDocument] : [])]
    return { page, revisionId, now, newIssueNumber, titles, comment }
  })

  const indexed = await afterWrite(client, gate, written.page.pageId, written.now, written.titles)
  return {
    pageId: written.page.pageId,
    revisionId: written.revisionId,
    updatedAt: written.now,
    indexed,
    ...(written.newIssueNumber !== undefined ? { issueNumber: written.newIssueNumber } : {}),
    ...postedComment(written.comment, written.now),
  }
}

/**
 * Closes or reopens a page without touching its body.
 *
 * Not a compare-and-swap on the revision, so it never conflicts with somebody
 * editing; it records an event in the thread instead of a revision. Asking for
 * the status the page already has changes nothing and says so.
 */
export const setPageStatus = async (
  client: DynamoDBDocumentClient,
  args: { pageId: string; status: PageStatus; now?: string } & Who,
): Promise<{ changed: boolean; updatedAt?: string }> => {
  const gate = importGate(client)
  return retryingBehind('change the status', async () => {
    const page = await writablePage(client, args.pageId)
    if (page.status === args.status) return { changed: false }
    const now = notBefore(args.now ?? new Date().toISOString(), page.updatedAt)

    await sendSteps(
      client,
      gate,
      statusSteps({ page, to: args.status, who: args, now }),
      'change the status',
      (_role, item) =>
        textOf(item, 'deletedAt') !== undefined
          ? new PageRefusal('gone', 'this page has been deleted')
          : onlyBehind(item, { status: page.status, type: page.type }, now)
            ? behind()
            : new PageRefusal(
                'conflict',
                "the page's status or type changed since it was read; read it again",
              ),
    )
    return { changed: true, updatedAt: now }
  })
}

/**
 * Marking a page useful (#266): one `Update` of the page row, and only of the
 * two attributes that are its place in `byTypeActive`.
 *
 * Everything else is held still on purpose. Not `currentRevisionId`, so it is
 * no compare-and-swap and conflicts with no edit; not `updatedAt` and its
 * keys, so the page does not move in `recent`, `ancient` or the change feed —
 * a page found useful has not changed, and a reader keeping a copy has
 * nothing to fetch; not the status, so a closed page can be marked and stays
 * closed. The partition is the `typeStatusPk` the row already has, which is
 * why the key is a sort key alone. Live only: a deleted page has left the
 * listings, and setting the key would put it back in one.
 *
 * Last writer wins, deliberately. An edit and a mark at nearly the same
 * moment, by clocks a little apart, can leave the earlier of the two times;
 * the order of the `active` list is a guide to what is in use, and a few
 * milliseconds either way is not worth a condition to prevent (#266).
 */
export const usefulSteps = (args: { pageId: string; now: string }): Step[] => [
  {
    role: 'page',
    action: {
      Update: {
        TableName: table('PAGE_TABLE'),
        Key: pageKey(args.pageId),
        UpdateExpression: `SET lastActiveAt = :now, typeActiveSk = :taSk ADD ${COUNT_WRITE}`,
        ConditionExpression: `attribute_exists(pageId) AND ${LIVE}`,
        ExpressionAttributeValues: {
          ':now': args.now,
          ':taSk': pageTypeActiveSk(args.now, args.pageId),
          ':one': 1,
        },
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      },
    },
  },
]

/**
 * Records that a page was useful to the work at hand (#266), moving it up the
 * `active` list.
 *
 * Only an explicit call does this: reading a page, or finding it in a search,
 * is not evidence that it helped, and counting those would let whatever is
 * read most — Home, the index pages — crowd out what was actually used.
 *
 * Its time is the clock. A deleted page is `gone:`; none at all is
 * `notFound:`; an import's hold is `importing:`, as for every page write.
 */
export const markPageUseful = async (
  client: DynamoDBDocumentClient,
  args: { pageId: string; now?: string } & Who,
): Promise<{ lastActiveAt: string }> => {
  const gate = importGate(client)
  const page = await writablePage(client, args.pageId)
  const now = args.now ?? new Date().toISOString()
  await sendSteps(client, gate, usefulSteps({ pageId: page.pageId, now }), 'mark the page useful', (_role, item) =>
    !item
      ? new PageRefusal('notFound', `no page has the id ${page.pageId}`)
      : new PageRefusal('gone', 'this page has been deleted'),
  )
  console.log(JSON.stringify({ event: 'page.marked_useful', pageId: page.pageId, actorId: args.actorId }))
  return { lastActiveAt: now }
}

/**
 * Adds a comment, and closes or reopens the page with it if asked.
 *
 * Append-only and never a compare-and-swap: two people commenting at once are
 * two comments, which is what a thread is for. That is also why claiming work
 * belongs in the body — a claim that cannot conflict is one two people can both
 * make.
 */
export const addComment = async (
  client: DynamoDBDocumentClient,
  args: { pageId: string; body: string; status?: PageStatus; now?: string } & Who,
): Promise<{
  commentId: string
  commentSk: string
  updatedAt: string
  /** Whether the status it named differed from the page's, so this comment closed or reopened it (#323). */
  statusChanged: boolean
}> => {
  if (args.body.trim() === '') throw new PageRefusal('invalid', 'a comment needs a body')
  checkCommentBytes(args.body)

  const gate = importGate(client)
  return retryingBehind('comment', async () => {
    const page = await writablePage(client, args.pageId)
    const now = notBefore(args.now ?? new Date().toISOString(), page.updatedAt)
    const commentId = newId()
    // What the page's update holds of the row it read: the status whenever one
    // was named, and the type too when the status actually changes.
    const held =
      args.status === undefined
        ? {}
        : args.status === page.status
          ? { status: page.status }
          : { status: page.status, type: page.type }

    await sendSteps(
      client,
      gate,
      commentSteps({
        page,
        commentId,
        body: args.body,
        ...(args.status !== undefined ? { to: args.status } : {}),
        who: args,
        now,
      }),
      'comment',
      (role, item) =>
        !item || textOf(item, 'deletedAt') !== undefined
          ? new PageRefusal('gone', 'this page has been deleted')
          : role === 'page' && onlyBehind(item, held, now)
            ? behind()
            : new PageRefusal(
                'conflict',
                "the page's status or type changed since it was read; read it again",
              ),
    )
    // The write held the status it read (`held`), so a status that differed
    // from it is a status this transaction changed.
    const statusChanged = args.status !== undefined && args.status !== page.status
    return { commentId, commentSk: commentSk(now, commentId), updatedAt: now, statusChanged }
  })
}

/** How a hide that found the comment already hidden is told apart from a real conflict. */
const ALREADY_HIDDEN = 'this comment is already hidden'

/**
 * Hides comments the body has taken in.
 *
 * One small transaction per comment and none of them the body's: hiding only
 * decides what a page opens with, so it may lag the edit it follows, and a
 * failure leaves the comment showing, to be hidden again. Hiding one already
 * hidden is not an error — it is reported as already hidden — so a caller may
 * simply say again everything it meant.
 *
 * `resolvedRevisionId` is the revision that took the discussion in, recorded on
 * each comment so a settled thread leads to what it produced.
 */
export const hideComments = async (
  client: DynamoDBDocumentClient,
  args: {
    pageId: string
    commentSks: readonly string[]
    resolvedRevisionId?: string
    now?: string
  } & Who,
): Promise<{ hidden: string[]; alreadyHidden: string[] }> => {
  const now = args.now ?? new Date().toISOString()
  const hidden: string[] = []
  const alreadyHidden: string[] = []
  const gate = importGate(client)

  for (const sk of new Set(args.commentSks)) {
    try {
      await sendSteps(
        client,
        gate,
        hideSteps({
          pageId: args.pageId,
          commentSk: sk,
          ...(args.resolvedRevisionId ? { resolvedRevisionId: args.resolvedRevisionId } : {}),
          who: args,
          now,
        }),
        'hide the comment',
        (role, item) => {
          if (role !== 'comment') return new PageRefusal('gone', 'this page does not exist or is being purged')
          if (!item) return new PageRefusal('notFound', `this page has no comment ${sk}`)
          if (textOf(item, 'kind') !== 'comment') {
            return new PageRefusal('invalid', `${sk} is an event, not a comment, and is never shown`)
          }
          return new PageRefusal('conflict', ALREADY_HIDDEN)
        },
      )
      hidden.push(sk)
    } catch (error) {
      if (error instanceof PageRefusal && error.message === ALREADY_HIDDEN) {
        alreadyHidden.push(sk)
        continue
      }
      throw error
    }
  }
  return { hidden, alreadyHidden }
}

/** How a restore that found the comment already showing is told apart from a real conflict. */
const ALREADY_ACTIVE = 'this comment is already active'

/**
 * Shows hidden comments again — the way back from `hideComments`.
 *
 * Hiding is not deletion (#117 §1.0): a comment hidden by mistake, or one the
 * body turned out not to have settled, has to be able to come back, or hiding
 * is a delete with extra steps. Built the same way as hiding: one small
 * transaction per comment, a failure leaves that comment as it was, and asking
 * for one already showing is reported as already active rather than refused,
 * so a caller may say again everything it meant.
 */
export const restoreComments = async (
  client: DynamoDBDocumentClient,
  args: { pageId: string; commentSks: readonly string[]; now?: string } & Who,
): Promise<{ restored: string[]; alreadyActive: string[] }> => {
  const now = args.now ?? new Date().toISOString()
  const restored: string[] = []
  const alreadyActive: string[] = []
  const gate = importGate(client)

  for (const sk of new Set(args.commentSks)) {
    try {
      await sendSteps(
        client,
        gate,
        restoreSteps({ pageId: args.pageId, commentSk: sk, who: args, now }),
        'show the comment again',
        (role, item) => {
          if (role !== 'comment') return new PageRefusal('gone', 'this page does not exist or is being purged')
          if (!item) return new PageRefusal('notFound', `this page has no comment ${sk}`)
          if (textOf(item, 'kind') !== 'comment') {
            return new PageRefusal('invalid', `${sk} is an event, not a comment, and is never shown`)
          }
          if (textOf(item, 'redactedAt') !== undefined) {
            return new PageRefusal('invalid', `${sk} was redacted: its body is gone, and it cannot be shown again`)
          }
          return new PageRefusal('conflict', ALREADY_ACTIVE)
        },
      )
      restored.push(sk)
    } catch (error) {
      if (error instanceof PageRefusal && error.message === ALREADY_ACTIVE) {
        alreadyActive.push(sk)
        continue
      }
      throw error
    }
  }
  return { restored, alreadyActive }
}

/**
 * Deletes a page: a tombstone revision, out of every listing, and its keyword
 * rows caught up to nothing.
 *
 * The catch-up is the same one every write runs, with an empty target — which
 * is why deletion needs no cleanup job of its own. A document's title is free
 * again afterwards; an issue's number is not.
 */
export const deletePage = async (
  client: DynamoDBDocumentClient,
  args: { pageId: string; expectedRevisionId: string; now?: string } & Who,
): Promise<WriteResult> => {
  const gate = importGate(client)
  const { page, revisionId, now } = await retryingBehind('delete the page', async () => {
    const page = await writablePage(client, args.pageId)
    if (page.currentRevisionId !== args.expectedRevisionId) throw stale(undefined)
    const now = notBefore(args.now ?? new Date().toISOString(), page.updatedAt)
    const revisionId = newId()

    await sendSteps(
      client,
      gate,
      deleteSteps({ page, expectedRevisionId: args.expectedRevisionId, revisionId, who: args, now }),
      'delete the page',
      (role, item) => {
        if (role === 'oldName') {
          console.error(JSON.stringify({ event: 'page.name_mismatch', pageId: page.pageId }))
        }
        if (role === 'page' && onlyBehind(item, { revisionId: args.expectedRevisionId }, now)) return behind()
        return stale(item)
      },
    )
    return { page, revisionId, now }
  })

  const indexed = await afterWrite(
    client,
    gate,
    page.pageId,
    now,
    page.type === 'document' ? [page.normalizedTitle] : [],
  )
  return { pageId: page.pageId, revisionId, updatedAt: now, indexed }
}

// ---------------------------------------------------------------------------
// Redaction (#231)
// ---------------------------------------------------------------------------

/**
 * The past revisions and comments one redaction names, deduplicated and held
 * to `MAX_REDACTION_TARGETS` together.
 *
 * Refused before anything is read: a call naming nothing has nothing to do,
 * and one naming more than the limit is more likely a mistake than a need.
 * Naming the same one twice is the same request, and is counted once.
 */
export const redactionTargets = (args: {
  revisionIds?: readonly (string | null)[] | null
  commentSks?: readonly (string | null)[] | null
}): { revisionIds: string[]; commentSks: string[] } => {
  const named = (values: readonly (string | null)[] | null | undefined, what: string): string[] => {
    const kept = new Set<string>()
    for (const value of values ?? []) {
      if (typeof value !== 'string' || value.trim() === '') throw new PageRefusal('invalid', `a ${what} is empty`)
      kept.add(value)
    }
    return [...kept]
  }
  const revisionIds = named(args.revisionIds, 'revisionId')
  const commentSks = named(args.commentSks, 'commentSk')
  const total = revisionIds.length + commentSks.length
  if (total === 0) {
    throw new PageRefusal('invalid', 'name at least one past revision (revisionIds) or comment (commentSks) to redact')
  }
  if (total > MAX_REDACTION_TARGETS) {
    throw new PageRefusal(
      'invalid',
      `one redaction may name at most ${MAX_REDACTION_TARGETS} revisions and comments together; this one names` +
        ` ${total}. Redact them in several calls`,
    )
  }
  return { revisionIds, commentSks }
}

/** Who a redaction is checked as, inside its own transaction. */
export type Redactor = { actorId: string; caller: RedactionCaller }

/**
 * Who asks, and with which key, as `ConditionCheck`s for an administrator's
 * own transaction: a redaction's (`redactSteps`) and a file purge's
 * (`purgePageFile` in `files.ts`) alike.
 *
 * The `Member` row must still say active administrator, and — for an agent —
 * the key it authenticated with must still be unrevoked, unexpired and that
 * member's. Held inside the write rather than looked at before it, so a
 * demotion, a ban or a revocation landing in between still refuses: neither a
 * redaction nor a purge can be taken back. `clock` is the unadjusted clock,
 * which is what a key's expiry is compared with.
 */
export const callerSteps = (redactor: Redactor, clock: string): Step[] => [
  {
    role: 'member',
    action: {
      ConditionCheck: {
        TableName: table('MEMBER_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, memberId: redactor.actorId },
        ConditionExpression: '#role = :admin AND #status = :active',
        ExpressionAttributeNames: { '#role': 'role', '#status': 'status' },
        ExpressionAttributeValues: { ':admin': 'admin', ':active': 'active' },
      },
    },
  },
  ...(redactor.caller.via === 'key'
    ? [
        {
          role: 'apiKey',
          action: {
            ConditionCheck: {
              TableName: table('API_KEY_TABLE'),
              Key: { tokenHash: redactor.caller.tokenHash },
              // No `ReturnValuesOnConditionCheckFailure`: the row is the
              // key's, and nothing of it belongs in an error.
              ConditionExpression:
                'attribute_exists(tokenHash) AND attribute_not_exists(revokedAt) AND memberId = :actor' +
                ' AND (attribute_not_exists(expiresAt) OR expiresAt > :clock)',
              ExpressionAttributeValues: { ':actor': redactor.actorId, ':clock': clock },
            },
          },
        } satisfies Step,
      ]
    : []),
]

/**
 * That no export or import holds the workspace, as a `ConditionCheck` on the
 * `Workspace` row — the row both take their hold on with a conditional
 * `UpdateItem`, so DynamoDB serialises this transaction against taking the
 * hold. Its old image comes back on failure, so the refusal can name the hold.
 */
export const unheldWorkspaceStep = (): Step => ({
  role: 'workspace',
  action: {
    ConditionCheck: {
      TableName: table('WORKSPACE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID },
      ConditionExpression: 'attribute_exists(workspaceId) AND attribute_not_exists(transferId)',
      ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
    },
  },
})

/** A comment about to be redacted, with the status it was read in — which the transaction holds. */
export type RedactedComment = { commentSk: string; status: PageStatus }

/**
 * One redaction, as one transaction: who asks, with which key, that no
 * transfer holds the workspace, the page, every revision and comment named,
 * and the audit row — or, with nothing left to redact, the checks alone.
 *
 * **The checks are inside, not before.** A demotion, a ban or a revoked key
 * landing between a look and the write would otherwise let a redaction
 * through that its caller could no longer make, and a redaction cannot be
 * taken back. So the `Member` row must still say active administrator, the
 * key — for an agent — must still be unrevoked, unexpired and that member's,
 * and the `Workspace` row must still have no transfer: an export's archive is
 * a copy of the history, and a redaction made while one is held would leave
 * what it removed in the copy. This is the one page transaction that names
 * the `Workspace` row (see `importGate` for why the others do not); a
 * redaction is rare enough that what it collides with is retried.
 *
 * **The page is one action**, whatever is redacted: one transaction may name
 * a row once, so the count of active comments goes down by the number of
 * active ones redacted in the same update that holds the revisions named are
 * none of them current. It moves up the feed as every other change does, so a
 * reader keeping a copy hears that something in this page's history changed;
 * that does not reach a copy already taken.
 *
 * **A revision keeps who and when, and loses what it said**: its body and
 * title become empty and its size zero. Its type, its parent and its place in
 * the history stay, so the history still reads in order. A comment becomes
 * inactive with an empty body, and leaves `byPageActive`. Each holds that it
 * is not already redacted, and a comment the status it was read in, so a hide
 * landing in between is counted once rather than twice.
 *
 * The audit row says who, when, which page and how many — never a body, a
 * title or the key.
 */
export const redactSteps = (args: {
  pageId: string
  /** Whether the page was read deleted: a deleted page has no listing keys to move. */
  deleted: boolean
  revisionIds: readonly string[]
  comments: readonly RedactedComment[]
  redactor: Redactor
  now: string
  /** The clock, unadjusted by the page's own time: what a key's expiry is compared with. */
  clock: string
  eventId: string
}): Step[] => {
  const { pageId, now, redactor } = args
  const key = workspacePageId(WORKSPACE_ID, pageId)
  const checks: Step[] = [...callerSteps(redactor, args.clock), unheldWorkspaceStep()]
  if (args.revisionIds.length === 0 && args.comments.length === 0) return checks

  const active = args.comments.filter((comment) => comment.status === 'active').length
  const current = args.revisionIds.map((_, index) => `:r${index}`)
  // `historyRedactedAt` is what tells a read of this page's history that a
  // copy in an index may still hold what was removed (`historyRedacted` in
  // page-reads.ts). It is set in the transaction that removes it, so a strong
  // read of the page that does not see it was made before the removal.
  const set = [
    'updatedAt = :now',
    'wsUpdatedSk = :wsSk',
    'historyRedactedAt = :now',
    ...(args.deleted ? [] : ['typeStatusSk = :tsSk']),
  ]
  const values: Record<string, unknown> = {
    ':now': now,
    ':wsSk': wsUpdatedSk(now, pageId),
    ...(args.deleted ? {} : { ':tsSk': pageTypeStatusSk(now, pageId) }),
    ':one': 1,
    ...(active > 0 ? { ':minus': -active } : {}),
    ...Object.fromEntries(args.revisionIds.map((revisionId, index) => [`:r${index}`, revisionId])),
  }
  const marked = { ':now': now, ':actor': redactor.actorId, ':empty': '' }

  return [
    ...checks,
    {
      role: 'page',
      action: {
        Update: {
          TableName: table('PAGE_TABLE'),
          Key: pageKey(pageId),
          UpdateExpression:
            `SET ${set.join(', ')} ADD ` + (active > 0 ? 'activeCommentCount :minus, ' : '') + COUNT_WRITE,
          // A live page is held live, so a deletion landing in between is read
          // again rather than given a listing key it no longer has.
          ConditionExpression:
            `attribute_exists(pageId) AND ${args.deleted ? 'attribute_not_exists(purgeState)' : LIVE}` +
            ` AND ${STRICTLY_FORWARD}` +
            (current.length > 0 ? ` AND NOT (currentRevisionId IN (${current.join(', ')}))` : ''),
          ExpressionAttributeValues: values,
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        },
      },
    },
    ...args.revisionIds.map(
      (revisionId): Step => ({
        role: 'revision',
        action: {
          Update: {
            TableName: table('PAGE_REVISION_TABLE'),
            Key: { workspacePageId: key, revisionId },
            UpdateExpression:
              'SET content = :empty, title = :empty, contentBytes = :zero, redactedAt = :now,' +
              ' redactedByActorId = :actor',
            // There, and not already redacted. Its key is in this page's
            // partition, so another page's revision is never reached.
            ConditionExpression: 'attribute_exists(revisionId) AND attribute_not_exists(redactedAt)',
            ExpressionAttributeValues: { ...marked, ':zero': 0 },
          },
        },
      }),
    ),
    ...args.comments.map(
      (comment): Step => ({
        role: 'comment',
        action: {
          Update: {
            TableName: table('COMMENT_TABLE'),
            Key: { workspacePageId: key, commentSk: comment.commentSk },
            UpdateExpression:
              'SET body = :empty, #status = :inactive, redactedAt = :now, redactedByActorId = :actor' +
              ' REMOVE activeCommentPk',
            ConditionExpression:
              'attribute_exists(commentSk) AND kind = :comment AND #status = :read AND attribute_not_exists(redactedAt)',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: {
              ...marked,
              ':inactive': 'inactive',
              ':comment': 'comment',
              ':read': comment.status,
            },
          },
        },
      }),
    ),
    {
      role: 'audit',
      action: {
        Put: {
          TableName: table('AUDIT_EVENT_TABLE'),
          Item: {
            workspaceId: WORKSPACE_ID,
            eventSk: `${now}#${args.eventId}`,
            eventId: args.eventId,
            occurredAt: now,
            actorId: redactor.actorId,
            action: 'redact',
            objectId: pageId,
            note: redactionNote(args.revisionIds.length, args.comments.length),
            __typename: 'AuditEvent',
          },
          ConditionExpression: 'attribute_not_exists(eventSk)',
        },
      },
    },
  ]
}

/** What the audit row says was redacted: how many of each, and nothing they said. */
export const redactionNote = (revisions: number, comments: number): string =>
  `redacted ${revisions} past revision${revisions === 1 ? '' : 's'} and ${comments}` +
  ` comment${comments === 1 ? '' : 's'}`

/** What a redaction did. `alreadyRedacted` counts the ones named that had been, and were left as they were. */
export type RedactionResult = {
  pageId: string
  redactedRevisionIds: string[]
  redactedCommentSks: string[]
  alreadyRedacted: number
}

/** How a redaction that lost a race on what it read is told apart from a refusal, and read again. */
const RACED = "this page's history changed while the redaction was on its way; send it again"

const currentRefused = (revisionId: string): PageRefusal =>
  new PageRefusal(
    'invalid',
    `${revisionId} is this page's current revision, which a redaction never touches: edit the page first,` +
      ' so that what it says is in a past revision, and then redact that one',
  )

/**
 * Redacts past revisions and comments of one page (#231), all of them or none.
 *
 * Every target is read first, strongly: a revision that is the page's current
 * one is refused — edit the page first — and so is one this page does not
 * have, a comment it does not have, and an event, which records a status
 * change rather than anything somebody said. One already redacted is left as
 * it is and counted, so asking again after an answer that was lost is not an
 * error; when every one named already is, nothing is written, but the caller
 * is still checked.
 *
 * Then `redactSteps`, in one transaction. A target whose state moved after it
 * was read — a hide, a second redaction, the page's time moving on — is read
 * again and decided again, up to `CLOCK_ATTEMPTS` times in all, as an edit
 * refused by time alone is. What the checks refuse is said: `forbidden` for a
 * caller who is not (any more) an active administrator, or whose key is no
 * longer valid — without saying which of revoked, expired or another
 * member's — and `importing` or `conflict` for a transfer holding the
 * workspace. A deleted page's past revisions may be redacted; a page being
 * purged is `gone`.
 *
 * Keyword rows are not touched, and need not be: they are the current
 * revision's, which a redaction never is.
 */
export const redactPageHistory = async (
  client: DynamoDBDocumentClient,
  args: {
    pageId: string
    revisionIds?: readonly (string | null)[] | null
    commentSks?: readonly (string | null)[] | null
    now?: string
  } & Redactor,
): Promise<RedactionResult> => {
  const targets = redactionTargets(args)
  const named = new Set(targets.revisionIds)
  const gate = importGate(client)
  const partition = workspacePageId(WORKSPACE_ID, args.pageId)

  for (let attempt = 1; ; attempt += 1) {
    const { Item: page } = await client.send(
      new GetCommand({ TableName: table('PAGE_TABLE'), Key: pageKey(args.pageId), ConsistentRead: true }),
    )
    if (!page) throw new PageRefusal('notFound', `no page has the id ${args.pageId}`)
    if (page.purgeState !== undefined) throw new PageRefusal('gone', 'this page is being purged')
    const currentRevisionId = String(page.currentRevisionId)
    if (named.has(currentRevisionId)) throw currentRefused(currentRevisionId)

    const [revisions, comments] = await Promise.all([
      Promise.all(
        targets.revisionIds.map(async (revisionId) => {
          const { Item } = await client.send(
            new GetCommand({
              TableName: table('PAGE_REVISION_TABLE'),
              Key: { workspacePageId: partition, revisionId },
              ProjectionExpression: 'revisionId, redactedAt',
              ConsistentRead: true,
            }),
          )
          if (!Item) throw new PageRefusal('notFound', `this page has no revision ${revisionId}`)
          return { revisionId, redacted: Item.redactedAt !== undefined }
        }),
      ),
      Promise.all(
        targets.commentSks.map(async (commentSk) => {
          const { Item } = await client.send(
            new GetCommand({
              TableName: table('COMMENT_TABLE'),
              Key: { workspacePageId: partition, commentSk },
              ProjectionExpression: 'commentSk, kind, #status, redactedAt',
              ExpressionAttributeNames: { '#status': 'status' },
              ConsistentRead: true,
            }),
          )
          if (!Item) throw new PageRefusal('notFound', `this page has no comment ${commentSk}`)
          if (Item.kind !== 'comment') {
            throw new PageRefusal('invalid', `${commentSk} is an event, a status change, and has nothing to redact`)
          }
          return { commentSk, status: Item.status as PageStatus, redacted: Item.redactedAt !== undefined }
        }),
      ),
    ])

    const revisionIds = revisions.filter((revision) => !revision.redacted).map((revision) => revision.revisionId)
    const toRedact = comments
      .filter((comment) => !comment.redacted)
      .map((comment) => ({ commentSk: comment.commentSk, status: comment.status }))
    const alreadyRedacted = revisions.length + comments.length - revisionIds.length - toRedact.length
    const clock = args.now ?? new Date().toISOString()
    const now = strictlyAfter(clock, typeof page.updatedAt === 'string' ? page.updatedAt : undefined)

    try {
      await sendSteps(
        client,
        gate,
        redactSteps({
          pageId: args.pageId,
          deleted: page.deletedAt !== undefined,
          revisionIds,
          comments: toRedact,
          redactor: { actorId: args.actorId, caller: args.caller },
          now,
          clock,
          eventId: newId(),
        }),
        'redact the history',
        (role, item) => {
          if (role === 'member' || role === 'apiKey') {
            console.log(
              JSON.stringify({ event: 'page.redact_forbidden', pageId: args.pageId, actorId: args.actorId, check: role }),
            )
            return role === 'member'
              ? new PageRefusal('forbidden', 'only an active administrator of this workspace can redact history')
              : new PageRefusal('forbidden', 'the API key is no longer valid')
          }
          if (role === 'workspace') {
            const held = heldTransfer(item)
            if (held?.transferKind === 'import') return new PageRefusal('importing', importInProgressMessage(held))
            return new PageRefusal(
              'conflict',
              `${held ? `${held.transferKind ?? 'transfer'} ${held.transferId}` : 'a transfer'} holds this workspace:` +
                ' its archive is a copy of the history, and a redaction now would leave what it removes in that' +
                ' copy. Redact once it has been released',
            )
          }
          if (role === 'page') {
            if (!item) return new PageRefusal('notFound', `no page has the id ${args.pageId}`)
            if (item.purgeState !== undefined) return new PageRefusal('gone', 'this page is being purged')
            const current = textOf(item, 'currentRevisionId')
            if (current !== undefined && named.has(current)) return currentRefused(current)
          }
          return new PageRefusal('conflict', RACED)
        },
      )
    } catch (error) {
      if (error instanceof PageRefusal && error.message === RACED && attempt < CLOCK_ATTEMPTS) {
        console.log(JSON.stringify({ event: 'page.redact_raced', pageId: args.pageId, attempt }))
        continue
      }
      throw error
    }

    const result: RedactionResult = {
      pageId: args.pageId,
      redactedRevisionIds: revisionIds,
      redactedCommentSks: toRedact.map((comment) => comment.commentSk),
      alreadyRedacted,
    }
    // Who and how many, never what was said, and never the key.
    console.log(
      JSON.stringify({
        event: 'page.redacted',
        pageId: args.pageId,
        actorId: args.actorId,
        via: args.caller.via,
        revisions: result.redactedRevisionIds.length,
        comments: result.redactedCommentSks.length,
        alreadyRedacted,
      }),
    )
    return result
  }
}
