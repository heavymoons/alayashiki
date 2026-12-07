/**
 * Index key builders.
 *
 * Every index key is a real stored field, written by the transaction — never
 * computed at query time. Each index owns its own key attributes: a sparse
 * index drops an item only when *that index's* keys are absent, so one shared
 * `listKey` could not govern several indexes.
 *
 * Every sort key that orders by time ends in the item id. Two objects updated
 * in the same millisecond would otherwise be indistinguishable to a cursor, and
 * one of them would be silently skipped.
 */
import { MAX_NAME_BYTES } from './constants'
import { utf8ByteLength } from './content'
import type { PageStatus, PageType } from './constants'

/** `byWorkspaceUpdated` — the change feed. Tombstones stay in it deliberately. */
export const wsUpdatedPk = (workspaceId: string): string => `WS#${workspaceId}`
export const wsUpdatedSk = (updatedAt: string, objectId: string): string =>
  `${updatedAt}#${objectId}`

/** `byActor` — "what have I worked on recently". Returns revisions; the caller dedupes by object. */
export const actorPk = (workspaceId: string, createdByActorId: string): string =>
  `WS#${workspaceId}#ACTOR#${createdByActorId}`
export const actorSk = (createdAt: string, revisionId: string): string =>
  `${createdAt}#${revisionId}`

/** `byMemberCreated` — a member's own keys. Without it, listing would be a `Scan`. */
export const apiKeyMemberPk = (workspaceId: string, memberId: string): string =>
  `WS#${workspaceId}#MEMBER#${memberId}`
export const apiKeyMemberSk = (createdAt: string, keyId: string): string =>
  `${createdAt}#${keyId}`

/**
 * A member's bookmark of a page (#307): the row's own key, one per member and
 * page, so adding twice is one row and removing needs no lookup.
 */
export const bookmarkKey = (memberId: string, pageId: string): string => `${memberId}#${pageId}`

/** `byMemberCreated` on `Bookmark` — one member's bookmarks, newest first. */
export const bookmarkMemberPk = (workspaceId: string, memberId: string): string =>
  `WS#${workspaceId}#MEMBER#${memberId}`
export const bookmarkMemberSk = (createdAt: string, pageId: string): string => `${createdAt}#${pageId}`

/**
 * `byKeyId` — locates the row to revoke. Scoped, because revocation happens
 * after authentication: the workspace is already known, and scoping stops a
 * member of one workspace revoking another's key by id.
 */
export const apiKeyIdPk = (workspaceId: string, keyId: string): string =>
  `WS#${workspaceId}#KEY#${keyId}`

/**
 * The normalized form of a display name: trimmed, NFKC, case-folded.
 *
 * The original Unicode display value is preserved separately on `Object.title`
 * and round-trips unchanged. Case folding is deliberately locale-independent —
 * a locale-sensitive fold would make the same name key differently depending on
 * who wrote it.
 */
export const normalizeName = (value: string): string => value.normalize('NFKC').trim().toLowerCase()

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

/**
 * `PageRevision`, `PageKeyword` and `Comment` are keyed by workspace and page
 * together, the same shape as `workspaceObjectId`.
 */
export const workspacePageId = (workspaceId: string, pageId: string): string =>
  `${workspaceId}#${pageId}`

/**
 * `PageName` — what a name resolves to, exactly.
 *
 * A document's name is its normalised title and an issue's is its number. Both
 * live in one table, under different prefixes, so that "is this name taken" is
 * one conditional write against the base table, which an index cannot answer.
 */
export const documentName = (normalizedTitle: string): string => `t:${normalizedTitle}`
export const issueName = (issueNumber: number): string => `n:${issueNumber}`

/**
 * The keyword a `#12` reference is indexed under.
 *
 * Reserved: a document may not take a title that normalises to one, or `[[#12]]`
 * and `#12` would be two names for two different pages.
 */
export const issueKeyword = (issueNumber: number): string => `#${issueNumber}`
export const ISSUE_KEYWORD = /^#[0-9]+$/

/**
 * What a title may not carry: the control characters (Unicode `Cc`, which
 * takes in CR, LF and tab) and the two separators that end a line without
 * being one of them, U+2028 and U+2029.
 */
const TITLE_BREAKS = /[\p{Cc}\u2028\u2029]/u

/**
 * Whether a string a member or an admin typed would break a line, or hide what
 * follows it, where it is printed. The one rule for a page title, the
 * workspace label and the project names (#113); `oneLine` in content.ts folds
 * the same set at render time.
 */
export const breaksLine = (text: string): boolean => TITLE_BREAKS.test(text)

/**
 * What is wrong with a title, as a kind rather than a sentence, or undefined
 * when nothing is.
 *
 * `titleProblem` turns it into the English the server refuses with; the web UI
 * turns it into the reader's own language (#155). One check, so the two can
 * never disagree about which titles are refused.
 */
export type TitleIssue =
  | { kind: 'tooLong'; bytes: number; max: number }
  | { kind: 'lineBreak' }
  | { kind: 'empty' }
  | { kind: 'tooLongNormalised'; bytes: number; max: number }
  | { kind: 'issueLike' }

export const titleIssue = (type: PageType, title: string): TitleIssue | undefined => {
  // The raw title is what the page and its revision store, so it is held to the
  // limit too, not only what it normalises to (#118 §8-16).
  if (utf8ByteLength(title) > MAX_NAME_BYTES) return { kind: 'tooLong', bytes: utf8ByteLength(title), max: MAX_NAME_BYTES }
  // A title is one line. It is printed into every connection's instructions and
  // into the hook's output, one per row, and a line break inside one is a
  // heading somebody else wrote in the middle of the server's text (#113).
  if (breaksLine(title)) return { kind: 'lineBreak' }
  const normalized = normalizeName(title)
  if (normalized === '') return { kind: 'empty' }
  if (utf8ByteLength(normalized) > MAX_NAME_BYTES) {
    return { kind: 'tooLongNormalised', bytes: utf8ByteLength(normalized), max: MAX_NAME_BYTES }
  }
  if (type === 'document' && ISSUE_KEYWORD.test(normalized)) return { kind: 'issueLike' }
  return undefined
}

/**
 * Why a page may not have this title, or undefined when it may.
 *
 * One rule for the live write (`validateTitle`) and for an archive's verifier,
 * so that a title the writers refuse cannot be carried in by an import — an
 * empty one would be an empty sort key for `byTitle` and fail the page row.
 */
export const titleProblem = (type: PageType, title: string): string | undefined => {
  const issue = titleIssue(type, title)
  switch (issue?.kind) {
    case undefined:
      return undefined
    case 'tooLong':
      return `a title may be at most ${issue.max} bytes; this one is ${issue.bytes}`
    case 'lineBreak':
      return 'a title is one line: it may not contain a line break, a tab or another control character'
    case 'empty':
      return 'a page needs a title'
    case 'tooLongNormalised':
      return `a title may be at most ${issue.max} bytes once normalised; this one is ${issue.bytes}`
    case 'issueLike':
      return `"${title}" is how an issue is referred to, so no document may be called it`
  }
}

/** `byTypeStatus` — open issues newest first, documents nobody has touched oldest first. Stripped on delete. */
export const pageTypeStatusPk = (workspaceId: string, type: PageType, status: PageStatus): string =>
  `WS#${workspaceId}#TYPE#${type}#STATUS#${status}`
export const pageTypeStatusSk = (updatedAt: string, pageId: string): string =>
  `${updatedAt}#${pageId}`

/**
 * `byTypeActive` — the pages of a type and status, most recently active first
 * (#266). Active means created, given a new body, or marked useful; a status
 * change, a comment or a read does not count.
 *
 * Its partition is `typeStatusPk` itself rather than a key of its own: the two
 * indexes must hold exactly the same pages in the same partitions, and sharing
 * the attribute makes that true by construction — a status change moves the
 * page in both, and a deletion, which strips `typeStatusPk` (and this sort
 * key with it), takes it out of both. Only the sort key is this index's own,
 * and a page without it (written before #266, until the sweep fills it in) is
 * simply not here yet — which is why the `active` list reads `byTypeStatus`
 * until the sweep says none is left (`ACTIVE_ORDER_FILLED`).
 */
export const pageTypeActiveSk = (lastActiveAt: string, pageId: string): string =>
  `${lastActiveAt}#${pageId}`

/** `byTitle` — prefix search within a type. Sort key is `normalizedTitle` itself. Stripped on delete. */
export const pageTitlePk = (workspaceId: string, type: PageType): string =>
  `WS#${workspaceId}#TYPE#${type}`

/**
 * `bySize` — the longest pages. Zero-padded to seven digits, which covers the
 * 384 KiB a body may have with a digit to spare, so the bytes sort as numbers.
 * Stripped on delete.
 */
export const pageSizePk = (workspaceId: string): string => `WS#${workspaceId}#SIZE`
export const pageSizeSk = (contentBytes: number, pageId: string): string =>
  `${String(contentBytes).padStart(7, '0')}#${pageId}`

/**
 * `byIndexPending` — pages whose keyword rows have not caught up with their
 * current revision.
 *
 * Sparse, like `byPending`: the keys are written by the transaction that
 * commits a revision and removed by the batch that finishes indexing it, so the
 * index holds exactly the pages somebody still owes that work.
 */
export const indexPendingPk = (workspaceId: string): string => `WS#${workspaceId}#INDEX_PENDING`
export const indexPendingSk = (pendingSince: string, pageId: string): string =>
  `${pendingSince}#${pageId}`

/**
 * `byKeyword` — the posting list.
 *
 * Ordered by when the page declared the keyword, which does not change while
 * the declaration stands. That is what lets an edit write only the keywords it
 * added and removed, rather than every row the page has.
 */
export const keywordPk = (workspaceId: string, keyword: string): string =>
  `WS#${workspaceId}#KW#${keyword}`
export const linkedSk = (linkedAt: string, pageId: string): string => `${linkedAt}#${pageId}`

/** A page's thread, in the order it happened. The base table's own sort key. */
export const commentSk = (createdAt: string, commentId: string): string =>
  `${createdAt}#${commentId}`

/** The `commentId` a `commentSk` ends with: an ISO time has no `#` in it, so it follows the last one. */
export const commentIdOfSk = (sk: string): string => sk.slice(sk.lastIndexOf('#') + 1)

/**
 * `byPageActive` — the comments still worth reading.
 *
 * Present only while a comment is active, and removed when it is hidden, so a
 * page opens with its live discussion without reading past the settled one.
 */
export const activeCommentPk = (workspaceId: string, pageId: string): string =>
  `WS#${workspaceId}#PAGE#${pageId}`

/** `KeywordStat.byRecentUse` — the vocabulary. Present while anything links the keyword. */
export const vocabularyPk = (workspaceId: string): string => `WS#${workspaceId}#VOCAB`

/**
 * `KeywordStat.byWanted` — keywords linked and not written up.
 *
 * Present only while the count is above zero and no document has that title.
 */
export const wantedPk = (workspaceId: string): string => `WS#${workspaceId}#WANTED`

/** Both `KeywordStat` indexes order by the last time anything linked the keyword. */
export const keywordStatSk = (lastLinkedAt: string, keyword: string): string =>
  `${lastLinkedAt}#${keyword}`
