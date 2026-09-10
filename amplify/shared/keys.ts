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
import { DUE_AT_SENTINEL } from './constants'
import type { BlobState, ObjectKind, TaskStatus } from './constants'

/**
 * `ObjectRevision` and `ObjectBlob` are keyed by workspace and object together:
 * history is workspace-scoped, and so is what history's bytes are called.
 */
export const workspaceObjectId = (workspaceId: string, objectId: string): string =>
  `${workspaceId}#${objectId}`

/**
 * `byStateReserved` — the reservations collection has still to settle.
 *
 * Sparse, and that is the point: the key is stripped when a row goes `live`, so
 * the index holds exactly the rows nobody has finished with. A `reaping` row
 * keeps its key, because a collection that died halfway has to be found again —
 * a claim with its bytes still in the bucket is the one state that must not be
 * forgotten.
 */
export const blobStatePk = (workspaceId: string, state: BlobState): string =>
  `WS#${workspaceId}#BLOB#${state}`

/**
 * `byExpiry` — the bytes that have a day to go away on.
 *
 * One partition for the whole workspace, sorted by the deadline itself, so the
 * sweep asks "what is due" and reads only that. Sparse like its neighbour:
 * permanent bytes never carry the key, so they are not merely skipped by the
 * sweep — they are not in front of it.
 *
 * A single partition is right here precisely because it is small. What it holds
 * is one row per unexpired ephemeral upload, which is a working set rather than
 * a history: rows leave it as they are collected.
 */
export const blobExpiryPk = (workspaceId: string): string => `WS#${workspaceId}#BLOB#EXPIRING`

/**
 * `byPending` — files made for an upload that has not arrived.
 *
 * One partition for the workspace, sorted by the moment each stops being worth
 * waiting for. Sparse, and small by nature: a row leaves it the moment the
 * upload commits, and the ones that stay are collected.
 */
export const pendingPk = (workspaceId: string): string => `WS#${workspaceId}#PENDING`

/**
 * The partition every unfinished cleanup job is in.
 *
 * Not an index key — the base table's own partition, so that "is there an open
 * job" can be read strongly consistently. An index would be cheaper and could
 * not answer it: the question is about absence, and an index that has not
 * caught up says nothing about that.
 */
export const cleanupOpenPk = (workspaceId: string): string => `WS#${workspaceId}#CLEANUP`

/** `byWorkspaceUpdated` — the change feed. Tombstones stay in it deliberately. */
export const wsUpdatedPk = (workspaceId: string): string => `WS#${workspaceId}`
export const wsUpdatedSk = (updatedAt: string, objectId: string): string =>
  `${updatedAt}#${objectId}`

/** `byKindUpdated` — a listing. Its keys are stripped on delete. */
export const kindUpdatedPk = (workspaceId: string, kind: ObjectKind): string =>
  `WS#${workspaceId}#KIND#${kind}`
export const kindUpdatedSk = (updatedAt: string, objectId: string): string =>
  `${updatedAt}#${objectId}`

/** `byKindTitle` — prefix search. Sort key is the normalized title itself. */
export const kindTitlePk = (workspaceId: string, kind: ObjectKind): string =>
  `WS#${workspaceId}#KIND#${kind}`

/** `byStatusDue` — undated tasks sort under the sentinel rather than leaving the index. */
export const statusDuePk = (workspaceId: string, status: TaskStatus): string =>
  `WS#${workspaceId}#STATUS#${status}`

/**
 * Creation time and position come before the id, so that undated tasks have an
 * order at all.
 *
 * The date comes first and is compared as bytes, which orders by day only
 * because every due date is the same length. That is what `validateDueAt`
 * exists for; before it, one value a character longer put the whole partition
 * in an order nobody chose. While the migration runs, both forms are in the
 * index at once — `2026-09-02#…` beside `2026-09-02T00:00:00.000Z#…` — and
 * they interleave harmlessly, because the two differ only after the ten
 * characters that decide which day it is.
 *
 * Ids are random (`randomUUID`, v4), so a key of `sentinel#objectId` sorts every
 * undated task — which is every captured one — in an order nobody chose. An
 * inbox listed that way cannot show what has been waiting longest, which is the
 * only thing an inbox is for.
 *
 * `seq` is the item's position within the write that created it, because one
 * capture is one transaction and therefore shares a single `createdAt`: without
 * it, a batch falls back to id order. Giving each item a fabricated millisecond
 * instead would encode the order by lying about when they happened.
 */
export const statusDueSk = (
  dueAt: string | null | undefined,
  createdAt: string,
  seq: number,
  objectId: string,
): string =>
  `${dueAt ?? DUE_AT_SENTINEL}#${createdAt}#${String(seq).padStart(2, '0')}#${objectId}`

/**
 * `byParentName` — the directory listing.
 *
 * The root has no parent and therefore no key in this index: giving it one
 * would put the root into its own children listing. There is no `ROOT`
 * sentinel stored anywhere.
 */
export const parentNamePk = (workspaceId: string, parentObjectId: string): string =>
  `WS#${workspaceId}#PARENT#${parentObjectId}`
export const parentNameSk = (normalizedName: string, objectId: string): string =>
  `${normalizedName}#${objectId}`

/** `byTag` — every remaining tag row's sort key is rewritten on every write. */
export const tagPk = (workspaceId: string, tag: string): string => `WS#${workspaceId}#TAG#${tag}`
export const tagSk = (updatedAt: string, objectId: string): string => `${updatedAt}#${objectId}`

/**
 * `FindingCurrent` — which findings are current about one thing, exactly.
 *
 * Not an index key: the base table's own partition, so that "what is current
 * under this anchor, of this type, about this subject" can be read strongly
 * consistently. `record_finding` used to answer it from `byTag` — one
 * eventually consistent page per anchor, cut to fifty — which failed twice
 * over. Fifty newer findings about something else pushed the real predecessor
 * out of reach, and a finding written moments earlier might not be in the index
 * at all. Neither is a question an index can be asked, because both are
 * questions about *absence*, and an index that has not caught up says nothing
 * about that.
 *
 * One row per `(anchor, type, subject, objectId)`, and children rather than one
 * row per key because **several current findings may legitimately share one
 * `(anchor, type, subject)`**: a finding about `[A]` and one about `[A, B]` do
 * not retire each other even when their subject is the same, since a finding
 * about one thing is not replaced by one about that thing and another. A single
 * row per key would contradict that rule rather than record it.
 *
 * Retirement is then the intersection of the object ids under each of the new
 * finding's anchors: an object appears in every one of those partitions exactly
 * when its anchors cover all of them, which is the `⊇` rule stated as a set
 * operation rather than re-derived from tags.
 *
 * A finding carrying no subject is filed under the empty one. Those predate the
 * field and are never retired automatically — the reply names them and the
 * caller decides — and they need a partition of their own for the reply to be
 * able to name them at all.
 *
 * **The anchor's length is in the key, and that is not decoration.** Every other
 * composite key here joins components that cannot contain `#` — ISO timestamps,
 * uuids, a zero-padded ordinal — while an anchor is a tag and a `url:` tag may
 * hold anything. Without the length, `anchor="a"` with `subject="research#b"`
 * and `anchor="a#research"` with `subject="b"` are the same string, and one
 * finding would retire another it has nothing to do with. The length makes the
 * split unique, which is what a key made of two free-form strings has to buy
 * somehow.
 *
 * Both parts are taken **as they are stored** — `normalizeTags` for the anchor,
 * `normalizeTagValue` for the subject — never as somebody typed them.
 */
export const findingCurrentPk = (
  workspaceId: string,
  anchor: string,
  type: string,
  subject: string,
): string => `WS#${workspaceId}#FINDING#${type}#${anchor.length}#${anchor}#${subject}`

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

/** Machine-maintained tag namespaces. They count against the same 40-tag budget. */
export const participantTag = (memberId: string): string => `userId:${memberId}`
export const addressedTag = (memberId: string): string => `user:${memberId}`
export const linkTag = (objectId: string): string => `objectId:${objectId}`

/**
 * Who finished a task, as against `user:`, who owes one.
 *
 * One tag said both until now, and the two answers it gave were both wrong.
 * Released on completion, the record of who did the work went with it; left in
 * place, the task stayed in its holder's `list_tasks(mine: true)` forever. A
 * namespace of its own is what lets a finished task be found by who finished
 * it while driving neither the owed query nor the offer to agents — both of
 * which read `user:`.
 */
export const finishedByTag = (memberId: string): string => `finishedBy:${memberId}`
