import {
  FILE_DOWNLOAD_URL_SECONDS,
  FILE_UPLOAD_URL_SECONDS,
  MAX_COMMENT_BYTES,
  MAX_FILE_NAME_BYTES,
  MAX_PAGE_CONTENT_BYTES,
  MAX_PAGE_FILE_BYTES,
  MAX_REDACTION_TARGETS,
  PAGE_FILES_LISTED,
  PAGE_FORMATS,
  PAGE_STATUSES,
  PAGE_TYPES,
} from '../../shared/constants'
import { FILE_LINK_SCHEME } from '../../shared/files'
import { aboutText } from '../../shared/guidance'
import type { WorkspaceIdentity } from '../../shared/guidance'
import { SUPPORTED_LOCALES } from '../../shared/decisions'
import { callAppSync } from './appsync'
import { starterPages } from './starter'

export type ToolContext = { actorId: string; agent: string }

export type Tool = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  readOnly: boolean
  handler: (
    args: Record<string, unknown>,
    ctx: ToolContext,
    /**
     * How many bytes of this response are still unspent.
     *
     * A parameter rather than part of the context because the context is spread
     * into GraphQL variables, and because it is not a property of the caller: it
     * shrinks as a batch is answered. Only a tool that carries bytes reads it,
     * and none of the page tools do — a page read bounds its own answer.
     */
    budgetRemaining: number,
    /**
     * Whether there is time in this invocation to ask for the news.
     *
     * False sends `withLately: false`, which is what makes the resolver skip
     * the reads entirely rather than doing them and being ignored. Absent means
     * "no reason to hurry" — the safe direction, and what a caller with no clock
     * gets.
     */
    askForLately?: boolean,
    /**
     * The `tokenHash` of the key this request authenticated with, for a tool
     * that says `takesCredential` and for no other (#231).
     *
     * A parameter for the reason `budgetRemaining` is one — the context is
     * spread into GraphQL variables, and this must reach one document only —
     * and never an argument: an agent does not name the key it acts with, the
     * handler does. It is a credential's hash, and is never logged.
     */
    credential?: string,
    /**
     * Whether the key this request authenticated with may only read (#322).
     * Read by `file_url` alone, whose field would otherwise finalize a pending
     * upload; a tool a read-only key may not call never runs at all.
     */
    readOnlyKey?: boolean,
  ) => Promise<unknown>
  /**
   * What a read-only API key may do with this tool (#322): the authority,
   * kept apart from `readOnly`, which is only the hint clients are shown.
   * `read` runs for any key; `write` is refused before it is dispatched, over
   * MCP and the HTTP API alike. A tool hinted read-only whose field could
   * still write says how it is kept from doing so (`file_url`).
   */
  keyAccess: 'read' | 'write'
  /**
   * Whether `dispatch` hands this tool the authenticated key's hash. Only the
   * resolvers of a redaction and of the purges — a file's and a deleted
   * page's — check the key themselves.
   */
  takesCredential?: true
}

/**
 * What every write tool tells the agent before it writes.
 *
 * An agent cannot infer these from a schema, and each one changes what a
 * careful writer would put in a page.
 */
const STORAGE_RULES =
  'Everything stored here is visible to every member of this workspace and to their agents. ' +
  'History is kept: deletion leaves a tombstone with the revisions intact, and only an admin can ' +
  'redact chosen past revisions and comments, which does not reach files, earlier exports or backups. Never store credentials, tokens or keys — use a secret manager. ' +
  'This holds for a workspace with a single member too: whatever an agent reads is sent to its model provider.'

/**
 * Sends a document that carries the news, saying whether there is time for it.
 *
 * As an **argument**, not by taking the selection out. Unselecting it removes
 * the field from the answer and changes nothing about what the resolver does —
 * it still reads, and still waits — because the payload the `@function`
 * transformer builds carries `typeName`, `fieldName`, `arguments`, `identity`,
 * `source`, `request` and `prev`, and no `info`. There is nothing in it for a
 * selection to travel in. `arguments` is what arrives, which is how `actorId`
 * has always reached these resolvers.
 *
 * Absent rather than `true` when there is no reason to hurry: the resolver's
 * rule is "only an explicit false declines", and sending nothing keeps every
 * other caller on the served side of it.
 *
 * One implementation for all five, because the choice is one rule.
 */
const carrying = <T>(
  document: string,
  variables: Record<string, unknown>,
  askForLately: boolean | undefined,
): Promise<T> =>
  callAppSync<T>(document, askForLately === false ? { ...variables, withLately: false } : variables)

/**
 * What has happened here lately, asked for on every answer that carries it.
 *
 * The page block: rows are pages, opened with `read_page` by `pageId`, and the
 * vocabulary is keywords. A resolver that returns more does not reach an agent
 * — these documents name their fields — so `PAGE_FIELDS_CARRYING_LATELY` says
 * which documents select it, and the test beside this holds the two together.
 */
const PAGE_LATELY = `lately {
      readWith
      cutShort
      recent { pageId type title issueNumber status snippet updatedAt }
      vocabulary { keyword count }
    }`

/** A page in a listing, as every list and the feed select it. */
const SUMMARY = `pageId type status title issueNumber keywords snippet contentBytes currentRevisionId
      createdAt updatedAt lastActiveAt lastEditedByActorId activeCommentCount deleted`

/** How a page is named, for every field that acts on one that exists. */
const REF_VARIABLES = '$pageId: String, $title: String, $issueNumber: Int'
const REF_ARGUMENTS = 'pageId: $pageId, title: $title, issueNumber: $issueNumber'

const readPageDocument = `query ReadPage(${REF_VARIABLES}, $revisionId: String, $commentsCursor: String,
  $filesCursor: String, $actorId: String) {
  readPage(${REF_ARGUMENTS}, revisionId: $revisionId, commentsCursor: $commentsCursor,
    filesCursor: $filesCursor, actorId: $actorId) {
    pageId type status title issueNumber keywords currentRevisionId revisionId
    revisionTitle revisionType revisionCreatedAt revisionCreatedByActorId redactedAt
    content format contentBytes commentsSinceBody createdAt updatedAt createdByActorId lastEditedByActorId deletedAt
    activeComments { commentId commentSk body createdAt createdByActorId createdByAgent postedWithRevisionId }
    commentsCursor hiddenCommentCount hiddenCommentsReadWith indexed
    files {
      fileId name contentType sizeBytes status createdAt readyAt createdByActorId createdByAgent
      purgeState purgedAt purgedByActorId
    }
    filesCursor
  }
}`

const writePageDocument = `mutation WritePage($pageId: String, $issueNumber: Int, $expectedRevisionId: String,
  $type: String, $title: String, $content: String, $format: String, $status: String,
  $resolvesComments: [String], $comment: String, $actorId: String, $agent: String, $withLately: Boolean) {
  writePage(pageId: $pageId, issueNumber: $issueNumber, expectedRevisionId: $expectedRevisionId,
    type: $type, title: $title, content: $content, format: $format, status: $status,
    resolvesComments: $resolvesComments, comment: $comment, actorId: $actorId, agent: $agent,
    withLately: $withLately) {
    pageId revisionId updatedAt issueNumber indexed created commentId commentSk
    commentsHidden commentsAlreadyHidden commentsNotHidden { commentSk reason } placement
    ${PAGE_LATELY}
  }
}`

const commentOnPageDocument = `mutation CommentOnPage(${REF_VARIABLES}, $body: String!, $status: String,
  $actorId: String, $agent: String, $withLately: Boolean) {
  commentOnPage(${REF_ARGUMENTS}, body: $body, status: $status, actorId: $actorId, agent: $agent,
    withLately: $withLately) {
    pageId commentId commentSk updatedAt commentsSinceBody fold
    ${PAGE_LATELY}
  }
}`

const setPageStatusDocument = `mutation SetPageStatus(${REF_VARIABLES}, $status: String!, $actorId: String,
  $agent: String, $withLately: Boolean) {
  setPageStatus(${REF_ARGUMENTS}, status: $status, actorId: $actorId, agent: $agent,
    withLately: $withLately) {
    pageId status changed updatedAt
    ${PAGE_LATELY}
  }
}`

/** Marking a page useful (#266). No news: it is a note about a page, not a step of work anyone reads on from. */
const markPageUsefulDocument = `mutation MarkPageUseful(${REF_VARIABLES}, $actorId: String, $agent: String) {
  markPageUseful(${REF_ARGUMENTS}, actorId: $actorId, agent: $agent) {
    pageId lastActiveAt
  }
}`

const setCommentStatusDocument = `mutation SetCommentStatus(${REF_VARIABLES}, $commentSks: [String]!,
  $status: String!, $actorId: String, $agent: String, $withLately: Boolean) {
  setCommentStatus(${REF_ARGUMENTS}, commentSks: $commentSks, status: $status, actorId: $actorId,
    agent: $agent, withLately: $withLately) {
    pageId status changed unchanged
    ${PAGE_LATELY}
  }
}`

const deletePageDocument = `mutation DeletePage(${REF_VARIABLES}, $expectedRevisionId: String!,
  $actorId: String, $agent: String) {
  deletePage(${REF_ARGUMENTS}, expectedRevisionId: $expectedRevisionId, actorId: $actorId, agent: $agent) {
    pageId revisionId updatedAt indexed
  }
}`

const pageHistoryDocument = `query PageHistory(${REF_VARIABLES}, $newestFirst: Boolean, $limit: Int,
  $cursor: String, $actorId: String) {
  pageHistory(${REF_ARGUMENTS}, newestFirst: $newestFirst, limit: $limit, cursor: $cursor,
    actorId: $actorId) {
    pageId
    entries {
      entry at createdByActorId createdByAgent revisionId parentRevisionId title type format contentBytes
      commentId commentSk body status resolvedRevisionId postedWithRevisionId hiddenAt hiddenByActorId
      restoredAt restoredByActorId fromStatus toStatus redactedAt redactedByActorId
    }
    cursor
  }
}`

/**
 * A redaction (#231), with the key the request authenticated with as
 * `credential`. Sent by `redact_page_history` alone: no other document
 * declares it, and no other tool is handed it (`Tool.takesCredential`).
 */
const redactPageHistoryDocument = `mutation RedactPageHistory($pageId: String!, $revisionIds: [String],
  $commentSks: [String], $actorId: String, $agent: String, $credential: String) {
  redactPageHistory(pageId: $pageId, revisionIds: $revisionIds, commentSks: $commentSks, actorId: $actorId,
    agent: $agent, credential: $credential) {
    pageId redactedRevisionIds redactedCommentSks alreadyRedacted
  }
}`

/**
 * A file's purge (#231), with the key the request authenticated with as
 * `credential`, as the redaction's document sends it. Sent by `purge_file`
 * alone.
 */
const purgePageFileDocument = `mutation PurgePageFile($fileId: String!, $actorId: String, $agent: String,
  $credential: String) {
  purgePageFile(fileId: $fileId, actorId: $actorId, agent: $agent, credential: $credential) {
    fileId pageId versionsDeleted
  }
}`

/**
 * A deleted page's purge (#231), with the key the request authenticated with
 * as `credential`, as the redaction's document sends it. Sent by `purge_page`
 * alone.
 */
const purgePageDocument = `mutation PurgePage($pageId: String!, $actorId: String, $agent: String, $credential: String) {
  purgePage(pageId: $pageId, actorId: $actorId, agent: $agent, credential: $credential) {
    pageId revisionsPurged commentsPurged filesPurged keywordsDeleted keywordsKept linkedFrom
  }
}`

const listPagesDocument = `query ListPages($list: String, $prefix: String, $contains: String, $type: String,
  $keyword: String, $includeDescendants: Boolean, $limit: Int, $cursor: String, $actorId: String) {
  listDerivedPages(list: $list, prefix: $prefix, contains: $contains, type: $type, keyword: $keyword,
    includeDescendants: $includeDescendants, limit: $limit, cursor: $cursor, actorId: $actorId) {
    pages { ${SUMMARY} }
    cursor
    since
    scanned
  }
}`

const pagesLinkingDocument = `query PagesLinking($keyword: String!, $activeOnly: Boolean, $oldestFirst: Boolean,
  $limit: Int, $cursor: String, $actorId: String, $withLately: Boolean) {
  pagesLinking(keyword: $keyword, activeOnly: $activeOnly, oldestFirst: $oldestFirst, limit: $limit,
    cursor: $cursor, actorId: $actorId, withLately: $withLately) {
    keyword
    pages { ${SUMMARY} }
    cursor
    rowsRead
    ${PAGE_LATELY}
  }
}`

const listKeywordsDocument = `query ListKeywords($which: String, $limit: Int, $cursor: String, $actorId: String) {
  listKeywords(which: $which, limit: $limit, cursor: $cursor, actorId: $actorId) {
    which
    keywords { keyword count lastLinkedAt hasDocument }
    cursor
  }
}`

const surveyWikiDocument = `query SurveyWiki($actorId: String, $pastBodyCursor: String) {
  surveyWiki(actorId: $actorId, pastBodyCursor: $pastBodyCursor) {
    observedAt
    indicators { name value complete approximate outOf scope basis items { label value detail } note cursor }
    notMeasured { name why }
  }
}`

const listPageChangesDocument = `query PageChanges($since: String, $limit: Int, $actorId: String) {
  listPageChanges(since: $since, limit: $limit, actorId: $actorId) {
    items { ${SUMMARY} }
    cursor
  }
}`

const requestFileUploadDocument = `mutation RequestFileUpload(${REF_VARIABLES}, $name: String!,
  $contentType: String, $sizeBytes: Int!, $actorId: String, $agent: String) {
  requestFileUpload(${REF_ARGUMENTS}, name: $name, contentType: $contentType, sizeBytes: $sizeBytes,
    actorId: $actorId, agent: $agent) {
    fileId pageId uploadUrl uploadHeaders { name value } expiresAt
  }
}`

const fileUrlDocument = `query FileUrl($fileId: String!, $actorId: String, $confirmUpload: Boolean) {
  fileUrl(fileId: $fileId, actorId: $actorId, confirmUpload: $confirmUpload) {
    fileId pageId name contentType sizeBytes url expiresAt
  }
}`

/**
 * Puts the seed pages in place until that has finished once.
 *
 * Not a tool: `initialize` calls it, on every connection, before it reads
 * `Home` (#123 §4). After the first time it is one read of the `seeds` row.
 */
export const seedPagesQuery = `mutation SeedPages($actorId: String, $agent: String) {
  seedPages(actorId: $actorId, agent: $agent) {
    complete created present
    failed { title reason }
  }
}`

export const identityQuery = `query Identity($actorId: String) {
  readWorkspaceIdentity(actorId: $actorId) {
    workspaceRef relyingPartyId label purpose projectScope describedBy describedAt
    members { count complete }
  }
}`

/** The open issues `initialize` lists, newest activity first. */
export const openIssuesQuery = listPagesDocument

/** The shared skills `initialize` lists (#213): the `Skill:` titles, by the title index. */
export const skillsQuery = listPagesDocument

/** `Home`, as `initialize` hands it over. */
/** `Home`'s body, for `initialize` to carry as much of as fits (#218). */
export const homeQuery = `query Home(${REF_VARIABLES}, $actorId: String) {
  readPage(${REF_ARGUMENTS}, actorId: $actorId) { content }
}`

/** The two steps a connection's offer to reorganise rests on (#187), under their short deadline. */
export const surveyHintQuery = `query SurveyHint($actorId: String, $hint: Boolean) {
  surveyWiki(actorId: $actorId, hint: $hint) {
    observedAt
    indicators { name value outOf items { detail } note }
    notMeasured { name why }
  }
}`

/**
 * Every document this handler sends, so a rule about selections can be held to
 * all of them at once.
 *
 * The rule that needs it: an answer carries the news only if its document asked
 * for it, and the resolver's list of which fields carry it lives elsewhere. Two
 * lists that have to agree, with no compiler between them — which is exactly
 * the shape that drifts. Held together by a test that reads both, over every
 * document rather than over the ones somebody thought to check.
 *
 * A new document belongs here, and the test says so if it selects `lately`
 * without being entitled to, or is entitled to it and does not.
 */
export const MCP_DOCUMENTS: Record<string, string> = {
  commentOnPage: commentOnPageDocument,
  deletePage: deletePageDocument,
  fileUrl: fileUrlDocument,
  listDerivedPages: listPagesDocument,
  listKeywords: listKeywordsDocument,
  surveyWiki: surveyWikiDocument,
  listPageChanges: listPageChangesDocument,
  markPageUseful: markPageUsefulDocument,
  pageHistory: pageHistoryDocument,
  pagesLinking: pagesLinkingDocument,
  purgePage: purgePageDocument,
  purgePageFile: purgePageFileDocument,
  readPage: readPageDocument,
  readWorkspaceIdentity: identityQuery,
  redactPageHistory: redactPageHistoryDocument,
  requestFileUpload: requestFileUploadDocument,
  seedPages: seedPagesQuery,
  setCommentStatus: setCommentStatusDocument,
  setPageStatus: setPageStatusDocument,
  writePage: writePageDocument,
}

/**
 * The derived lists `list_pages` offers, by the name a caller asks with.
 *
 * A copy of `DERIVED_LISTS` in `objects/page-resolvers.ts` rather than an
 * import of it: that module brings the whole page library with it, and this
 * Lambda sends documents and nothing else. `tools.test.ts` holds the two equal.
 */
export const LISTS = ['open_issues', 'closed_issues', 'active', 'recent', 'ancient', 'longest', 'unlinked'] as const

/**
 * The three ways a page is named, on every tool that acts on one that exists.
 *
 * No `oneOf`: several clients refuse a schema that has one at the top, and a
 * schema they refuse is a tool they never offer. Exactly one is the resolver's
 * rule, and it refuses anything else as `invalid:`.
 */
const PAGE_REF = {
  pageId: { type: 'string', description: 'The page, by its id. The only name a deleted page still answers to.' },
  title: { type: 'string', description: "A document, by its title. Case and width do not matter." },
  issueNumber: { type: 'integer', description: 'An issue, by its number: 12 for #12.' },
} as const

const NAME_ONE =
  'Name the page with exactly one of pageId, title (a document) or issueNumber (an issue); none, ' +
  'or two, is refused as invalid:. '

const REFUSALS =
  'A refusal is an error whose message starts with its code and a colon — conflict:, nameTaken:, ' +
  'notFound:, gone:, invalid:, importing: — so the word before the colon says what happened. '

/**
 * What both file tools say about the URLs they hand out, because an agent
 * that keeps one — in a page, a comment, a note to itself — has kept a
 * credential, and one that expired is a dead link in a page that lives on.
 */
const URLS_ARE_NOT_KEPT =
  'The URL in the answer is a short-lived credential: use it now, and never store it, paste it into a ' +
  'page or a comment, or log it — ask again when you need another. To refer to a file in a body, ' +
  `write [label](${FILE_LINK_SCHEME}<fileId>); the screen turns that into a link that asks for a fresh URL. ` +
  `A PNG, JPEG, GIF or WebP written as ![alt](${FILE_LINK_SCHEME}<fileId>) is shown inline instead. `

/**
 * What `write_page` and `read_page` say about a drawing (#339): how to ask for
 * one, what is drawn of it, where its keywords come from, and the shape that
 * keeps it editable by whoever reads it next. No URL in the example — the
 * namespace is added when it is drawn, and a description holds no URL.
 */
const SVG_PAGES =
  'A document may instead be an SVG drawing: create it with format svg (Markdown is the default; an edit ' +
  'that leaves format out keeps the one the page has, and an issue is always Markdown). Its body is then one ' +
  '<svg> element, kept as written and shown as a picture; scripts, on… attributes, foreignObject, animation ' +
  'and anything that would fetch — an href or url() outside the drawing — are left out when it is drawn, and ' +
  'source that does not parse is kept and shown as an error. Its keywords come only from [[...]] in its ' +
  '<title> and <desc>, never from the <text> it draws. Keep it simple, so the next reader can change it: ' +
  'words in <text>, a meaningful id on each part somebody will edit, keywords in <desc>, and a photo or ' +
  'detailed picture uploaded with upload_file and placed as <image href="' +
  `${FILE_LINK_SCHEME}<fileId>" x y width height/> (PNG, JPEG, GIF or WebP) — never a URL or embedded bytes. ` +
  'For example: <svg viewBox="0 0 640 360"><title>Show heading</title><desc>[[Show: Morning news]]</desc>' +
  '<rect id="background" width="640" height="360" fill="#123"/><text id="headline" x="40" y="200" ' +
  'font-size="48" fill="#fff">Headline</text></svg>. '

const STATUS = {
  type: 'string',
  enum: [...PAGE_STATUSES],
} as const

export const tools: Tool[] = [
  {
    name: 'read_page',
    description:
      'Open one page: its body, its currentRevisionId, its keywords and its active comments. ' +
      NAME_ONE +
      'Read a page before you write to it: the currentRevisionId you get here is what write_page ' +
      'takes back as expectedRevisionId. With revisionId — from page_history — it opens that older ' +
      'revision instead, which is also the only way into a deleted page. When a page has more ' +
      'comments than fit beside its body, the answer carries commentsCursor: pass it back to read ' +
      'the comments after the last one returned; the body comes again with them. Its files are listed ' +
      `newest first, at most ${PAGE_FILES_LISTED} at a time, pending ones included — status pending means ` +
      'their bytes have not been confirmed yet, and file_url confirms them once they are there. When there ' +
      'are more, the answer carries filesCursor: pass it back to read the files after the last one ' +
      'returned; the body comes again with them, and the comments from the start unless commentsCursor is ' +
      "passed too. A cursor is bound to the page it came from; another page's is refused as invalid:. " +
      'commentsSinceBody counts the active comments posted after the current body was written: when ' +
      'it is more than a few, the body may be out of date, and what those comments say is the latest; ' +
      'null when it could not be counted whole. ' +
      'format says what the body is written in: markdown, or svg for a drawing, whose keywords are in its ' +
      '<title> and <desc>. ' +
      'Hidden comments are ' +
      'not shown here — hiddenCommentCount says how many there are, and page_history reads them, ' +
      'bodies and all. ' +
      REFUSALS,
    inputSchema: {
      type: 'object',
      properties: {
        ...PAGE_REF,
        revisionId: {
          type: 'string',
          description: 'An older revision of this page, from page_history. Omit for the current body.',
        },
        commentsCursor: {
          type: 'string',
          description: 'The commentsCursor an earlier read of this same page answered with.',
        },
        filesCursor: {
          type: 'string',
          description:
            'The filesCursor an earlier read of this same page answered with: pass it back to read the files ' +
            'after the last one returned.',
        },
      },
    },
    readOnly: true,
    keyAccess: 'read',
    handler: async (args, ctx) => callAppSync(readPageDocument, { ...args, actorId: ctx.actorId }),
  },
  {
    name: 'write_page',
    description:
      'Create a page, or write a new revision of one. Without expectedRevisionId it creates: give ' +
      'it a title, a body and a type (document, the default, or issue — an issue gets the next ' +
      'number). With expectedRevisionId it edits the page named by pageId or issueNumber, and ' +
      "title, type and status may change with the body; title is always the title the page will " +
      'have. Read it with read_page first and pass the currentRevisionId you read: if somebody ' +
      'changed it since, the write is refused as conflict: instead of overwriting their work — read ' +
      'it again and write against what is there now. A document title is unique: a create whose ' +
      'title is taken is refused as nameTaken:, and the refusal names that page and its ' +
      'currentRevisionId, so the next call is the edit. Where a workspace takes issues by writing ' +
      'who is doing one into its body, the compare-and-swap means two agents cannot both take it. When an edit takes a ' +
      'discussion in, name those comments in resolvesComments: they are hidden once the edit has ' +
      'committed, each recording the revision that took it in, and one that could not be hidden is ' +
      'reported without undoing the edit. With comment, the same write posts it as a comment on ' +
      'the page — say what changed and why; it is left out when empty. A title is one line. Link ' +
      'what the page is about with ' +
      `[[keyword]] in its body; that is what pages_linking finds. A new document's answer carries placement ` +
      'when its subject already has pages or nothing links it yet: read it before writing the next one. It is ' +
      'a hint from the index as it stood, which lags writes and is only partly read — not a full or exact count. ' +
      'A bare #12 is a link too, to ' +
      "this wiki's issue 12 — so write another tracker's issue or pull request as owner/repo#12, " +
      'as its URL, or in `backticks`, or it is filed under whatever issue here has that number. ' +
      `A body may be at most ` +
      `${MAX_PAGE_CONTENT_BYTES} bytes of UTF-8, an SVG source as written included. ` +
      SVG_PAGES +
      REFUSALS +
      STORAGE_RULES,
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string', description: 'An edit: the page, by its id.' },
        issueNumber: { type: 'integer', description: 'An edit: the issue, by its number.' },
        expectedRevisionId: {
          type: 'string',
          description: 'The currentRevisionId you read. Leave it out, and pageId with it, to create.',
        },
        type: { type: 'string', enum: [...PAGE_TYPES], description: 'document (the default) or issue.' },
        title: { type: 'string', description: 'The title the page will have. Required to create.' },
        content: { type: 'string', description: 'The whole body. Omit on an edit to keep it.' },
        format: {
          type: 'string',
          enum: [...PAGE_FORMATS],
          description:
            'What content is written in: markdown (the default for a new page) or svg, a drawing — a document ' +
            'only. Omit on an edit to keep the format the page has.',
        },
        status: { ...STATUS, description: 'An edit only. A new page is created active.' },
        resolvesComments: {
          type: 'array',
          items: { type: 'string' },
          description: 'An edit only: the commentSk of each comment this revision took in, to hide them.',
        },
        comment: {
          type: 'string',
          description:
            `Posted as a comment in the same write: what changed and why. At most ${MAX_COMMENT_BYTES} bytes of UTF-8.`,
        },
      },
    },
    readOnly: false,
    keyAccess: 'write',
    handler: async (args, ctx, _budget, askForLately) =>
      carrying(writePageDocument, { ...args, ...ctx }, askForLately),
  },
  {
    name: 'comment_on_page',
    description:
      'Add a comment to a page: progress on an issue, a question, a finding on the way to the body. ' +
      'Comments never conflict — no revision to read first and nothing to retry — which is why the ' +
      'running account of work goes here rather than into the body. The answer counts the active ' +
      'comments since the body was last written (commentsSinceBody), and once they pile up, or the page ' +
      'is closed past them, says so in fold: bring the body up to date with write_page and ' +
      'resolvesComments when what they say has settled. A comment links nothing: its ' +
      '[[keyword]] and #12 are not indexed, since pages_linking finds what current bodies link — so ' +
      'a link others should find this page by goes in the body. ' +
      NAME_ONE +
      'With status, the same write closes the page (inactive) or reopens it (active): the comment ' +
      'that says an issue is done is the one that closes it. ' +
      `A comment may be at most ${MAX_COMMENT_BYTES} bytes of UTF-8. ` +
      REFUSALS +
      STORAGE_RULES,
    inputSchema: {
      type: 'object',
      properties: {
        ...PAGE_REF,
        body: { type: 'string', description: 'What to say.' },
        status: { ...STATUS, description: 'Closes (inactive) or reopens (active) the page in the same write.' },
      },
      required: ['body'],
    },
    readOnly: false,
    keyAccess: 'write',
    handler: async (args, ctx, _budget, askForLately) =>
      carrying(commentOnPageDocument, { ...args, ...ctx }, askForLately),
  },
  {
    name: 'set_page_status',
    description:
      "Change a page's own status, without a comment and without touching its body: inactive " +
      'closes an issue or retires a document, active reopens it. The answer says whether it ' +
      'changed — asking for the status a page already has writes nothing. To close with a word ' +
      'about why, use comment_on_page with status instead. This is about the page; a comment\'s ' +
      'status is set_comment_status. ' +
      NAME_ONE +
      REFUSALS +
      STORAGE_RULES,
    inputSchema: {
      type: 'object',
      properties: { ...PAGE_REF, status: STATUS },
      required: ['status'],
    },
    readOnly: false,
    keyAccess: 'write',
    handler: async (args, ctx, _budget, askForLately) =>
      carrying(setPageStatusDocument, { ...args, ...ctx }, askForLately),
  },
  {
    name: 'mark_page_useful',
    description:
      'Record that this page was useful to the work at hand, moving it up the active list of ' +
      'list_pages. It does not change its content, its history, its place in recent or get_updates, ' +
      'its updatedAt or its status; reading a page or finding it does not do this. Call it when a ' +
      'page actually helped, not for every page opened. A page deleted is refused as gone:. ' +
      NAME_ONE +
      REFUSALS +
      STORAGE_RULES,
    inputSchema: {
      type: 'object',
      properties: { ...PAGE_REF },
    },
    readOnly: false,
    keyAccess: 'write',
    handler: async (args, ctx) => callAppSync(markPageUsefulDocument, { ...args, ...ctx }),
  },
  {
    name: 'set_comment_status',
    description:
      "Hide comments on a page (inactive), or show them again (active) — the status of the " +
      'comments, not of the page. Hiding is not deleting: a hidden comment stays readable in ' +
      'page_history, and one hidden by mistake comes back the same way, by setting it back to ' +
      'active. When an edit is what took a discussion in, prefer resolvesComments on that ' +
      'write_page, which records the revision that took it in. Comments are named by commentSk, as ' +
      'read_page and page_history give it; one that already has the status is reported as ' +
      'unchanged. ' +
      NAME_ONE +
      REFUSALS +
      STORAGE_RULES,
    inputSchema: {
      type: 'object',
      properties: {
        ...PAGE_REF,
        commentSks: { type: 'array', items: { type: 'string' }, description: 'The comments, by commentSk.' },
        status: STATUS,
      },
      required: ['commentSks', 'status'],
    },
    readOnly: false,
    keyAccess: 'write',
    handler: async (args, ctx, _budget, askForLately) =>
      carrying(setCommentStatusDocument, { ...args, ...ctx }, askForLately),
  },
  {
    name: 'delete_page',
    description:
      'Delete a page, against the currentRevisionId you read. It leaves the lists and its title is ' +
      'free again, and nothing of its history goes: page_history still answers for it by pageId, ' +
      'and read_page with a revisionId from there opens any of its old bodies. Closing an issue is ' +
      'not deleting it — that is set_page_status or comment_on_page with status. ' +
      NAME_ONE +
      REFUSALS +
      STORAGE_RULES,
    inputSchema: {
      type: 'object',
      properties: {
        ...PAGE_REF,
        expectedRevisionId: { type: 'string', description: 'The currentRevisionId you read.' },
      },
      required: ['expectedRevisionId'],
    },
    readOnly: false,
    keyAccess: 'write',
    handler: async (args, ctx) => callAppSync(deletePageDocument, { ...args, ...ctx }),
  },
  {
    name: 'redact_page_history',
    description:
      'Redact past revisions and comments of one page, all of them in one write or none of them. For an ' +
      'active administrator of this workspace only: anyone else is refused as forbidden:, and so is an API key ' +
      'that is no longer valid. A redacted revision keeps who wrote it and when, and loses its body and title; a ' +
      'redacted comment keeps who and when, loses its body, and is hidden for good — it cannot be shown again. ' +
      'page_history marks each with redactedAt and redactedByActorId. Past revisions only: the current one is ' +
      'refused as invalid: — edit the page first with write_page, so that what it says is in a past revision, ' +
      'then redact that one. An event, a status change, is refused too. Name the page by pageId, and the ' +
      `revisionIds (from page_history) and commentSks, at most ${MAX_REDACTION_TARGETS} together; one already ` +
      'redacted is counted in alreadyRedacted and left as it is, so sending the same call again is safe. It ' +
      'cannot be undone in the app. It takes the text out of this workspace\'s own records and nowhere else: not ' +
      'out of exports or point-in-time backups made before, logs, copies anyone has taken elsewhere, other ' +
      'revisions or comments that repeat it, or files. While an export or an import holds the workspace it is ' +
      'refused. ' +
      REFUSALS +
      'forbidden: is a caller this is not for. ' +
      STORAGE_RULES,
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string', description: 'The page, by its id. A deleted page is named this way too.' },
        revisionIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Past revisions to redact, by revisionId from page_history. Never the current one.',
        },
        commentSks: {
          type: 'array',
          items: { type: 'string' },
          description: 'Comments to redact, by commentSk from read_page or page_history.',
        },
      },
      required: ['pageId'],
    },
    readOnly: false,
    keyAccess: 'write',
    takesCredential: true,
    // The three arguments by name, not spread: nothing an agent passes can
    // stand in for the credential the handler supplies.
    handler: async (args, ctx, _budget, _askForLately, credential) =>
      callAppSync(redactPageHistoryDocument, {
        pageId: args.pageId,
        revisionIds: args.revisionIds,
        commentSks: args.commentSks,
        ...ctx,
        credential,
      }),
  },
  {
    name: 'page_history',
    description:
      "Everything that happened to one page, as one list in time order: its revisions (who, when, " +
      'how many bytes, whether markdown or svg, never the body), its comments with their bodies — hidden ones included, with ' +
      'their status and who hid or restored them — and its status changes. A revision or comment an ' +
      'administrator redacted carries redactedAt and redactedByActorId, and its body — a revision\'s title too ' +
      '— is empty: it says who wrote it and when, and no longer what. Oldest first unless ' +
      'newestFirst. To read an old body, pass a revisionId from here to read_page. A deleted page ' +
      'is reached by pageId. Pass the returned cursor back, on the same page, to continue; only a ' +
      'missing cursor means there is no more. ' +
      NAME_ONE +
      REFUSALS,
    inputSchema: {
      type: 'object',
      properties: {
        ...PAGE_REF,
        newestFirst: { type: 'boolean', description: 'Newest first. Defaults to oldest first.' },
        limit: { type: 'integer', description: 'Up to 100. Defaults to 50.' },
        cursor: { type: 'string', description: 'The cursor a previous call on this page returned.' },
      },
    },
    readOnly: true,
    keyAccess: 'read',
    handler: async (args, ctx) => callAppSync(pageHistoryDocument, { ...args, actorId: ctx.actorId }),
  },
  {
    name: 'list_pages',
    description:
      'One of the lists this wiki keeps, or the titles that begin with a prefix — never bodies. ' +
      'list is one of: open_issues (the open issues, newest activity first — what there is to take ' +
      'on), closed_issues (the closed issues, newest activity first — what was done and decided), ' +
      'active (the active documents, most recently active first: created, given a new body, or marked ' +
      'useful with mark_page_useful — reading does not count), ' +
      'recent (every change, newest first, deletions included — ordered by updates, which marking useful ' +
      'is not), ancient (the active pages ' +
      'nobody has touched longest, documents by default — issues for the ones left open and ' +
      'forgotten), longest (the largest pages first, the ones to split), unlinked (candidates among the ' +
      'active documents no page links, newest change first — to place in an index when reorganising; it ' +
      'checks up to 25 documents a call and returns only those, so a page can be short or empty and still ' +
      'carry a cursor; scanned says how many were checked. Not a full list: it reads indexes that lag ' +
      'writes, and pages changed while you walk it can be passed twice or not at all, so walk it again ' +
      'later, and a link made a moment ago may not show yet). Or pass prefix instead of ' +
      'list: titles beginning with it, documents by default. Or contains: titles containing it ' +
      'anywhere, in title order, documents by default — to find a page when you do not know its ' +
      'keyword. Both ignore case and width, as titles do. contains reads up to limit titles a call ' +
      'and returns only the matches, so a page can be short or empty and still carry a cursor; ' +
      'scanned says how many were read, and you pass the cursor back until none comes. type chooses ' +
      'between document and issue only for ancient, prefix and contains. keyword narrows open_issues and ' +
      'closed_issues to the issues whose body links it — bare, [[keyword]] or #12 — and includeDescendants ' +
      'adds the keywords below it (keyword/...); like contains, a page can be short or empty and still carry ' +
      'a cursor, which is good only for the same list and keyword. The first page of recent ' +
      'also answers with since: hand it to get_updates to hear what changes after it. cursor ' +
      'continues a list; since follows the ' +
      'changes; they are not the same thing. ' +
      REFUSALS,
    inputSchema: {
      type: 'object',
      properties: {
        list: { type: 'string', enum: [...LISTS], description: 'Which list. Leave it out to pass prefix or contains.' },
        prefix: { type: 'string', description: 'The first characters of a title, instead of list.' },
        contains: { type: 'string', description: 'Part of a title, anywhere in it, instead of list or prefix.' },
        type: { type: 'string', enum: [...PAGE_TYPES], description: 'For ancient, prefix and contains only.' },
        keyword: { type: 'string', description: 'For open_issues and closed_issues only: the issues linking it.' },
        includeDescendants: { type: 'boolean', description: 'With keyword: the keywords below it (keyword/...) too.' },
        limit: { type: 'integer', description: 'Up to 100. Defaults to 25.' },
        cursor: { type: 'string', description: 'The cursor a previous call of the same list returned.' },
      },
    },
    readOnly: true,
    keyAccess: 'read',
    handler: async (args, ctx) => callAppSync(listPagesDocument, { ...args, actorId: ctx.actorId }),
  },
  {
    name: 'pages_linking',
    description:
      'The pages that link a keyword, most recently linked first: a title\'s backlinks, the pages ' +
      'that mention #12, or everything written about a piece of work. Called before work starts, ' +
      'with that work\'s keyword — repo:github.com/<owner>/<name> for a repository — it finds what ' +
      'is already written, to read before planning. The keyword may be written bare, as [[keyword]], or as #12. ' +
      'activeOnly leaves out closed pages. A page of answers can be short, or even empty, and still ' +
      'carry a cursor: the posting list is read a bounded amount at a time and rowsRead says how ' +
      'much was read, so pass the cursor back until none comes. Links are made by [[keyword]] in a ' +
      'body; list_keywords says which keywords are in use. ' +
      REFUSALS,
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: 'The keyword: bare, as [[keyword]], or #12.' },
        activeOnly: { type: 'boolean', description: 'Only pages that are still active.' },
        oldestFirst: { type: 'boolean', description: 'Oldest link first. Defaults to newest first.' },
        limit: { type: 'integer', description: 'Up to 100. Defaults to 25.' },
        cursor: { type: 'string', description: 'The cursor a previous call for the same keyword returned.' },
      },
      required: ['keyword'],
    },
    readOnly: true,
    keyAccess: 'read',
    handler: async (args, ctx, _budget, askForLately) =>
      carrying(pagesLinkingDocument, { ...args, actorId: ctx.actorId }, askForLately),
  },
  {
    name: 'about_workspace',
    description:
      'What the connection\'s instructions say in short, in full: this workspace\'s whole identity — its ref, ' +
      'label, what it is kept for, how many people are in it and every project it covers — and the alayashiki ' +
      'agent guide in full, as a repository\'s AGENTS.md block carries it: what the server does, what that asks ' +
      'of you, and what a shared skill is. How this workspace is used is not in it: that is Home\'s. ' +
      'Call it when the instructions say something was shortened, when a decision needs the projects a workspace ' +
      'covers, or when a line there leaves you unsure. One read, the same answer ' +
      'for every member, and it writes nothing. Home is not in it: read_page({title: "Home"}) reads that. ' +
      REFUSALS,
    inputSchema: { type: 'object', properties: {} },
    readOnly: true,
    keyAccess: 'read',
    handler: async (_args, ctx) => {
      const { readWorkspaceIdentity: identity } = await callAppSync<{ readWorkspaceIdentity: WorkspaceIdentity | null }>(
        identityQuery,
        { actorId: ctx.actorId },
      )
      return {
        identity: identity
          ? {
              workspaceRef: identity.workspaceRef ?? null,
              label: identity.label ?? null,
              purpose: identity.purpose ?? null,
              projectScope: identity.projectScope ?? [],
              describedAt: identity.describedAt ?? null,
              members: identity.members ?? null,
            }
          : null,
        text: aboutText(identity ?? undefined),
      }
    },
  },
  {
    name: 'survey_wiki',
    description:
      'What a reorganisation of this wiki would be proposed from, in one bounded read: page totals by type ' +
      'and status, Home\'s size, the largest pages, pages whose keyword index is still catching up, wanted ' +
      'keywords meant as titles, the most linked of the recently used keywords, recent documents nothing links, ' +
      'and when the guide to the contents last had a comment. Each indicator says what it read (scope), where ' +
      'its value comes from (basis), whether it read all of it (complete) and whether it rests on tallies or an ' +
      'index that can lag or drift (approximate); notMeasured names what it did not or could not measure. It ' +
      'gives no score and no verdict, and writes nothing: use it to propose a structure with reasons when ' +
      'someone asks for the wiki to be reorganised, or when these numbers suggest offering to, and edit only ' +
      'what they agree to. pagesPastBody, the pages whose comments ran past their body, reads a bounded part ' +
      'at a time: when it carries a cursor, pass it back as pastBodyCursor for the rest — that call answers ' +
      'with that indicator alone. starter_pages shows the sample pages a new workspace starts with now, to ' +
      'compare against when members ask. ' +
      REFUSALS,
    inputSchema: {
      type: 'object',
      properties: {
        pastBodyCursor: {
          type: 'string',
          description: 'The cursor of the pagesPastBody indicator, to read on from it. Omit for the whole survey.',
        },
      },
    },
    readOnly: true,
    keyAccess: 'read',
    handler: async (args, ctx) =>
      callAppSync(surveyWikiDocument, {
        actorId: ctx.actorId,
        ...(typeof args.pastBodyCursor === 'string' ? { pastBodyCursor: args.pastBodyCursor } : {}),
      }),
  },
  {
    name: 'starter_pages',
    description:
      'The sample pages a new workspace starts with, as this version of alayashiki bundles them, in English (en) ' +
      'and Japanese (ja): an adaptable example, not this workspace\'s rules. This workspace\'s own Home and ' +
      'pages take precedence over them. Without title it lists each set\'s titles, each with one line on what ' +
      'the page is and its size, and no bodies; with title, one of those titles in either language, it returns ' +
      'that page\'s Markdown. lang chooses the set: English by default, or the language the title belongs to. ' +
      'Use it only when members want to compare their pages with the sample or adopt part of it: propose the ' +
      'change, and edit only what they agree to, with write_page against the revision you read. Nothing here ' +
      'changes any page, and seeding never writes over one. ' +
      REFUSALS,
    inputSchema: {
      type: 'object',
      properties: {
        lang: { type: 'string', enum: [...SUPPORTED_LOCALES], description: 'Which set: en or ja.' },
        title: { type: 'string', description: 'A starter page title, for its Markdown. Omit for the list.' },
      },
    },
    readOnly: true,
    keyAccess: 'read',
    // Served from the text bundled with this function: no data API call, so
    // nothing to grant and nothing written (`starter.ts`).
    handler: async (args) => starterPages(args),
  },
  {
    name: 'list_keywords',
    description:
      'The keywords pages link, with how many pages link each, most recently linked first ' +
      '(which: vocabulary, the default) — or the ones linked that no document has as its title yet ' +
      '(which: wanted), the pages somebody pointed at and nobody wrote. Look here before naming ' +
      'something: a second name for what already has one splits what is known about it in two. ' +
      REFUSALS,
    inputSchema: {
      type: 'object',
      properties: {
        which: { type: 'string', enum: ['vocabulary', 'wanted'], description: 'Defaults to vocabulary.' },
        limit: { type: 'integer', description: 'Up to 100. Defaults to 50.' },
        cursor: { type: 'string', description: 'Cursor from a previous call.' },
      },
    },
    readOnly: true,
    keyAccess: 'read',
    handler: async (args, ctx) => callAppSync(listKeywordsDocument, { ...args, actorId: ctx.actorId }),
  },
  {
    name: 'upload_file',
    description:
      'Add a file to a page: a screenshot, a log, a PDF, anything up to ' +
      `${MAX_PAGE_FILE_BYTES} bytes (25 MiB). This call does not take the bytes. It answers with a fileId, an ` +
      `uploadUrl good for ${FILE_UPLOAD_URL_SECONDS / 60} minutes, and uploadHeaders; send the bytes with an ` +
      'HTTP PUT to uploadUrl carrying every one of those headers exactly as given — Content-Type, ' +
      'Content-Length and If-None-Match: * are in the signature, so other bytes, another size or a second ' +
      "upload are refused. With curl: curl --fail -X PUT -H 'Content-Type: <contentType>' -H " +
      "'If-None-Match: *' --data-binary @<path> '<uploadUrl>' (curl sets Content-Length from the file). " +
      'Then call file_url with the fileId: it confirms the bytes arrived and marks the file ready. ' +
      'sizeBytes is the exact size of the file in bytes; contentType is a media type such as image/png, ' +
      'application/octet-stream when left out. The name is one line, at most ' +
      `${MAX_FILE_NAME_BYTES} bytes, and is what a download is saved as. read_page lists a page's files. ` +
      'Only an administrator can purge a file, one at a time, and that does not reach copies already ' +
      'downloaded or exported: never upload a secret, a credential, or anything that may not stay here. A ' +
      'workspace export carries a file with its bytes and an import brings it back; a file whose bytes were ' +
      'never uploaded is not carried. ' +
      URLS_ARE_NOT_KEPT +
      NAME_ONE +
      REFUSALS +
      STORAGE_RULES,
    inputSchema: {
      type: 'object',
      properties: {
        ...PAGE_REF,
        name: { type: 'string', description: 'The file name a download is saved as. One line.' },
        contentType: { type: 'string', description: 'A media type, type/subtype. Defaults to application/octet-stream.' },
        sizeBytes: { type: 'integer', description: `The exact size in bytes, 1 to ${MAX_PAGE_FILE_BYTES}.` },
      },
      required: ['name', 'sizeBytes'],
    },
    readOnly: false,
    keyAccess: 'write',
    handler: async (args, ctx) => callAppSync(requestFileUploadDocument, { ...args, ...ctx }),
  },
  {
    name: 'file_url',
    description:
      `A download URL for a file, good for ${FILE_DOWNLOAD_URL_SECONDS / 60} minutes, with its name, type and ` +
      'size. The file is served as an attachment under its name: fetch it with curl --fail -o <path> ' +
      "'<url>'. The first call after an upload is also what checks the bytes are there and marks the " +
      'file ready; before they are, it is refused as notFound:, and bytes of a size other than the one ' +
      'declared are refused as invalid:. With a read-only API key nothing is confirmed: a file still pending ' +
      'is refused as forbidden:, and one already ready is served. ' +
      'A file on a deleted page, or one an administrator purged, is gone:. ' +
      'fileIds come from ' +
      'upload_file, from the files read_page lists, and from links in a body. ' +
      URLS_ARE_NOT_KEPT +
      REFUSALS,
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: 'The file, by its id.' },
      },
      required: ['fileId'],
    },
    readOnly: true,
    keyAccess: 'read',
    // Hinted read-only, and its field marks a pending file ready (#163). A
    // read-only key reads files and does not finalize uploads (#322), so it
    // sends `confirmUpload: false` — after the spread and from the key, never
    // from anything an agent passes — and the field writes nothing.
    handler: async (args, ctx, _budget, _askForLately, _credential, readOnlyKey) => {
      const rest = { ...args }
      delete rest.confirmUpload
      return callAppSync(fileUrlDocument, {
        ...rest,
        actorId: ctx.actorId,
        ...(readOnlyKey ? { confirmUpload: false } : {}),
      })
    },
  },
  {
    name: 'purge_file',
    description:
      'Purge one file attached to a page, for good. For an active administrator of this workspace only: anyone ' +
      'else is refused as forbidden:, and so is an API key that is no longer valid. Every stored version of the ' +
      "file's bytes in this deployment's bucket is deleted by its version id, and an empty placeholder is left " +
      'in their place, so nothing can be put there again; once it starts, a file_url request made after that is ' +
      'refused and later exports leave it out. read_page still lists it, with an empty name, purgeState and purgedAt, so who ' +
      'added it and who purged it stay visible. It does not reach: a download already under way or a download ' +
      'URL issued before the purge began or by a file_url request already under way when it began ' +
      `(one lasts ${FILE_DOWNLOAD_URL_SECONDS / 60} minutes, and fetches the ` +
      'bytes until the placeholder replaces them), copies already ' +
      'downloaded, archives already exported, agents and model providers that read it, point-in-time backups ' +
      "of the file's row and its old name, anyone who can change the bucket's policy or administers the AWS " +
      'account, or when AWS physically erases deleted data. It cannot be undone. While an export or an import ' +
      'holds the workspace it is refused. One file per call, by fileId; a deleted page is purged whole, files ' +
      'and all, with purge_page. A call ' +
      'that stops part-way is refused as conflict: and file_url still refuses the file — send the same call again to ' +
      'finish it; one for a file already purged answers versionsDeleted 0. ' +
      REFUSALS +
      'forbidden: is a caller this is not for. ' +
      STORAGE_RULES,
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: 'The file, by its id, from read_page or upload_file.' },
      },
      required: ['fileId'],
    },
    readOnly: false,
    keyAccess: 'write',
    takesCredential: true,
    // The one argument by name, not spread: nothing an agent passes can stand
    // in for the credential the handler supplies.
    handler: async (args, ctx, _budget, _askForLately, credential) =>
      callAppSync(purgePageFileDocument, { fileId: args.fileId, ...ctx, credential }),
  },
  {
    name: 'purge_page',
    description:
      'Purge a deleted page, for good. For an active administrator of this workspace only: anyone else is ' +
      'refused as forbidden:, and so is an API key that is no longer valid. Only a page already deleted: a ' +
      'live one is refused as invalid: — delete it first with delete_page. Every revision loses its title and ' +
      "body, every comment its body, every file on it its bytes (as purge_file does), and the page's title " +
      "goes; who wrote each and when stays. The page's own keyword names — its title and the links of its " +
      'revisions not yet redacted — are taken out where a strong check finds no page linking them and no ' +
      'document titled them; no other name is touched. keywordsKept counts those another page still links or ' +
      'another document is titled, and linkedFrom names up to 25 pages that link them — edit or redact those ' +
      'if they must go too. A name linked only by revisions redacted before the purge can no longer be read ' +
      'from the page, since a redaction keeps no record of what it removed, so the purge cannot find it: its ' +
      'row stays in the keyword table counting no link, shown nowhere, the name still stored (and in ' +
      'point-in-time backups). Redact a page before purging it only if you accept that; otherwise purge it ' +
      'without redacting first. A name whose count is wrong upward stops the call until the recount corrects ' +
      'it. Once it starts, read_page and ' +
      'page_history refuse the page as gone:, and later exports ' +
      'carry it emptied. It does not reach: reads, downloads and download URLs already under way or issued ' +
      'before it began, copies already read by people, agents and model providers, archives already exported ' +
      '— one imported puts everything back, so delete old archives — point-in-time backups of the tables (up ' +
      'to 35 days), logs already written, plain-text mentions in other pages, anyone who administers the AWS ' +
      'account or can change the bucket policy, or when AWS physically erases deleted data. It cannot be ' +
      'undone. While an export or an import holds the workspace it is refused. A call that stops part-way — ' +
      "out of time, or a keyword's tally not settled yet — is refused as conflict: and the page stays " +
      'unreadable: send the same call again to go on; one for a page already purged answers with zeros. ' +
      REFUSALS +
      'forbidden: is a caller this is not for. ' +
      STORAGE_RULES,
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string', description: 'The deleted page, by its id, as page_history or get_updates names it.' },
      },
      required: ['pageId'],
    },
    readOnly: false,
    keyAccess: 'write',
    takesCredential: true,
    // The one argument by name, not spread: nothing an agent passes can stand
    // in for the credential the handler supplies.
    handler: async (args, ctx, _budget, _askForLately, credential) =>
      callAppSync(purgePageDocument, { pageId: args.pageId, ...ctx, credential }),
  },
  {
    name: 'get_updates',
    description:
      'What has changed in this wiki since a cursor, oldest first — what other people and their ' +
      'agents wrote while you worked, deletions included as deleted: true. Titles, snippets and ' +
      'keywords only, so it is cheap: scan it, and open with read_page only what touches your work. ' +
      'Pass back the cursor it returns to hear only what is new since. To start from now rather ' +
      'than from the beginning, take since from list_pages({list: "recent", limit: 1}). Call it ' +
      'again during long work — others write while you do. ' +
      REFUSALS,
    inputSchema: {
      type: 'object',
      properties: {
        since: {
          type: 'string',
          description: 'A cursor from a previous call, or the since of list_pages recent. Omit for the oldest changes.',
        },
        limit: { type: 'integer', description: 'Up to 100. Defaults to 50.' },
      },
    },
    readOnly: true,
    keyAccess: 'read',
    handler: async (args, ctx) => callAppSync(listPageChangesDocument, { ...args, actorId: ctx.actorId }),
  },
]

export const toolByName = new Map(tools.map((tool) => [tool.name, tool]))
