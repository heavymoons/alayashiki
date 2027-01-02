/**
 * The page fields: one GraphQL field for each tool #123 §1 names, over the
 * library in `shared/pages.ts`, `shared/page-reads.ts` and `shared/seeds.ts`.
 *
 * **Stage 2a: these are fields and not yet tools.** The MCP surface still
 * offers the old tools, and the two may not be offered side by side
 * (Requirements R1), so nothing an agent is given reaches these until 2b puts
 * the tools on them. What they decide now — the arguments, the refusals, what
 * comes back — is what those tools will say.
 *
 * Kept out of `handler.ts`, which is the object world and is going away
 * (#117 §10), and given what it needs from there — the client, who the caller
 * is, and the deployment's ref — rather than reaching for it, so that the day
 * the object resolvers are deleted nothing here moves.
 *
 * **How a page is named.** Every field that acts on an existing page takes
 * exactly one of `pageId`, `title` (a document's) or `issueNumber` (an
 * issue's). `writePage` is the exception: there `title` is always the title the
 * page will have — a new page's, or a rename — so an edit names its page by
 * `pageId` or `issueNumber`.
 *
 * **How a refusal reads.** A `PageRefusal` becomes an error whose message
 * starts with its code — `conflict: …`, `nameTaken: …`, `notFound: …`, `gone:
 * …`, `invalid: …`, `importing: …`, and for redaction and the purges alone `forbidden: …` —
 * the shape `conflict: …` already has
 * everywhere else here, so a caller can branch on the word before the colon.
 */
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'

import {
  DRIVE_PAGE_SIZE,
  FOLD_SUGGESTED_AFTER,
  LATELY_KEYWORDS_SHOWN,
  LATELY_MAX_BYTES,
  LATELY_MAX_PAGES,
  LATELY_ROWS_READ,
  LATELY_ROWS_SHOWN,
  LATELY_SNIPPET_BYTES,
  PAGE_STATUSES,
  PAGE_TYPES,
  REORGANISE_HINT_DEADLINE_MS,
  REORGANISE_HINT_STEPS,
  WORKSPACE_ID,
} from '../../shared/constants'
import type { PageFormat, PageStatus, PageType } from '../../shared/constants'
import { openCursor, packPageLately, pageBelongsInLately, redactionCaller, sealCursor } from '../../shared/decisions'
import type { PageLately, PageLatelyRow } from '../../shared/decisions'
import { utf8ByteLength } from '../../shared/content'
import { normalizeName, vocabularyPk, wsUpdatedPk } from '../../shared/keys'
import { extractKeywords, isOneLink } from '../../shared/wikitext'
import { formatArgument, formatOf, keywordsOf } from '../../shared/page-format'
import {
  activeCommentsAfter,
  activeCommentsSinceBody,
  countOpenIssueKeywords,
  placementOf,
  listActiveDocuments,
  listIssuesLinking,
  listKeywords,
  listPages,
  pageHistory as readHistory,
  pagesByKeyword,
  readPage as openPage,
  resolveDocument,
  resolveIssue,
  unlinkedDocuments,
} from '../shared/page-reads'
import type { CommentsAfter, PageListing } from '../shared/page-reads'
import {
  PageRefusal,
  addComment,
  createPage,
  deletePage as removePage,
  editPage,
  hideComments,
  markPageUseful as markUseful,
  redactPageHistory as redactHistory,
  restoreComments,
  setPageStatus as changeStatus,
} from '../shared/pages'
import { purgePage as purgeWholePage } from '../shared/page-purge'
import { ensureSeedPages } from '../shared/seeds'
import { surveyWiki } from '../shared/survey'
import {
  fileDownloadUrl,
  listPageFiles,
  openFilesCursor,
  purgePageFile as purgeFile,
  requestFileUpload as reserveFile,
  sealFilesCursor,
} from '../shared/files'
import type { FilesPosition, PageFileRow } from '../shared/files'
import type { Publish } from './webhook-publish'

type Item = Record<string, unknown>

const tableOf = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

export type PageEvent<Args> = {
  fieldName: string
  arguments: Args
  identity?: { sub?: string; userArn?: string } | null
}

/** What the page fields need from the handler that routes to them. */
export type PageResolverDeps = {
  client: DynamoDBDocumentClient
  /** Refuses a caller who is not an active member, as every object field does. */
  requireMember: (event: PageEvent<unknown>) => Promise<unknown>
  /** Who a write is attributed to: the token's subject, or the actor the MCP layer verified. */
  actorOf: (event: PageEvent<unknown>) => string
  agentOf: (event: PageEvent<unknown>) => string | undefined
  workspaceRef: () => Promise<string>
  /**
   * Hands a committed transition to webhook delivery (#323): a page created,
   * edited (renamed, retyped or given a new body), closed or reopened, or
   * deleted, and a file confirmed as uploaded. Called after the write commits
   * and only then, once per transition; it never throws. Absent in tests that
   * do not ask about it.
   */
  publish?: Publish
}

/** The fields this module answers, so the router can hand them over without naming each. */
export const PAGE_FIELDS = [
  'commentOnPage',
  'countOpenIssueKeywords',
  'deletePage',
  'fileUrl',
  'listDerivedPages',
  'listKeywords',
  'listPageChanges',
  'markPageUseful',
  'pageHistory',
  'pagesLinking',
  'purgePage',
  'purgePageFile',
  'readPage',
  'redactPageHistory',
  'requestFileUpload',
  'seedPages',
  'setCommentStatus',
  'setPageStatus',
  'surveyWiki',
  'writePage',
] as const

export const isPageField = (fieldName: string): boolean =>
  (PAGE_FIELDS as readonly string[]).includes(fieldName)

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const invalid = (message: string): PageRefusal => new PageRefusal('invalid', message)

const pageType = (value: string | null | undefined, fallback: PageType): PageType => {
  if (value === null || value === undefined) return fallback
  if (!(PAGE_TYPES as readonly string[]).includes(value)) {
    throw invalid(`type is one of ${PAGE_TYPES.join(', ')}; "${value}" is not`)
  }
  return value as PageType
}

/** A format the caller named (#339), or undefined for the default: Markdown on create, the page's own on edit. */
const pageFormat = (value: string | null | undefined): PageFormat | undefined => {
  const read = formatArgument(value)
  if ('problem' in read) throw invalid(read.problem)
  return read.format
}

const pageStatus = (value: string): PageStatus => {
  if (!(PAGE_STATUSES as readonly string[]).includes(value)) {
    throw invalid(`status is one of ${PAGE_STATUSES.join(', ')}; "${value}" is not`)
  }
  return value as PageStatus
}

const limitOf = (value: number | null | undefined, fallback: number): number =>
  Math.min(Math.max(value ?? fallback, 1), DRIVE_PAGE_SIZE)

type PageRef = { pageId?: string | null; title?: string | null; issueNumber?: number | null }

/**
 * The page a call names, by id, by a document's title or by an issue's number.
 *
 * Exactly one, because two that disagree would leave this guessing which was
 * meant. A title or a number is resolved by a strongly consistent read of
 * `PageName` — identity, not a search — and one that answers to nothing is
 * `notFound`. An id is taken as given; the read or write that follows says
 * whether there is such a page.
 */
const resolveRef = async (client: DynamoDBDocumentClient, ref: PageRef): Promise<string> => {
  const named = [ref.pageId, ref.title, ref.issueNumber].filter((value) => value !== null && value !== undefined)
  if (named.length !== 1) {
    throw invalid('name the page with exactly one of pageId, title (a document) or issueNumber (an issue)')
  }
  // An empty id names nothing, and is said to: falling through to the number
  // below answered it with a sentence about issue numbers, which the caller
  // had not passed (found calling read_page against a sandbox, PR #128).
  if (ref.pageId !== null && ref.pageId !== undefined) {
    if (ref.pageId.trim() === '') throw invalid('pageId is empty; pass the id of the page, or name it by title or issueNumber instead')
    return ref.pageId
  }
  if (ref.title !== null && ref.title !== undefined) {
    const pageId = await resolveDocument(client, ref.title)
    if (!pageId) throw new PageRefusal('notFound', `no document is titled "${ref.title}"`)
    return pageId
  }
  const number = ref.issueNumber!
  if (!Number.isInteger(number) || number < 1) throw invalid('an issue number is a whole number from 1')
  const pageId = await resolveIssue(client, number)
  if (!pageId) throw new PageRefusal('notFound', `there is no issue #${number}`)
  return pageId
}

/**
 * A keyword as a caller may write it: bare, as `[[it]]`, as `[[it|label]]`,
 * or as `#12` with or without leading zeros — so that asking about what a
 * page links finds it.
 *
 * A link or an issue reference is read by `extractKeywords` itself, the
 * function that read the body's own links into the posting list, rather than
 * by rules written again here: two copies of those rules are two chances to
 * disagree, and a disagreement is a search that misses a page it should find.
 * So `[[#012]]` is the keyword `#012`, as the body's `[[#012]]` was indexed —
 * a link's target is a title, and a title is not an issue number — while a
 * bare `#012` is `#12`. Whatever the body would not have indexed — `[[ ]]`,
 * `#0`, ten digits — is refused here rather than searched for and not found.
 *
 * Anything else is a keyword as written, normalised on the way to the index.
 */
export const keywordArgument = (raw: string): string => {
  const keyword = raw.trim()
  const linked = keyword.startsWith('[[') && keyword.endsWith(']]')
  if (linked && !isOneLink(keyword)) {
    throw invalid('write one link, [[target]] or [[target|label]], on one line and with no brackets inside')
  }
  if (linked || /^#[0-9]+$/.test(keyword)) {
    const [declared] = extractKeywords(keyword)
    if (declared !== undefined) return declared
    throw invalid(
      linked
        ? 'name a keyword: this link declares none'
        : `${keyword} is not an issue reference: #0 is no issue, and a number has at most nine digits`,
    )
  }
  if (keyword === '') throw invalid('name a keyword')
  return keyword
}

// ---------------------------------------------------------------------------
// What comes back
// ---------------------------------------------------------------------------

const text = (item: Item, field: string): string | undefined =>
  typeof item[field] === 'string' ? (item[field] as string) : undefined

const issueNumberOf = (item: Item): number | undefined =>
  typeof item.issueNumber === 'number' ? item.issueNumber : undefined

/** A page as a listing shows it: what it is and where it stands, never its body (Requirements R1). */
const summary = (page: Item) => ({
  pageId: String(page.pageId),
  type: String(page.type),
  status: String(page.status),
  title: String(page.title),
  issueNumber: issueNumberOf(page),
  // What the page links, so a reader of a listing or of the feed can tell
  // which of these are about the work in front of it without opening each.
  keywords: Array.isArray(page.keywords) ? page.keywords.map(String) : [],
  snippet: text(page, 'snippet'),
  contentBytes: Number(page.contentBytes ?? 0),
  currentRevisionId: String(page.currentRevisionId),
  createdAt: text(page, 'createdAt'),
  updatedAt: String(page.updatedAt),
  lastActiveAt: text(page, 'lastActiveAt'),
  lastEditedByActorId: text(page, 'lastEditedByActorId'),
  activeCommentCount: Number(page.activeCommentCount ?? 0),
  deleted: Boolean(page.deletedAt),
})

const commentView = (comment: Item) => ({
  commentId: String(comment.commentId),
  commentSk: String(comment.commentSk),
  body: String(comment.body ?? ''),
  createdAt: String(comment.createdAt),
  createdByActorId: String(comment.createdByActorId),
  createdByAgent: text(comment, 'createdByAgent'),
  postedWithRevisionId: text(comment, 'postedWithRevisionId'),
})

// ---------------------------------------------------------------------------
// The fields
// ---------------------------------------------------------------------------

type ReadArgs = PageRef & { revisionId?: string | null; commentsCursor?: string | null; filesCursor?: string | null }

/**
 * A page as it opens: its body, its active comments, and how many are hidden.
 *
 * With `revisionId`, the body of that revision instead — which is how an old
 * one is read, its id having come from `pageHistory`. A deleted page opens
 * only that way, as a deleted object does: its current revision is a
 * tombstone, and what is worth reading of it is what it was.
 *
 * The comments come as many as fit beside the body in one answer, with
 * `commentsCursor` when there are more; passed back, it opens the page again
 * with the comments after the last one returned. The body comes with every
 * call, so a reader paging through a discussion is never holding comments
 * without the revision they were made against.
 *
 * The files come the same way: at most `PAGE_FILES_LISTED`, newest first, with
 * `filesCursor` when there are more; passed back, it lists the files after
 * the last one returned. The body comes again with them too, and the comments
 * from the start unless `commentsCursor` is passed beside it. A `filesCursor`
 * for another page, or one that is not a files cursor, is refused as
 * `invalid:` before anything is read.
 */
const readPage = async (deps: PageResolverDeps, event: PageEvent<ReadArgs>) => {
  const { client } = deps
  const pageId = await resolveRef(client, event.arguments)
  const asked = event.arguments.revisionId ?? undefined
  const workspaceRef = await deps.workspaceRef()
  const filesAfter = openFilesCursor(workspaceRef, pageId, event.arguments.filesCursor)
  const opened = await openPage(client, {
    workspaceRef,
    pageId,
    ...(asked ? { revisionId: asked } : {}),
    commentsCursor: event.arguments.commentsCursor ?? null,
  })
  if (!opened) throw new PageRefusal('notFound', `no page has the id ${pageId}`)
  const { page, content, activeComments, inactiveCommentCount } = opened
  if (!asked && page.deletedAt) {
    throw new PageRefusal(
      'gone',
      'this page has been deleted. Its history is still there: list it with page_history, and open a' +
        ' revision from it by its revisionId',
    )
  }
  const revision = asked && asked !== page.currentRevisionId ? opened.revision : undefined
  const files = await pageFilesOf(client, pageId, filesAfter, typeof page.filesPurgedAt === 'string')
  // Only beside the current body: it is that body the comments have moved past (#176).
  const counted = revision
    ? undefined
    : await sinceBody(
        () =>
          activeCommentsAfter(client, pageId, {
            revisionId: String(page.currentRevisionId),
            createdAt: String(opened.revision.createdAt),
          }),
        pageId,
      )
  const commentsSinceBody = counted === undefined ? undefined : exactly(counted)

  return {
    pageId,
    type: String(page.type),
    status: String(page.status),
    title: String(page.title),
    issueNumber: issueNumberOf(page),
    keywords: Array.isArray(page.keywords) ? page.keywords.map(String) : [],
    currentRevisionId: String(page.currentRevisionId),
    revisionId: asked ?? String(page.currentRevisionId),
    // Whichever revision this body is, current included: the row was read
    // for the body, so it costs nothing.
    parentRevisionId: text(opened.revision, 'parentRevisionId'),
    // What the revision itself recorded, when it is not the current one: a
    // page renamed since was called something else then.
    revisionTitle: revision ? text(revision, 'title') : undefined,
    revisionType: revision ? text(revision, 'type') : undefined,
    revisionCreatedAt: revision ? text(revision, 'createdAt') : undefined,
    revisionCreatedByActorId: revision ? text(revision, 'createdByActorId') : undefined,
    // Of whichever revision this body is; only a past one can be redacted (#231).
    redactedAt: text(opened.revision, 'redactedAt'),
    content,
    // Of whichever revision this body is: a page can have been Markdown once
    // and a drawing since, or the reverse (#339).
    format: formatOf(opened.revision.format),
    contentBytes: utf8ByteLength(content),
    commentsSinceBody,
    createdAt: text(page, 'createdAt'),
    updatedAt: String(page.updatedAt),
    createdByActorId: text(page, 'createdByActorId'),
    lastEditedByActorId: text(page, 'lastEditedByActorId'),
    deletedAt: text(page, 'deletedAt'),
    activeComments: activeComments.map(commentView),
    commentsCursor: opened.commentsCursor,
    hiddenCommentCount: inactiveCommentCount,
    // Said, not left to be inferred from a count: a hidden comment is not gone,
    // and the one place it is read is worth naming where its absence shows.
    hiddenCommentsReadWith:
      inactiveCommentCount > 0
        ? `${inactiveCommentCount} hidden comment${inactiveCommentCount === 1 ? ' is' : 's are'} not` +
          ' shown; read them, with their bodies, in page_history'
        : undefined,
    indexed: page.indexedRevisionId === page.currentRevisionId && page.indexPendingPk === undefined,
    files: files?.files.map(fileView) ?? null,
    filesCursor: files?.next ? sealFilesCursor(workspaceRef, pageId, files.next) : undefined,
  }
}

const fileView = (row: PageFileRow) => ({
  fileId: row.fileId,
  name: row.name,
  contentType: row.contentType,
  sizeBytes: row.sizeBytes,
  status: row.status,
  createdAt: row.createdAt,
  readyAt: row.readyAt,
  createdByActorId: row.createdByActorId,
  createdByAgent: row.createdByAgent,
  // Set once an administrator purges it (#231): its name is then empty.
  purgeState: row.purgeState,
  purgedAt: row.purgedAt,
  purgedByActorId: row.purgedByActorId,
})

/**
 * A page's files, or nothing when they could not be read.
 *
 * Nothing rather than a refusal: the body is what a read is for, and a file
 * list that failed — a throttled index, a grant missing after a deploy — must
 * not take the page down with it. It is logged, and `files` comes back null,
 * which the reader can tell from an empty list.
 */
const pageFilesOf = async (
  client: DynamoDBDocumentClient,
  pageId: string,
  after: FilesPosition | undefined,
  /** Whether the page row, read strongly, says one of its files was ever purged (#231). */
  filesPurged: boolean,
) => {
  try {
    return await listPageFiles(client, pageId, after, filesPurged)
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'page.files_failed',
        pageId,
        error: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    return undefined
  }
}

type UploadArgs = PageRef & { name: string; contentType?: string | null; sizeBytes: number }

/** A file reserved on a page, and where its bytes go (#163). */
const requestFileUpload = async (deps: PageResolverDeps, event: PageEvent<UploadArgs>) => {
  const pageId = await resolveRef(deps.client, event.arguments)
  return reserveFile(deps.client, {
    pageId,
    name: event.arguments.name ?? '',
    contentType: event.arguments.contentType ?? null,
    sizeBytes: event.arguments.sizeBytes,
    actorId: deps.actorOf(event),
    agent: deps.agentOf(event) ?? null,
  })
}

type FileUrlArgs = { fileId: string; confirmUpload?: boolean | null }

/**
 * A download URL for a file, its bytes having been seen (#163). Only an
 * explicit `confirmUpload: false` (#322, a read-only key) withholds the
 * confirmation; absent keeps what every caller had.
 */
const fileUrl = async (deps: PageResolverDeps, event: PageEvent<FileUrlArgs>) =>
  fileDownloadUrl(deps.client, {
    fileId: event.arguments.fileId ?? '',
    ...(event.arguments.confirmUpload === false ? { confirmUpload: false } : {}),
    // Only the call whose update moved the row to ready publishes (#323).
    onConfirmed: async ({ fileId, pageId }) => deps.publish?.({ type: 'file.ready', pageId, fileId }),
  })

type PurgeFileArgs = { fileId: string; credential?: string | null }

/**
 * Purges one file (#231): an administrator's, and nobody else's, as a
 * redaction is.
 *
 * Refused here, before the file is read, when the row `requireMember` read
 * says the caller is not an administrator — so a member is told `forbidden:`
 * rather than learning which ids are files. That is the early answer, not
 * the authority: the purge holds the `Member` row and, for an agent, the key
 * it authenticated with in its own transactions, on the first call and on
 * every call that resumes it.
 */
const purgePageFile = async (deps: PageResolverDeps, event: PageEvent<PurgeFileArgs>, member: unknown) => {
  const role = (member as { role?: unknown } | undefined)?.role
  if (typeof role === 'string' && role !== 'admin') {
    throw new PageRefusal('forbidden', 'only an active administrator of this workspace can purge a file')
  }
  const caller = redactionCaller(event.identity, event.arguments.credential)
  if (!caller) {
    throw new PageRefusal('forbidden', 'a purge through an API key has to name the key it was authenticated with')
  }
  const fileId = event.arguments.fileId ?? ''
  if (fileId.trim() === '') throw invalid('fileId is empty; pass the id of the file to purge')
  return purgeFile(deps.client, { fileId, actorId: deps.actorOf(event), caller })
}

type PurgePageArgs = { pageId: string; credential?: string | null }

/**
 * Purges a deleted page (#231): an administrator's, and nobody else's, as a
 * redaction and a file's purge are.
 *
 * Refused here, before the page is read, when the row `requireMember` read
 * says the caller is not an administrator. That is the early answer, not the
 * authority: the purge holds the `Member` row and, for an agent, the key it
 * authenticated with in its own transaction, on the first call and on every
 * call that resumes it.
 *
 * Named by `pageId` alone, as a redaction is: a deleted page answers to
 * nothing else, and what is purged cannot be put back.
 */
const purgePage = async (deps: PageResolverDeps, event: PageEvent<PurgePageArgs>, member: unknown) => {
  const role = (member as { role?: unknown } | undefined)?.role
  if (typeof role === 'string' && role !== 'admin') {
    throw new PageRefusal('forbidden', 'only an active administrator of this workspace can purge a page')
  }
  const caller = redactionCaller(event.identity, event.arguments.credential)
  if (!caller) {
    throw new PageRefusal('forbidden', 'a purge through an API key has to name the key it was authenticated with')
  }
  const pageId = event.arguments.pageId ?? ''
  if (pageId.trim() === '') throw invalid('pageId is empty; pass the id of the deleted page to purge')
  return purgeWholePage(deps.client, { pageId, actorId: deps.actorOf(event), caller })
}

type WriteArgs = {
  pageId?: string | null
  issueNumber?: number | null
  expectedRevisionId?: string | null
  type?: string | null
  title?: string | null
  content?: string | null
  format?: string | null
  status?: string | null
  resolvesComments?: string[] | null
  comment?: string | null
}

/**
 * A create, refused because the title is taken, with what an edit needs.
 *
 * The caller wanted a page with this title to say this, and one exists. The
 * next step is to read it and write against its revision, so the refusal names
 * both rather than leaving the caller to look them up — "read before you
 * write" as the next call rather than as advice.
 */
const takenRefusal = async (
  deps: PageResolverDeps,
  title: string,
  original: PageRefusal,
): Promise<PageRefusal> => {
  const pageId = await resolveDocument(deps.client, title)
  if (!pageId) return original
  const { Item } = await deps.client.send(
    new GetCommand({
      TableName: tableOf('PAGE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, pageId },
      ConsistentRead: true,
    }),
  )
  if (!Item) return original
  return new PageRefusal(
    'nameTaken',
    `a document titled "${String(Item.title)}" already exists (pageId ${pageId}, currentRevisionId` +
      ` ${String(Item.currentRevisionId)}). To change it, read it and write with that pageId and` +
      ' expectedRevisionId; to keep both, choose another title',
  )
}

/**
 * Creates a page, or edits one: the compare-and-swap decides which.
 *
 * No `expectedRevisionId` is a create — there is nothing the caller could
 * have read. With one, it is an edit of the page named by `pageId` or
 * `issueNumber`, and the title, type and status may change with the body.
 *
 * `resolvesComments` hides the comments this edit took in, after it has
 * committed and outside its transaction (#117 §1.0, #118 §8), each recording
 * the revision that took it in. A comment that could not be hidden does not
 * undo the edit, which has happened: it is reported, and stays showing.
 *
 * `comment` is posted in the write's own transaction, create or edit (#131).
 * It is not among what `resolvesComments` can name — its key is not known
 * until the write answers — so the hiding after the commit never reaches it.
 */
const writePage = async (deps: PageResolverDeps, event: PageEvent<WriteArgs>) => {
  const { client } = deps
  const args = event.arguments
  const who = { actorId: deps.actorOf(event), agent: deps.agentOf(event) ?? null }

  if (!args.expectedRevisionId) {
    if (args.pageId || (args.issueNumber !== null && args.issueNumber !== undefined)) {
      throw invalid(
        'a write that names a page is an edit, and an edit needs the expectedRevisionId it read;' +
          ' leave both out to create a page',
      )
    }
    if (args.resolvesComments?.length) throw invalid('a new page has no comments to resolve')
    if (args.status && args.status !== 'active') {
      throw invalid('a page is created active; close it afterwards with set_page_status')
    }
    if (!args.title) throw invalid('a new page needs a title')
    const type = pageType(args.type, 'document')
    const format = pageFormat(args.format) ?? 'markdown'
    try {
      const created = await createPage(client, {
        type,
        title: args.title,
        content: args.content ?? '',
        format,
        comment: args.comment ?? null,
        ...who,
      })
      await deps.publish?.({ type: 'page.created', pageId: created.pageId, revisionId: created.revisionId })
      // A new document only: an issue is a piece of work by design (#179).
      const placement =
        type === 'document'
          ? await placementFor(client, {
              pageId: created.pageId,
              title: args.title,
              keywords: keywordsOf(args.content ?? '', format),
            })
          : undefined
      return { ...created, created: true, ...(placement !== undefined ? { placement } : {}) }
    } catch (error) {
      if (error instanceof PageRefusal && error.code === 'nameTaken') {
        throw await takenRefusal(deps, args.title, error)
      }
      throw error
    }
  }

  const pageId = await resolveRef(client, { pageId: args.pageId, issueNumber: args.issueNumber })
  const written = await editPage(client, {
    pageId,
    expectedRevisionId: args.expectedRevisionId,
    ...(args.content !== null && args.content !== undefined ? { content: args.content } : {}),
    ...(args.format ? { format: pageFormat(args.format) } : {}),
    ...(args.title ? { title: args.title } : {}),
    ...(args.type ? { type: pageType(args.type, 'document') } : {}),
    ...(args.status ? { status: pageStatus(args.status) } : {}),
    comment: args.comment ?? null,
    ...who,
  })
  // One event for the edit, whatever it changed with the body — a rename, a
  // type, a status. Hiding the comments it took in, below, is bookkeeping.
  await deps.publish?.({ type: 'page.updated', pageId: written.pageId, revisionId: written.revisionId })

  const commentsHidden: string[] = []
  const commentsAlreadyHidden: string[] = []
  const commentsNotHidden: { commentSk: string; reason: string }[] = []
  // One at a time and each on its own, so one comment that cannot be hidden —
  // an event named by mistake, a key that is not this page's — leaves the
  // others hidden and is reported by name.
  for (const commentSk of new Set(args.resolvesComments ?? [])) {
    try {
      const outcome = await hideComments(client, {
        pageId,
        commentSks: [commentSk],
        resolvedRevisionId: written.revisionId,
        ...who,
      })
      commentsHidden.push(...outcome.hidden)
      commentsAlreadyHidden.push(...outcome.alreadyHidden)
    } catch (error) {
      const reason = error instanceof PageRefusal ? `${error.code}: ${error.message}` : String(error)
      console.error(JSON.stringify({ event: 'page.resolve_failed', pageId, commentSk, reason }))
      commentsNotHidden.push({ commentSk, reason })
    }
  }

  return {
    ...written,
    created: false,
    ...(args.resolvesComments?.length ? { commentsHidden, commentsAlreadyHidden, commentsNotHidden } : {}),
  }
}

type CommentArgs = PageRef & { body: string; status?: string | null }

/**
 * A count of comments past the body, or `null` when it could not be had (#176).
 *
 * Never the reason a read or a comment fails: the comment is already written
 * and the page already read, and the count is advice about them. A failure is
 * logged, and the answer goes without it; so is a count a bound stopped short
 * (`activeCommentsAfter`), which is kept as the floor it is.
 */
const sinceBody = async (count: () => Promise<CommentsAfter>, pageId: string): Promise<CommentsAfter | null> => {
  try {
    const counted = await count()
    if (!counted.complete) {
      console.error(JSON.stringify({ event: 'page.comments_since_body_incomplete', pageId, atLeast: counted.count }))
    }
    return counted
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'page.comments_since_body_failed',
        pageId,
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    return null
  }
}

/**
 * Where a new document might belong, or `null` when that could not be worked
 * out (#179). Like the count, never the reason a write fails: the page is
 * written, and this is advice about it.
 */
const placementFor = async (
  client: PageResolverDeps['client'],
  page: Parameters<typeof placementOf>[1],
): Promise<string | undefined | null> => {
  try {
    const placement = await placementOf(client, page)
    if (placement === null) console.error(JSON.stringify({ event: 'page.placement_out_of_time', pageId: page.pageId }))
    return placement
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'page.placement_failed',
        pageId: page.pageId,
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    return null
  }
}

/** The count to answer with: a number only when it is the whole count. A floor is not one. */
const exactly = (counted: CommentsAfter | null): number | null =>
  counted !== null && counted.complete ? counted.count : null

/**
 * What `comment_on_page` says when progress has piled up past the body (#176).
 *
 * Suggested at the moment of writing, which is when the writer has the state
 * in hand; the edit itself stays theirs — or a later reader's — to make. A
 * count stopped short still suggests it when what was counted already
 * reaches the point, and says "at least".
 */
export const foldSuggestion = (counted: CommentsAfter | null, closing: boolean): string | undefined => {
  if (counted === null) return undefined
  const { count, complete } = counted
  const howMany = complete ? `${count}` : `At least ${count}`
  if (closing && count > 0) {
    return (
      `${howMany} active comment${count === 1 && complete ? '' : 's'} came after this page's body was last written,` +
      ' and the page is now closed. If the body does not say how it ended, write that into it with write_page,' +
      ' and hide the comments it takes in with resolvesComments.'
    )
  }
  if (count < FOLD_SUGGESTED_AFTER) return undefined
  return (
    `${howMany} active comments have come since this page's body was last written. When what they say has` +
    ' settled, write the current state into the body with write_page and hide the comments it takes in with' +
    ' resolvesComments, so the next reader starts from the body rather than the whole thread.'
  )
}

const commentOnPage = async (deps: PageResolverDeps, event: PageEvent<CommentArgs>) => {
  const pageId = await resolveRef(deps.client, event.arguments)
  const status = event.arguments.status ? pageStatus(event.arguments.status) : undefined
  const added = await addComment(deps.client, {
    pageId,
    body: event.arguments.body,
    ...(status ? { status } : {}),
    actorId: deps.actorOf(event),
    agent: deps.agentOf(event) ?? null,
  })
  const { statusChanged, ...comment } = added
  // A comment is not an event; a comment that closed or reopened the page is that status change.
  if (statusChanged) await deps.publish?.({ type: 'page.status_changed', pageId })
  const counted = await sinceBody(() => activeCommentsSinceBody(deps.client, pageId), pageId)
  return { pageId, ...comment, commentsSinceBody: exactly(counted), fold: foldSuggestion(counted, status === 'inactive') }
}

type StatusArgs = PageRef & { status: string }

const setPageStatus = async (deps: PageResolverDeps, event: PageEvent<StatusArgs>) => {
  const pageId = await resolveRef(deps.client, event.arguments)
  const status = pageStatus(event.arguments.status)
  const outcome = await changeStatus(deps.client, {
    pageId,
    status,
    actorId: deps.actorOf(event),
    agent: deps.agentOf(event) ?? null,
  })
  // Asking for the status the page already has changed nothing, and publishes nothing.
  if (outcome.changed) await deps.publish?.({ type: 'page.status_changed', pageId })
  return { pageId, status, ...outcome }
}

/**
 * Marks a page useful (#266): any active member, or their agent, on any page
 * that is not deleted. Named as every other field names a page; what it moves
 * and what it leaves alone is `markPageUseful` in `shared/pages.ts`.
 */
const markPageUseful = async (deps: PageResolverDeps, event: PageEvent<PageRef>) => {
  const pageId = await resolveRef(deps.client, event.arguments)
  const outcome = await markUseful(deps.client, {
    pageId,
    actorId: deps.actorOf(event),
    agent: deps.agentOf(event) ?? null,
  })
  return { pageId, ...outcome }
}

type CommentStatusArgs = PageRef & { commentSks: string[]; status: string }

/**
 * Hides comments, or shows them again.
 *
 * Both directions, because hiding is not deleting: what is hidden by mistake
 * comes back the same way it went. Hiding here records no revision — that is
 * for an edit that took the discussion in, through `writePage`'s
 * `resolvesComments`.
 */
const setCommentStatus = async (deps: PageResolverDeps, event: PageEvent<CommentStatusArgs>) => {
  const pageId = await resolveRef(deps.client, event.arguments)
  const status = pageStatus(event.arguments.status)
  const commentSks = event.arguments.commentSks ?? []
  if (commentSks.length === 0) throw invalid('name at least one comment, by its commentSk')
  const who = { actorId: deps.actorOf(event), agent: deps.agentOf(event) ?? null }
  if (status === 'inactive') {
    const outcome = await hideComments(deps.client, { pageId, commentSks, ...who })
    return { pageId, status, changed: outcome.hidden, unchanged: outcome.alreadyHidden }
  }
  const outcome = await restoreComments(deps.client, { pageId, commentSks, ...who })
  return { pageId, status, changed: outcome.restored, unchanged: outcome.alreadyActive }
}

type DeleteArgs = PageRef & { expectedRevisionId: string }

const deletePage = async (deps: PageResolverDeps, event: PageEvent<DeleteArgs>) => {
  const pageId = await resolveRef(deps.client, event.arguments)
  const removed = await removePage(deps.client, {
    pageId,
    expectedRevisionId: event.arguments.expectedRevisionId,
    actorId: deps.actorOf(event),
    agent: deps.agentOf(event) ?? null,
  })
  await deps.publish?.({ type: 'page.deleted', pageId: removed.pageId, revisionId: removed.revisionId })
  return removed
}

type RedactArgs = {
  pageId: string
  revisionIds?: (string | null)[] | null
  commentSks?: (string | null)[] | null
  credential?: string | null
}

/**
 * Redacts past revisions and comments of a page (#231): an administrator's,
 * and nobody else's.
 *
 * Refused here, before anything of the page is read, when the row
 * `requireMember` read says the caller is not an administrator — so a member
 * is told `forbidden:` rather than learning which of the ids they named exist.
 * That is the early answer, not the authority: the transaction holds the
 * `Member` row itself, and for an agent the key it authenticated with, so a
 * demotion, a ban or a revocation landing after this look still refuses.
 *
 * Named by `pageId` alone: a document's title or an issue's number is a
 * name that can move to another page, and what is redacted cannot be put back.
 */
const redactPageHistory = async (deps: PageResolverDeps, event: PageEvent<RedactArgs>, member: unknown) => {
  const role = (member as { role?: unknown } | undefined)?.role
  if (typeof role === 'string' && role !== 'admin') {
    throw new PageRefusal('forbidden', 'only an active administrator of this workspace can redact history')
  }
  const caller = redactionCaller(event.identity, event.arguments.credential)
  if (!caller) {
    throw new PageRefusal('forbidden', 'a redaction through an API key has to name the key it was authenticated with')
  }
  const pageId = event.arguments.pageId ?? ''
  if (pageId.trim() === '') throw invalid('pageId is empty; pass the id of the page whose history to redact')
  return redactHistory(deps.client, {
    pageId,
    revisionIds: event.arguments.revisionIds ?? null,
    commentSks: event.arguments.commentSks ?? null,
    actorId: deps.actorOf(event),
    caller,
  })
}

type HistoryArgs = PageRef & { newestFirst?: boolean | null; limit?: number | null; cursor?: string | null }

/**
 * Everything that happened to a page, in time order: its revisions without
 * their bodies, and its comments and events with theirs — hidden comments
 * included, with their status.
 *
 * Reached by `pageId` for a deleted page too, whose title no longer answers.
 */
const pageHistory = async (deps: PageResolverDeps, event: PageEvent<HistoryArgs>) => {
  const pageId = await resolveRef(deps.client, event.arguments)
  const history = await readHistory(deps.client, {
    workspaceRef: await deps.workspaceRef(),
    pageId,
    descending: event.arguments.newestFirst === true,
    limit: limitOf(event.arguments.limit, 50),
    cursor: event.arguments.cursor ?? null,
  })
  return { pageId, ...history }
}

/** The derived lists #117 §4 names, by the name a caller asks with. */
export const DERIVED_LISTS = ['open_issues', 'closed_issues', 'active', 'recent', 'ancient', 'longest', 'unlinked'] as const

type ListArgs = {
  list?: string | null
  prefix?: string | null
  contains?: string | null
  type?: string | null
  keyword?: string | null
  includeDescendants?: boolean | null
  limit?: number | null
  cursor?: string | null
}

/**
 * One of the derived lists, or the titles that begin with a prefix or contain a string.
 *
 * - `open_issues` — the open issues, newest activity first
 * - `closed_issues` — the closed issues, newest activity first: what was done and decided
 * - `active` — the active documents, most recently active first: created,
 *   given a new body, or marked useful (#266); see `listActiveDocuments`
 * - `recent` — every change, newest first, deletions included (`deleted`).
 *   The updates feed, and kept so: a page marked useful has not changed
 * - `ancient` — the active pages untouched longest, of one `type` (documents
 *   by default; issues for the ones left open and forgotten)
 * - `longest` — the largest pages first, the ones to split
 * - `unlinked` — the active documents no page links, newest change first:
 *   the ones to place in an index (#183); see `unlinkedDocuments`
 * - `keyword` with `open_issues` or `closed_issues` (#336) — only the issues
 *   whose body links it, and with `includeDescendants` the ones below it too;
 *   see `listIssuesLinking`
 * - `prefix` instead of `list` — titles beginning with it, of one `type`
 * - `contains` instead of `list` — titles containing it, of one `type`, in
 *   title order (#196); filtered after reading, so a page can be short or
 *   empty and still carry a cursor, and `scanned` says how many were read
 *
 * `recent` also answers with `since` on its first page: the place in the feed
 * its newest row sits, to hand to `listPageChanges` for what comes after. The
 * two read the same index, so a reader who glanced at the newest can carry on
 * from there without a gap (#123 §1).
 */
const listDerivedPages = async (deps: PageResolverDeps, event: PageEvent<ListArgs>) => {
  const { list, prefix, contains } = event.arguments
  const hasPrefix = prefix !== null && prefix !== undefined
  const hasContains = contains !== null && contains !== undefined
  if ([Boolean(list), hasPrefix, hasContains].filter(Boolean).length !== 1) {
    throw invalid(
      `ask for one list (${DERIVED_LISTS.join(', ')}), a title prefix or what a title contains — one of them, not more and not none`,
    )
  }
  // Before the switch, whose prefix and contains cases are not lists to ask for by name.
  if (list && !(DERIVED_LISTS as readonly string[]).includes(list)) {
    throw invalid(`list is one of ${DERIVED_LISTS.join(', ')}; "${list}" is not`)
  }
  const typed = list === 'ancient' || hasPrefix || hasContains
  if (event.arguments.type && !typed) {
    throw invalid('type chooses between documents and issues only for ancient, prefix and contains')
  }
  const type = pageType(event.arguments.type, 'document')
  const issues = list === 'open_issues' || list === 'closed_issues'
  const hasKeyword = event.arguments.keyword !== null && event.arguments.keyword !== undefined
  if ((hasKeyword || event.arguments.includeDescendants) && !issues) {
    throw invalid('keyword and includeDescendants narrow open_issues and closed_issues only')
  }
  if (event.arguments.includeDescendants && !hasKeyword) throw invalid('includeDescendants needs a keyword')

  if (issues && hasKeyword) {
    const answer = await listIssuesLinking(deps.client, {
      workspaceRef: await deps.workspaceRef(),
      status: list === 'open_issues' ? 'active' : 'inactive',
      keyword: normalizeName(keywordArgument(event.arguments.keyword!)),
      descendants: event.arguments.includeDescendants === true,
      limit: limitOf(event.arguments.limit, 25),
      cursor: event.arguments.cursor ?? null,
    })
    return { pages: answer.pages.map(summary), cursor: answer.cursor, scanned: answer.scanned }
  }
  if (issues && event.arguments.cursor) {
    // A filtered list's cursor is no place in the unfiltered one: refused, not handed to DynamoDB.
    const opened = openCursor(await deps.workspaceRef(), event.arguments.cursor)
    if (opened.kind === 'ours' && typeof opened.k === 'object' && opened.k !== null && 'filter' in opened.k) {
      throw invalid('this cursor continues a keyword filter; ask with the same keyword, or again without the cursor')
    }
  }

  if (list === 'active') {
    const answer = await listActiveDocuments(deps.client, {
      workspaceRef: await deps.workspaceRef(),
      limit: limitOf(event.arguments.limit, 25),
      cursor: event.arguments.cursor ?? null,
    })
    return { pages: answer.pages.map(summary), cursor: answer.cursor }
  }

  if (list === 'unlinked') {
    const answer = await unlinkedDocuments(deps.client, {
      workspaceRef: await deps.workspaceRef(),
      limit: limitOf(event.arguments.limit, 25),
      cursor: event.arguments.cursor ?? null,
    })
    return { pages: answer.pages.map(summary), cursor: answer.cursor, scanned: answer.scanned }
  }

  let listing: PageListing
  let descending = false
  switch (list ?? (hasPrefix ? 'prefix' : 'contains')) {
    case 'open_issues':
      listing = { by: 'typeStatus', type: 'issue', status: 'active' }
      descending = true
      break
    case 'closed_issues':
      listing = { by: 'typeStatus', type: 'issue', status: 'inactive' }
      descending = true
      break
    case 'recent':
      listing = { by: 'updated' }
      descending = true
      break
    case 'ancient':
      listing = { by: 'typeStatus', type, status: 'active' }
      break
    case 'longest':
      listing = { by: 'size' }
      descending = true
      break
    case 'prefix':
      if (prefix!.trim() === '') throw invalid('a prefix needs at least one character')
      listing = { by: 'titlePrefix', type, prefix: prefix! }
      break
    case 'contains':
      // Normalised as the titles are, so a string of spaces is nothing to look for.
      if (normalizeName(contains!) === '') throw invalid('contains needs at least one character')
      listing = { by: 'titleContains', type, text: contains! }
      break
    default:
      throw invalid(`list is one of ${DERIVED_LISTS.join(', ')}; "${list}" is not`)
  }

  const ref = await deps.workspaceRef()
  const answer = await listPages(deps.client, {
    workspaceRef: ref,
    listing,
    descending,
    limit: limitOf(event.arguments.limit, 25),
    cursor: event.arguments.cursor ?? null,
  })
  const newest = answer.pages[0]
  return {
    pages: answer.pages.map(summary),
    cursor: answer.cursor,
    scanned: answer.scanned,
    since:
      list === 'recent' && !event.arguments.cursor && newest
        ? sealCursor(ref, String(newest.wsUpdatedSk))
        : undefined,
  }
}

/** How many open issues link each keyword, one batch at a time (#336); see `countOpenIssueKeywords`. */
const countOpenIssueKeywordsField = async (deps: PageResolverDeps, event: PageEvent<{ cursor?: string | null }>) =>
  countOpenIssueKeywords(deps.client, {
    workspaceRef: await deps.workspaceRef(),
    cursor: event.arguments.cursor ?? null,
  })

type LinkingArgs = {
  keyword: string
  activeOnly?: boolean | null
  oldestFirst?: boolean | null
  limit?: number | null
  cursor?: string | null
}

/**
 * The pages that link a keyword — a title's backlinks, `#12`'s references, or
 * everything known about `repo:github.com/o/r` — most recently linked first.
 */
const pagesLinking = async (deps: PageResolverDeps, event: PageEvent<LinkingArgs>) => {
  const keyword = keywordArgument(event.arguments.keyword ?? '')
  const answer = await pagesByKeyword(deps.client, {
    workspaceRef: await deps.workspaceRef(),
    keyword,
    activeOnly: event.arguments.activeOnly === true,
    descending: event.arguments.oldestFirst !== true,
    limit: limitOf(event.arguments.limit, 25),
    cursor: event.arguments.cursor ?? null,
  })
  return {
    keyword: normalizeName(keyword),
    pages: answer.pages.map(summary),
    cursor: answer.cursor,
    rowsRead: answer.rowsRead,
  }
}

type KeywordsArgs = { which?: string | null; limit?: number | null; cursor?: string | null }

/** The keywords in use, most recently linked first, or the ones linked and not yet written (`wanted`). */
const listKeywordsField = async (deps: PageResolverDeps, event: PageEvent<KeywordsArgs>) => {
  const which = event.arguments.which ?? 'vocabulary'
  if (which !== 'vocabulary' && which !== 'wanted') {
    throw invalid(`which is vocabulary or wanted; "${which}" is not`)
  }
  const answer = await listKeywords(deps.client, {
    workspaceRef: await deps.workspaceRef(),
    which,
    limit: limitOf(event.arguments.limit, 50),
    cursor: event.arguments.cursor ?? null,
  })
  return {
    which,
    keywords: answer.keywords.map((row) => ({
      keyword: String(row.keyword),
      count: Number(row.count ?? 0),
      lastLinkedAt: text(row, 'lastLinkedAt'),
      hasDocument: row.hasDocument === true,
    })),
    cursor: answer.cursor,
  }
}

type ChangesArgs = { since?: string | null; limit?: number | null }

/**
 * The page feed: what changed since a cursor, oldest first — the object
 * feed's shape, over `Page.byWorkspaceUpdated`.
 *
 * Deletions are in it, as `deleted: true`, because a reader keeping up with a
 * feed that leaves out removals has to reconcile against a full listing to
 * learn of one. The cursor is the last row's own sort key, which ends in the
 * page id, so resuming after it needs no overlap.
 */
const listPageChanges = async (deps: PageResolverDeps, event: PageEvent<ChangesArgs>) => {
  const limit = limitOf(event.arguments.limit, 50)
  const ref = await deps.workspaceRef()
  const opened = openCursor(ref, event.arguments.since)
  const since = opened.kind === 'ours' && typeof opened.k === 'string' ? opened.k : undefined

  const { Items, LastEvaluatedKey } = await deps.client.send(
    new QueryCommand({
      TableName: tableOf('PAGE_TABLE'),
      IndexName: 'byWorkspaceUpdated',
      KeyConditionExpression: since ? 'wsUpdatedPk = :pk AND wsUpdatedSk > :since' : 'wsUpdatedPk = :pk',
      ExpressionAttributeValues: since
        ? { ':pk': wsUpdatedPk(WORKSPACE_ID), ':since': since }
        : { ':pk': wsUpdatedPk(WORKSPACE_ID) },
      ScanIndexForward: true,
      Limit: limit,
    }),
  )
  const items = Items ?? []
  const last = items[items.length - 1]
  return {
    items: items.map(summary),
    cursor: last
      ? sealCursor(ref, String(last.wsUpdatedSk))
      : LastEvaluatedKey && since
        ? sealCursor(ref, since)
        : undefined,
  }
}

/**
 * Puts the seed pages in place if that has not finished (#123 §4).
 *
 * For `initialize` to call on every connection; the answer is what happened,
 * and a failure is in it rather than thrown, since a session must not fail to
 * start over a page it could not write.
 */
const seedPages = async (deps: PageResolverDeps, event: PageEvent<Record<string, unknown>>) =>
  ensureSeedPages(deps.client, { actorId: deps.actorOf(event), agent: deps.agentOf(event) ?? null })

type SurveyArgs = { hint?: boolean | null; pastBodyCursor?: string | null }

/** The index key a pagesPastBody cursor carries: `<changed at>#<pageId>`. */
const PAST_BODY_KEY = /^\d{4}-\d{2}-\d{2}T[^#\s]+#[^#\s]+$/

/**
 * `survey_wiki`: the whole survey; a connection's hint (#187); or, given the
 * cursor `pagesPastBody` handed back (#210), that one step read on from it —
 * nothing else is read again, so the answer is that indicator alone.
 */
const surveyField = async (deps: PageResolverDeps, args: SurveyArgs) => {
  if (args.hint) return surveyWiki(deps.client, { only: REORGANISE_HINT_STEPS, deadlineMs: REORGANISE_HINT_DEADLINE_MS })
  const workspaceRef = await deps.workspaceRef()
  const seal = (before: string) => sealCursor(workspaceRef, { pastBodyBefore: before })
  if (!args.pastBodyCursor) return surveyWiki(deps.client, { pastBody: { seal } })
  // A new cursor has no older form to start over from: anything but one this
  // step handed back — damaged, from another listing, of another shape — is refused.
  const opened = openCursor(workspaceRef, args.pastBodyCursor)
  const k = opened.kind === 'ours' ? opened.k : undefined
  const before =
    typeof k === 'object' && k !== null && Object.keys(k).length === 1
      ? (k as { pastBodyBefore?: unknown }).pastBodyBefore
      : undefined
  if (typeof before !== 'string' || !PAST_BODY_KEY.test(before)) {
    throw invalid('this cursor is not one pagesPastBody handed back; pass back the cursor from that indicator')
  }
  return surveyWiki(deps.client, { only: ['pagesPastBody'], pastBody: { before, seal } })
}

// ---------------------------------------------------------------------------
// The router
// ---------------------------------------------------------------------------

/** A refusal, as the error a GraphQL caller sees: its code, a colon, and why. */
const asError = (error: PageRefusal): Error => new Error(`${error.code}: ${error.message}`)

/**
 * Answers one page field: the member check, the resolver, and refusals turned
 * into errors that say what they are.
 *
 * Anything that is not a refusal is logged with the field before it goes on
 * up, because it is something nobody decided — a missing revision, a table
 * that did not answer — and the field is what a reader of the log needs first.
 */
export const resolvePageField = async (deps: PageResolverDeps, event: PageEvent<never>): Promise<unknown> => {
  const member = await deps.requireMember(event)
  try {
    switch (event.fieldName) {
      case 'redactPageHistory':
        return await redactPageHistory(deps, event as unknown as PageEvent<RedactArgs>, member)
      case 'purgePageFile':
        return await purgePageFile(deps, event as unknown as PageEvent<PurgeFileArgs>, member)
      case 'purgePage':
        return await purgePage(deps, event as unknown as PageEvent<PurgePageArgs>, member)
      case 'readPage':
        return await readPage(deps, event as unknown as PageEvent<ReadArgs>)
      case 'writePage':
        return await writePage(deps, event as unknown as PageEvent<WriteArgs>)
      case 'commentOnPage':
        return await commentOnPage(deps, event as unknown as PageEvent<CommentArgs>)
      case 'setPageStatus':
        return await setPageStatus(deps, event as unknown as PageEvent<StatusArgs>)
      case 'markPageUseful':
        return await markPageUseful(deps, event as unknown as PageEvent<PageRef>)
      case 'setCommentStatus':
        return await setCommentStatus(deps, event as unknown as PageEvent<CommentStatusArgs>)
      case 'deletePage':
        return await deletePage(deps, event as unknown as PageEvent<DeleteArgs>)
      case 'pageHistory':
        return await pageHistory(deps, event as unknown as PageEvent<HistoryArgs>)
      case 'listDerivedPages':
        return await listDerivedPages(deps, event as unknown as PageEvent<ListArgs>)
      case 'countOpenIssueKeywords':
        return await countOpenIssueKeywordsField(deps, event as unknown as PageEvent<{ cursor?: string | null }>)
      case 'pagesLinking':
        return await pagesLinking(deps, event as unknown as PageEvent<LinkingArgs>)
      case 'listKeywords':
        return await listKeywordsField(deps, event as unknown as PageEvent<KeywordsArgs>)
      case 'listPageChanges':
        return await listPageChanges(deps, event as unknown as PageEvent<ChangesArgs>)
      case 'seedPages':
        return await seedPages(deps, event as unknown as PageEvent<Record<string, unknown>>)
      case 'surveyWiki':
        // Read only, for any member: what a reorganisation would be proposed from (#181) —
        // or, for a connection's hint (#187), just its two steps under a short deadline.
        return await surveyField(deps, event.arguments as SurveyArgs)
      case 'requestFileUpload':
        return await requestFileUpload(deps, event as unknown as PageEvent<UploadArgs>)
      case 'fileUrl':
        return await fileUrl(deps, event as unknown as PageEvent<FileUrlArgs>)
      default:
        throw new Error(`unsupported field ${event.fieldName}`)
    }
  } catch (error) {
    if (error instanceof PageRefusal) throw asError(error)
    console.error(
      JSON.stringify({
        event: 'page.field_failed',
        field: event.fieldName,
        error: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    throw error
  }
}

// ---------------------------------------------------------------------------
// The news, for the page fields that carry it
// ---------------------------------------------------------------------------

/**
 * The pages touched most recently, tombstones left out.
 *
 * Read the way the object block reads its rows, and bounded the same way: more
 * rows than are shown, a few pages at most, and `cutShort` when those ran out
 * before enough were found.
 */
const pageLatelyRows = async (client: DynamoDBDocumentClient): Promise<{ rows: PageLatelyRow[]; cutShort: boolean }> => {
  const rows: PageLatelyRow[] = []
  let startKey: Item | undefined
  for (let page = 0; page < LATELY_MAX_PAGES; page += 1) {
    const { Items, LastEvaluatedKey } = await client.send(
      new QueryCommand({
        TableName: tableOf('PAGE_TABLE'),
        IndexName: 'byWorkspaceUpdated',
        KeyConditionExpression: 'wsUpdatedPk = :pk',
        ExpressionAttributeValues: { ':pk': wsUpdatedPk(WORKSPACE_ID) },
        ScanIndexForward: false,
        Limit: LATELY_ROWS_READ,
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
      }),
    )
    for (const item of Items ?? []) {
      if (!pageBelongsInLately(item)) continue
      rows.push({
        pageId: String(item.pageId),
        type: String(item.type),
        title: String(item.title),
        ...(issueNumberOf(item) !== undefined ? { issueNumber: issueNumberOf(item)! } : {}),
        status: String(item.status),
        ...(text(item, 'snippet') ? { snippet: text(item, 'snippet')! } : {}),
        updatedAt: String(item.updatedAt),
      })
    }
    startKey = LastEvaluatedKey as Item | undefined
    if (rows.length >= LATELY_ROWS_SHOWN || !startKey) return { rows, cutShort: false }
  }
  return { rows, cutShort: rows.length < LATELY_ROWS_SHOWN }
}

/** The keywords most recently linked, from `KeywordStat.byRecentUse`. */
const pageLatelyVocabulary = async (client: DynamoDBDocumentClient) => {
  const { Items } = await client.send(
    new QueryCommand({
      TableName: tableOf('KEYWORD_STAT_TABLE'),
      IndexName: 'byRecentUse',
      KeyConditionExpression: 'vocabularyPk = :pk',
      ExpressionAttributeValues: { ':pk': vocabularyPk(WORKSPACE_ID) },
      ScanIndexForward: false,
      Limit: LATELY_KEYWORDS_SHOWN,
    }),
  )
  return (Items ?? []).map((row) => ({ keyword: String(row.keyword), count: Number(row.count ?? 0) }))
}

/**
 * The page block, or nothing, and never a throw — run after the answer exists,
 * so a failure here costs the news and nothing else.
 */
export const pageLatelyBlock = async (client: DynamoDBDocumentClient, where: string): Promise<PageLately | undefined> => {
  try {
    const [recent, vocabulary] = await Promise.all([pageLatelyRows(client), pageLatelyVocabulary(client)])
    return packPageLately({
      rows: recent.rows,
      cutShort: recent.cutShort,
      vocabulary,
      shown: LATELY_ROWS_SHOWN,
      snippetBytes: LATELY_SNIPPET_BYTES,
      cap: LATELY_MAX_BYTES,
    })
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'lately.failed',
        where,
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    return undefined
  }
}
