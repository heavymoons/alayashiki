/**
 * Purging a whole page (#231): a deleted page's history emptied — every
 * revision's title and body, every comment's body, every file's bytes — and
 * the keyword names it left behind in `KeywordStat` taken out where no other
 * page still uses them.
 *
 * **Only a page already deleted.** Deletion has already taken it out of every
 * listing, given up a document's title and caught its keyword rows up to
 * nothing (`deletePage`); what is left is its history, which is what this
 * empties. A live page is refused: delete it first.
 *
 * **The mark first, in one transaction** (`markSteps`): the caller an active
 * administrator and, for an agent, the key still valid (`callerSteps`); no
 * export or import holding the workspace (`unheldWorkspaceStep`); the page
 * deleted and not already marked, which it then is — `purging`, who and when,
 * its title emptied, the change feed moved on, and the markers the readers'
 * strong reads look for (`historyRedactedAt`, `filesPurgedAt`) — and the audit
 * row, which names the page by id and says nothing it said. From that commit
 * `readPage` and `pageHistory` refuse it as `gone:`, every write is refused
 * (`LIVE` already requires no `purgeState`), and an export blanks it whatever
 * its rows still hold. A read already under way when the mark commits may
 * still answer with what was there.
 *
 * **Then the rows, in batches, each batch one transaction**, the page row in
 * every one of them still `purging`:
 *
 * - **Revisions** (`revisionSteps`): a batch of the revisions not yet
 *   redacted, each emptied and marked as a redaction marks one, and in the
 *   same transaction the keyword names their bodies declared — and a
 *   document's titles — added to the page row's `purgeKeywords`. Recording a
 *   name and emptying the text that held it are one write, so no crash can
 *   leave a text gone whose names nobody recorded.
 * - **Comments** (`commentSteps`): emptied, hidden and marked as a redaction
 *   does. A status change — an event — says nothing anybody wrote, and stays.
 * - **Files**: each purged as one file's purge purges it
 *   (`purgeFileOfPurgingPage`).
 *
 * **The keyword names** (`settleKeywords`): the page's own — its title and
 * the links of the revisions this purge empties — settled in rounds: at the
 * start of a call (a round in progress finished first), whenever the names
 * waiting pass `PAGE_PURGE_KEYWORD_BYTES`, and once after the last revision.
 * A round deletes each name's `KeywordStat` row where the delete itself holds
 * that it counts no link and no document has that title, then reads the
 * whole of `PageKeyword` strongly, resumably, for the names another page
 * links — those are kept, their rows made again if the delete took them, and
 * counted, with up to `PAGE_PURGE_LINKED_FROM` of the pages that link them:
 * the other page's words are not this purge's to take. One that counts a link
 * no page has is a tally that has not settled yet: it is put back and the
 * call ends `conflict:`, to be sent again once the reconcile sweep's recount
 * has caught up. No other row is touched.
 *
 * **What it cannot find.** A name only a revision redacted before the purge
 * linked — by this version or any earlier one — cannot be read from the page
 * any more: a redaction empties the text and deliberately keeps no record of
 * what it removed. The purge never learns the name, so its row stays, counting
 * no link and listed nowhere, the name still in the table (and in its
 * point-in-time backups). Removing it would need knowing it. Purging a page
 * without redacting it first reads every link from its revisions.
 *
 * **No progress table.** What is left to do is read from the rows themselves
 * — revisions without `redactedAt`, comments without it, files not purged,
 * names still in `purgeKeywords` or a round still on the page row — so a call
 * that stops anywhere, by a crash or by `PAGE_PURGE_BUDGET_MS`, leaves the
 * page `purging` and the same call resumes it. Only when all of that is
 * verified, strongly, is the page moved to `purged`.
 *
 * Never logged: a title, a body, a keyword name or a key. What is logged is
 * the page, the caller and how many.
 */
import { GetCommand, QueryCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import type { DynamoDBDocumentClient, UpdateCommandInput } from '@aws-sdk/lib-dynamodb'
import type { S3Client } from '@aws-sdk/client-s3'

import {
  PAGE_PURGE_BUDGET_MS,
  PAGE_PURGE_COMMENT_BATCH,
  PAGE_PURGE_KEYWORD_BYTES,
  PAGE_PURGE_LINKED_FROM,
  PAGE_PURGE_REVISION_BATCH,
  WORKSPACE_ID,
} from '../../shared/constants'
import type { PageStatus } from '../../shared/constants'
import { utf8ByteLength } from '../../shared/content'
import { newId } from '../../shared/ids'
import { ISSUE_KEYWORD, workspacePageId, wsUpdatedSk } from '../../shared/keys'
import { purgeKeywordsOf } from '../../shared/keyword-stats'
import { cancelledGuard, isCollision, isItemCollision, retryingCollisions } from './conflict'
import { purgeFileOfPurgingPage } from './files'
import {
  PageRefusal,
  STRICTLY_FORWARD,
  callerSteps,
  convergeKeywords,
  sendSteps,
  settleKeywordStat,
  strictlyAfter,
  unheldWorkspaceStep,
} from './pages'
import type { RedactedComment, Redactor, Role, Step } from './pages'
import { heldTransfer, importInProgressMessage } from './transfer'

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

const pageKey = (pageId: string) => ({ workspaceId: WORKSPACE_ID, pageId })

/** What a page's purge answers: what this call did, and what the page row has kept of the keywords. */
export type PagePurgeResult = {
  pageId: string
  /** Revisions this call emptied. */
  revisionsPurged: number
  /** Comments this call emptied. */
  commentsPurged: number
  /** Files this call purged. */
  filesPurged: number
  /**
   * `KeywordStat` rows this call both deleted and decided gone. A round that
   * spans calls is not counted by the call that ends it, so this may count
   * fewer than were deleted over the purge; never one twice.
   */
  keywordsDeleted: number
  /** Keyword names kept because another page links them or another document is titled them, over the whole purge. */
  keywordsKept: number
  /** Up to `PAGE_PURGE_LINKED_FROM` of the pages that link a kept name: theirs to edit or redact. */
  linkedFrom: string[]
}

/** The names a revision's text declares (in keyword-stats.ts). */
export { purgeKeywordsOf }

/** What the audit row says: which kind of page — never its title or anything it said. */
export const pagePurgeNote = (type: string): string => `purge of one deleted page (a ${type})`

/**
 * The mark, as one transaction: who asks, with which key, that no transfer
 * holds the workspace, the page, and the audit row.
 *
 * The page row's `title` is emptied here and its `normalizedTitle` removed —
 * not emptied: it is `byTitle`'s sort key, and DynamoDB refuses an empty
 * string for a key attribute of an index, deleted page or not. A document's
 * normalised title goes into `purgeKeywords` in the same update, so the name
 * the row no longer carries is still the purge's to settle.
 *
 * `updatedAt` and `wsUpdatedSk` move strictly forward (`strictlyAfter`), so a
 * reader of `get_updates` keeping a copy hears that the page changed — and
 * sees its title empty.
 */
export const markSteps = (args: {
  pageId: string
  type: string
  /** The normalised title as read, for a document; nothing for an issue. */
  title?: string
  redactor: Redactor
  /** `strictlyAfter` the page's own time. */
  now: string
  /** The clock, unadjusted: what a key's expiry is compared with. */
  clock: string
  eventId: string
}): Step[] => {
  const { pageId, now, redactor } = args
  const titleKeyword = args.title !== undefined && args.title !== '' && !ISSUE_KEYWORD.test(args.title)
  return [
    ...callerSteps(redactor, args.clock),
    unheldWorkspaceStep(),
    {
      role: 'page',
      action: {
        Update: {
          TableName: table('PAGE_TABLE'),
          Key: pageKey(pageId),
          UpdateExpression:
            'SET purgeState = :purging, purgeStartedAt = :now, purgedByActorId = :actor, title = :empty,' +
            ' updatedAt = :now, wsUpdatedSk = :wsSk, historyRedactedAt = :now, filesPurgedAt = :now' +
            ' REMOVE normalizedTitle' +
            ' ADD writeCount :one' +
            (titleKeyword ? ', purgeKeywords :title' : ''),
          ConditionExpression:
            `attribute_exists(pageId) AND attribute_exists(deletedAt) AND attribute_not_exists(purgeState) AND ${STRICTLY_FORWARD}`,
          ExpressionAttributeValues: {
            ':purging': 'purging',
            ':now': now,
            ':actor': redactor.actorId,
            ':empty': '',
            ':wsSk': wsUpdatedSk(now, pageId),
            ':one': 1,
            ...(titleKeyword ? { ':title': new Set([args.title!]) } : {}),
          },
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        },
      },
    },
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
            action: 'purge',
            objectId: pageId,
            note: pagePurgeNote(args.type),
            __typename: 'AuditEvent',
          },
          ConditionExpression: 'attribute_not_exists(eventSk)',
        },
      },
    },
  ]
}

/** The page row, held `purging`, in each transaction that empties its rows. */
const STILL_PURGING = { ConditionExpression: 'purgeState = :purging', values: { ':purging': 'purging' } }

/**
 * One batch of revisions emptied, as one transaction, with the names they
 * declared recorded on the page row in the same write.
 *
 * Each revision is emptied as a redaction empties one — title and body empty,
 * size zero, who and when kept — and held not already redacted, so two calls
 * of one purge never count one twice. The page row is held `purging`, counts
 * the write (`writeCount`, which is what an export compares), and adds the
 * names: omitted when there are none, since DynamoDB takes no empty set.
 */
export const revisionSteps = (args: {
  pageId: string
  revisionIds: readonly string[]
  keywords: readonly string[]
  actorId: string
  now: string
}): Step[] => {
  const partition = workspacePageId(WORKSPACE_ID, args.pageId)
  const names = args.keywords.length > 0
  return [
    {
      role: 'page',
      action: {
        Update: {
          TableName: table('PAGE_TABLE'),
          Key: pageKey(args.pageId),
          UpdateExpression: 'ADD writeCount :one' + (names ? ', purgeKeywords :names' : ''),
          ConditionExpression: STILL_PURGING.ConditionExpression,
          ExpressionAttributeValues: {
            ...STILL_PURGING.values,
            ':one': 1,
            ...(names ? { ':names': new Set(args.keywords) } : {}),
          },
        },
      },
    },
    ...args.revisionIds.map(
      (revisionId): Step => ({
        role: 'revision',
        action: {
          Update: {
            TableName: table('PAGE_REVISION_TABLE'),
            Key: { workspacePageId: partition, revisionId },
            UpdateExpression:
              'SET content = :empty, title = :empty, contentBytes = :zero, redactedAt = :now,' +
              ' redactedByActorId = :actor',
            ConditionExpression: 'attribute_exists(revisionId) AND attribute_not_exists(redactedAt)',
            ExpressionAttributeValues: { ':empty': '', ':zero': 0, ':now': args.now, ':actor': args.actorId },
          },
        },
      }),
    ),
  ]
}

/**
 * One batch of comments emptied, as one transaction: each as a redaction
 * leaves one — body empty, inactive, out of `byPageActive` — held in the
 * status it was read in, so a count of active ones is moved once. The page
 * row is held `purging`, its active count moved down by the active ones, and
 * the write counted.
 */
export const commentSteps = (args: {
  pageId: string
  comments: readonly RedactedComment[]
  actorId: string
  now: string
}): Step[] => {
  const partition = workspacePageId(WORKSPACE_ID, args.pageId)
  const active = args.comments.filter((comment) => comment.status === 'active').length
  return [
    {
      role: 'page',
      action: {
        Update: {
          TableName: table('PAGE_TABLE'),
          Key: pageKey(args.pageId),
          UpdateExpression: 'ADD ' + (active > 0 ? 'activeCommentCount :minus, ' : '') + 'writeCount :one',
          ConditionExpression: STILL_PURGING.ConditionExpression,
          ExpressionAttributeValues: {
            ...STILL_PURGING.values,
            ':one': 1,
            ...(active > 0 ? { ':minus': -active } : {}),
          },
        },
      },
    },
    ...args.comments.map(
      (comment): Step => ({
        role: 'comment',
        action: {
          Update: {
            TableName: table('COMMENT_TABLE'),
            Key: { workspacePageId: partition, commentSk: comment.commentSk },
            UpdateExpression:
              'SET body = :empty, #status = :inactive, redactedAt = :now, redactedByActorId = :actor' +
              ' REMOVE activeCommentPk',
            ConditionExpression:
              'attribute_exists(commentSk) AND kind = :comment AND #status = :read AND attribute_not_exists(redactedAt)',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: {
              ':empty': '',
              ':inactive': 'inactive',
              ':now': args.now,
              ':actor': args.actorId,
              ':comment': 'comment',
              ':read': comment.status,
            },
          },
        },
      }),
    ),
  ]
}

/**
 * The delete of one `KeywordStat` row a purge may take out: there, counting no
 * link, and no document titled it. Both held in the delete itself, so a link
 * or a title landing between a look and the delete keeps the row.
 *
 * A row deleted here and then linked again by another page is made again by
 * that page's tally (`bumpKeywordStats`, an unconditioned `ADD`) or titled
 * again by its transaction (`keywordDocumentStep`) — with that page's words,
 * which is right — or, when the link landed before the purge looked again and
 * its tally has not, by the purge itself (`keepLinkedRow`). The reconcile
 * sweep's recount and `settleKeywordStat` never make one again: both are
 * conditioned on the row's `version`, and the recount on the row existing.
 */
export const keywordDeleteInput = (keyword: string) => ({
  TableName: table('KEYWORD_STAT_TABLE'),
  Key: { workspaceId: WORKSPACE_ID, keyword },
  ConditionExpression:
    'attribute_exists(keyword) AND (attribute_not_exists(#count) OR #count = :zero)' +
    ' AND (attribute_not_exists(hasDocument) OR hasDocument = :false)',
  ExpressionAttributeNames: { '#count': 'count' },
  ExpressionAttributeValues: { ':zero': 0, ':false': false },
})

/** A purge's place, said when it stops: the page stays `purging`, and the same call resumes it. */
const resumeWith = (doing: string) =>
  new PageRefusal(
    'conflict',
    `${doing}. The page stays marked as being purged — nothing of it is read or exported meanwhile.` +
      ' Send the same call again to go on',
  )

/** How a write that lost a race on what it read is told apart from a refusal, and read again. */
const RACED = 'the page changed while its purge was on its way; send it again'

/** No look at the import hold before sending: the mark holds the `Workspace` row itself, and a resume must not. */
const noGate = async () => {}

/** One attribute of the row a failed condition saw, in either shape the error carries it. */
const attribute = (item: Record<string, unknown> | undefined, name: string): unknown => {
  const value = item?.[name]
  if (value && typeof value === 'object' && !(value instanceof Set) && !Array.isArray(value)) {
    const typed = value as { S?: unknown; N?: unknown }
    if (typeof typed.S === 'string') return typed.S
    if (typeof typed.N === 'string') return Number(typed.N)
  }
  return value
}

const refusal = (pageId: string, actorId: string) => (role: Role, item: Record<string, unknown> | undefined): PageRefusal => {
  if (role === 'member' || role === 'apiKey') {
    console.log(JSON.stringify({ event: 'page.purge_forbidden', pageId, actorId, check: role }))
    return role === 'member'
      ? new PageRefusal('forbidden', 'only an active administrator of this workspace can purge a page')
      : new PageRefusal('forbidden', 'the API key is no longer valid')
  }
  if (role === 'workspace') {
    const held = heldTransfer(item)
    if (held?.transferKind === 'import') return new PageRefusal('importing', importInProgressMessage(held))
    return new PageRefusal(
      'conflict',
      `${held ? `${held.transferKind ?? 'transfer'} ${held.transferId}` : 'a transfer'} holds this workspace:` +
        ' its archive may hold a copy of this page, which a purge does not reach. Purge once it has been released',
    )
  }
  if (role === 'page') {
    if (!item) return new PageRefusal('notFound', `no page has the id ${pageId}`)
    if (attribute(item, 'deletedAt') === undefined) return deleteFirst()
  }
  return new PageRefusal('conflict', RACED)
}

/**
 * What a batch that empties rows is told when a condition failed: the page no
 * longer `purging`, or a row another call of the same purge emptied first.
 * Either way the rows are read again, and the next look decides.
 */
const raced = (): PageRefusal => new PageRefusal('conflict', RACED)

const deleteFirst = () =>
  new PageRefusal(
    'invalid',
    'delete the page first: only a deleted page can be purged, and this one is not deleted. Delete it with' +
      ' delete_page, then purge it',
  )

/** The page row as a purge reads it: strongly, whole. */
const readRow = async (client: DynamoDBDocumentClient, pageId: string): Promise<Record<string, unknown> | undefined> => {
  const { Item } = await client.send(
    new GetCommand({ TableName: table('PAGE_TABLE'), Key: pageKey(pageId), ConsistentRead: true }),
  )
  return Item as Record<string, unknown> | undefined
}

/** A string set as the Document Client hands it back, or nothing. */
const setOf = (value: unknown): string[] =>
  value instanceof Set ? [...value].map(String) : Array.isArray(value) ? value.map(String) : []

/** What is kept of the keywords, from the page row: how many, and the pages that link them. */
const keptOf = (row: Record<string, unknown> | undefined) => ({
  keywordsKept: typeof row?.purgeKeywordsKept === 'number' ? row.purgeKeywordsKept : 0,
  linkedFrom: setOf(row?.purgeLinkedFrom).sort().slice(0, PAGE_PURGE_LINKED_FROM),
})

/**
 * Purges a deleted page (#231). See the module's comment for what it does and
 * in which order; this is the order, and what each call answers.
 *
 * A page already `purged`: the caller is checked, and the answer is that this
 * call did nothing, with what the purge kept. A page `purging`: the caller is
 * checked — a resume is a new request, and one whose rights are gone stops
 * there — and the purge goes on from the rows. The hold is not checked again:
 * by then an export started since blanks the page, and an export holding the
 * workspace for a long time would otherwise keep the purge from finishing.
 *
 * `deadline` is a test's; a deployment's is `PAGE_PURGE_BUDGET_MS` from now.
 */
export const purgePage = async (
  client: DynamoDBDocumentClient,
  args: { pageId: string; now?: Date; deadline?: number } & Redactor,
  s3?: S3Client,
): Promise<PagePurgeResult> => {
  const deadline = args.deadline ?? Date.now() + PAGE_PURGE_BUDGET_MS
  const redactor: Redactor = { actorId: args.actorId, caller: args.caller }
  const { pageId } = args
  const done = { revisionsPurged: 0, commentsPurged: 0, filesPurged: 0, keywordsDeleted: 0 }

  const marked = await mark(client, args, redactor)
  if (marked === 'purged') {
    console.log(JSON.stringify({ event: 'page.purge_already_done', pageId, actorId: args.actorId }))
    return { pageId, ...done, ...keptOf(await readRow(client, pageId)) }
  }

  const said = (event: string, extra: Record<string, unknown> = {}) =>
    console.log(JSON.stringify({ event, pageId, actorId: args.actorId, via: args.caller.via, ...done, ...extra }))
  const now = () => (args.now ?? new Date()).toISOString()

  /** Set when a step stopped on the clock with work of its own still to do. */
  let outOfTime = false
  const timeLeft = () => {
    if (Date.now() < deadline) return true
    outOfTime = true
    return false
  }

  try {
    await catchUpIndex(client, pageId)

    // A round a stopped call left, finished first; then the names already waiting — the title, and any a stopped call left.
    let waiting = await settleKeywords(client, pageId, done, deadline, now())
    /** Bytes of the names the batches since the last settling added: an upper bound, a name may be there already. */
    let added = 0

    /*
     * Revisions, a batch at a time. Each round of settling reads the whole of
     * `PageKeyword`, so the names are not settled after every batch but once
     * they pass `PAGE_PURGE_KEYWORD_BYTES`, and once after the last batch. A
     * batch is not taken while what is waiting is past it, so the set stays
     * under twice that.
     */
    for (let races = 0; !waiting.outOfTime && timeLeft(); ) {
      if (waiting.bytes + added > PAGE_PURGE_KEYWORD_BYTES) {
        waiting = await settleKeywords(client, pageId, done, deadline, now())
        added = 0
        if (waiting.bytes > PAGE_PURGE_KEYWORD_BYTES || waiting.outOfTime) break
      }
      const batch = await revisionBatch(client, pageId)
      if (batch.revisionIds.length === 0) break
      try {
        await sendSteps(
          client,
          noGate,
          revisionSteps({ pageId, ...batch, actorId: args.actorId, now: now() }),
          'purge the page',
          raced,
        )
      } catch (error) {
        // Another call of the same purge emptied one of these first: read again.
        if (error instanceof PageRefusal && error.message === RACED && (races += 1) < 3) continue
        throw error
      }
      done.revisionsPurged += batch.revisionIds.length
      added += batch.keywords.reduce((sum, keyword) => sum + utf8ByteLength(keyword), 0)
    }
    if (added > 0 && !waiting.outOfTime) {
      waiting = await settleKeywords(client, pageId, done, deadline, now())
      added = 0
    }

    for (let races = 0; timeLeft(); ) {
      const comments = await commentBatch(client, pageId)
      if (comments.length === 0) break
      try {
        await sendSteps(
          client,
          noGate,
          commentSteps({ pageId, comments, actorId: args.actorId, now: now() }),
          'purge the page',
          raced,
        )
      } catch (error) {
        if (error instanceof PageRefusal && error.message === RACED && (races += 1) < 3) continue
        throw error
      }
      done.commentsPurged += comments.length
    }

    /*
     * The files, one at a time. The set is fixed: `requestFileUpload` adds a
     * file only in a transaction that holds the page not deleted, so none has
     * been added since the page was. They are listed from the table itself,
     * strongly (`pageFileIds`), so a file an index has not caught up with is
     * not missed here or in `complete`.
     */
    for (const fileId of await pageFileIds(client, pageId)) {
      if (!timeLeft()) break
      const file = await purgeFileOfPurgingPage(
        client,
        { fileId, pageId, actorId: args.actorId, via: args.caller.via, ...(args.now ? { now: args.now } : {}) },
        s3,
      )
      if (!file.alreadyPurged) done.filesPurged += 1
    }

    if (outOfTime || waiting.outOfTime) {
      said('page.purge_out_of_time', { keywordsUnsettled: waiting.unsettled })
      throw resumeWith('this call ran out of time with rows of the page or its keyword names still to settle')
    }
    if (waiting.unsettled > 0) {
      said('page.purge_tally_unsettled', { keywordsUnsettled: waiting.unsettled })
      throw resumeWith(
        "a keyword's tally has not settled yet: it counts a link no page has. Send the same call again later," +
          ' once the hourly recount has caught up',
      )
    }

    await complete(client, pageId, now())
  } catch (error) {
    if (!(error instanceof PageRefusal)) {
      console.error(
        JSON.stringify({
          event: 'page.purge_stopped',
          pageId,
          ...done,
          error: error instanceof Error ? error.name : 'Error',
        }),
      )
    }
    throw error
  }
  said('page.purged')
  return { pageId, ...done, ...keptOf(await readRow(client, pageId)) }
}

/**
 * The first part of `purgePage`: the mark, or — for a page already marked —
 * the caller's checks alone. Answers which state the page is now in.
 */
const mark = async (
  client: DynamoDBDocumentClient,
  args: { pageId: string; now?: Date } & Redactor,
  redactor: Redactor,
): Promise<'purging' | 'purged'> => {
  const explain = refusal(args.pageId, args.actorId)
  for (let attempt = 1; ; attempt += 1) {
    const page = await readRow(client, args.pageId)
    if (!page) throw new PageRefusal('notFound', `no page has the id ${args.pageId}`)
    const clock = (args.now ?? new Date()).toISOString()

    const state = page.purgeState
    if (state === 'purging' || state === 'purged') {
      await sendSteps(client, noGate, callerSteps(redactor, clock), 'purge the page', explain)
      if (state === 'purging') {
        console.log(JSON.stringify({ event: 'page.purge_resumed', pageId: args.pageId, actorId: args.actorId, via: redactor.caller.via }))
      }
      return state
    }
    if (state !== undefined) {
      console.error(JSON.stringify({ event: 'page.purge_state_unknown', pageId: args.pageId }))
      throw new Error(`page ${args.pageId} carries a purgeState this code does not know`)
    }
    if (typeof page.deletedAt !== 'string') throw deleteFirst()

    const now = strictlyAfter(clock, typeof page.updatedAt === 'string' ? page.updatedAt : undefined)
    const type = String(page.type)
    try {
      await sendSteps(
        client,
        noGate,
        markSteps({
          pageId: args.pageId,
          type,
          ...(type === 'document' && typeof page.normalizedTitle === 'string' ? { title: page.normalizedTitle } : {}),
          redactor,
          now,
          clock,
          eventId: newId(),
        }),
        'purge the page',
        explain,
      )
    } catch (error) {
      if (error instanceof PageRefusal && error.message === RACED && attempt < 3) {
        console.log(JSON.stringify({ event: 'page.purge_mark_raced', pageId: args.pageId, attempt }))
        continue
      }
      throw error
    }
    console.log(JSON.stringify({ event: 'page.purge_marked', pageId: args.pageId, actorId: args.actorId, via: redactor.caller.via }))
    return 'purging'
  }
}

/** Every keyword row the page has, from the base table, strongly. */
const keywordRowsOf = async (client: DynamoDBDocumentClient, pageId: string): Promise<string[]> => {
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
    start = page.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (start)
  return keywords
}

/**
 * That the page's own keyword rows have caught up with its deletion, before
 * any tally is decided on.
 *
 * Until they have, the page still counts in its keywords' tallies, and a
 * decision made then would keep a row this purge should take out. A deletion
 * catches up in its own request, so usually there is nothing; one that did not
 * get that far is caught up here, as the sweep would — after the names its
 * rows hold are recorded, so none is missed whatever happens next. Rows still
 * there after that stop the call, to be sent again.
 */
const catchUpIndex = async (client: DynamoDBDocumentClient, pageId: string): Promise<void> => {
  const rows = await keywordRowsOf(client, pageId)
  const page = await readRow(client, pageId)
  const pending = page?.indexPendingPk !== undefined || page?.pendingSince !== undefined
  if (rows.length === 0 && !pending) return

  const names = rows.filter((keyword) => !ISSUE_KEYWORD.test(keyword))
  if (names.length > 0) {
    await client.send(
      new UpdateCommand({
        TableName: table('PAGE_TABLE'),
        Key: pageKey(pageId),
        UpdateExpression: 'ADD purgeKeywords :names',
        ConditionExpression: STILL_PURGING.ConditionExpression,
        ExpressionAttributeValues: { ...STILL_PURGING.values, ':names': new Set(names) },
      }),
    )
  }
  const caught = await convergeKeywords(client, pageId, { attempts: 3, followNewer: true })
  const left = await keywordRowsOf(client, pageId)
  const after = await readRow(client, pageId)
  console.log(JSON.stringify({ event: 'page.purge_index_caught_up', pageId, outcome: caught.outcome, rows: rows.length, left: left.length }))
  if (left.length > 0 || after?.indexPendingPk !== undefined) {
    throw resumeWith("the page's keyword rows have not caught up with its deletion yet")
  }
}

/**
 * The next batch of revisions not yet emptied, read strongly from the table,
 * with the names they declare.
 *
 * At most `PAGE_PURGE_REVISION_BATCH`, and no more than keeps the names under
 * `PAGE_PURGE_KEYWORD_BYTES` — but always one, whatever it declares.
 */
const revisionBatch = async (
  client: DynamoDBDocumentClient,
  pageId: string,
): Promise<{ revisionIds: string[]; keywords: string[] }> => {
  const revisionIds: string[] = []
  const keywords = new Set<string>()
  let bytes = 0
  let start: Record<string, unknown> | undefined
  do {
    const page = await client.send(
      new QueryCommand({
        TableName: table('PAGE_REVISION_TABLE'),
        KeyConditionExpression: 'workspacePageId = :k',
        FilterExpression: 'attribute_not_exists(redactedAt)',
        ProjectionExpression: 'revisionId, title, content, #type, #format',
        ExpressionAttributeNames: { '#type': 'type', '#format': 'format' },
        ExpressionAttributeValues: { ':k': workspacePageId(WORKSPACE_ID, pageId) },
        ConsistentRead: true,
        ...(start ? { ExclusiveStartKey: start } : {}),
      }),
    )
    for (const item of page.Items ?? []) {
      const declared = purgeKeywordsOf(item).filter((keyword) => !keywords.has(keyword))
      const adds = declared.reduce((sum, keyword) => sum + utf8ByteLength(keyword), 0)
      if (revisionIds.length > 0 && bytes + adds > PAGE_PURGE_KEYWORD_BYTES) return { revisionIds, keywords: [...keywords] }
      revisionIds.push(String(item.revisionId))
      for (const keyword of declared) keywords.add(keyword)
      bytes += adds
      if (revisionIds.length >= PAGE_PURGE_REVISION_BATCH) return { revisionIds, keywords: [...keywords] }
    }
    start = page.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (start)
  return { revisionIds, keywords: [...keywords] }
}

/** The next batch of comments not yet emptied — comments, not events — read strongly. */
const commentBatch = async (client: DynamoDBDocumentClient, pageId: string): Promise<RedactedComment[]> => {
  const comments: RedactedComment[] = []
  let start: Record<string, unknown> | undefined
  do {
    const page = await client.send(
      new QueryCommand({
        TableName: table('COMMENT_TABLE'),
        KeyConditionExpression: 'workspacePageId = :k',
        FilterExpression: 'kind = :comment AND attribute_not_exists(redactedAt)',
        ProjectionExpression: 'commentSk, #status',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':k': workspacePageId(WORKSPACE_ID, pageId), ':comment': 'comment' },
        ConsistentRead: true,
        ...(start ? { ExclusiveStartKey: start } : {}),
      }),
    )
    for (const item of page.Items ?? []) {
      comments.push({ commentSk: String(item.commentSk), status: item.status as PageStatus })
      if (comments.length >= PAGE_PURGE_COMMENT_BATCH) return comments
    }
    start = page.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (start)
  return comments
}

/**
 * Every file the page has, from the table itself, strongly — not `byPage`.
 *
 * `byPage` is an index, and an index may be a moment behind: a file it has not
 * caught up with would be neither purged nor seen missing by `complete`, the
 * page would be marked purged, and a call sent again would stop at that mark
 * with the file's bytes still there. So the workspace's partition of
 * `PageFile` is read, consistently, and filtered to this page. It reads every
 * file of the workspace to find this page's, which a purge — rare, and asked
 * for by an administrator — can afford.
 */
const pageFileIds = async (client: DynamoDBDocumentClient, pageId: string): Promise<string[]> => {
  const ids: string[] = []
  let start: Record<string, unknown> | undefined
  do {
    const page = await client.send(
      new QueryCommand({
        TableName: table('PAGE_FILE_TABLE'),
        KeyConditionExpression: 'workspaceId = :ws',
        FilterExpression: 'pageId = :pageId',
        ExpressionAttributeValues: { ':ws': WORKSPACE_ID, ':pageId': pageId },
        ProjectionExpression: 'fileId',
        ConsistentRead: true,
        ...(start ? { ExclusiveStartKey: start } : {}),
      }),
    )
    for (const item of page.Items ?? []) ids.push(String(item.fileId))
    start = page.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (start)
  return [...new Set(ids)]
}

/**
 * A `KeywordStat` row for a name some page links, made if there is none —
 * counting one link — and filed in its indexes (`settleKeywordStat`).
 *
 * There is none when the round's delete took it — the row counted no link,
 * its tally behind or a link committed after the delete whose own tally has
 * not landed or failed — or when a link's first tally failed. Conditioned on
 * there being no row, so a row that tally has made already is left as it is;
 * a count that is wrong either way is the recount's to correct, which it can,
 * since the row exists again.
 *
 * **Fenced by the scan it came from.** The row is made in one transaction
 * with a check of the page row: this round, its deletes done, its scan not
 * ended, the cursor still the one this call read the scanned page from, and
 * the name still in the round. A call that read a link and then stalled —
 * while the link was removed and another call scanned on, ended the round and
 * completed the purge — therefore makes nothing when it wakes: the cursor has
 * moved (or the round is gone), and the check refuses. Without the fence it
 * would put back a name the purge had already taken out, after the purge said
 * it was done (`scanPageInput` held the cursor, but only after this write).
 *
 * Answers `made`, `exists` (a row is there already — the link's own tally, or
 * another call — and is left as it is), or `moved` (the fence refused: read
 * the page row again).
 */
export const keepLinkedRowInput = (args: {
  pageId: string
  round: string
  from?: string
  keyword: string
  links: number
  now: string
}) => ({
  TransactItems: [
    {
      ConditionCheck: {
        TableName: table('PAGE_TABLE'),
        Key: pageKey(args.pageId),
        ConditionExpression:
          `${IN_ROUND} AND purgeDeletesDone = :true AND attribute_not_exists(purgeScanDone)` +
          ` AND contains(purgeSettling, :keyword) AND ` +
          (args.from === undefined ? 'attribute_not_exists(purgeScanCursor)' : 'purgeScanCursor = :from'),
        ExpressionAttributeValues: {
          ...STILL_PURGING.values,
          ':round': args.round,
          ':true': true,
          ':keyword': args.keyword,
          ...(args.from === undefined ? {} : { ':from': args.from }),
        },
      },
    },
    {
      Update: {
        TableName: table('KEYWORD_STAT_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, keyword: args.keyword },
        UpdateExpression: 'ADD #count :links, #version :one SET #typename = :type, lastLinkedAt = :now',
        ConditionExpression: 'attribute_not_exists(keyword)',
        ExpressionAttributeNames: { '#count': 'count', '#version': 'version', '#typename': '__typename' },
        ExpressionAttributeValues: { ':links': args.links, ':one': 1, ':type': 'KeywordStat', ':now': args.now },
      },
    },
  ],
})

const keepLinkedRow = async (
  client: DynamoDBDocumentClient,
  args: { pageId: string; round: string; from?: string; keyword: string; links: number; now: string },
): Promise<'made' | 'exists' | 'moved'> => {
  try {
    await retryingCollisions('keep a linked keyword', isCollision, () =>
      client.send(new TransactWriteCommand(keepLinkedRowInput(args))),
    )
  } catch (error) {
    if (cancelledGuard(error, 1) === 0) return 'moved'
    const reasons = (error as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? []
    if (error instanceof Error && error.name === 'TransactionCanceledException' && reasons[1]?.Code === 'ConditionalCheckFailed') {
      return 'exists'
    }
    throw error
  }
  // Filed in its indexes from the row as it now is; a row moved on since is the next writer's to file.
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('KEYWORD_STAT_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, keyword: args.keyword },
      ConsistentRead: true,
    }),
  )
  if (Item) await settleKeywordStat(client, Item)
  return 'made'
}

/** The page row held `purging` and in the round named `:round`. */
const IN_ROUND = `${STILL_PURGING.ConditionExpression} AND purgeRound = :round`

/** Every attribute a round keeps on the page row: all removed when it ends, and when the purge completes. */
const ROUND_ATTRIBUTES = 'purgeSettling, purgeRound, purgeDeletesDone, purgeScanCursor, purgeScanDone'

/**
 * R1, a round's start: every name waiting moves into `purgeSettling`, in one
 * update, and the round is given its id. Only when no round is in progress
 * and some name waits. Names added after it wait in `purgeKeywords` for the
 * next round.
 */
export const startRoundInput = (pageId: string, round: string) => ({
  TableName: table('PAGE_TABLE'),
  Key: pageKey(pageId),
  UpdateExpression: 'SET purgeSettling = purgeKeywords, purgeRound = :round REMOVE purgeKeywords',
  ConditionExpression:
    `${STILL_PURGING.ConditionExpression} AND attribute_not_exists(purgeRound)` +
    ' AND attribute_not_exists(purgeSettling) AND attribute_exists(purgeKeywords)',
  ExpressionAttributeValues: { ...STILL_PURGING.values, ':round': round },
})

/**
 * R2, one name's delete: the conditioned delete of its `KeywordStat` row
 * (`keywordDeleteInput`), in one transaction with a check that the page row
 * is still in this round and that the round's deletes are not yet done.
 *
 * That check is what makes "the scan starts after every delete" hold against
 * a call that fell behind: once `purgeDeletesDone` is set, no delete of the
 * round can commit any more, so none lands while the scan is under way.
 */
export const roundDeleteInput = (pageId: string, round: string, keyword: string) => ({
  TransactItems: [
    {
      ConditionCheck: {
        TableName: table('PAGE_TABLE'),
        Key: pageKey(pageId),
        ConditionExpression: `${IN_ROUND} AND attribute_not_exists(purgeDeletesDone)`,
        ExpressionAttributeValues: { ...STILL_PURGING.values, ':round': round },
      },
    },
    { Delete: keywordDeleteInput(keyword) },
  ],
})

/** R2's end: every delete of the round attempted. */
export const deletesDoneInput = (pageId: string, round: string) => ({
  TableName: table('PAGE_TABLE'),
  Key: pageKey(pageId),
  UpdateExpression: 'SET purgeDeletesDone = :true',
  ConditionExpression: IN_ROUND,
  ExpressionAttributeValues: { ...STILL_PURGING.values, ':round': round, ':true': true },
})

/**
 * R3, one page of the scan recorded: the cursor moved from where this call
 * started the page (`from`, absent for the first page) to where the next one
 * starts (`next`, absent at the end, which sets `purgeScanDone`); the names
 * found linked out of `purgeSettling`, counted kept, and the pages linking
 * them added to `purgeLinkedFrom`.
 *
 * Held to the cursor being `from`, so two calls scanning at once never record
 * one page twice or skip one: the one that loses reads the row again and goes
 * on from where the other left it. That is also what makes `:kept` right: a
 * name leaves the set once, in the update that records the page it was found
 * on.
 */
export const scanPageInput = (args: {
  pageId: string
  round: string
  from?: string
  next?: string
  linked: readonly string[]
  linkedFrom: readonly string[]
}) => {
  const end = args.next === undefined
  const adds = [
    ...(args.linked.length > 0 ? ['purgeKeywordsKept :kept'] : []),
    ...(args.linkedFrom.length > 0 ? ['purgeLinkedFrom :pages'] : []),
  ]
  return {
    TableName: table('PAGE_TABLE'),
    Key: pageKey(args.pageId),
    UpdateExpression:
      (end ? 'SET purgeScanDone = :true REMOVE purgeScanCursor' : 'SET purgeScanCursor = :next') +
      (adds.length > 0 ? ` ADD ${adds.join(', ')}` : '') +
      (args.linked.length > 0 ? ' DELETE purgeSettling :linked' : ''),
    ConditionExpression:
      `${IN_ROUND} AND purgeDeletesDone = :true AND attribute_not_exists(purgeScanDone) AND ` +
      (args.from === undefined ? 'attribute_not_exists(purgeScanCursor)' : 'purgeScanCursor = :from'),
    ExpressionAttributeValues: {
      ...STILL_PURGING.values,
      ':round': args.round,
      ':true': true,
      ...(args.from === undefined ? {} : { ':from': args.from }),
      ...(end ? {} : { ':next': args.next }),
      ...(args.linked.length > 0 ? { ':kept': args.linked.length, ':linked': new Set(args.linked) } : {}),
      ...(args.linkedFrom.length > 0 ? { ':pages': new Set(args.linkedFrom) } : {}),
    },
  }
}

/**
 * R4, the round's end, in one update: the names a document titles counted
 * kept, the ones not settled put back into `purgeKeywords` for a later round,
 * and every round attribute removed — held to the round being this one with
 * its scan done, so two calls end it once.
 */
export const decideInput = (args: { pageId: string; round: string; titled: number; back: readonly string[] }) => {
  const adds = [
    ...(args.titled > 0 ? ['purgeKeywordsKept :titled'] : []),
    ...(args.back.length > 0 ? ['purgeKeywords :back'] : []),
  ]
  return {
    TableName: table('PAGE_TABLE'),
    Key: pageKey(args.pageId),
    UpdateExpression: `REMOVE ${ROUND_ATTRIBUTES}` + (adds.length > 0 ? ` ADD ${adds.join(', ')}` : ''),
    ConditionExpression: `${IN_ROUND} AND purgeScanDone = :true`,
    ExpressionAttributeValues: {
      ...STILL_PURGING.values,
      ':round': args.round,
      ':true': true,
      ...(args.titled > 0 ? { ':titled': args.titled } : {}),
      ...(args.back.length > 0 ? { ':back': new Set(args.back) } : {}),
    },
  }
}

/** An update of the page row, sent again when it met a transaction on the row; a failed condition is `false`. */
const updateRow = async (client: DynamoDBDocumentClient, input: UpdateCommandInput): Promise<boolean> => {
  try {
    await retryingCollisions("settle a purged page's keywords", isItemCollision, () => client.send(new UpdateCommand(input)))
    return true
  } catch (error) {
    if (error instanceof Error && error.name === 'ConditionalCheckFailedException') return false
    throw error
  }
}

/** How a step of a round ended: done, out of time, or the row moved on under it (read it again). */
type Stepped = 'done' | 'outOfTime' | 'moved'

/**
 * R2: every name of the round, its row deleted where nothing counts or titles
 * it (`roundDeleteInput`), then `purgeDeletesDone`. Answers, in `deleted`,
 * the names whose delete this call made: only those can it count as deleted.
 * A delete refused — the row counts a link, a document titles it, or it is
 * gone already — is no outcome to keep: R3 and R4 look again.
 */
const deleteRound = async (
  client: DynamoDBDocumentClient,
  pageId: string,
  round: string,
  names: readonly string[],
  deadline: number,
  deleted: Set<string>,
): Promise<Stepped> => {
  for (const keyword of names) {
    if (Date.now() >= deadline) return 'outOfTime'
    try {
      await retryingCollisions('delete a purged keyword', isCollision, () =>
        client.send(new TransactWriteCommand(roundDeleteInput(pageId, round, keyword))),
      )
      deleted.add(keyword)
    } catch (error) {
      if (cancelledGuard(error, 1) === 0) return 'moved'
      const reasons = (error as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? []
      if (error instanceof Error && error.name === 'TransactionCanceledException' && reasons[1]?.Code === 'ConditionalCheckFailed') {
        continue
      }
      throw error
    }
  }
  return (await updateRow(client, deletesDoneInput(pageId, round))) ? 'done' : 'moved'
}

/**
 * R3: the consistent Scan of `PageKeyword`, from the cursor the page row
 * keeps, a page at a time while the clock allows — each page recorded in one
 * update (`scanPageInput`) before the next is read, so a call that stops
 * anywhere leaves the cursor where the next call goes on.
 *
 * **Why a whole-table Scan.** `byKeyword` is an index, and an index may be a
 * moment behind: a link whose row it has not caught up with — and whose tally
 * (`bumpKeywordStats`, best-effort) did not land either — would leave a name
 * another page links with no row, the delete having taken it; the recount
 * only corrects rows that exist, so its count would be gone for good. The
 * table's key is (`workspacePageId`, `keyword`), so no strong read by keyword
 * exists: a consistent Scan of it all is the only strong and complete answer.
 *
 * A name found linked by a page other than this one gets its row back if the
 * delete took it (`keepLinkedRow`, before the update that records the page,
 * so a stop between the two only makes it again next time — it is there), and
 * leaves the set, kept. Each such write is fenced by the same cursor this
 * page was read from (`keepLinkedRowInput`): a call holding an old read, whose
 * page another call has since recorded, makes nothing and reads the row again.
 * Once no name is left to look for, the scan ends early.
 */
const scanRound = async (
  client: DynamoDBDocumentClient,
  pageId: string,
  row: Record<string, unknown>,
  round: string,
  deadline: number,
  now: string,
): Promise<Stepped> => {
  const settling = new Set(setOf(row.purgeSettling))
  let from = typeof row.purgeScanCursor === 'string' ? row.purgeScanCursor : undefined
  let room = PAGE_PURGE_LINKED_FROM - setOf(row.purgeLinkedFrom).length
  let pages = 0
  let kept = 0
  const said = (outcome: Stepped) => {
    // How many, never which.
    console.log(JSON.stringify({ event: 'page.purge_links_scanned', pageId, pages, kept, left: settling.size, outcome }))
    return outcome
  }
  for (;;) {
    if (Date.now() >= deadline) return said('outOfTime')
    const page =
      settling.size === 0
        ? { Items: [], LastEvaluatedKey: undefined }
        : await client.send(
            new ScanCommand({
              TableName: table('PAGE_KEYWORD_TABLE'),
              FilterExpression: 'begins_with(workspacePageId, :ws)',
              ExpressionAttributeValues: { ':ws': `${WORKSPACE_ID}#` },
              ProjectionExpression: 'keyword, pageId',
              ConsistentRead: true,
              ...(from === undefined ? {} : { ExclusiveStartKey: JSON.parse(from) as Record<string, unknown> }),
            }),
          )
    const found = new Map<string, Set<string>>()
    for (const item of page.Items ?? []) {
      const keyword = String(item.keyword)
      const linker = String(item.pageId)
      if (!settling.has(keyword) || linker === pageId) continue
      found.set(keyword, (found.get(keyword) ?? new Set<string>()).add(linker))
    }
    for (const keyword of found.keys()) {
      // Fenced on the cursor this page was read from: a stale read makes nothing.
      if ((await keepLinkedRow(client, { pageId, round, from, keyword, links: 1, now })) === 'moved') return said('moved')
    }
    const linked = [...found.keys()]
    const linkedFrom = [...new Set([...found.values()].flatMap((set) => [...set]))].sort().slice(0, Math.max(0, room))
    const more = page.LastEvaluatedKey !== undefined && settling.size > linked.length
    const next = more ? JSON.stringify(page.LastEvaluatedKey) : undefined
    if (!(await updateRow(client, scanPageInput({ pageId, round, from, next, linked, linkedFrom })))) return said('moved')
    pages += 1
    kept += linked.length
    for (const keyword of linked) settling.delete(keyword)
    room -= linkedFrom.length
    from = next
    if (next === undefined) return said('done')
  }
}

/**
 * R4: every name of the round no other page was found linking, decided from
 * its `KeywordStat` row, read strongly — gone (deleted, counted when this call
 * made the delete), titled by a document (kept), counting a link no page has
 * (a tally not settled: put back, and the call ends `conflict:`), or there
 * counting nothing — made again since the delete, by a link and its unlink —
 * put back for the next round to delete. Then `decideInput`. Answers how many
 * were not settled, or `undefined` when another call ended the round first.
 */
const decideRound = async (
  client: DynamoDBDocumentClient,
  pageId: string,
  row: Record<string, unknown>,
  round: string,
  deletedHere: ReadonlySet<string>,
  done: { keywordsDeleted: number },
): Promise<number | undefined> => {
  const names = setOf(row.purgeSettling)
  let gone = 0
  let titled = 0
  let unsettled = 0
  const back: string[] = []
  for (const keyword of names) {
    const { Item } = await client.send(
      new GetCommand({ TableName: table('KEYWORD_STAT_TABLE'), Key: { workspaceId: WORKSPACE_ID, keyword }, ConsistentRead: true }),
    )
    if (!Item) {
      if (deletedHere.has(keyword)) gone += 1
    } else if (Item.hasDocument === true) {
      titled += 1
    } else {
      if (Number(Item.count ?? 0) > 0) unsettled += 1
      back.push(keyword)
    }
  }
  if (!(await updateRow(client, decideInput({ pageId, round, titled, back })))) return undefined
  done.keywordsDeleted += gone
  // How many, never which.
  console.log(
    JSON.stringify({ event: 'page.purge_keywords_settled', pageId, decided: names.length, deleted: gone, titled, unsettled, back: back.length }),
  )
  return unsettled
}

/**
 * Settles the names waiting in the page row's `purgeKeywords`, a round at a
 * time, as far as the clock allows — a round in progress first, whoever began
 * it. Answers whether it stopped on the clock, how many names the last round
 * it ended found not settled, and how large `purgeKeywords` is now.
 *
 * **A round** (R1–R4), its state on the page row, so a call that stops
 * anywhere leaves it where the next call goes on rather than starting again:
 *
 * 1. R1 (`startRoundInput`): `purgeKeywords` moves into `purgeSettling`.
 * 2. R2 (`deleteRound`): each name's `KeywordStat` row deleted, held in the
 *    delete to count no link and to be no document's title — and to be in
 *    this round with its deletes not done — then `purgeDeletesDone`.
 * 3. R3 (`scanRound`): only after that, a consistent Scan of the whole of
 *    `PageKeyword`, resumable from `purgeScanCursor`, each page recorded
 *    before the next is read. A name another page links is kept, its row
 *    made again if R2 took it.
 * 4. R4 (`decideRound`): only after the scan ended, the rest decided, and
 *    every round attribute removed.
 *
 * **Why no name another page links is left without a row.** Every delete of
 * the round commits before `purgeDeletesDone` (R2's check), and the scan
 * starts only after it. A link that committed before the delete of its name
 * is a row in `PageKeyword` when the scan begins; rows are never moved, so
 * the scan finds it whatever part of the table it is in (an unlink that
 * removes it first is no link to keep), and R3 makes the row again if the
 * delete took it. A link that committed after the delete either makes the row
 * again by its own tally (an unconditioned `ADD`) or — if that tally fails —
 * is in the same place as a first link to a new keyword whose tally failed,
 * as it always has been. So for a name another page links, either the delete
 * was refused (the row counted it) or the scan finds it and the row is made
 * again.
 *
 * Settling ends when no name waits and no round is in progress, or after a
 * round that found a name not settled: those are back in `purgeKeywords`,
 * and a round started again at once would only find them the same.
 */
const settleKeywords = async (
  client: DynamoDBDocumentClient,
  pageId: string,
  done: { keywordsDeleted: number },
  deadline: number,
  now: string,
): Promise<{ outOfTime: boolean; unsettled: number; bytes: number }> => {
  /** The names whose delete this call made, by round: the only ones it may count as deleted. */
  const deletedHere = new Map<string, Set<string>>()
  let unsettled = 0
  for (;;) {
    const row = await readRow(client, pageId)
    const waiting = setOf(row?.purgeKeywords)
    const answer = (outOfTime: boolean) => ({
      outOfTime,
      unsettled,
      bytes: waiting.reduce((sum, keyword) => sum + utf8ByteLength(keyword), 0),
    })
    // Purged by another call a moment ago: nothing is left to settle, and `complete` says so.
    if (!row || row.purgeState !== 'purging') return answer(false)
    const round = typeof row.purgeRound === 'string' ? row.purgeRound : undefined

    if (round === undefined) {
      if (waiting.length === 0 || unsettled > 0) return answer(false)
      if (Date.now() >= deadline) return answer(true)
      // R1. Refused, another call began one first: read again and go on with it.
      const id = newId()
      if (await updateRow(client, startRoundInput(pageId, id))) {
        console.log(JSON.stringify({ event: 'page.purge_round_started', pageId, names: waiting.length }))
      }
      continue
    }
    if (Date.now() >= deadline) return answer(true)
    const deleted = deletedHere.get(round) ?? new Set<string>()
    deletedHere.set(round, deleted)

    if (row.purgeDeletesDone !== true) {
      // R2.
      if ((await deleteRound(client, pageId, round, setOf(row.purgeSettling), deadline, deleted)) === 'outOfTime') {
        return answer(true)
      }
      continue
    }
    if (row.purgeScanDone !== true) {
      // R3.
      if ((await scanRound(client, pageId, row, round, deadline, now)) === 'outOfTime') return answer(true)
      continue
    }
    // R4.
    const found = await decideRound(client, pageId, row, round, deleted, done)
    if (found !== undefined) unsettled += found
  }
}

/**
 * The last step: everything the purge empties is verified empty, strongly,
 * and only then is the page moved to `purged`.
 *
 * Read from the tables themselves — no revision without `redactedAt`, no
 * comment without it, every file purged, no keyword row of its own and no name
 * waiting — and then one update, held to the page still `purging` with no
 * name waiting, no round of settling in progress and no catch-up owed, which
 * removes what the settling kept on the row. Anything found means a write landed that
 * this call did not account for, and the call says to send it again.
 */
const complete = async (client: DynamoDBDocumentClient, pageId: string, now: string): Promise<void> => {
  const [revisions, comments, keywords, files] = await Promise.all([
    revisionBatch(client, pageId),
    commentBatch(client, pageId),
    keywordRowsOf(client, pageId),
    pageFileIds(client, pageId),
  ])
  const unpurgedFiles: string[] = []
  for (const fileId of files) {
    const { Item } = await client.send(
      new GetCommand({
        TableName: table('PAGE_FILE_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, fileId },
        ProjectionExpression: 'purgeState',
        ConsistentRead: true,
      }),
    )
    if (Item?.purgeState !== 'purged') unpurgedFiles.push(fileId)
  }
  const left = {
    revisions: revisions.revisionIds.length,
    comments: comments.length,
    keywordRows: keywords.length,
    files: unpurgedFiles.length,
  }
  if (left.revisions + left.comments + left.keywordRows + left.files > 0) {
    console.error(JSON.stringify({ event: 'page.purge_unverified', pageId, ...left }))
    throw resumeWith('rows of the page were still there when the purge looked again')
  }
  try {
    await client.send(
      new UpdateCommand({
        TableName: table('PAGE_TABLE'),
        Key: pageKey(pageId),
        UpdateExpression: `SET purgeState = :purged, purgedAt = :now REMOVE purgeKeywords, ${ROUND_ATTRIBUTES}`,
        ConditionExpression:
          `${STILL_PURGING.ConditionExpression} AND attribute_not_exists(purgeKeywords)` +
          ' AND attribute_not_exists(purgeRound) AND attribute_not_exists(purgeSettling) AND attribute_not_exists(indexPendingPk)',
        ExpressionAttributeValues: { ...STILL_PURGING.values, ':purged': 'purged', ':now': now },
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      }),
    )
  } catch (error) {
    if (!(error instanceof Error && error.name === 'ConditionalCheckFailedException')) throw error
    const row = await readRow(client, pageId)
    if (row?.purgeState === 'purged') return
    throw resumeWith('names of the page were still waiting when the purge looked again')
  }
}
