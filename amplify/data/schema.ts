import { a, type ClientSchema } from '@aws-amplify/data-schema'

import {
  AUDIT_ACTIONS,
  COMMENT_KINDS,
  PAGE_FILE_STATUSES,
  PAGE_STATUSES,
  PAGE_TYPES,
  TRANSFER_KINDS,
  TRANSFER_PHASES,
} from '../shared/constants'

// Both handlers and resource rules accept the same function reference type.
type FunctionRef = Exclude<Parameters<typeof a.handler.function>[0], string>
export type SchemaFunctions = { readonly [K in 'apiKeys' | 'bootstrap' | 'members' | 'bookmarks' | 'mcp' | 'objects' | 'preferences' | 'viewer' | 'webhooks' | 'workspace']: FunctionRef }

/**
 * The first slice schema.
 *
 * Two rules govern everything below.
 *
 * **Every model disables every generated operation.** Authorization rules do
 * not stop a generated mutation from bypassing the transaction — a member is
 * authorized, and the write lands directly. Left enabled they permit exactly
 * what the design forbids: hard-deleting an Object past its tombstone, editing
 * an `ObjectRevision` and destroying immutable history, writing a facet that no
 * longer agrees with its Object, or self-declaring an `ApiKey` or a `Member`.
 * Generated *queries* go too, because Amplify's group authorization reads the
 * `cognito:groups` claim and cannot consult `Member.status` — so a generated
 * `listObjects` would keep answering a banned member's pre-ban token. The
 * entire API surface is custom operations backed by Lambda, which is the only
 * arrangement in which "every request resolves a Member" is true.
 *
 * **Every index key is a real stored field**, written by the transaction
 * Lambda. Each index owns its own key attributes: a sparse index drops an item
 * only when that index's keys are absent, so one shared `listKey` could not
 * govern several indexes.
 */

export const buildSchema = (fn: SchemaFunctions) =>
  a
  .schema({


    /** A deployment serves one workspace. `adminCount` and `treeVersion` are transaction conditions, not statistics. */
    Workspace: a
      .model({
        workspaceId: a.id().required(),
        /**
         * What actually names this deployment.
         *
         * `workspaceId` is a compiled-in constant, so every alayashiki calls
         * itself the same thing and nothing tells two of them apart — which is
         * how a cursor from one comes to be accepted by another. Generated
         * once and never changed; machines use this, people use `label`.
         */
        workspaceRef: a.string(),
        /** A display name an admin sets. May change; machines use `workspaceRef`. */
        label: a.string(),
        /** Who reads this workspace. Not derivable from `projectScope`. */
        purpose: a.enum(['project', 'organization', 'personal']),
        /** The projects whose work belongs here. Empty means all work. */
        projectScope: a.string().array(),
        describedBy: a.string(),
        /** Absent means nobody has said what this workspace is for. */
        describedAt: a.string(),
        // Decremented inside the same transaction as a demotion or ban, conditioned
        // on staying above one. Reading the count and then demoting lets two admins
        // demote each other simultaneously and leave the workspace with none.
        adminCount: a.integer().required(),
        // CAS'd by every structural mutation of the tree. An ancestor walk alone
        // lets A and B move under each other concurrently and form a cycle.
        treeVersion: a.integer().required(),
        /**
         * A transfer hold: an export or import has a copy of this workspace's
         * content in the bucket, and no purge may start until it is released.
         *
         * An archive sits under `exports/` or `imports/`, where neither the
         * purge worker nor the sweep looks, so a purge that ran beside one
         * would destroy every byte the deployment tracks and leave the copy.
         * Checking for a transfer before the purge is a TOCTOU; the hold has
         * to be a condition inside the purge's own transaction.
         *
         * **Why on this row.** It is the one row both sides can condition on.
         * `treeVersion` and `adminCount` are already transaction conditions
         * here, a live file's purge already updates this row for
         * `treeVersion`, and a tombstone's purge checks it. So taking a hold
         * (`attribute_not_exists(transferId)`) and requesting a purge
         * (`attribute_not_exists(transferId)` on the same item) are serialised
         * by DynamoDB itself: whichever commits first, the other sees it.
         *
         * All four are present together or absent together, and only
         * `amplify/functions/shared/transfer.ts` writes them. `transferPhase`
         * is where a restart learns what it was doing — not the archive, which
         * is what the last phase deletes.
         */
        transferKind: a.enum([...TRANSFER_KINDS]),
        /** The export or import holding it. Every phase move and the release are conditioned on it. */
        transferId: a.string(),
        /** When the hold was taken, so a forgotten one can be told from a running one. */
        transferSince: a.string(),
        /**
         * How long the invocation that is writing the archive claims to be
         * writing it.
         *
         * A write into the bucket and a move of the phase are not one act, so a
         * `delete` that moved the phase while a copy was in flight would empty
         * the prefix, release the hold, and let those bytes land unheld — the
         * one copy a purge would then never find. Every invocation sets this
         * before its first write, and the moves that take the transfer over
         * refuse while it runs. `TRANSFER_LEASE_MS` outlasts a Lambda, so it is
         * taken once rather than renewed.
         */
        transferLeaseUntil: a.string(),
        /**
         * Which invocation that claim belongs to.
         *
         * Two invocations of one transfer — a retry beside the original, a
         * person invoking twice — would otherwise both take the lease and
         * write: the compare-and-swap on the archive's own progress file only
         * catches the second of them after both have written files, leaving a
         * manifest that describes one of them and files from the other. The
         * owner is what makes the lease exclusive, and what lets an invocation
         * that returns hand it straight back instead of leaving the next one to
         * wait the whole window out.
         */
        transferLeaseOwner: a.string(),
        transferPhase: a.enum([...TRANSFER_PHASES]),
        createdAt: a.string().required(),
      })
      .identifier(['workspaceId'])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * The authoritative membership boundary. Every authenticated request — web
     * UI and MCP handler alike — resolves this row strongly-consistently and
     * requires `status = "active"`. The token's claims are never the authority,
     * or a ban would wait on token expiry.
     */
    Member: a
      .model({
        workspaceId: a.id().required(),
        memberId: a.id().required(),
        cognitoSub: a.string().required(),
        role: a.enum(['admin', 'member']),
        status: a.enum(['active', 'banned']),
        email: a.string(),
        displayName: a.string(),
        /** The reader's own choice of UI language. Absent means they never chose. */
        locale: a.string(),
        createdAt: a.string().required(),
        updatedAt: a.string().required(),
      })
      .identifier(['workspaceId', 'memberId'])
      .secondaryIndexes((index) => [
        // Not workspace-partitioned: a person is one Cognito identity and may hold
        // membership in more than one workspace. Prefixing the partition with the
        // workspace would make "which workspaces is this person in?" unanswerable.
        index('cognitoSub').sortKeys(['workspaceId']).name('byCognitoSub').queryField(null),
      ])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Keyed by the token hash so authentication is a strongly-consistent
     * `GetItem` with no index hop. Not workspace-partitioned: authentication
     * resolves the workspace *from* the token, so demanding the workspace to
     * find the credential that reveals it is circular.
     */
    ApiKey: a
      .model({
        tokenHash: a.id().required(),
        keyId: a.string().required(),
        workspaceId: a.string().required(),
        memberId: a.string().required(),
        agentLabel: a.string(),
        createdAt: a.string().required(),
        expiresAt: a.string(),
        revokedAt: a.string(),
        lastUsedAt: a.string(),
        /**
         * A key that may only read (#322). Absent on keys issued before it
         * existed, and absent reads as false: those keep the access they had.
         */
        readOnly: a.boolean(),
        apiKeyMemberPk: a.string(),
        apiKeyMemberSk: a.string(),
        /** Scoped, unlike `tokenHash`: revocation happens after authentication, so the workspace is known. */
        apiKeyIdPk: a.string(),
      })
      .identifier(['tokenHash'])
      .secondaryIndexes((index) => [
        index('apiKeyMemberPk')
          .sortKeys(['apiKeyMemberSk'])
          .name('byMemberCreated')
          .queryField(null),
        index('apiKeyIdPk').name('byKeyId').queryField(null),
      ])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * A deployment singleton, older than any workspace, and the reason the
     * first administrator is *claimed* rather than observed: two simultaneous
     * first claims would both read nothing and both become administrators.
     *
     * `claimWorkspace` writes it `completed`, in the transaction that creates
     * the workspace and its first admin, and `completed` closes it for good.
     * `reserved`, `claimedBy`, `claimedAt` and `expiresAt` are what the
     * sign-up triggers before #114 wrote; a reservation stranded by them is
     * taken over.
     */
    Bootstrap: a
      .model({
        pk: a.id().required(),
        state: a.enum(['reserved', 'completed']),
        /** The Cognito subject that completed the claim, and when. */
        completedBy: a.string(),
        completedAt: a.string(),
        /** Before #114 only: the user name that held a reservation. */
        claimedBy: a.string(),
        claimedAt: a.string(),
        /** Before #114 only: when that reservation lapsed. */
        expiresAt: a.string(),
      })
      .identifier(['pk'])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /** Unused since #114 (`approveMember` writes the `Member` row itself); kept so a deploy does not delete its table. */
    Approval: a
      .model({
        workspaceId: a.id().required(),
        /** The Cognito user name, which is what the trigger receives. */
        username: a.id().required(),
        approvedByActorId: a.string().required(),
        approvedAt: a.string().required(),
      })
      .identifier(['workspaceId', 'username'])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * That content was destroyed, who asked, and when.
     *
     * A purge is the one act in this system that takes something out of history
     * rather than adding to it, and the record of it is what keeps that honest:
     * "the past cannot be quietly rewritten" survives destroying content only
     * while the destruction itself is written down where it cannot be
     * destroyed. Nothing purges the purges.
     *
     * The shape follows `MembershipEvent`, which answers the same kind of
     * question about who was let in, and it is read the same way: `listAuditEvents`
     * is the mirror of `listMembershipEvents`, and `/admin/audit` shows both.
     * The purge request and a redaction (#231) are its writers — the
     * redaction's row in the same transaction as what it empties, counts and
     * never contents — while a deletion is a tombstone, and the revision that
     * carries it already records who and when.
     *
     * **Nothing in this system deletes a row here.** The purge worker walks an
     * object's revisions, its tags, its blobs and its artifacts; it never
     * reaches this table, and the function that reads it holds `grantReadData`
     * rather than a write grant, so "nothing purges the purges" is an IAM fact
     * and not only the absence of a caller.
     */
    AuditEvent: a
      .model({
        workspaceId: a.id().required(),
        /** `{occurredAt}#{eventId}`, so one workspace's record reads in order. */
        eventSk: a.id().required(),
        eventId: a.string().required(),
        occurredAt: a.string().required(),
        /** Never taken from the arguments — see "Audit fields cannot be supplied by the caller". */
        actorId: a.string().required(),
        action: a.enum([...AUDIT_ACTIONS]),
        /** What was acted on, and the job that carried it out. */
        objectId: a.string(),
        jobId: a.string(),
        /** What the actor said the reason was, where anything said it. */
        note: a.string(),
      })
      .identifier(['workspaceId', 'eventSk'])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    MembershipEvent: a
      .model({
        workspaceId: a.id().required(),
        /** `{occurredAt}#{eventId}`. */
        eventSk: a.id().required(),
        eventId: a.string().required(),
        occurredAt: a.string().required(),
        actorId: a.string().required(),
        targetMemberId: a.string().required(),
        action: a.enum(['approve', 'promote', 'demote', 'ban', 'unban']),
      })
      .identifier(['workspaceId', 'eventSk'])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * One page, one row: what it is, whether it is still to be read or done,
     * and which revision is current.
     *
     * The wiki's record, replacing `Object` and its facets (#117, keys in
     * #118). Nothing reaches it through a tool yet: the old surface and the new
     * one may not be exposed side by side (Requirements R1), so these tables are
     * written and read by `amplify/functions/shared/pages.ts` alone until the
     * surface is switched over.
     */
    Page: a
      .model({
        workspaceId: a.id().required(),
        pageId: a.id().required(),
        type: a.enum([...PAGE_TYPES]),
        status: a.enum([...PAGE_STATUSES]),
        /** Original Unicode, round-tripped unchanged. */
        title: a.string().required(),
        /** NFKC, trimmed, case-folded. A document's identity, and `byTitle`'s sort key. */
        normalizedTitle: a.string(),
        /** An issue's number. Kept if the page later becomes a document, since numbers are never reused. */
        issueNumber: a.integer(),
        currentRevisionId: a.string(),
        /**
         * The revision the keyword rows were last brought up to.
         *
         * Equal to `currentRevisionId` once the catch-up after a write has
         * finished. Until then the page is in `byIndexPending`, and a search
         * may see the keywords of an earlier revision — retrieval may be
         * approximate; nothing that decides anything reads these rows.
         */
        indexedRevisionId: a.string(),
        snippet: a.string(),
        contentBytes: a.integer(),
        /**
         * The current revision's keywords, a cache like `snippet`.
         *
         * Written by the same transaction as `currentRevisionId`, which is what
         * makes it the target the catch-up works towards. `PageKeyword` is the
         * index; this is never read to answer which pages carry a keyword.
         */
        keywords: a.string().array(),
        /** Comments, not counting events. */
        commentCount: a.integer(),
        /** Of those, the ones not hidden. A page opens with these and the difference as a number. */
        activeCommentCount: a.integer(),
        createdByActorId: a.string(),
        lastEditedByActorId: a.string(),
        createdAt: a.string().required(),
        updatedAt: a.string().required(),
        deletedAt: a.string(),
        /**
         * An administrator's purge of this deleted page (#231): `purging` from
         * the transaction that marks it — which also empties `title` and
         * removes `normalizedTitle` — and `purged` once every revision,
         * comment, file and keyword name is verified emptied. Never removed.
         * Every write is conditioned on its absence, and from the mark on
         * `readPage` and `pageHistory` refuse the page as `gone:`.
         */
        purgeState: a.string(),
        purgeStartedAt: a.string(),
        purgedAt: a.string(),
        purgedByActorId: a.string(),
        /**
         * The keyword names this page's purge has taken out of its text — its
         * title, and the links of the revisions the purge empties — and not
         * yet settled in `KeywordStat` (#231): a string set, added to in the
         * same transaction that empties the text that held them, and moved
         * whole into `purgeSettling` when a round of settling starts. Names
         * added meanwhile wait here for the next round; a name whose tally
         * has not settled is put back here by the round. Only a purge writes
         * it: a redaction keeps no record of what it removed, so a name only
         * a redacted revision linked is not here, and its row stays.
         * Read by the purge alone, never returned by any reader nor exported
         * (`archivePageOf` builds a page field by field) — while it is there,
         * copies of it are in this table's indexes too, which is part of what
         * a purge cannot reach until it completes.
         */
        purgeKeywords: a.string().array(),
        /** How many keyword names the purge kept, because another page links them or another document is titled them. */
        purgeKeywordsKept: a.integer(),
        /** Up to 25 of the pages that link a name the purge kept: a string set of page ids. */
        purgeLinkedFrom: a.string().array(),
        /**
         * A round of the purge's keyword settling, in progress (#231,
         * `settleKeywords` in page-purge.ts): the names it is deciding, a
         * string set moved from `purgeKeywords` when it starts. A name found
         * linked by another page leaves it as it is decided; the rest are
         * decided when the round ends, which removes every round attribute.
         * Like `purgeKeywords`, read by the purge alone, never returned by
         * any reader nor exported.
         */
        purgeSettling: a.string().array(),
        /** Which round `purgeSettling` belongs to: an id, so a call that fell behind cannot write into a later round. */
        purgeRound: a.string(),
        /** That every delete of the round has been made: the scan of the links starts only after. */
        purgeDeletesDone: a.boolean(),
        /**
         * Where the round's consistent scan of `PageKeyword` goes on from: the
         * last page's `LastEvaluatedKey`, as JSON. It holds a key of that
         * table — another page's id and a keyword name it links — so it is
         * removed when the round ends; never returned by any reader nor
         * exported.
         */
        purgeScanCursor: a.string(),
        /** That the round's scan reached the end of `PageKeyword`, or had no name left to look for. */
        purgeScanDone: a.boolean(),
        /**
         * When something in this page's history was last redacted (#231). Set
         * in the redaction's own transaction; a read of the history that sees
         * it checks what an index offered against the table before returning it.
         */
        historyRedactedAt: a.string(),
        /**
         * When one of this page's files was last marked for purge (#231). Set
         * in the mark's own transaction; a listing of the page's files that
         * sees it reads each listed row again from the table before showing
         * its name.
         */
        filesPurgedAt: a.string(),
        // The change feed. Survives deletion, as the object feed does.
        wsUpdatedPk: a.string(),
        wsUpdatedSk: a.string(),
        // Listing keys, each owned by its index and stripped on delete.
        typeStatusPk: a.string(),
        typeStatusSk: a.string(),
        /**
         * When the page was last active (#266): created, given a new body, or
         * marked useful by a member or an agent (`markPageUseful`). A status
         * change, a comment, a redaction and a read do not move it, which is
         * what sets it apart from `updatedAt`. Kept on a deleted page as what
         * it was; a page written before #266 is given its `updatedAt` by the
         * sweep, the best estimate there is.
         */
        lastActiveAt: a.string(),
        /** `byTypeActive`'s sort key, `lastActiveAt#pageId`. Stripped on delete; its partition is `typeStatusPk`. */
        typeActiveSk: a.string(),
        titlePk: a.string(),
        sizePk: a.string(),
        sizeSk: a.string(),
        /** When the keyword rows first fell behind, and `byIndexPending`'s keys. Removed when they catch up. */
        pendingSince: a.string(),
        indexPendingPk: a.string(),
        indexPendingSk: a.string(),
        /**
         * How many transactions have written this row: one more for every
         * create, edit, status change, comment, hide, restore, delete and
         * redaction, and for each of a purge's transactions that mark the page
         * or empty its rows (#231); nothing for the keyword catch-up. Absent
         * counts as zero.
         *
         * The export reads the page before and after its revisions and
         * comments, and keeps what it read only when the two counts agree
         * (#124 §2) — the one thing on the row that a hide followed by a
         * restore cannot leave as it found it.
         */
        writeCount: a.integer(),
      })
      .identifier(['workspaceId', 'pageId'])
      .secondaryIndexes((index) => [
        index('wsUpdatedPk').sortKeys(['wsUpdatedSk']).name('byWorkspaceUpdated').queryField(null),
        index('typeStatusPk').sortKeys(['typeStatusSk']).name('byTypeStatus').queryField(null),
        index('typeStatusPk').sortKeys(['typeActiveSk']).name('byTypeActive').queryField(null),
        index('titlePk').sortKeys(['normalizedTitle']).name('byTitle').queryField(null),
        index('sizePk').sortKeys(['sizeSk']).name('bySize').queryField(null),
        index('indexPendingPk').sortKeys(['indexPendingSk']).name('byIndexPending').queryField(null),
      ])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * What a name resolves to — the authority on identity.
     *
     * `t:{normalizedTitle}` for a document and `n:{issueNumber}` for an issue,
     * each naming a `pageId`. Uniqueness is a conditional write on this base
     * table, which no index can give. Kept apart from `Page` so that renaming a
     * document or turning an issue into one moves a name and keeps the page:
     * its id, its history and its comments.
     *
     * A deleted document's title row goes, so the title can be used again. An
     * issue's number row stays, because numbers are never reused.
     */
    PageName: a
      .model({
        workspaceId: a.id().required(),
        name: a.id().required(),
        pageId: a.string().required(),
        createdAt: a.string().required(),
      })
      .identifier(['workspaceId', 'name'])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * A page's history. Immutable, like `ObjectRevision`, and for the same
     * reason: nothing deletes one, and the only edit the design allows is a
     * redaction, which adds `redactedAt` beside what it removes — an
     * administrator's, of a past revision (#231), empties `content` and
     * `title` and keeps who wrote it and when.
     *
     * The body is always in the item — there is no bucket — and is capped at
     * `MAX_PAGE_CONTENT_BYTES` to fit.
     */
    PageRevision: a
      .model({
        /** `{workspaceId}#{pageId}`. */
        workspacePageId: a.id().required(),
        revisionId: a.id().required(),
        workspaceId: a.string().required(),
        pageId: a.string().required(),
        parentRevisionId: a.string(),
        content: a.string(),
        contentBytes: a.integer(),
        /** The title and type as of this revision, so a rename is in the history. */
        title: a.string(),
        type: a.enum([...PAGE_TYPES]),
        createdByActorId: a.string().required(),
        createdByAgent: a.string(),
        createdAt: a.string().required(),
        actorPk: a.string(),
        actorSk: a.string(),
        redactedAt: a.string(),
        redactedByActorId: a.string(),
        purgeJobId: a.string(),
      })
      .identifier(['workspacePageId', 'revisionId'])
      .secondaryIndexes((index) => [
        index('actorPk').sortKeys(['actorSk']).name('byActor').queryField(null),
        // A history in time order. `createdAt` alone, as `byObjectTime` is and
        // for its reason: one partition is one page, and its revisions are
        // serialised by the compare-and-swap on `currentRevisionId`.
        index('workspacePageId').sortKeys(['createdAt']).name('byPageTime').queryField(null),
      ])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * The posting list: one row per (page, keyword) the page's current
     * revision declares.
     *
     * Written after the page commits rather than inside its transaction — a
     * hundred of them do not fit beside the page — and brought up to date from
     * the rows actually here, so a catch-up that stopped halfway is repaired by
     * the next one. Dangling is normal: a keyword need not be any page's title.
     */
    PageKeyword: a
      .model({
        workspacePageId: a.id().required(),
        keyword: a.id().required(),
        workspaceId: a.string().required(),
        pageId: a.string().required(),
        keywordPk: a.string(),
        /** `{linkedAt}#{pageId}`. Never rewritten while the page keeps declaring the keyword. */
        linkedSk: a.string(),
        linkedAt: a.string(),
      })
      .identifier(['workspacePageId', 'keyword'])
      .secondaryIndexes((index) => [
        index('keywordPk').sortKeys(['linkedSk']).name('byKeyword').queryField(null),
      ])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * A page's thread: comments, and the events beside them.
     *
     * A comment's body is append-only and its status is not — hiding one is
     * how a settled discussion stops being read, and it can be shown again.
     * An event records a status change; it is never active, so it is in the
     * timeline and not in what a page opens with.
     */
    Comment: a
      .model({
        workspacePageId: a.id().required(),
        /** `{createdAt}#{commentId}`, so the thread reads in order. */
        commentSk: a.id().required(),
        commentId: a.string().required(),
        workspaceId: a.string().required(),
        pageId: a.string().required(),
        kind: a.enum([...COMMENT_KINDS]),
        body: a.string(),
        /** A comment's; an event has none. */
        status: a.enum([...PAGE_STATUSES]),
        /** The revision that took the discussion in, when hiding it said so. */
        resolvedRevisionId: a.string(),
        /** The revision written in the same transaction, when the comment came with a page write. */
        postedWithRevisionId: a.string(),
        hiddenByActorId: a.string(),
        hiddenAt: a.string(),
        /** Who last showed a hidden comment again, and when. Kept if it is hidden again; the times say which came last. */
        restoredByActorId: a.string(),
        restoredAt: a.string(),
        /** An event's: the status the page moved from and to. */
        fromStatus: a.enum([...PAGE_STATUSES]),
        toStatus: a.enum([...PAGE_STATUSES]),
        createdByActorId: a.string().required(),
        createdByAgent: a.string(),
        createdAt: a.string().required(),
        /**
         * Set once, by an administrator's redaction (#231): the body is then
         * empty and the comment inactive for good — it cannot be shown again.
         * Who wrote it and when stay.
         */
        redactedAt: a.string(),
        redactedByActorId: a.string(),
        /** Present only while the comment is active. */
        activeCommentPk: a.string(),
        actorPk: a.string(),
        actorSk: a.string(),
      })
      .identifier(['workspacePageId', 'commentSk'])
      .secondaryIndexes((index) => [
        index('activeCommentPk').sortKeys(['commentSk']).name('byPageActive').queryField(null),
        index('commentId').sortKeys(['workspacePageId']).name('byCommentId').projection('KEYS_ONLY').queryField(null),
        index('actorPk').sortKeys(['actorSk']).name('byActor').queryField(null),
      ])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * How many pages link each keyword, and whether a document has it as its
     * title — `TagStat`'s successor.
     *
     * The posting list can say which pages carry a keyword and cannot say
     * which keywords exist, which is what the vocabulary and the keywords
     * nobody has written up both need. Maintained after the write, best-effort,
     * as `TagStat` is: it informs, it decides nothing.
     *
     * `version` moves with every change, and the index keys are written by a
     * second update conditioned on it, so they always describe the row as one
     * writer last saw it whole: `byWanted` holds a keyword exactly while its
     * count is above zero and no document has it.
     *
     * `observedCount`, `observedVersion` and `observedAt` are the reconcile
     * sweep's first look at a count that disagreed with its rows (#121): the
     * rows it counted, the `version` it saw, and when. They are written
     * without moving `version`, and a later run corrects the count only if
     * the version and the rows are both still what that look saw.
     */
    KeywordStat: a
      .model({
        workspaceId: a.id().required(),
        keyword: a.id().required(),
        count: a.integer(),
        lastLinkedAt: a.string(),
        hasDocument: a.boolean(),
        version: a.integer(),
        observedCount: a.integer(),
        observedVersion: a.integer(),
        observedAt: a.string(),
        vocabularyPk: a.string(),
        vocabularySk: a.string(),
        wantedPk: a.string(),
        wantedSk: a.string(),
      })
      .identifier(['workspaceId', 'keyword'])
      .secondaryIndexes((index) => [
        index('vocabularyPk').sortKeys(['vocabularySk']).name('byRecentUse').queryField(null),
        index('wantedPk').sortKeys(['wantedSk']).name('byWanted').queryField(null),
      ])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Issue numbers.
     *
     * Not on the `Workspace` row: every write's import fence checks that row,
     * and an update to it on every issue created would make unrelated writes
     * collide with it. Drawn before the page's transaction, so a failed one
     * leaves a gap — numbers are unique and never reused, not contiguous.
     */
    Sequence: a
      .model({
        workspaceId: a.id().required(),
        name: a.id().required(),
        value: a.integer(),
        /** On the `seeds` row: when the seed pages were all in place. */
        completedAt: a.string(),
      })
      .identifier(['workspaceId', 'name'])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * A file added to a page (#163): what it is called, what it says it is,
     * how big it is, and whether its bytes have been seen.
     *
     * The bytes are in the bucket under `files/{fileId}` and nowhere in a row.
     * Neither is a URL: a presigned URL is made per request, after the member
     * check, and handed back without being stored. `pending` is written before
     * the upload URL is signed; the first `fileUrl` that finds the bytes at
     * the declared size moves it to `ready`.
     *
     * Nothing deletes a row, and a deleted page keeps its files' rows;
     * `fileUrl` refuses them as `gone:`. An administrator may purge one file
     * (#231): every stored version of its bytes is deleted and an empty
     * placeholder left as the key's only version, and the row stays — its
     * name emptied, who and when recorded — so the list still says a file was
     * here and was purged.
     */
    PageFile: a
      .model({
        workspaceId: a.id().required(),
        fileId: a.id().required(),
        pageId: a.string().required(),
        /** One line, at most `MAX_FILE_NAME_BYTES`. What a download is saved as. */
        name: a.string().required(),
        /** The uploader's claim, signed into the upload and served back. Never checked against the bytes. */
        contentType: a.string().required(),
        sizeBytes: a.integer().required(),
        status: a.enum([...PAGE_FILE_STATUSES]),
        createdAt: a.string().required(),
        readyAt: a.string(),
        createdByActorId: a.string().required(),
        createdByAgent: a.string(),
        /**
         * An administrator's purge (#231): `purging` from the transaction that
         * marks the row — which also empties `name` — and `purged` once every
         * stored version of the bytes is verified gone. Never removed. From the
         * mark on, `fileUrl` refuses the file and an export skips it.
         */
        purgeState: a.string(),
        /**
         * The purge's own value, written with the mark and put on the empty
         * placeholder as `x-amz-meta-alayashiki-purge`, so a purge that resumes
         * knows its placeholder from anything else at the key.
         */
        purgeNonce: a.string(),
        purgeStartedAt: a.string(),
        purgedAt: a.string(),
        purgedByActorId: a.string(),
        /** The placeholder's version: the one version of the key a purge leaves. */
        purgeSentinelVersionId: a.string(),
      })
      .identifier(['workspaceId', 'fileId'])
      .secondaryIndexes((index) => [
        // A page's files, newest first. One page is one partition; the files
        // on it are few, and the deployment serves one workspace.
        index('pageId').sortKeys(['createdAt']).name('byPage').queryField(null),
      ])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * One member's bookmark of one page (#307).
     *
     * Keyed by member and page together, so bookmarking twice is one row and
     * removing needs no lookup. Only the page's id is kept, never its title:
     * a listing reads the page's current row, so a rename shows at once and a
     * purge leaves nothing here. Rows are a member's own — no operation reads
     * another member's — and they are not carried by an export, like the rest
     * of a member's own settings.
     */
    Bookmark: a
      .model({
        workspaceId: a.id().required(),
        /** `bookmarkKey(memberId, pageId)`. */
        bookmarkKey: a.string().required(),
        memberId: a.string().required(),
        pageId: a.string().required(),
        createdAt: a.string().required(),
        bookmarkMemberPk: a.string().required(),
        bookmarkMemberSk: a.string().required(),
      })
      .identifier(['workspaceId', 'bookmarkKey'])
      .secondaryIndexes((index) => [
        // One member's bookmarks, newest first.
        index('bookmarkMemberPk').sortKeys(['bookmarkMemberSk']).name('byMemberCreated').queryField(null),
      ])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Where signed webhook events are sent (#323), and the key each is signed
     * with.
     *
     * A table of its own, so its grants are its own: the admin fields write
     * rows and read every attribute but `signingSecret`, and the delivery
     * function reads them all and writes none (`backend.ts`). No index — every
     * read is the one partition, which holds at most
     * `MAX_WEBHOOK_DESTINATIONS` rows. Not carried by an export: a secret
     * does not belong in an archive, and a destination is set up again where
     * the workspace lands.
     */
    WebhookDestination: a
      .model({
        workspaceId: a.id().required(),
        destinationId: a.string().required(),
        url: a.string().required(),
        description: a.string(),
        /** Shown once, when the destination is registered. Never listed, never logged. */
        signingSecret: a.string().required(),
        enabled: a.boolean().required(),
        createdAt: a.string().required(),
        createdBy: a.string().required(),
        updatedAt: a.string(),
      })
      .identifier(['workspaceId', 'destinationId'])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /** Someone in the workspace. */
    MemberSummary: a.customType({
      memberId: a.string().required(),
      email: a.string(),
      role: a.string().required(),
      status: a.string().required(),
      createdAt: a.string().required(),
    }),

    /**
     * Someone who signed up, confirmed the code Cognito mailed them, and is
     * waiting for an administrator. They can sign in, and reach nothing: they
     * have no `Member` row.
     */
    PendingMember: a.customType({
      /** Cognito's user name, which is what `approveMember` takes. */
      username: a.string().required(),
      email: a.string(),
      /** Cognito's `email_verified`, as the pool reports it now. Approval refuses `false`. */
      emailVerified: a.boolean(),
      requestedAt: a.string(),
    }),

    /**
     * One page of the members, plus the cursor that says whether more remains.
     *
     * The absence of a cursor is the only end. A page that carries one may be
     * followed by an empty page: DynamoDB's `LastEvaluatedKey` says where the
     * read stopped, not that anything lies beyond it.
     */
    MemberPage: a.customType({
      items: a.ref('MemberSummary').array().required(),
      cursor: a.string(),
    }),

    /**
     * One page of the sign-ups waiting for approval, and the cursor to the next.
     *
     * Its own page and its own cursor rather than a second half of `MemberPage`:
     * the two lists come from two places, and reading more of one should not
     * mean reading the other again.
     */
    PendingPage: a.customType({
      items: a.ref('PendingMember').array().required(),
      cursor: a.string(),
    }),

    MembershipChange: a.customType({
      memberId: a.string().required(),
      action: a.string().required(),
    }),

    MembershipEventEntry: a.customType({
      occurredAt: a.string().required(),
      actorId: a.string().required(),
      targetMemberId: a.string().required(),
      action: a.string().required(),
    }),

    /**
     * One page of the membership changes, newest first, and the cursor to the
     * next.
     *
     * The absence of a cursor is the only end, as on `MemberPage`: a page that
     * carries one may be followed by an empty page.
     */
    MembershipEventList: a.customType({
      items: a.ref('MembershipEventEntry').array().required(),
      cursor: a.string(),
    }),

    /**
     * One destruction, in the terms the record was written in.
     *
     * `objectId` rather than a title, because the title is one of the things a
     * purge destroys: by the time anybody reads this row the object is called
     * `[purged]`, and a row naming what it used to be called would be a copy of
     * the thing the purge was for.
     */
    AuditEventEntry: a.customType({
      occurredAt: a.string().required(),
      actorId: a.string().required(),
      action: a.string().required(),
      objectId: a.string(),
      /** The `CleanupJob` that carried the destruction out. */
      jobId: a.string(),
    }),

    /**
     * One page of the destructions, newest first, and the cursor to the next.
     *
     * The absence of a cursor is the only end, as on `MembershipEventList`: a
     * page that carries one may be followed by an empty page.
     */
    AuditEventList: a.customType({
      items: a.ref('AuditEventEntry').array().required(),
      cursor: a.string(),
    }),

    /**
     * What a deployment says it is.
     *
     * `workspaceRef` is always present; the rest is absent until an admin says
     * what this workspace is for. `describedAt` being null *is* the definition
     * of undescribed - `projectScope: []` means "all work, deliberately",
     * which is a different thing.
     */
    /**
     * How many people are in this workspace, counted at the moment it is read.
     *
     * A pair rather than a number, because a number cannot say what it does not
     * know. `Select: 'COUNT'` filtered down to active rows answers with the
     * matches on one page, so a walk that runs out of pages has a floor and not
     * a total — and a floor handed over as a total is worse than no answer:
     * "one person" is exactly what a workspace kept for one person should say,
     * and it would be said about a workspace with forty.
     */
    MemberCount: a.customType({
      /** With `complete: false`, *at least* this many. Never a ceiling. */
      count: a.integer().required(),
      complete: a.boolean().required(),
    }),

    WorkspaceIdentity: a.customType({
      workspaceRef: a.string().required(),
      /** The domain passkeys are bound to. Deployment config, not workspace state. */
      relyingPartyId: a.string(),
      label: a.string(),
      purpose: a.string(),
      projectScope: a.string().array().required(),
      describedBy: a.string(),
      describedAt: a.string(),
      /**
       * Nullable, and null means *unknown*.
       *
       * The count is not stored anywhere, so the only thing that can be said
       * when the query behind it fails is nothing. Absent is that nothing —
       * distinct from `{ count: 0 }`, which would be a claim that this
       * workspace has nobody in it.
       */
      members: a.ref('MemberCount'),
    }),

    /** A freshly issued key. The plaintext appears here once and is never stored. */
    IssuedApiKey: a.customType({
      keyId: a.string().required(),
      token: a.string().required(),
      agentLabel: a.string(),
      createdAt: a.string().required(),
      readOnly: a.boolean().required(),
    }),

    /** A key as it can be shown afterwards: everything except the secret. */
    ApiKeySummary: a.customType({
      keyId: a.string().required(),
      agentLabel: a.string(),
      createdAt: a.string().required(),
      expiresAt: a.string(),
      revokedAt: a.string(),
      lastUsedAt: a.string(),
      readOnly: a.boolean().required(),
    }),

    ApiKeyList: a.customType({
      items: a.ref('ApiKeySummary').array().required(),
    }),

    RevokedApiKey: a.customType({
      keyId: a.string().required(),
      revokedAt: a.string().required(),
    }),

    /** A webhook destination as it is listed: everything but its signing secret (#323). */
    WebhookDestinationSummary: a.customType({
      destinationId: a.string().required(),
      url: a.string().required(),
      description: a.string(),
      enabled: a.boolean().required(),
      createdAt: a.string().required(),
      createdBy: a.string(),
      updatedAt: a.string(),
    }),

    WebhookDestinationList: a.customType({
      items: a.ref('WebhookDestinationSummary').array().required(),
    }),

    /** A destination just registered. The signing secret appears here once and is never listed again. */
    CreatedWebhookDestination: a.customType({
      destinationId: a.string().required(),
      url: a.string().required(),
      description: a.string(),
      enabled: a.boolean().required(),
      createdAt: a.string().required(),
      createdBy: a.string(),
      signingSecret: a.string().required(),
    }),

    WebhookDestinationToggled: a.customType({
      destinationId: a.string().required(),
      enabled: a.boolean().required(),
      updatedAt: a.string().required(),
    }),

    RemovedWebhookDestination: a.customType({
      destinationId: a.string().required(),
      removed: a.boolean().required(),
    }),

    /** What `claimWorkspace` did, in a word the caller can branch on. */
    OperationOutcome: a.customType({
      outcome: a.string().required(),
    }),

    /** The caller's membership, as the `Member` row states it. */
    ViewerMember: a.customType({
      memberId: a.string().required(),
      role: a.string().required(),
      status: a.string().required(),
      displayName: a.string(),
      email: a.string(),
      /** Absent means they never chose, and the request's own headers decide. */
      locale: a.string(),
    }),

    /**
     * One member as a byline names them (#157): the id and, when they chose
     * one, the name. Nothing else about a member is anybody else's to read.
     */
    MemberName: a.customType({
      memberId: a.string().required(),
      displayName: a.string(),
    }),

    /** Every member's name, banned members included, in one answer. */
    MemberNames: a.customType({
      names: a.ref('MemberName').array().required(),
    }),

    /**
     * Who the caller is, resolved from the `Member` row rather than the token.
     *
     * Every authenticated path needs this answer, and a GraphQL schema needs a
     * query root: with every generated operation disabled, without a custom
     * query there is no `Query` type and AppSync rejects the schema outright.
     */
    getViewer: a
      .query()
      .returns(a.ref('ViewerMember'))
      .handler(a.handler.function(fn.viewer))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * The reader's own language, on their own row.
     *
     * There is no argument naming whose row to write: the key is the caller's
     * subject, so nobody can address anybody else. The handler still conditions
     * the write on an active membership, because a valid token and a live
     * membership are not the same thing.
     */
    setMyLocale: a
      .mutation()
      .arguments({ locale: a.string().required() })
      .returns(a.string())
      .handler(a.handler.function(fn.preferences))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * The name the reader goes by, on their own row (#157).
     *
     * As `setMyLocale`: no argument names whose row, and the write is
     * conditioned on an active membership. Trimmed; one line; at most 64
     * characters and 128 bytes. Empty removes the name. Returns what was
     * stored, or null when the name was removed.
     */
    setMyDisplayName: a
      .mutation()
      .arguments({ displayName: a.string().required() })
      .returns(a.string())
      .handler(a.handler.function(fn.preferences))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Adds (`bookmarked: true`) or removes the caller's bookmark of a page
     * (#307); true when it is now bookmarked. No argument names whose: the
     * key is the caller's subject, and the write is conditioned on an active
     * membership. Only a page there to be read can be added; any bookmark can
     * be removed.
     */
    setPageBookmark: a
      .mutation()
      .arguments({ pageId: a.string().required(), bookmarked: a.boolean().required() })
      .returns(a.boolean())
      .handler(a.handler.function(fn.bookmarks))
      .authorization((allow) => [allow.authenticated()]),

    /** Whether the caller has bookmarked this page. */
    pageBookmarked: a
      .query()
      .arguments({ pageId: a.string().required() })
      .returns(a.boolean())
      .handler(a.handler.function(fn.bookmarks))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * The caller's bookmarks, newest first. With `contains`, only those whose
     * current title contains it — a page of answers can then be short and
     * still carry a cursor; ask again until none comes back.
     */
    listMyBookmarks: a
      .query()
      .arguments({ contains: a.string(), limit: a.integer(), cursor: a.string() })
      .returns(a.ref('BookmarkList'))
      .handler(a.handler.function(fn.bookmarks))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Every member's id and display name, for saying who wrote something
     * (#157). Any active member may read it — the one thing about other
     * members that is not an administrator's alone. No address, role or
     * status; banned members included, since what they wrote is still there.
     */
    listMemberNames: a
      .query()
      .returns(a.ref('MemberNames'))
      .handler(a.handler.function(fn.viewer))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Everyone in the workspace, a page at a time.
     *
     * `allow.authenticated()` says only that the caller signed in to this
     * deployment. Whether they administer is `requireAdmin`'s to decide, from
     * the caller's own `Member` row, in the resolver.
     */
    listMembers: a
      .query()
      .arguments({ limit: a.integer(), cursor: a.string() })
      .returns(a.ref('MemberPage'))
      .handler(a.handler.function(fn.members))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Everyone waiting to be let in, a page at a time. Admin-only, as
     * `listMembers` is: the users Cognito holds as `CONFIRMED` that have no
     * `Member` row of any status. Unconfirmed sign-ups are not listed.
     */
    listPendingSignUps: a
      .query()
      .arguments({ limit: a.integer(), cursor: a.string() })
      .returns(a.ref('PendingPage'))
      .handler(a.handler.function(fn.members))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Admit a confirmed applicant whose address Cognito holds as verified, and
     * the only way anyone after the first administrator gets a `Member` row.
     *
     * `email` is the address the administrator was shown. It must still be the
     * user's current address, or the approval is refused — the person approved
     * is the one whose address was read.
     */
    approveMember: a
      .mutation()
      .arguments({ username: a.string().required(), email: a.string().required() })
      .returns(a.ref('MembershipChange'))
      .handler(a.handler.function(fn.members))
      .authorization((allow) => [allow.authenticated()]),

    setMemberRole: a
      .mutation()
      .arguments({ memberId: a.string().required(), role: a.string().required() })
      .returns(a.ref('MembershipChange'))
      .handler(a.handler.function(fn.members))
      .authorization((allow) => [allow.authenticated()]),

    banMember: a
      .mutation()
      .arguments({ memberId: a.string().required() })
      .returns(a.ref('MembershipChange'))
      .handler(a.handler.function(fn.members))
      .authorization((allow) => [allow.authenticated()]),

    /** Every membership change, newest first, a page at a time. Admin-only, as `listMembers` is. */
    listMembershipEvents: a
      .query()
      .arguments({ limit: a.integer(), cursor: a.string() })
      .returns(a.ref('MembershipEventList'))
      .handler(a.handler.function(fn.members))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * What has been destroyed here, and by whom, newest first, a page at a time.
     *
     * Beside `listMembershipEvents` rather than with the object resolvers,
     * because it answers the same kind of question and an administration screen
     * asks both. It is a read and only a read: the members function holds
     * `grantReadData` on that table, so this route cannot write a row and no
     * route anywhere deletes one.
     *
     * Admin-only, resolved from `identity.sub` with no `actorId` argument to
     * fall back to — the shape `purgeObject` itself has. The request is refused
     * to agents, so the record of one is not readable through a call the
     * request would have refused.
     */
    listAuditEvents: a
      .query()
      .arguments({ limit: a.integer(), cursor: a.string() })
      .returns(a.ref('AuditEventList'))
      .handler(a.handler.function(fn.members))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Tasks by tag: what is next *here* — in this context, on this project, or
     * meant for an agent rather than a person.
     */
    /**
     * Write down several things at once, deciding nothing about any of them.
     *
     * Everything lands in `inbox` with an empty body and with nothing said
     * about who does it — only about where it is filed. What it costs to
     * capture is what decides whether capture happens at all, and a
     * turn that ends with the remaining work named only in a sentence to a
     * person is a turn whose work the next session cannot find.
     *
     * All or nothing: the result says only what was written, so a partial
     * success would leave the caller unable to tell what to retry.
     */
    /**
     * Say who this workspace is shared with and what work belongs in it.
     *
     * All three at once rather than field by field: placement advice reads
     * purpose and scope as a pair, and a partial update would leave a pair
     * that says something nobody meant.
     */
    describeWorkspace: a
      .mutation()
      .arguments({
        label: a.string().required(),
        purpose: a.string().required(),
        /** Bare project names. Empty means this workspace covers all work. */
        projectScope: a.string().array().required(),
        actorId: a.string(),
      })
      .returns(a.ref('WorkspaceIdentity'))
      .handler(a.handler.function(fn.workspace))
      .authorization((allow) => [allow.authenticated()]),

    /** Open to every member: which alayashiki you are on is not a secret. */
    readWorkspaceIdentity: a
      .query()
      .arguments({ actorId: a.string() })
      .returns(a.ref('WorkspaceIdentity'))
      .handler(a.handler.function(fn.workspace))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * A member's own API keys — how their agents reach the workspace over MCP.
     *
     * Keys are personal rather than administrative: an agent acting with one
     * writes revisions under that member's actor id, so handing one out is
     * lending your name, not granting a role.
     */
    createApiKey: a
      .mutation()
      .arguments({ agentLabel: a.string().required(), expiresInDays: a.integer(), readOnly: a.boolean() })
      .returns(a.ref('IssuedApiKey'))
      .handler(a.handler.function(fn.apiKeys))
      .authorization((allow) => [allow.authenticated()]),

    listApiKeys: a
      .query()
      .returns(a.ref('ApiKeyList'))
      .handler(a.handler.function(fn.apiKeys))
      .authorization((allow) => [allow.authenticated()]),

    revokeApiKey: a
      .mutation()
      .arguments({ keyId: a.string().required() })
      .returns(a.ref('RevokedApiKey'))
      .handler(a.handler.function(fn.apiKeys))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Signed outbound webhooks (#323): an administrator's, from
     * `/admin/settings`. `allow.authenticated()` says only that the caller
     * signed in; the handler requires a Cognito subject whose `Member` row is
     * an active administrator. None of these is among the fields the MCP role
     * may call, so no agent reaches them.
     */
    listWebhookDestinations: a
      .query()
      .returns(a.ref('WebhookDestinationList'))
      .handler(a.handler.function(fn.webhooks))
      .authorization((allow) => [allow.authenticated()]),

    /** Registers an HTTPS destination, enabled, and answers with its signing secret — once. */
    createWebhookDestination: a
      .mutation()
      .arguments({ url: a.string().required(), description: a.string() })
      .returns(a.ref('CreatedWebhookDestination'))
      .handler(a.handler.function(fn.webhooks))
      .authorization((allow) => [allow.authenticated()]),

    /** Disables a destination, keeping it, or enables it again. */
    setWebhookDestinationEnabled: a
      .mutation()
      .arguments({ destinationId: a.string().required(), enabled: a.boolean().required() })
      .returns(a.ref('WebhookDestinationToggled'))
      .handler(a.handler.function(fn.webhooks))
      .authorization((allow) => [allow.authenticated()]),

    /** Removes a destination and its signing secret for good. */
    removeWebhookDestination: a
      .mutation()
      .arguments({ destinationId: a.string().required() })
      .returns(a.ref('RemovedWebhookDestination'))
      .handler(a.handler.function(fn.webhooks))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * The first person to claim the workspace becomes its administrator (#114).
     *
     * Called by a signed-in person after Cognito confirmation. The caller is
     * `identity.sub` and nothing else; whether they are confirmed, enabled and
     * verified is asked of Cognito, not read off the token. The outcome:
     *
     * - `admin` — this call created the workspace and made the caller its
     *   first administrator;
     * - `member` — the caller already has a `Member` row (a retry after a lost
     *   response, or anyone already admitted). Nothing was written;
     * - `waiting` — the workspace was claimed by somebody else. Nothing was
     *   written; the caller waits for an administrator's `approveMember`.
     */
    claimWorkspace: a
      .mutation()
      // A named field rather than `a.json()`: the caller branches on this value,
      // and an untyped blob leaves it guessing whether it holds an object or a
      // string — a guess that fails silently.
      .returns(a.ref('OperationOutcome'))
      .handler(a.handler.function(fn.bootstrap))
      .authorization((allow) => [allow.authenticated()]),

    // -----------------------------------------------------------------------
    // Pages (#123 stage 2a)
    //
    // One field for each tool #123 §1 names, answered by
    // `objects/page-resolvers.ts`. Fields and not yet tools: the MCP surface
    // moves onto them in stage 2b, and the old tools and these are never
    // offered side by side (Requirements R1).
    //
    // A page is named by exactly one of `pageId`, `title` (a document's) or
    // `issueNumber` (an issue's). A refusal is an error whose message starts
    // with its code and a colon: `conflict:`, `nameTaken:`, `notFound:`,
    // `gone:`, `invalid:`, `importing:` — and, for redaction and the purges alone, `forbidden:`.
    //
    // Named apart from the models where a model would generate the same name:
    // `Page` generates `listPages`, and a custom field of that name would take
    // the generated arguments (see `listObjectsByKind`), so the derived lists
    // are `listDerivedPages`.
    // -----------------------------------------------------------------------

    /** A comment as a page opens with it. Only active ones are; hidden ones are in `pageHistory`. */
    PageComment: a.customType({
      commentId: a.string().required(),
      /** What names the comment to `setCommentStatus` and `resolvesComments`: `{createdAt}#{commentId}`. */
      commentSk: a.string().required(),
      body: a.string().required(),
      createdAt: a.string().required(),
      createdByActorId: a.string().required(),
      createdByAgent: a.string(),
      /** The revision this comment was posted with, by `writePage`'s `comment`. Absent for one posted on its own. */
      postedWithRevisionId: a.string(),
    }),

    /** A file on a page, as `readPage` lists it. Never a URL: `fileUrl` makes one when asked. */
    PageFileSummary: a.customType({
      fileId: a.string().required(),
      name: a.string().required(),
      contentType: a.string().required(),
      sizeBytes: a.integer().required(),
      /** `pending` until a `fileUrl` has seen its bytes; `ready` after. */
      status: a.string().required(),
      createdAt: a.string().required(),
      readyAt: a.string(),
      createdByActorId: a.string().required(),
      createdByAgent: a.string(),
      /**
       * `purging` or `purged` once an administrator has purged it (#231): its
       * `name` is then empty and `fileUrl` refuses it as `gone:`. `purgedAt` is
       * set when its bytes were verified gone.
       */
      purgeState: a.string(),
      purgedAt: a.string(),
      purgedByActorId: a.string(),
    }),

    /** What purging one file did (#231): how many stored versions of its bytes this call deleted. */
    PageFilePurgeResult: a.customType({
      fileId: a.string().required(),
      pageId: a.string().required(),
      versionsDeleted: a.integer().required(),
    }),

    /** One header the upload has to carry exactly as given, or S3 refuses it. */
    FileUploadHeader: a.customType({
      name: a.string().required(),
      value: a.string().required(),
    }),

    /**
     * Where to `PUT` a file's bytes, and what to send with them. The URL is
     * good until `expiresAt`, is never stored, and must not be.
     */
    FileUpload: a.customType({
      fileId: a.string().required(),
      pageId: a.string().required(),
      uploadUrl: a.string().required(),
      uploadHeaders: a.ref('FileUploadHeader').array().required(),
      expiresAt: a.string().required(),
    }),

    /** A download URL, good until `expiresAt`, served as an attachment named `name`. Never stored. */
    FileDownload: a.customType({
      fileId: a.string().required(),
      pageId: a.string().required(),
      name: a.string().required(),
      contentType: a.string().required(),
      sizeBytes: a.integer().required(),
      url: a.string().required(),
      expiresAt: a.string().required(),
    }),

    /** A page opened: its body, its active comments, and how many are hidden. */
    PageView: a.customType({
      pageId: a.string().required(),
      type: a.string().required(),
      status: a.string().required(),
      title: a.string().required(),
      issueNumber: a.integer(),
      keywords: a.string().array().required(),
      /** What an edit passes back as `expectedRevisionId`. */
      currentRevisionId: a.string().required(),
      /** The revision whose body this is: the current one unless another was asked for. */
      revisionId: a.string().required(),
      /**
       * The revision this one was written over, current or not. Absent on a
       * page's first. Read from the revision itself, so what one revision
       * changed opens without finding its row in the history first.
       */
      parentRevisionId: a.string(),
      /** What an older revision recorded about itself. Absent when the body is the current one. */
      revisionTitle: a.string(),
      revisionType: a.string(),
      revisionCreatedAt: a.string(),
      revisionCreatedByActorId: a.string(),
      /** Set when the revision opened was redacted (#231): its `content` is then empty. */
      redactedAt: a.string(),
      content: a.string().required(),
      contentBytes: a.integer().required(),
      /**
       * Active comments posted after the current body was written (#176). Absent
       * when an older revision was opened; null when it could not be counted, or
       * a bound on the count stopped it short.
       */
      commentsSinceBody: a.integer(),
      createdAt: a.string(),
      updatedAt: a.string().required(),
      createdByActorId: a.string(),
      lastEditedByActorId: a.string(),
      /** Set on a deleted page, which opens only at a named revision. */
      deletedAt: a.string(),
      /** As many as fit beside the body in one answer, oldest first. */
      activeComments: a.ref('PageComment').array().required(),
      /** Where the rest of the active comments start, passed back as `commentsCursor`. Absent when all are here. Good for this page only. */
      commentsCursor: a.string(),
      hiddenCommentCount: a.integer().required(),
      /** Where the hidden ones are read, when there are any. */
      hiddenCommentsReadWith: a.string(),
      /** False while the keyword index is still catching up with the current revision. */
      indexed: a.boolean().required(),
      /**
       * The page's files, newest first, pending ones included, at most
       * `PAGE_FILES_LISTED` (#163) — from just after the last one listed when
       * `filesCursor` was passed. Null when they could not be read; the page
       * still opens.
       */
      files: a.ref('PageFileSummary').array(),
      /** Where the rest of the files start; absent when every one has been listed. Bound to this page. */
      filesCursor: a.string(),
    }),

    /** A comment `resolvesComments` named and could not hide, and why. The edit stands. */
    CommentNotHidden: a.customType({
      commentSk: a.string().required(),
      reason: a.string().required(),
    }),

    /** What a page write did. `revisionId` is the caller's next `expectedRevisionId`. */
    PageWriteResult: a.customType({
      pageId: a.string().required(),
      revisionId: a.string().required(),
      updatedAt: a.string().required(),
      /** An issue's number, when this write created the issue or made the page one. */
      issueNumber: a.integer(),
      /** False when the keyword rows were left for the reconcile sweep. The page is written either way. */
      indexed: a.boolean().required(),
      created: a.boolean().required(),
      /** The comment the write posted, when `comment` had something in it. */
      commentId: a.string(),
      commentSk: a.string(),
      /** Present when the write named `resolvesComments`. */
      commentsHidden: a.string().array(),
      commentsAlreadyHidden: a.string().array(),
      commentsNotHidden: a.ref('CommentNotHidden').array(),
      /**
       * On a document just created (#179): where it might belong instead, and
       * whether anything leads to it. Absent when there is nothing to say; null
       * when it could not be worked out.
       */
      placement: a.string(),
      lately: a.ref('PageLately'),
    }),

    PageCommentResult: a.customType({
      pageId: a.string().required(),
      commentId: a.string().required(),
      commentSk: a.string().required(),
      updatedAt: a.string().required(),
      /** Active comments after the current body, this one included (#176). Null when it could not be counted whole. */
      commentsSinceBody: a.integer(),
      /** A suggestion to fold them into the body, once there are enough or the page was closed past them. */
      fold: a.string(),
      lately: a.ref('PageLately'),
    }),

    PageStatusResult: a.customType({
      pageId: a.string().required(),
      status: a.string().required(),
      /** False when the page already had this status; nothing was written. */
      changed: a.boolean().required(),
      updatedAt: a.string(),
      lately: a.ref('PageLately'),
    }),

    /** What marking a page useful did (#266): the page, and the time it now has. */
    PageUsefulResult: a.customType({
      pageId: a.string().required(),
      lastActiveAt: a.string().required(),
    }),

    CommentStatusResult: a.customType({
      pageId: a.string().required(),
      status: a.string().required(),
      /** The comments this call moved to `status`. */
      changed: a.string().array().required(),
      /** The ones that already had it. Asking again is not an error. */
      unchanged: a.string().array().required(),
      lately: a.ref('PageLately'),
    }),

    PageDeleteResult: a.customType({
      pageId: a.string().required(),
      /** The tombstone's revision. */
      revisionId: a.string().required(),
      updatedAt: a.string().required(),
      indexed: a.boolean().required(),
    }),

    /**
     * One row of a page's history. `entry` says which fields it has:
     * `revision` — `revisionId` and what the revision recorded, never its body;
     * `comment` — `commentSk`, `body` and `status`, hidden ones included;
     * `event` — a status change, `fromStatus` to `toStatus`.
     */
    PageHistoryEntry: a.customType({
      entry: a.string().required(),
      at: a.string().required(),
      createdByActorId: a.string().required(),
      createdByAgent: a.string(),
      revisionId: a.string(),
      parentRevisionId: a.string(),
      title: a.string(),
      type: a.string(),
      contentBytes: a.integer(),
      commentId: a.string(),
      commentSk: a.string(),
      body: a.string(),
      status: a.string(),
      resolvedRevisionId: a.string(),
      /** The revision a comment was posted with, by `writePage`'s `comment`. */
      postedWithRevisionId: a.string(),
      /** Who last hid the comment, and when. */
      hiddenAt: a.string(),
      hiddenByActorId: a.string(),
      /**
       * Who last showed it again, and when. Showing it removes what hiding
       * recorded and hiding keeps this, so a comment hidden again has both,
       * and `status` follows the later of the two times.
       */
      restoredAt: a.string(),
      restoredByActorId: a.string(),
      fromStatus: a.string(),
      toStatus: a.string(),
      /**
       * A revision's or comment's: who redacted it, and when (#231). Its body —
       * and a revision's title — is then empty, and `contentBytes` zero; who
       * wrote it and when stay.
       */
      redactedAt: a.string(),
      redactedByActorId: a.string(),
    }),

    /**
     * What a purge of a deleted page did (#231): the rows this call emptied
     * and the `KeywordStat` rows it deleted, and — over the whole purge — how
     * many keyword names were kept because something else uses them, with up
     * to 25 of the pages that link one.
     */
    PagePurgeResult: a.customType({
      pageId: a.string().required(),
      revisionsPurged: a.integer().required(),
      commentsPurged: a.integer().required(),
      filesPurged: a.integer().required(),
      /**
       * The page's own names whose `KeywordStat` row this call deleted and
       * then decided gone, where a strong check found no page linking them
       * and no document titled them (#231). A round of settling that spans
       * calls is not counted by the call that ends it, so this may count
       * fewer than were deleted; it never counts one twice.
       */
      keywordsDeleted: a.integer().required(),
      keywordsKept: a.integer().required(),
      linkedFrom: a.string().array().required(),
    }),

    /** What a redaction did (#231). The ones named that already were redacted are counted, not written again. */
    PageRedactionResult: a.customType({
      pageId: a.string().required(),
      redactedRevisionIds: a.string().array().required(),
      redactedCommentSks: a.string().array().required(),
      alreadyRedacted: a.integer().required(),
    }),

    /**
     * A comment as `readComments` returns it (#334): what `PageHistoryEntry`
     * says of a comment. `status` is its own — `inactive` is hidden — and one
     * an administrator redacted has an empty body and `redactedAt`.
     */
    CommentEntry: a.customType({
      commentId: a.string().required(),
      /** What names it to `setCommentStatus`, `resolvesComments` and a redaction. */
      commentSk: a.string().required(),
      body: a.string().required(),
      status: a.string().required(),
      createdAt: a.string().required(),
      createdByActorId: a.string().required(),
      createdByAgent: a.string(),
      postedWithRevisionId: a.string(),
      resolvedRevisionId: a.string(),
      hiddenAt: a.string(),
      hiddenByActorId: a.string(),
      restoredAt: a.string(),
      restoredByActorId: a.string(),
      redactedAt: a.string(),
      redactedByActorId: a.string(),
    }),

    CommentList: a.customType({
      pageId: a.string().required(),
      /** At most `limit`, and fewer when their bodies would make the answer too large. One when asked by `commentId`. */
      comments: a.ref('CommentEntry').array().required(),
      /** Where the next page of comments starts. Absent at the end. Good for this page, order and `includeHidden` only. */
      cursor: a.string(),
      /** When the page was deleted: its comments are still read, as its history is. */
      deletedAt: a.string(),
    }),

    PageHistory: a.customType({
      pageId: a.string().required(),
      /** At most `limit`, and fewer when the comment bodies among them would make the answer too large. */
      entries: a.ref('PageHistoryEntry').array().required(),
      /** Where the next page of history starts. Absent at the end. Good for this page only. */
      cursor: a.string(),
      /** When the page was deleted, as the page row said when this was read: what a screen offers a purge on (#231). */
      deletedAt: a.string(),
    }),

    /** A page in a listing: what it is and where it stands, never its body. */
    PageSummary: a.customType({
      pageId: a.string().required(),
      type: a.string().required(),
      status: a.string().required(),
      title: a.string().required(),
      issueNumber: a.integer(),
      /** The keywords its current body links, `[[...]]` and `#12` alike. */
      keywords: a.string().array().required(),
      snippet: a.string(),
      contentBytes: a.integer().required(),
      currentRevisionId: a.string().required(),
      createdAt: a.string(),
      updatedAt: a.string().required(),
      /** When it was last created, given a new body or marked useful (#266). Absent on a page the sweep has not reached. */
      lastActiveAt: a.string(),
      lastEditedByActorId: a.string(),
      activeCommentCount: a.integer().required(),
      deleted: a.boolean().required(),
    }),

    /** A bookmark in the caller's list: the page as it is now, never a copy kept with the bookmark (#307). */
    BookmarkRow: a.customType({
      pageId: a.string().required(),
      /** Empty when `gone`. */
      title: a.string().required(),
      type: a.string(),
      status: a.string(),
      issueNumber: a.integer(),
      deleted: a.boolean().required(),
      /** Purged, or no longer in this workspace: there is nothing left to open, only the bookmark to remove. */
      gone: a.boolean().required(),
      bookmarkedAt: a.string().required(),
    }),

    BookmarkList: a.customType({
      items: a.ref('BookmarkRow').array().required(),
      cursor: a.string(),
    }),

    PageSummaryList: a.customType({
      pages: a.ref('PageSummary').array().required(),
      cursor: a.string(),
      /** On the first page of `recent`: where to start `listPageChanges` for what comes after. */
      since: a.string(),
      /**
       * For `unlinked`: how many documents this call checked, of which `pages` are the ones nothing links. For
       * `contains`: how many titles this call read, of which `pages` are the ones containing it.
       */
      scanned: a.integer(),
    }),

    PagesLinkingResult: a.customType({
      /** The keyword as it was looked up, after normalising. */
      keyword: a.string().required(),
      pages: a.ref('PageSummary').array().required(),
      cursor: a.string(),
      /** Posting-list rows read for this answer, inactive and deleted included. */
      rowsRead: a.integer().required(),
      lately: a.ref('PageLately'),
    }),

    KeywordEntry: a.customType({
      keyword: a.string().required(),
      /** How many pages link it. */
      count: a.integer().required(),
      lastLinkedAt: a.string(),
      /** Whether a document has it as its title. */
      hasDocument: a.boolean().required(),
    }),

    /** One example an indicator carries (#181). */
    SurveyItem: a.customType({
      label: a.string().required(),
      value: a.integer(),
      detail: a.string(),
    }),

    /** One observation, with what it read and whether it read all of it. No score, no verdict. */
    SurveyIndicator: a.customType({
      name: a.string().required(),
      value: a.integer(),
      complete: a.boolean().required(),
      approximate: a.boolean().required(),
      /** How many were looked at, when the value counts some of them (#187). */
      outOf: a.integer(),
      scope: a.string().required(),
      basis: a.string().required(),
      items: a.ref('SurveyItem').array().required(),
      note: a.string(),
      /** Where a further call picks the indicator up, when it did not get to everything (#210). */
      cursor: a.string(),
    }),

    /** An indicator not measured, and why. */
    SurveyGap: a.customType({
      name: a.string().required(),
      why: a.string().required(),
    }),

    WikiSurvey: a.customType({
      observedAt: a.string().required(),
      indicators: a.ref('SurveyIndicator').array().required(),
      notMeasured: a.ref('SurveyGap').array().required(),
    }),

    KeywordList: a.customType({
      which: a.string().required(),
      keywords: a.ref('KeywordEntry').array().required(),
      cursor: a.string(),
    }),

    PageChangeList: a.customType({
      items: a.ref('PageSummary').array().required(),
      cursor: a.string(),
    }),

    /** The page block of news: `Lately`, with pages for rows and keywords for vocabulary. */
    PageLately: a.customType({
      readWith: a.string().required(),
      recent: a.ref('PageLatelyRow').array().required(),
      cutShort: a.boolean().required(),
      vocabulary: a.ref('KeywordUse').array(),
    }),

    PageLatelyRow: a.customType({
      pageId: a.string().required(),
      type: a.string().required(),
      title: a.string().required(),
      issueNumber: a.integer(),
      status: a.string().required(),
      snippet: a.string(),
      updatedAt: a.string().required(),
    }),

    KeywordUse: a.customType({
      keyword: a.string().required(),
      count: a.integer().required(),
    }),

    SeedFailure: a.customType({
      /** Absent when what failed was not one page. */
      title: a.string(),
      reason: a.string().required(),
    }),

    /** What seeding did. `complete` once the `seeds` row is there; it is never redone after that. */
    SeedResult: a.customType({
      complete: a.boolean().required(),
      created: a.string().array().required(),
      present: a.string().array().required(),
      failed: a.ref('SeedFailure').array().required(),
    }),

    /** A page: its body and active comments, or the body of an older revision. */
    readPage: a
      .query()
      .arguments({
        pageId: a.string(),
        title: a.string(),
        issueNumber: a.integer(),
        /** An older revision to open, from `pageHistory`. The only way into a deleted page. */
        revisionId: a.string(),
        /** The `commentsCursor` an earlier read of this page answered with: its comments from there on. */
        commentsCursor: a.string(),
        /** The `filesCursor` an earlier read of this page answered with: its files after the last one listed. */
        filesCursor: a.string(),
        actorId: a.string(),
      })
      .returns(a.ref('PageView'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Creates a page when there is no `expectedRevisionId`, and edits one when
     * there is. An edit names its page by `pageId` or `issueNumber`; `title`
     * is always the title the page will have.
     */
    writePage: a
      .mutation()
      .arguments({
        pageId: a.string(),
        issueNumber: a.integer(),
        expectedRevisionId: a.string(),
        /** `document` (the default for a new page) or `issue`. */
        type: a.string(),
        title: a.string(),
        content: a.string(),
        /** An edit only: `active` or `inactive`. */
        status: a.string(),
        /** An edit only: the comments it took in, by `commentSk`, hidden once it has committed. */
        resolvesComments: a.string().array(),
        /**
         * Posted as a comment on the page in the same transaction as the
         * revision — what changed, and why. Blank or left out posts none.
         */
        comment: a.string(),
        actorId: a.string(),
        agent: a.string(),
        /** False when the caller has no time for the `lately` block. Absent means it does. */
        withLately: a.boolean(),
      })
      .returns(a.ref('PageWriteResult'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    commentOnPage: a
      .mutation()
      .arguments({
        pageId: a.string(),
        title: a.string(),
        issueNumber: a.integer(),
        body: a.string().required(),
        /** Closes (`inactive`) or reopens (`active`) the page with the same write. */
        status: a.string(),
        actorId: a.string(),
        agent: a.string(),
        withLately: a.boolean(),
      })
      .returns(a.ref('PageCommentResult'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /** The page's status, without a comment and without touching the body. */
    setPageStatus: a
      .mutation()
      .arguments({
        pageId: a.string(),
        title: a.string(),
        issueNumber: a.integer(),
        status: a.string().required(),
        actorId: a.string(),
        agent: a.string(),
        withLately: a.boolean(),
      })
      .returns(a.ref('PageStatusResult'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Records that a page was useful to the work at hand (#266): its
     * `lastActiveAt` moves to now, and with it its place in the `active`
     * list. Nothing else of the page changes — not its body, its revision, its
     * `updatedAt`, its status or its place in the change feed. Any page that
     * is not deleted, of either type and either status.
     */
    markPageUseful: a
      .mutation()
      .arguments({
        pageId: a.string(),
        title: a.string(),
        issueNumber: a.integer(),
        actorId: a.string(),
        agent: a.string(),
      })
      .returns(a.ref('PageUsefulResult'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /** Hides comments (`inactive`) or shows them again (`active`). */
    setCommentStatus: a
      .mutation()
      .arguments({
        pageId: a.string(),
        title: a.string(),
        issueNumber: a.integer(),
        commentSks: a.string().array().required(),
        status: a.string().required(),
        actorId: a.string(),
        agent: a.string(),
        withLately: a.boolean(),
      })
      .returns(a.ref('CommentStatusResult'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /** Deletes a page, leaving a tombstone revision and every earlier one. */
    deletePage: a
      .mutation()
      .arguments({
        pageId: a.string(),
        title: a.string(),
        issueNumber: a.integer(),
        expectedRevisionId: a.string().required(),
        actorId: a.string(),
        agent: a.string(),
      })
      .returns(a.ref('PageDeleteResult'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Redacts past revisions and comments of one page, all or none (#231):
     * an active administrator's alone, checked inside the same transaction.
     * The current revision is refused — edit the page first — and so is an
     * event. `forbidden:` is a caller who is not an active administrator, or
     * an agent whose key is no longer valid.
     *
     * `credential` is the MCP handler's alone: the `tokenHash` of the key it
     * authenticated, held unrevoked and unexpired in the transaction. A
     * signed-in person's is discarded, as their `actorId` is.
     */
    redactPageHistory: a
      .mutation()
      .arguments({
        pageId: a.string().required(),
        revisionIds: a.string().array(),
        commentSks: a.string().array(),
        actorId: a.string(),
        agent: a.string(),
        credential: a.string(),
      })
      .returns(a.ref('PageRedactionResult'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /** A page's revisions and thread as one list in time order, hidden comments included. */
    pageHistory: a
      .query()
      .arguments({
        pageId: a.string(),
        title: a.string(),
        issueNumber: a.integer(),
        newestFirst: a.boolean(),
        limit: a.integer(),
        cursor: a.string(),
        actorId: a.string(),
      })
      .returns(a.ref('PageHistory'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * A page's comments alone (#334): with `commentId`, that one comment,
     * whatever its status — what a receiver of a comment event asks for —
     * and otherwise a page of them, active ones only unless `includeHidden`.
     * An event, a status change, is never among them.
     */
    readComments: a
      .query()
      .arguments({
        pageId: a.string(),
        title: a.string(),
        issueNumber: a.integer(),
        commentId: a.string(),
        includeHidden: a.boolean(),
        newestFirst: a.boolean(),
        limit: a.integer(),
        cursor: a.string(),
        actorId: a.string(),
      })
      .returns(a.ref('CommentList'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * `open_issues`, `closed_issues`, `recent`, `ancient` or `longest` — or, with `prefix` instead, titles beginning
     * with it, or with `contains`, titles containing it.
     */
    listDerivedPages: a
      .query()
      .arguments({
        list: a.string(),
        prefix: a.string(),
        contains: a.string(),
        /** For `ancient`, `prefix` and `contains`: `document` (the default) or `issue`. */
        type: a.string(),
        limit: a.integer(),
        cursor: a.string(),
        actorId: a.string(),
      })
      .returns(a.ref('PageSummaryList'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /** The pages that link a keyword: `[[X]]`'s backlinks, `#12`'s references. Most recently linked first. */
    pagesLinking: a
      .query()
      .arguments({
        keyword: a.string().required(),
        activeOnly: a.boolean(),
        oldestFirst: a.boolean(),
        limit: a.integer(),
        cursor: a.string(),
        actorId: a.string(),
        withLately: a.boolean(),
      })
      .returns(a.ref('PagesLinkingResult'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /** The keywords in use (`vocabulary`, the default), or linked with no document yet (`wanted`). */
    listKeywords: a
      .query()
      .arguments({
        which: a.string(),
        limit: a.integer(),
        cursor: a.string(),
        actorId: a.string(),
      })
      .returns(a.ref('KeywordList'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /** What a reorganisation would be proposed from, bounded and said as observations (#181). */
    surveyWiki: a
      .query()
      .arguments({
        actorId: a.string(),
        /** Only these steps, under the hint's short deadline (#187): what a connection reads. */
        hint: a.boolean(),
        /** The cursor `pagesPastBody` handed back: only that step, read on from there (#210). */
        pastBodyCursor: a.string(),
      })
      .returns(a.ref('WikiSurvey'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /** The page feed, oldest first from `since`. Deletions included. */
    listPageChanges: a
      .query()
      .arguments({
        since: a.string(),
        limit: a.integer(),
        actorId: a.string(),
      })
      .returns(a.ref('PageChangeList'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Adds a file to a page and answers where to `PUT` its bytes (#163).
     *
     * Writes a `pending` row, then signs a `PUT` for `files/{fileId}` with the
     * type, the length and `If-None-Match: *` in the signature. Refused as
     * `invalid:` for a bad name, type or size (1 byte to 25 MiB), `gone:` on a
     * deleted page, `importing:` during an import.
     */
    requestFileUpload: a
      .mutation()
      .arguments({
        pageId: a.string(),
        title: a.string(),
        issueNumber: a.integer(),
        name: a.string().required(),
        contentType: a.string(),
        sizeBytes: a.integer().required(),
        actorId: a.string(),
        agent: a.string(),
      })
      .returns(a.ref('FileUpload'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * A short-lived download URL for a file (#163). Marks a `pending` file
     * `ready` once its bytes are there at the declared size; `notFound:` when
     * they are not there yet, `gone:` when its page was deleted or the file
     * was purged (#231).
     *
     * `confirmUpload: false` (#322) never marks a file ready: a `pending` one
     * is refused as `forbidden:` without its bytes being looked at. The MCP
     * handler sends it for a read-only API key, which may read files and may
     * not finalize an upload. Absent, the field behaves as it always has.
     */
    fileUrl: a
      .query()
      .arguments({
        fileId: a.string().required(),
        actorId: a.string(),
        confirmUpload: a.boolean(),
      })
      .returns(a.ref('FileDownload'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Purges one file (#231): every stored version of its bytes in this
     * deployment's bucket is deleted by version id, and an empty placeholder
     * left as the only one, so nothing can be put at its key again. An active
     * administrator's alone, checked inside the purge's own transactions —
     * `forbidden:` otherwise, or for an agent whose key is no longer valid.
     * Refused while an export or an import holds the workspace (`conflict:`,
     * `importing:`). A call that stops part-way leaves the file not served and
     * answers `conflict:`; the same call again finishes it, and one for a file
     * already purged answers with nothing deleted.
     *
     * `credential` is the MCP handler's alone, as `redactPageHistory`'s is.
     */
    purgePageFile: a
      .mutation()
      .arguments({
        fileId: a.string().required(),
        actorId: a.string(),
        agent: a.string(),
        credential: a.string(),
      })
      .returns(a.ref('PageFilePurgeResult'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Purges a deleted page (#231): every revision's title and body and every
     * comment's body emptied, every file's bytes purged, and the keyword names
     * it left in `KeywordStat` deleted where nothing else uses them. An active
     * administrator's alone, checked inside the purge's own transactions —
     * `forbidden:` otherwise, or for an agent whose key is no longer valid. A
     * live page is `invalid:` — delete it first. Refused while an export or an
     * import holds the workspace. A call that stops part-way leaves the page
     * unreadable and answers `conflict:`; the same call again goes on, and one
     * for a page already purged answers with nothing done.
     *
     * `credential` is the MCP handler's alone, as `redactPageHistory`'s is.
     */
    purgePage: a
      .mutation()
      .arguments({
        pageId: a.string().required(),
        actorId: a.string(),
        agent: a.string(),
        credential: a.string(),
      })
      .returns(a.ref('PagePurgeResult'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),

    /** Puts the seed pages in place until that has finished once (#123 §4). Never fails for a page. */
    seedPages: a
      .mutation()
      .arguments({
        actorId: a.string(),
        agent: a.string(),
      })
      .returns(a.ref('SeedResult'))
      .handler(a.handler.function(fn.objects))
      .authorization((allow) => [allow.authenticated()]),
  })
  /**
   * The schema-level rules grant the MCP function, and nobody else.
   *
   * `allow.resource` is not expressible on a custom operation, so the grant
   * lives here. Every model declares its own `allow.authenticated()`, so
   * nothing inherits from here.
   */
  .authorization((allow) => [
    // The MCP handler is a client of this API, not a second implementation of
    // it: an agent's write goes through the same operations the web UI calls.
    allow.resource(fn.mcp).to(['query', 'mutate']),
  ])

export type Schema = ClientSchema<ReturnType<typeof buildSchema>>
