import { a, defineData } from '@aws-amplify/backend'
import type { ClientSchema } from '@aws-amplify/backend'

import { postConfirmation } from '../auth/post-confirmation/resource'
import { preSignUp } from '../auth/pre-sign-up/resource'
import { apiKeys } from '../functions/api-keys/resource'
import { artifacts } from '../functions/artifacts/resource'
import { bootstrap } from '../functions/bootstrap/resource'
import { members } from '../functions/members/resource'
import { mcp } from '../functions/mcp/resource'
import { objects } from '../functions/objects/resource'
import { preferences } from '../functions/preferences/resource'
import { viewer } from '../functions/viewer/resource'
import { workspace } from '../functions/workspace/resource'
import {
  AUDIT_ACTIONS,
  CLEANUP_KINDS,
  CLEANUP_PHASES,
  COMMENT_KINDS,
  PAGE_STATUSES,
  PAGE_TYPES,
  TASK_STATUSES,
  TRANSFER_KINDS,
  TRANSFER_PHASES,
} from '../shared/constants'

/**
 * A Cognito group nobody is ever placed in.
 *
 * Every custom operation must carry an authorization rule of its own — it does
 * not inherit the schema's — and none of the rules available to a custom
 * operation can name a function. So the rule here denies every human caller,
 * and the schema-level `allow.resource(...)` grants the two triggers that
 * actually call these. Anything else reaching them would need a membership no
 * account can hold.
 */
const INTERNAL_ONLY = '__alayashiki_internal__'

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
const schema = a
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

    /** An identity envelope, not a blob of every domain field. */
    Object: a
      .model({
        workspaceId: a.id().required(),
        objectId: a.id().required(),
        kind: a.enum(['note', 'task', 'file', 'directory']),
        /** Original Unicode, round-tripped unchanged. */
        title: a.string().required(),
        /** Derived from `title`: NFKC, trimmed, case-folded. Sort key of `byKindTitle`. */
        normalizedTitle: a.string(),
        currentRevisionId: a.string(),
        /** Written by the transaction so listing and search never read `content` or touch S3. */
        snippet: a.string(),
        /**
         * The object's tags, copied here by the same transaction that writes the
         * `ObjectTag` rows.
         *
         * `ObjectTag` stays authoritative — `byTag` needs one row per tag, and a
         * set-valued attribute cannot be an index key. This copy exists so a feed
         * page can show what an object is about without a query per row, which is
         * what a feed cheap enough to poll requires. It is a cache, like
         * `snippet`, and is never read to answer "which objects carry this tag".
         */
        tags: a.string().array(),
        createdByActorId: a.string(),
        lastEditedByActorId: a.string(),
        createdAt: a.string().required(),
        updatedAt: a.string().required(),
        deletedAt: a.string(),
        /**
         * That a purge has been asked for, and that no write may land after it.
         *
         * A purge destroys what an object's revisions said, and the destruction
         * outlives the request that ordered it — the bytes and the revisions
         * are a worker's job. Between the two, a write that succeeded would be
         * content the purge went looking for before it existed. So every
         * mutation's transaction is conditioned on this being absent, and so is
         * every tally write that runs *after* one of those transactions: an
         * `updateTagStats` still in flight would otherwise put the tag string a
         * purge exists to destroy back into `TagStat`'s key.
         *
         * A read check at the door would be a TOCTOU and is not what this is.
         * It is a condition, evaluated in the same transaction as the write it
         * refuses, which is the only place the answer cannot go stale.
         *
         * **In the mutations it is presently subsumed, and that is worth
         * writing down rather than discovering.** A purge tombstones as part of
         * requesting, so no state exists in which this is set and `deletedAt`
         * is not — every one of those transactions already refuses on
         * `attribute_not_exists(deletedAt)`, or on the revision it swaps
         * against. Removing this from any of them therefore fails no test,
         * because none can be written that would not be a fixture asserting
         * itself. It stays because it is the condition the design names, and
         * because the day one of those two stops holding is not the day to
         * discover the fence was resting on it. The tally writes are the other
         * case entirely: there it is load-bearing and observable, since
         * `deletedAt` must *not* refuse them.
         *
         * **Seven conditions are in that position, not five**, and the count is
         * written here so that whoever next asks which of them carry weight
         * does not mistake two of them for tested. The five are the fences in
         * `completeUpload`, `putFile`, `writeRevision`, `deleteNode` and
         * `initiateUpload`. The other two are on the handover that turns a
         * `vocabulary` job into a `purge` one — `#processed = :processed` and
         * `kind = :vocabulary` — and they are subsumed for their own reasons:
         * the handover never writes `processed`, so a worker advancing it
         * changes nothing this depends on, and the only writer that could
         * change `kind` is a second purge of the same object, which the
         * object's own `attribute_not_exists(purgeState)` refuses first.
         *
         * Nothing clears it. "This was purged" is not a state anything returns
         * from.
         */
        purgeState: a.string(),
        // The change feed. These survive deletion on purpose: a feed that omits
        // removals forces every agent to reconcile against a full listing.
        wsUpdatedPk: a.string(),
        wsUpdatedSk: a.string(),
        // Listing keys. Stripped on delete, which is how a tombstone leaves the
        // listing without any filter expression in the read path.
        kindUpdatedPk: a.string(),
        kindUpdatedSk: a.string(),
        kindTitlePk: a.string(),
        /**
         * A file made for an upload that has not arrived, and when it stops
         * being worth waiting for.
         *
         * The node has to exist before an upload can be reserved against it,
         * and whoever started that upload may never come back — a tab closes, a
         * laptop sleeps, a hundred megabytes takes minutes. Until it arrives
         * the node carries none of the keys that put it in a listing, so
         * nothing can be seen that cannot be opened; past this moment it is
         * collected. It is the same shape as an `ObjectBlob` reservation, one
         * level up: that one holds a place for bytes, this one for the record
         * that would name them.
         */
        pendingUntil: a.string(),
        /** `byPending`'s partition. Written with `pendingUntil` and removed when it is. */
        pendingPk: a.string(),
      })
      .identifier(['workspaceId', 'objectId'])
      .secondaryIndexes((index) => [
        index('wsUpdatedPk').sortKeys(['wsUpdatedSk']).name('byWorkspaceUpdated').queryField(null),
        index('kindUpdatedPk').sortKeys(['kindUpdatedSk']).name('byKindUpdated').queryField(null),
        index('kindTitlePk').sortKeys(['normalizedTitle']).name('byKindTitle').queryField(null),
        /*
         * Uploads that were begun and never finished, in the order they gave
         * up. Sparse, like every other work list here: a node that has been
         * published carries neither key, so it is not skipped by the sweep —
         * it is not in front of it.
         */
        index('pendingPk').sortKeys(['pendingUntil']).name('byPending').queryField(null),
      ])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * A row nothing deletes, and only one thing edits.
     *
     * **No path deletes one** — not through a tool, an API or an admin screen —
     * and no path edits one either, with a single exception the canon names:
     * *purge is the single exception, and it is not a delete*. It destroys what
     * a revision **said** — the body, the key a body over the inline limit was
     * spilled to, and the snapshot of the artifact it pointed at — and leaves
     * everything that says the revision happened: `revisionId`,
     * `parentRevisionId` and so the whole chain, `createdAt`, and
     * `createdByActorId`. And it adds rather than only removing: see
     * `redactedAt` below, which is what keeps "the content is gone" and "there
     * never was any" two different states.
     *
     * History being unerasable is the security property standing in place of
     * access control, and that is what survives the exception. What it forbids
     * is the past being *quietly rewritten* — a revision saying something other
     * than what it said, with nothing to show for it. A destruction that leaves
     * the shape of the history intact, records itself on every row it touched,
     * and writes an `AuditEvent` nothing can purge does not do that. **Nothing
     * else may write here.** A field added to this model is a field only a
     * create sets, unless it is part of that one exception.
     */
    ObjectRevision: a
      .model({
        /** `{workspaceId}#{objectId}`: history is workspace-scoped. */
        workspaceObjectId: a.id().required(),
        revisionId: a.id().required(),
        workspaceId: a.string().required(),
        objectId: a.string().required(),
        parentRevisionId: a.string(),
        /** Inline up to 64KB of UTF-8; past that the body lives in S3 under `contentS3Key`. */
        content: a.string(),
        contentS3Key: a.string(),
        contentBytes: a.integer(),
        metadata: a.json(),
        createdByActorId: a.string().required(),
        createdByAgent: a.string(),
        createdAt: a.string().required(),
        actorPk: a.string(),
        actorSk: a.string(),
        // A full snapshot of the artifact this revision points at. `currentArtifactId`
        // on the facet alone cannot reconstruct an earlier revision's bytes.
        artifactId: a.string(),
        artifactVersionId: a.string(),
        artifactChecksumSha256: a.string(),
        artifactSize: a.integer(),
        artifactDeclaredMimeType: a.string(),
        /**
         * The exact key, prefix included.
         *
         * There are two prefixes now, so a reader can no longer work one out
         * from the artifact id. Absent on revisions written before there were
         * two, which is why every reader falls back to `committed/` — that is
         * where all of them are.
         */
        artifactS3Key: a.string(),
        /**
         * When these bytes stop being readable, or absent if they never do.
         *
         * On the revision and not looked up from the artifact row, for the same
         * reason as everything beside it: the artifact row expires, and a
         * revision has to keep meaning what it meant. It is also what every
         * read path checks — the TTL and the lifecycle rule reclaim space, and
         * reclaiming is not refusing.
         */
        artifactExpiresAt: a.string(),
        /**
         * That this revision's content was destroyed, and by which act.
         *
         * **Written as an addition, never as an overwrite of the fields it
         * accompanies.** A purge removes the body and the artifact snapshot,
         * and a revision that simply lost them would be indistinguishable from
         * one that never had any — a rename before those fields were carried,
         * a tombstone, a node made for an upload that never came. History that
         * cannot tell "the content is gone" from "there never was any" is
         * history that lies about what happened to it.
         *
         * Everything else about the revision stays: who wrote it, when, and
         * what it descends from. That is the shape of the exception — the
         * content is erasable and the record of it is not, which is what keeps
         * "the past cannot be quietly rewritten" true through a redaction.
         *
         * `purgeJobId` is the job that carried it out, so the audit row and
         * every revision it touched name each other.
         */
        redactedAt: a.string(),
        redactedByActorId: a.string(),
        purgeJobId: a.string(),
      })
      .identifier(['workspaceObjectId', 'revisionId'])
      .secondaryIndexes((index) => [
        index('actorPk').sortKeys(['actorSk']).name('byActor').queryField(null),
        /*
         * A history, in the order a history is read.
         *
         * The table sorts revisions by their id, which is a random UUID, and a
         * `Limit` is applied before anything is sorted — so asking for fifty
         * and ordering them afterwards returns fifty arbitrary revisions, and
         * past fifty the current one may not be among them. Nothing could page
         * past that either, since the position it would carry is a position in
         * id order.
         *
         * The sort key is `createdAt` alone, against the usual rule that a
         * time-ordered key ends in the item id. That rule exists because two
         * *different objects* can be written in the same millisecond, and this
         * partition holds one object: every revision after the first is written
         * by a transaction that compares and swaps `Object.currentRevisionId`,
         * so two of them cannot commit without a round trip between. It also
         * means every revision ever written is already in this index, because
         * `createdAt` has always been required — an index needing a new
         * attribute would have shown an empty history for everything older
         * than itself.
         */
        index('workspaceObjectId').sortKeys(['createdAt']).name('byObjectTime').queryField(null),
      ])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    TaskFacet: a
      .model({
        workspaceId: a.id().required(),
        objectId: a.id().required(),
        status: a.enum([...TASK_STATUSES]),
        priority: a.integer(),
        dueAt: a.string(),
        completedAt: a.string(),
        statusDuePk: a.string(),
        /**
         * `{dueAt ?? "9999-12-31"}#{createdAt}#{seq}#{objectId}` — an undated
         * task still belongs in the list, and one captured in the same
         * transaction as another still has a place in it.
         *
         * **Two shapes are stored.** `b29c06c` (2026-08-30) added the two
         * elements in the middle and left what was already written alone, so a
         * row untouched since then still carries the `{dueAt}#{objectId}` this
         * comment described until that day. Both order by the date in front,
         * which is the only thing the index is read for, and the migration in
         * `functions/backfill` reads and rewrites both.
         */
        statusDueSk: a.string(),
      })
      .identifier(['workspaceId', 'objectId'])
      .secondaryIndexes((index) => [
        index('statusDuePk').sortKeys(['statusDueSk']).name('byStatusDue').queryField(null),
      ])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /** The tree. `Object.kind` says what a node is; this carries no `nodeType`. */
    FileFacet: a
      .model({
        workspaceId: a.id().required(),
        objectId: a.id().required(),
        /** The authority for hierarchy. Absent on the root, and only there. */
        parentObjectId: a.string(),
        normalizedName: a.string(),
        /** Directories only. Maintained transactionally; deletion is conditioned on it being zero. */
        childCount: a.integer(),
        currentArtifactId: a.string(),
        /** A client claim, never verified. No safety decision uses it. */
        declaredMimeType: a.string(),
        /** Verified — `ContentLength` is the stored length. */
        size: a.integer(),
        // Stripped on delete, which is what keeps a tombstone out of its parent's
        // listing. They live here rather than on `Object`, so the delete action that
        // removes them is the FileFacet update.
        parentNamePk: a.string(),
        parentNameSk: a.string(),
      })
      .identifier(['workspaceId', 'objectId'])
      .secondaryIndexes((index) => [
        index('parentNamePk').sortKeys(['parentNameSk']).name('byParentName').queryField(null),
      ])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * An uploaded file's bytes, and the row that decides whether they are
     * still referenced. Orphan reconciliation reads *this* row strongly
     * consistently: `committed` and the Revision are written in one
     * transaction, so a committed row means the revision exists.
     */
    Artifact: a
      .model({
        artifactId: a.id().required(),
        workspaceId: a.string().required(),
        objectId: a.string().required(),
        memberId: a.string(),
        s3Key: a.string(),
        /** Set at commit from the destination copy's response — never a condition, since it does not exist until then. */
        versionId: a.string(),
        size: a.integer(),
        checksumSha256: a.string(),
        /** Unverified: S3 reads back what the uploader set. A hint for display, never for safety. */
        declaredMimeType: a.string(),
        state: a.enum(['pending', 'committed']),
        /** What makes reconciliation safe: past it, a pending row can no longer commit. */
        expiresAt: a.string(),
        /**
         * How long these bytes are kept, decided when the upload was reserved.
         *
         * It settles the prefix, and the prefix is what a lifecycle rule can
         * read. Nothing about the file changes with it: an ephemeral upload
         * keeps its name, its tags and every revision naming it, and only the
         * bytes go.
         */
        retention: a.enum(['ephemeral', 'permanent']),
        /**
         * When the bytes stop being readable, as Unix epoch **seconds**.
         *
         * A second field rather than a reuse of `expiresAt`, which is an ISO
         * string and means something else entirely — the hour a reservation has
         * to commit in. A DynamoDB TTL only understands epoch seconds in a
         * Number, and configured against anything else it silently never fires.
         *
         * Absent on permanent artifacts, which is what keeps their rows.
         */
        expiresAtEpoch: a.integer(),
        createdAt: a.string().required(),
      })
      .identifier(['artifactId'])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Every stretch of S3 bytes an object has ever named, one row per key.
     *
     * It exists to make one rule true: nothing is written to the bucket that a
     * strongly consistent row does not already name. Nothing else could carry
     * that. A secondary index is eventually consistent, so reading no rows from
     * one proves nothing; `Artifact` is keyed by artifact rather than by object,
     * expires, and never hears about a revision body at all. This is a
     * base-table partition per object, read with `ConsistentRead`.
     *
     * The sort key is the S3 key itself, which is why `pending/{artifactId}` and
     * `committed/{artifactId}` are two rows and not one. They are two stretches
     * of bytes: an upload that copied to the second and then failed its
     * transaction left something the first does not name.
     *
     * Rows outlive what they describe on purpose. There is no TTL here, because
     * a row that expired before its bytes were deleted would leave those bytes
     * with nothing to find them by.
     */
    ObjectBlob: a
      .model({
        /** `{workspaceId}#{objectId}` — the same partition shape the revisions use. */
        workspaceObjectId: a.id().required(),
        /** The exact key, prefix included. Never a prefix and never a pattern. */
        s3Key: a.id().required(),
        workspaceId: a.string().required(),
        objectId: a.string().required(),
        /** Set on an artifact's rows. A revision body has no artifact. */
        artifactId: a.string(),
        /** Set on a revision body's row. An artifact is named by many revisions, not one. */
        revisionId: a.string(),
        state: a.enum(['reserved', 'reaping', 'live']),
        /** When collection may take a reservation. Stripped, with the index key, on `live`. */
        reservedUntil: a.string(),
        /**
         * When these bytes may be collected, on the rows that expire.
         *
         * Written as the row goes `live`, because that is when the retention
         * clock starts. Absent on permanent bytes and on revision bodies, which
         * is what keeps them out of `byExpiry` entirely rather than merely
         * unselected by it.
         */
        expiresAt: a.string(),
        createdAt: a.string().required(),
        /**
         * `byStateReserved`'s partition, written while the row is `reserved` or
         * `reaping` and removed when it goes `live`. The index is the
         * collector's work list, and what is settled is not work.
         */
        blobStatePk: a.string(),
        /** `byExpiry`'s partition. Written with `expiresAt`, and removed when the bytes are taken. */
        blobExpiryPk: a.string(),
      })
      .identifier(['workspaceObjectId', 's3Key'])
      .secondaryIndexes((index) => [
        index('blobStatePk').sortKeys(['reservedUntil']).name('byStateReserved').queryField(null),
        /*
         * Who a key belongs to, asked by the key alone.
         *
         * The bucket sweep walks versions and has nothing but their keys — the
         * object id, which the table partitions on, is exactly what it is
         * missing. This is the only question that cannot be asked of the base
         * table, and it is asked in one place: deciding whether a version left
         * behind before any of this existed is named by anything at all.
         *
         * It is an index, so its silence proves nothing on its own. The sweep
         * that reads it pairs it with a version older than a day, which is time
         * enough for any row to have propagated, and with the flag saying the
         * backfill has given every older key a row to propagate.
         */
        index('s3Key').name('byKey').queryField(null),
        /*
         * What is due to be collected, in the order it comes due.
         *
         * The bucket's lifecycle rule cannot make "seven days" exact on a
         * versioned bucket: expiring a current version writes a delete marker
         * and starts a *second* clock on the bytes underneath, so a rule of
         * seven and seven keeps them for fourteen. This index is what makes the
         * promise true — the sweep reads it and deletes every version of the
         * key outright, which is the operation `ObjectBlob` was built to make
         * possible in the first place.
         */
        index('blobExpiryPk').sortKeys(['expiresAt']).name('byExpiry').queryField(null),
      ])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * One row per (workspace, object, tag). The last hand-maintained
     * projection: a set-valued attribute cannot be a GSI key. Machine
     * namespaces — `user:`, `userId:`, `objectId:` — ride the same mechanism
     * and count against the same 40-tag budget, which is what keeps the
     * transaction's action count closed.
     */
    ObjectTag: a
      .model({
        workspaceObjectId: a.id().required(),
        tag: a.id().required(),
        workspaceId: a.string().required(),
        objectId: a.string().required(),
        tagPk: a.string(),
        /** `{updatedAt}#{objectId}` — rewritten on every write of the object, for every surviving tag. */
        tagSk: a.string(),
        updatedAt: a.string().required(),
      })
      .identifier(['workspaceObjectId', 'tag'])
      .secondaryIndexes((index) => [
        index('tagPk').sortKeys(['tagSk']).name('byTag').queryField(null),
      ])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Which findings are current about one thing — the authority, not a cache.
     *
     * `record_finding` decided what to retire from `byTag`: one eventually
     * consistent page per anchor, deduped and cut to fifty, then narrowed by
     * comparing tags. Both halves of that were wrong for a write. Fifty newer
     * findings about another subject pushed the real predecessor out of reach,
     * and a finding written moments before might not be in the index at all —
     * and `status:` has no index and no filter anywhere, so nothing could even
     * ask which findings are current. Two things stayed marked current and
     * nothing noticed.
     *
     * So the partition is the question: `(anchor, type, subject)`, read
     * strongly consistently off the base table, because "is there anything
     * else" is a question about absence and an index that lags cannot answer
     * one. `objectId` is the sort key rather than the row being one per
     * partition, because **several current findings may legitimately share one
     * key** — a finding about `[A]` and one about `[A, B]` do not retire each
     * other however alike their subjects — and a single row would have to
     * contradict that rule to exist. Retirement is the intersection of the ids
     * under each of the new finding's anchors, which is that same rule as a set
     * operation.
     *
     * No secondary index, deliberately. Every question asked of this table is
     * answered by its own partition, and an index could only answer it less
     * certainly.
     *
     * The rows are written and deleted **inside the transaction that writes the
     * tags they mirror** — `createObject`, `writeRevision` and `deleteObject`
     * are the three, and nothing else changes a note's tags. A separate write
     * would open a window in which the tags and this table disagree, and the
     * whole value of the table is that they cannot.
     */
    FindingCurrent: a
      .model({
        /** `WS#{workspaceId}#FINDING#{type}#{len(anchor)}#{anchor}#{subject}` — see `keys.ts`. */
        findingPk: a.id().required(),
        objectId: a.id().required(),
        workspaceId: a.string().required(),
        /** The three components again, as their own fields: a row has to be readable without parsing its key. */
        anchor: a.string().required(),
        type: a.string().required(),
        /** Empty for a finding written before subjects existed. Never retired automatically; named instead. */
        subject: a.string(),
        updatedAt: a.string().required(),
      })
      .identifier(['findingPk', 'objectId'])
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
     * first registration is *claimed* rather than observed: two simultaneous
     * first sign-ups would both read nothing and both be auto-confirmed.
     */
    Bootstrap: a
      .model({
        pk: a.id().required(),
        state: a.enum(['reserved', 'completed']),
        /** The user name Cognito assigned. Not part of the claim condition — that is what would be forgeable. */
        claimedBy: a.string(),
        claimedAt: a.string(),
        /** Five minutes. A reservation written before a failed `SignUp` must lapse, or the deployment is unrecoverable. */
        expiresAt: a.string(),
      })
      .identifier(['pk'])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * How often each tag is used, and when it was last used.
     *
     * `byTag` answers "which objects carry this tag"; nothing answers "which
     * tags exist", because its partition key names one tag. Suggestion needs the
     * second question — an agent about to mint `project:alayashiki-本体` should
     * be shown that `project:alayashiki` already exists with forty objects in it.
     *
     * The primary key sorts by tag, so one Query returns a namespace in order
     * (`begins_with(tag, "project:")`). Counts are maintained outside the write
     * transaction on purpose: they inform a suggestion, they do not prove
     * anything, and paying two transaction actions per tag change would push a
     * forty-tag object past the hundred-action limit that budget exists to
     * respect.
     */
    /**
     * How often two subjects have been recorded together.
     *
     * This is what relatedness is built from, and it is built from use rather
     * than declared: a parent/child structure over tags has to be maintained by
     * somebody, and nobody maintains one. Two topics that keep appearing on the
     * same records are related because they kept appearing together, which is
     * also how a person's associations form.
     *
     * Only `topic:` tags pair. Every other namespace says where a record is
     * filed, and two records sharing a project are not thereby related.
     *
     * Counted as a difference and not as an occasion: a pair rises when a write
     * forms it and falls when a write breaks it, so the number says how many
     * objects carry both subjects now. Anything else is not comparable with a
     * tag's count, and redundancy divides one by the other.
     *
     * A row that falls to nothing is left at nothing, and taken later by the
     * daily sweep. Not by the cleanup job that emptied it: a create adds to
     * these tallies after its own transaction, so an add can still be on its
     * way while the job runs, and the row's negative is what cancels it when it
     * lands. Removing the row there lets that add write it back — a subject in
     * the vocabulary whose only object is a tombstone. Readers hide anything
     * not above zero, so nothing shows in the meantime.
     */
    TagPair: a
      .model({
        workspaceId: a.id().required(),
        /** The two tags, sorted and joined, so one pair has one row. */
        pair: a.id().required(),
        count: a.integer(),
        lastSeenAt: a.string(),
      })
      .identifier(['workspaceId', 'pair'])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    TagStat: a
      .model({
        workspaceId: a.id().required(),
        tag: a.id().required(),
        namespace: a.string(),
        count: a.integer(),
        lastUsedAt: a.string(),
        tagNamespacePk: a.string(),
        tagNamespaceSk: a.string(),
      })
      .identifier(['workspaceId', 'tag'])
      .secondaryIndexes((index) => [
        // Recency, not raw count: a tag used yesterday is a better suggestion
        // than one used two hundred times last year.
        index('tagNamespacePk').sortKeys(['tagNamespaceSk']).name('byNamespaceUsed').queryField(null),
      ])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * An administrator's decision to admit someone, waiting for them to confirm.
     *
     * Post confirmation cannot tell an approved sign-up from a stale one on its
     * own: Cognito hands it the same event either way, and "the workspace
     * exists" is true for both. Without this row, a delayed confirmation from a
     * bootstrap claimant whose reservation had lapsed becomes an ordinary
     * member — approved by nobody, and able to read everything.
     *
     * The row is written by `approveMember`, and consumed in the same
     * transaction that creates the `Member`, so it admits exactly one person
     * once.
     */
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

    /** Where "who banned whom" is recorded, written in the same transaction as the change it describes. */
    /**
     * How far the one-off backfill has got, one row per phase.
     *
     * The passes it drives are `Scan`s over whole tables, which is work with no
     * bound and no natural place to stop — so each phase keeps DynamoDB's own
     * `LastEvaluatedKey` here and picks it up on the next invocation. A row with
     * `finishedAt` is a phase nothing need do again, which is what lets the
     * whole thing be run repeatedly until it reports itself done.
     *
     * `generation` stamps the rows a marking phase touches, so that the phase
     * reading those marks can tell this run's from an earlier one's. Without it
     * a second run would treat stale marks as evidence and keep rows whose last
     * live tag went away in between.
     *
     * The phase named `complete` is the flag the rest of the system reads. It is
     * written only after a re-scan finds nothing missing, because a backfill
     * that says it is done while a key is still unnamed is worse than one that
     * never ran: it is what a later purge, and the sweep for versions nobody
     * owns, take as permission to delete.
     */
    BackfillState: a
      .model({
        phase: a.id().required(),
        /** DynamoDB's own `LastEvaluatedKey`, handed back to it verbatim. */
        cursor: a.json(),
        /**
         * Progress inside a single row, for the passes where one row is itself
         * unbounded work.
         *
         * Recounting a tag walks every object carrying it, and nothing caps how
         * many that is. A place kept only between rows would leave the popular
         * tag restarted from nothing on every invocation, which is the same
         * failure as a place kept only between pages, one level further in.
         */
        row: a.json(),
        generation: a.string(),
        /**
         * Keys a verifying phase expected to find a row for and did not.
         *
         * Counted rather than listed, and counted with `ADD`, so a crash that
         * makes a page run twice inflates it. That is the safe direction: too
         * high refuses to write the flag, and refusing is what an operator can
         * see and act on. Too low would write it.
         */
        missing: a.integer(),
        finishedAt: a.string(),
        updatedAt: a.string().required(),
      })
      .identifier(['phase'])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Where a sweep that could not finish will start again.
     *
     * One row per sweep, and only the sweeps that walk something unbounded. The
     * `committed/` pass reads every version in the prefix and asks DynamoDB
     * about each, so a bucket with enough history spends a whole invocation
     * without reaching the end — and a pass that always starts at the beginning
     * would then read the same opening range forever and never see the rest.
     *
     * S3 pages by a pair of markers rather than by a token, and those markers
     * are positions in a listing rather than a promise about it: resuming from
     * one is safe even though versions were deleted underneath it. The row is
     * deleted when a pass reaches the end, because "no row" is the honest way to
     * say "start from the beginning".
     */
    SweepCursor: a
      .model({
        /** Which sweep this is the place of. */
        sweep: a.id().required(),
        keyMarker: a.string(),
        versionIdMarker: a.string(),
        updatedAt: a.string().required(),
      })
      .identifier(['sweep'])
      .disableOperations(['queries', 'mutations', 'subscriptions'])
      .authorization((allow) => [allow.authenticated()]),

    /**
     * What a deletion still owes, written by the transaction that deletes.
     *
     * Removing an object is bounded and happens in one transaction; putting the
     * workspace back in order afterwards is not. Forty tags make seven hundred
     * and eighty pairs, and a purge adds every S3 version of every artifact the
     * object's revisions ever named — none of which fits beside the delete. So
     * the delete records what is owed and something else carries it out, which
     * is what makes the second half survive a Lambda dying in the middle of it.
     *
     * **One model for both kinds.** `vocabulary` is the after-work of an
     * ordinary delete and `purge` is a redaction, and they differ only in what
     * the phases after the first do. A second model would have its own lease,
     * its own resumption and its own sweep — and one of the two would sit
     * stopped while everybody watched the other.
     *
     * **The partition is the work list.** `jobPk` is one value for the
     * workspace, so every open job is one strongly consistent `Query` away. A
     * secondary index would have been cheaper and would not do: an index is
     * eventually consistent, reading no rows from one proves nothing, and what
     * is asked here — is there an open job holding a copy of this tag — is a
     * question about absence. A finished job has no row, which is why nothing
     * marks one as done.
     */
    CleanupJob: a
      .model({
        /** `WS#{workspaceId}#CLEANUP` — every open job, in one partition. */
        jobPk: a.id().required(),
        jobId: a.id().required(),
        workspaceId: a.string().required(),
        /** What the job is the aftermath of. Its object may already be a tombstone. */
        objectId: a.string().required(),
        kind: a.enum([...CLEANUP_KINDS]),
        phase: a.enum([...CLEANUP_PHASES]),
        /**
         * The job's own copy of what the object was tagged with.
         *
         * The delete removes the `ObjectTag` rows and empties the cache on the
         * object in the same transaction, so afterwards this is the only record
         * of which counts are wrong — and it is written by that transaction for
         * exactly that reason. It is dropped the moment the vocabulary phase
         * ends: until then a reader is kept away from these tags, and past then
         * nothing needs the strings again.
         */
        tags: a.string().array(),
        /**
         * How far into the job's own list of corrections it has got.
         *
         * A decrement is not idempotent, so this moves in the same
         * `TransactWriteItems` as the decrements it accounts for — a place
         * saved afterwards would let a resumption take a shared tag down twice
         * and corrupt another object's count. It is a position and never a tag:
         * a marker naming what is being erased would be the leak the erasure is
         * for.
         */
        processed: a.integer(),
        /** How many times a worker has taken this job. Nothing reads it; a person does. */
        attempts: a.integer(),
        /**
         * Who is working on it, and until when.
         *
         * The scheduled resumption and a worker started by the delete itself
         * both reach for the same job, and every write the worker makes is
         * conditioned on still holding this. A lease rather than a lock,
         * because the holder is a Lambda that may simply stop existing.
         */
        leaseOwner: a.string(),
        leaseUntil: a.string(),
        /**
         * Before this moment the job cannot be finished, whatever it has done.
         *
         * A purge fences writes at a moment and then has to outlast the
         * presigned PUTs handed out before it — bytes appear after the sweep
         * that looked for them. Nothing sets it on a vocabulary job, which owes
         * no such wait, and the worker honours it whoever wrote it.
         */
        notBefore: a.string(),
        /**
         * Who asked for the destruction, carried so the worker can sign it.
         *
         * The audit row records it once; every revision the worker redacts
         * records it again, because a revision has to say who took its content
         * away without anybody having to go and find the audit row. Written by
         * the request — the worker runs long after the caller has gone, and
         * there is nothing else left by then that names them.
         *
         * Absent on a `vocabulary` job, which redacts nothing.
         */
        requestedByActorId: a.string(),
        /**
         * DynamoDB's own `LastEvaluatedKey`, handed back to it verbatim.
         *
         * The `revisions` phase's place, saved after every revision rather than
         * after every page: a page is a megabyte of revisions, and a run that
         * could not finish one would save nothing and read the same page again
         * for ever. It moves in the same `TransactWriteItems` as the redaction
         * it accounts for.
         */
        cursor: a.json(),
        /**
         * Where a walk of the bucket carries on from. Filled by purge.
         *
         * The `bytes` phase's place: the last key it emptied whole. It is the
         * `ObjectBlob` sort key and the S3 key at once, which is what lets one
         * string say both where the relation carries on and which stretch of
         * bytes was finished.
         *
         * **`versionIdMarker` is declared and a purge never writes one**, and
         * the reason is worth having beside it rather than rediscovering. S3's
         * within-key marker is an opaque id whose position is a fact about the
         * listing, so it has to name an entry that is still there — and a phase
         * that deletes *every* version of a key leaves none. Resuming inside a
         * key is therefore re-listing it from its start, which terminates
         * because what came back has been deleted: the position inside a key is
         * carried by the bucket itself. The field stays because a later walk
         * that keeps something may need it, and because the alternative — a
         * marker naming a version this worker had just deleted — is behaviour
         * AWS documents no answer for.
         */
        keyMarker: a.string(),
        versionIdMarker: a.string(),
        createdAt: a.string().required(),
        updatedAt: a.string().required(),
      })
      .identifier(['jobPk', 'jobId'])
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
     * The purge request is the only writer — a deletion is a tombstone, and the
     * revision that carries it already records who and when.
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
        /** Reserved for the purge (#86). Every write is already conditioned on its absence. */
        purgeState: a.string(),
        // The change feed. Survives deletion, as the object feed does.
        wsUpdatedPk: a.string(),
        wsUpdatedSk: a.string(),
        // Listing keys, each owned by its index and stripped on delete.
        typeStatusPk: a.string(),
        typeStatusSk: a.string(),
        titlePk: a.string(),
        sizePk: a.string(),
        sizeSk: a.string(),
        /** When the keyword rows first fell behind, and `byIndexPending`'s keys. Removed when they catch up. */
        pendingSince: a.string(),
        indexPendingPk: a.string(),
        indexPendingSk: a.string(),
        /**
         * How many transactions have written this row: one more for every
         * create, edit, status change, comment, hide, restore and delete, and
         * nothing for the keyword catch-up. Absent counts as zero.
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
     * reason: nothing deletes one, and the only edit the design allows is the
     * purge's redaction, which adds `redactedAt` beside what it removes.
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
        /** Present only while the comment is active. */
        activeCommentPk: a.string(),
        actorPk: a.string(),
        actorSk: a.string(),
      })
      .identifier(['workspacePageId', 'commentSk'])
      .secondaryIndexes((index) => [
        index('activeCommentPk').sortKeys(['commentSk']).name('byPageActive').queryField(null),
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
     * The sign-up path's writes, exposed as custom mutations.
     *
     * The Cognito triggers call these rather than writing DynamoDB themselves.
     * That is not indirection for its own sake: a trigger that references the
     * tables closes a CloudFormation cycle, because the data stack already
     * references the user pool for its authorization mode. Reaching data
     * through the API leaves one direction — see
     * [DEVELOPMENT.md](../../DEVELOPMENT.md).
     *
     * Each is authorized for exactly the function that calls it, and for
     * nothing else. No member, admin or agent can invoke them.
     */
    /** What a write did, and the revision it produced — the caller's next CAS token. */
    WriteResult: a.customType({
      objectId: a.string().required(),
      revisionId: a.string().required(),
      updatedAt: a.string().required(),
      /**
       * Tasks still open under the same anchors, for the writes that end a
       * phase. Absent everywhere else, and absent when there are none.
       */
      openTasks: a.ref('OpenTask').array(),
      moreOpenTasks: a.boolean(),
      /**
       * The tasks this write closed, and the ones it was asked to close and
       * could not, each with the reason.
       *
       * Both absent when the call named none. A completion runs after this
       * write has already committed, so it cannot be allowed to fail the write
       * — which means the only place a caller can learn that one did not happen
       * is here. A count would not do: "one of three" leaves the caller unable
       * to tell which two are still open.
       */
      completed: a.string().array(),
      notCompleted: a.ref('NotCompleted').array(),
      /**
       * What has happened here lately, and the words in use.
       *
       * Absent whenever it could not be assembled inside its deadline, and
       * dropped by the MCP layer when the payload cannot carry it. Never a
       * reason for anything above it to be missing.
       */
      lately: a.ref('Lately'),
    }),

    /**
     * A task still open under the anchors a write was filed against.
     *
     * Three fields rather than a `TaskRow`: what this answers is "is one of
     * these the thing you just finished", and a due date or a priority does not
     * help with that. Everything else is a `find_context` away, under the
     * anchors the caller has already named.
     */
    OpenTask: a.customType({
      objectId: a.string().required(),
      title: a.string().required(),
      status: a.string().required(),
    }),

    /**
     * A task a write was asked to close and did not, with what stopped it.
     *
     * Named rather than counted, and the reason is the task's own rather than
     * one sentence covering every way this can go: already finished, deleted,
     * not a task and not there at all are four different things for the caller
     * to do next.
     */
    NotCompleted: a.customType({
      objectId: a.string().required(),
      reason: a.string().required(),
    }),

    /**
     * A finding this one should have retired and did not.
     *
     * The same two fields as `NotCompleted` and a type of its own, because
     * GraphQL has no aliases and the one name would then be wrong at one of the
     * two sites: a finding left current is not a task left open, and a schema
     * that said so would mislead every reader of it to save a declaration.
     */
    NotSuperseded: a.customType({
      objectId: a.string().required(),
      reason: a.string().required(),
    }),

    /**
     * A captured line the caller already knows what to do with.
     *
     * Its own type, and an input one — Amplify generates
     * `CapturedDecisionInput` from this for `capture`'s argument — because the
     * three fields belong together: a line offered to agents without criteria
     * is exactly what the one rule about offered tasks refuses, so the pair
     * travels in one structure rather than as parallel arrays a caller could
     * send at different lengths.
     */
    CapturedDecision: a.customType({
      /** One line, one task. What the task is. */
      line: a.string().required(),
      /** What would make it finished, stated so somebody else could tell. */
      criteria: a.string().required(),
      /** Whether agents may take it: `context:agent`, and nothing else. */
      forAgent: a.boolean(),
    }),

    /**
     * What a capture actually wrote.
     *
     * Not a bare list of ids: lines are split and repeats dropped, so the result
     * is not one-to-one with the input, and the caller should be able to see
     * what became a task.
     */
    CaptureResult: a.customType({
      items: a.ref('CapturedTask').array().required(),
      /**
       * What has happened here lately, and the words in use.
       *
       * Absent whenever it could not be assembled inside its deadline, and
       * dropped by the MCP layer when the payload cannot carry it. Never a
       * reason for anything above it to be missing.
       */
      lately: a.ref('Lately'),
    }),

    CapturedTask: a.customType({
      objectId: a.string().required(),
      title: a.string().required(),
    }),

    /** A write that also moved a task, so the caller can see where it landed. */
    TaskWriteResult: a.customType({
      objectId: a.string().required(),
      revisionId: a.string().required(),
      updatedAt: a.string().required(),
      status: a.string().required(),
      /**
       * What has happened here lately, and the words in use.
       *
       * Absent whenever it could not be assembled inside its deadline, and
       * dropped by the MCP layer when the payload cannot carry it. Never a
       * reason for anything above it to be missing.
       */
      lately: a.ref('Lately'),
    }),

    /**
     * One line of the change feed: enough to decide whether to read further,
     * and nothing more.
     *
     * Bodies are absent on purpose. An agent scans this, picks what touches its
     * own work, and calls `readObject` for those alone — which is what keeps a
     * feed from filling a context window with other people's work.
     */
    ChangeItem: a.customType({
      objectId: a.string().required(),
      kind: a.string().required(),
      title: a.string().required(),
      snippet: a.string(),
      tags: a.string().array(),
      updatedAt: a.string().required(),
      lastEditedByActorId: a.string(),
      /** A tombstone appears in the feed as an ordinary change carrying this. */
      deleted: a.boolean().required(),
    }),

    ChangePage: a.customType({
      items: a.ref('ChangeItem').array().required(),
      cursor: a.string(),
    }),

    /** A tag as it is actually used in this workspace. */
    TagUsage: a.customType({
      tag: a.string().required(),
      /** Every use since the tag first appeared. */
      count: a.integer().required(),
      /** Uses within the recent window — what says whether the name is alive now. */
      recentCount: a.integer(),
      lastUsedAt: a.string(),
    }),

    TagUsageList: a.customType({
      items: a.ref('TagUsage').array().required(),
    }),

    /** A reserved upload: where to put the bytes, and what must be sent with them. */
    UploadReservation: a.customType({
      artifactId: a.string().required(),
      url: a.string().required(),
      /** JSON. The signature covers these, so an upload without them is rejected. */
      requiredHeaders: a.string().required(),
    }),

    /**
     * A committed upload, and the revision that now names it.
     *
     * Enough of that revision to show it without asking again. The listings it
     * belongs in are secondary indexes, which are not readable the instant a
     * write returns — so a caller that rendered by re-reading them would
     * sometimes not find what it had just been told succeeded.
     */
    UploadResult: a.customType({
      objectId: a.string().required(),
      revisionId: a.string().required(),
      updatedAt: a.string().required(),
      artifactId: a.string().required(),
      artifactSize: a.integer(),
      /** When these bytes stop being readable, or absent if they do not. */
      artifactExpiresAt: a.string(),
    }),

    /** A short-lived link to exactly the bytes a revision names. */
    DownloadLink: a.customType({
      url: a.string().required(),
      /**
       * Which revision answered, resolved rather than echoed: a caller that
       * asked for none still gets the one it got, and `describeFile` needs it.
       */
      revisionId: a.string().required(),
      /**
       * The bytes behind the link, named. A reader that has looked at a file
       * and wants to write down what it is has to be able to say which stretch
       * of bytes it looked at, and only this says so — a key is reused across
       * versions and a revision id is not the bytes.
       */
      artifactId: a.string().required(),
      /** How long the link lives, which is never longer than the bytes do. */
      expiresInSeconds: a.integer().required(),
      /** When the bytes themselves go, or absent if they do not. Not the link's own life. */
      expiresAt: a.string(),
      size: a.integer(),
      checksumSha256: a.string(),
      /** Read back from S3, never verified. A hint for display, not a safety decision. */
      declaredMimeType: a.string(),
    }),

    /** Someone in the workspace. */
    MemberSummary: a.customType({
      memberId: a.string().required(),
      email: a.string(),
      role: a.string().required(),
      status: a.string().required(),
      createdAt: a.string().required(),
    }),

    /** Someone who signed up and is waiting. They hold no token and reach nothing. */
    PendingMember: a.customType({
      username: a.string().required(),
      email: a.string(),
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

    /** One entry in an object's history. */
    RevisionEntry: a.customType({
      revisionId: a.string().required(),
      parentRevisionId: a.string(),
      createdAt: a.string().required(),
      createdByActorId: a.string().required(),
      /** `web` for a person, an agent's label when a key was used. */
      createdByAgent: a.string(),
      contentBytes: a.integer(),
      artifactId: a.string(),
      /** What the uploaded body of this revision weighs. Absent where there is none. */
      artifactSize: a.integer(),
      /**
       * When this revision's bytes stop being readable, or absent if they do not.
       *
       * Carried in the listing because a history is read as a list: without it
       * a screen showing twenty versions would have to ask about each one to
       * find out which are still there, and asking is a signed URL apiece.
       */
      artifactExpiresAt: a.string(),
    }),

    RevisionList: a.customType({
      items: a.ref('RevisionEntry').array().required(),
      /** Where the next page of older revisions starts. Absent at the end of the history. */
      cursor: a.string(),
    }),

    /** One of the two guides, capped to what a session can afford to carry. */
    Guide: a.customType({
      objectId: a.string().required(),
      title: a.string().required(),
      content: a.string().required(),
      truncated: a.boolean().required(),
      updatedAt: a.string().required(),
    }),

    /** A tag in use, with how often. */
    VocabularyTag: a.customType({
      tag: a.string().required(),
      count: a.integer().required(),
    }),

    VocabularyNamespace: a.customType({
      namespace: a.string().required(),
      tags: a.ref('VocabularyTag').array().required(),
    }),

    /**
     * What other agents did here lately, carried on answers that were already
     * being read.
     *
     * A client with no session hook is oriented once, at `initialize`, and then
     * hears nothing until it asks. It does not ask. So the news rides along on
     * the writes and the searches an agent makes anyway — stateless, with no
     * cursor and no per-key mark, because several agents share one key and a
     * mark on the key would have them eating each other's news. Whoever
     * receives it de-duplicates: only the receiver knows what it has seen.
     */
    Lately: a.customType({
      /** What to do with a row. A list of ids says nothing about how to read one. */
      readWith: a.string().required(),
      /**
       * The most recently touched notes and tasks, newest first.
       *
       * Not filtered by who wrote them: the caller's own writes are in here,
       * because a workspace has no notion of "yours" that would survive two
       * agents on one key. Nor is the caller's own latest write promised to
       * appear — the index it comes from is eventually consistent.
       */
      recent: a.ref('LatelyRow').array().required(),
      /**
       * Whether `recent` is short for a reason other than a quiet workspace.
       *
       * The index carries files, directories and tombstones beside the notes,
       * and the block has a byte cap. Either can leave a short list — which a
       * reader whose only window on this workspace is this block would take for
       * "nobody has written anything". That is the opposite of what happened,
       * so it is said rather than left to be inferred.
       */
      cutShort: a.boolean().required(),
      /**
       * The tags in use, minus the ones an open cleanup job still owes a
       * correction on. Absent, rather than partial, when that exclusion could
       * not be applied to the whole of it — and absent, too, when there was no
       * room left for any of it. Present and empty when it was answered and
       * this workspace uses no tags, which is a fact rather than a failure.
       */
      vocabulary: a.ref('VocabularyNamespace').array(),
    }),

    /** One row of it, carrying the id that reads it back. */
    LatelyRow: a.customType({
      objectId: a.string().required(),
      kind: a.string().required(),
      title: a.string().required(),
      snippet: a.string(),
      tags: a.string().array(),
      updatedAt: a.string().required(),
    }),

    /**
     * What this workspace is like right now: the conventions, what the caller
     * has been doing, what everyone else has, and the vocabulary in use.
     */
    /**
     * A few rows of a list, and whether the list goes on.
     *
     * No total: a Query returns the count of one page, not of the workspace,
     * and a real total would mean walking every page on every session.
     */
    TaskList: a.customType({
      items: a.ref('TaskRow').array().required(),
      hasMore: a.boolean().required(),
      /**
       * Where to carry on from, for the lists that can be carried on.
       *
       * `hasMore` alone sends the reader back to the top: it says there is more
       * without saying where, and the call it prompts re-sends what has just
       * been shown. Absent where the list has no continuation of its own.
       */
      cursor: a.string(),
    }),

    Orientation: a.customType({
      /** So a long session can notice an identity change without reconnecting. */
      identity: a.ref('WorkspaceIdentity'),
      workspaceGuide: a.ref('Guide'),
      personalGuide: a.ref('Guide'),
      /** Addressed to the caller and still open, most recently touched first. */
      myTasks: a.ref('TaskList'),
      /**
       * Offered to agents, actionable now, and held by nobody.
       *
       * Separate from `myTasks` because nothing addresses it to anyone: a task
       * moved to `next` for agents in general is owed by whoever picks it up,
       * and a session shown only what is addressed to it never sees one.
       */
      agentQueue: a.ref('TaskList'),
      /** Captured and not yet decided on, longest-waiting first. */
      inbox: a.ref('TaskList'),
      /**
       * Blocked and still blocked, with how long since each was touched.
       *
       * Separate from `myTasks` for the reason `agentQueue` is: that list
       * drives on the caller's own address, so a task waiting on somebody else
       * — or on an event rather than a person — appeared in no session at all.
       * Waiting is the one state that ends because of something outside this
       * workspace, and nothing here goes and looks, so being shown it again is
       * what moves it along.
       */
      waiting: a.ref('TaskList'),
      myRecent: a.ref('ObjectSummary').array().required(),
      recentElsewhere: a.ref('ObjectSummary').array().required(),
      vocabulary: a.ref('VocabularyNamespace').array().required(),
      /**
       * What has happened here lately, and the words in use.
       *
       * Absent whenever it could not be assembled inside its deadline, and
       * dropped by the MCP layer when the payload cannot carry it. Never a
       * reason for anything above it to be missing.
       */
      lately: a.ref('Lately'),
    }),

    /** A task as the task screen shows it. */
    TaskRow: a.customType({
      objectId: a.string().required(),
      title: a.string().required(),
      snippet: a.string(),
      tags: a.string().array(),
      status: a.string().required(),
      /** Absent means undated; those sort last rather than disappearing. */
      dueAt: a.string(),
      priority: a.integer(),
      /**
       * Who the task is addressed to. Empty means nobody holds it.
       *
       * The same pair `ContextItem` carries, and here for the same reason: a
       * session is offered these rows and has to be able to tell what it may
       * take. Every listing that returns a `TaskRow` fills both in, so an empty
       * `holders` says nobody holds it rather than that this query did not look.
       */
      holders: a.string().array(),
      /**
       * What a reader may do with it — `available`, `needsClarification`,
       * `notOffered`, `notNow`, `heldBySelf`, `heldByOther`. Only `available` is
       * an invitation to claim.
       */
      availability: a.string(),
      currentRevisionId: a.string().required(),
      updatedAt: a.string().required(),
      /**
       * Whole days since the last write of any kind to this task.
       *
       * Named for what it measures. It is `updatedAt` — the last write — and
       * **not** how long the task has been in its current state: nothing in
       * this system records when a task entered one, because a transition
       * rewrites the facet with `seq` 0 and `byStatusDue` sorts on `createdAt`.
       * For a task blocked a moment ago the two agree, and they part company
       * the next time anybody edits the body. A number measuring one thing
       * under the name of another is worse than no number, so this carries the
       * name of the thing it measures.
       *
       * Filled by every listing that returns a `TaskRow`, like `holders` and
       * `availability` beside it, so a zero means "written to today" rather
       * than "this query did not look".
       */
      untouchedForDays: a.integer(),
    }),

    TaskPage: a.customType({
      items: a.ref('TaskRow').array().required(),
      cursor: a.string(),
    }),

    /** A file handed over, and the drop it landed in. */
    FileDrop: a.customType({
      objectId: a.string().required(),
      revisionId: a.string().required(),
      updatedAt: a.string().required(),
      /** Pass this back to put the next file beside this one. */
      bucket: a.string().required(),
    }),

    /** A node in the tree, paired with the id that is its identity. */
    DirectoryEntry: a.customType({
      objectId: a.string().required(),
      kind: a.string().required(),
      title: a.string().required(),
      currentRevisionId: a.string().required(),
      updatedAt: a.string().required(),
      tags: a.string().array(),
    }),

    DirectoryPage: a.customType({
      items: a.ref('DirectoryEntry').array().required(),
      cursor: a.string(),
    }),

    /**
     * Something an anchor knows about: a finding, a task still owed on the same
     * subject, or a file somebody put there.
     *
     * One shape for both, rather than two lists. What a caller wants is "what
     * is the state of this thing", and splitting that by kind makes every
     * reader merge it back — and makes a cursor per section, which is where the
     * two-section version came apart.
     */
    ContextItem: a.customType({
      objectId: a.string().required(),
      /** `note`, `task` or `file`. The fields below that only one kind carries say which. */
      kind: a.string().required(),
      title: a.string().required(),
      snippet: a.string(),
      tags: a.string().array(),
      updatedAt: a.string().required(),
      /**
       * A note's `current` or `superseded`; a task's GTD state; a file's
       * `readable`, `expired` or `empty`. One field, carrying whichever of them
       * means something for the kind.
       */
      status: a.string().required(),
      /** Tasks only, and only when dated. A calendar day, `YYYY-MM-DD`. */
      dueAt: a.string(),
      /** Tasks only: who the task is addressed to. Empty means nobody holds it. */
      holders: a.string().array(),
      /**
       * Tasks only: what a reader may do with it — `available`,
       * `needsClarification`, `notOffered`, `notNow`, `heldBySelf`,
       * `heldByOther`. Only `available` is an invitation to claim.
       */
      availability: a.string(),
      /** Files only: what the uploader said the bytes are. Never verified. */
      mimeType: a.string(),
      /** Files only: how long the bytes are, as S3 stored them. */
      sizeBytes: a.integer(),
      /** Files only: `ephemeral` or `permanent`. Absent when nothing names the bytes. */
      retention: a.string(),
      /** Files only, and only when ephemeral: when the bytes stop being readable. */
      bytesExpireAt: a.string(),
      lastEditedByActorId: a.string(),
    }),

    ContextList: a.customType({
      items: a.ref('ContextItem').array().required(),
      /**
       * Where to carry on from. Present whenever the driving index has not been
       * read to its end — including when this page matched nothing, which is
       * how a filtered search gets past a stretch that did not match.
       */
      cursor: a.string(),
      /**
       * What has happened here lately, and the words in use.
       *
       * Absent whenever it could not be assembled inside its deadline, and
       * dropped by the MCP layer when the payload cannot carry it. Never a
       * reason for anything above it to be missing.
       */
      lately: a.ref('Lately'),
    }),

    /** A write, plus what it retired. */
    FindingResult: a.customType({
      objectId: a.string().required(),
      revisionId: a.string().required(),
      updatedAt: a.string().required(),
      supersededObjectIds: a.string().array(),
      /** What was retired, by name. A count cannot be checked. */
      supersededTitles: a.string().array(),
      /**
       * Findings this one was about to retire and could not, each with the
       * reason.
       *
       * Absent when every retirement went through, which is the ordinary case.
       * It has to be said here because a caller cannot work it out: it never
       * saw the candidates, so `supersededObjectIds` naming three tells it
       * nothing about a fourth that failed. What is left behind is two findings
       * both claiming to be current about one subject, and the next reader of
       * that subject has no way to choose between them.
       *
       * Nothing is inconsistent while it lasts — the index row is removed by
       * the same transaction that marks the finding superseded, so a failure
       * leaves the tags and the index agreeing — and the next finding about the
       * subject retires both. This is how a caller learns it does not have to
       * wait for that: `update_object`, with `status:current` taken off, does it
       * now.
       */
      notSuperseded: a.ref('NotSuperseded').array(),
      /**
       * Findings under the same anchors that carry no subject, so nothing could
       * tell whether they were about this. Yours to retire or leave.
       */
      mayReplace: a.string().array(),
      placement: a.ref('PlacementAdvice'),
      /**
       * The tasks this write closed, and the ones it was asked to close and
       * could not, each with the reason.
       *
       * Both absent when the call named none. A completion runs after this
       * write has already committed, so it cannot be allowed to fail the write
       * — which means the only place a caller can learn that one did not happen
       * is here. A count would not do: "one of three" leaves the caller unable
       * to tell which two are still open.
       */
      completed: a.string().array(),
      notCompleted: a.ref('NotCompleted').array(),
      /**
       * Tasks still open under these anchors, newest first, and whether any
       * were left out.
       *
       * Here because a phase ending is exactly when somebody would close one,
       * and closing it is a second act that does not happen on its own. Absent
       * when there are none: an empty heading is a thing to read past.
       */
      openTasks: a.ref('OpenTask').array(),
      /**
       * True when a fourth open task was actually seen, or when the search
       * could not rule one out. False only after every stream was read to its
       * end without meeting one.
       */
      moreOpenTasks: a.boolean(),
      /**
       * What has happened here lately, and the words in use.
       *
       * Absent whenever it could not be assembled inside its deadline, and
       * dropped by the MCP layer when the payload cannot carry it. Never a
       * reason for anything above it to be missing.
       */
      lately: a.ref('Lately'),
    }),

    /**
     * Where else a finding belongs, given what it claims and who reads here.
     *
     * Two lists, not one: the canonical home is where the authoritative version
     * lives, while a copy exists because a *different set of people* read a
     * different workspace and a pointer is worth nothing to someone who cannot
     * follow it. `copyTo` names candidates, not obligations - copied
     * unconditionally, every lesson ends up in every workspace.
     */
    PlacementAdvice: a.customType({
      advice: a.string().required(),
      canonicalIn: a.string().array().required(),
      copyTo: a.string().array().required(),
      /** False when nobody has said what this workspace is for. */
      determined: a.boolean().required(),
    }),

    /** A listing row: metadata and a snippet. Bodies are fetched one at a time, deliberately. */
    ObjectSummary: a.customType({
      objectId: a.string().required(),
      kind: a.string().required(),
      title: a.string().required(),
      snippet: a.string(),
      /** From the copy on the Object row, so a listing still costs one query. */
      tags: a.string().array(),
      currentRevisionId: a.string().required(),
      updatedAt: a.string().required(),
      lastEditedByActorId: a.string(),
    }),

    /** One page, plus the cursor that says whether more remains. */
    ObjectPage: a.customType({
      items: a.ref('ObjectSummary').array().required(),
      cursor: a.string(),
    }),

    /** One object with a body: its current one, or the one a named revision wrote. */
    ObjectDetail: a.customType({
      objectId: a.string().required(),
      kind: a.string().required(),
      title: a.string().required(),
      /**
       * The body of the revision `revisionId` names.
       *
       * Empty when `redactedAt` is set, because then there is nothing to
       * return — not because the revision said nothing. The two are told apart
       * by that field and nowhere else.
       */
      content: a.string().required(),
      /**
       * Which revision the body came from: the current one unless an older one
       * was asked for.
       *
       * `title` and `tags` are the object's as it stands either way — a
       * revision stores a body and no title — so a read of an older revision
       * is its text beside the object's present name, not a snapshot of what
       * the object looked like then.
       */
      revisionId: a.string(),
      /**
       * That this revision's content was destroyed by a purge, and when.
       *
       * Absent on every revision that still has its body. A reader handed an
       * empty `content` with nothing beside it would have to guess whether the
       * revision was empty or has been emptied.
       */
      redactedAt: a.string(),
      /**
       * That the object itself is a tombstone, and when it was deleted.
       *
       * Only a read that names a revision ever sees this: reading an object's
       * current body stops at `object not found`, which is what keeps a deleted
       * object out of every ordinary path. Its history stays readable, which is
       * what `delete_object` has always promised.
       */
      deletedAt: a.string(),
      currentRevisionId: a.string().required(),
      createdAt: a.string().required(),
      updatedAt: a.string().required(),
      createdByActorId: a.string(),
      lastEditedByActorId: a.string(),
      tags: a.string().array(),
      /**
       * Tasks only. Reading a task without its state told the caller everything
       * except the one thing it needed to decide what to do next.
       */
      status: a.string(),
      dueAt: a.string(),
      priority: a.integer(),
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

    VocabularySignal: a.customType({
      /** `near-duplicate` | `over-broad` | `redundant` | `orphan`. */
      kind: a.string().required(),
      tags: a.string().array().required(),
      /** What was observed, in words. Never a conclusion. */
      detail: a.string().required(),
    }),

    VocabularyReview: a.customType({
      signals: a.ref('VocabularySignal').array().required(),
      /** Live objects, which is what the shares above were measured against. */
      totalObjects: a.integer().required(),
      /**
       * False when counting stopped early. The shares depend on the whole, so
       * over-broad is not reported at all rather than reported from a part.
       */
      complete: a.boolean().required(),
    }),

    RetagResult: a.customType({
      /** How many objects were rewritten. Each has a new revision. */
      changed: a.integer().required(),
      /** Objects the rewrite could not touch, with why. */
      skipped: a.string().array().required(),
      /**
       * More carry the tag than one pass rewrites. Call it again — the pass is
       * resumable, and what was missed is still there.
       */
      more: a.boolean().required(),
    }),

    /** A freshly issued key. The plaintext appears here once and is never stored. */
    IssuedApiKey: a.customType({
      keyId: a.string().required(),
      token: a.string().required(),
      agentLabel: a.string(),
      createdAt: a.string().required(),
    }),

    /** A key as it can be shown afterwards: everything except the secret. */
    ApiKeySummary: a.customType({
      keyId: a.string().required(),
      agentLabel: a.string(),
      createdAt: a.string().required(),
      expiresAt: a.string(),
      revokedAt: a.string(),
      lastUsedAt: a.string(),
    }),

    ApiKeyList: a.customType({
      items: a.ref('ApiKeySummary').array().required(),
    }),

    RevokedApiKey: a.customType({
      keyId: a.string().required(),
      revokedAt: a.string().required(),
    }),

    /** What a sign-up write did, in a word the caller can branch on. */
    OperationOutcome: a.customType({
      outcome: a.string().required(),
    }),

    /**
     * What a purge request left behind: the fence, and the job that finishes it.
     *
     * `alreadyRequested` is how a repeat says so. Asking twice is not an error
     * — the first answer may never have arrived — and it must not make a second
     * job, because two jobs over one object would each carry a copy of what the
     * other is destroying.
     */
    PurgeRequest: a.customType({
      objectId: a.string().required(),
      /**
       * The `CleanupJob` carrying the rest of it. The same one on a repeat —
       * and absent on a repeat that arrives after the job has finished, since a
       * finished job is one with no row and inventing an id would be worse than
       * saying nothing.
       */
      jobId: a.string(),
      requestedAt: a.string().required(),
      alreadyRequested: a.boolean().required(),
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
     * Who the caller is, resolved from the `Member` row rather than the token.
     *
     * Every authenticated path needs this answer, and a GraphQL schema needs a
     * query root: with every generated operation disabled, without a custom
     * query there is no `Query` type and AppSync rejects the schema outright.
     */
    getViewer: a
      .query()
      .returns(a.ref('ViewerMember'))
      .handler(a.handler.function(viewer))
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
      .handler(a.handler.function(preferences))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Notes and tasks: create, read, update, delete, and one page of a listing.
     *
     * Each write is one `TransactWriteItems` — the new revision, the `Object`
     * with a compare-and-swap on the revision the caller last saw, the facet if
     * the kind has one, and every tag row including the survivors whose sort key
     * moves. A CAS mismatch comes back as a conflict rather than a lost write.
     *
     * Audit fields are never arguments. The transaction derives them from the
     * caller's identity, so nobody writes history in somebody else's name.
     */
    createObject: a
      .mutation()
      .arguments({
        kind: a.string().required(),
        title: a.string().required(),
        content: a.string(),
        tags: a.string().array(),
        status: a.string(),
        /** A calendar day, `YYYY-MM-DD`. Tasks only; refused in any other shape. */
        dueAt: a.string(),
        priority: a.integer(),
        // Named by the MCP handler after it verified an API key. A signed-in
        // caller's value is discarded — the handler takes the actor from the
        // token instead, so nobody writes history in somebody else's name.
        actorId: a.string(),
        agent: a.string(),
        /** False when the caller has no time for the `lately` block. Absent means it does. */
        withLately: a.boolean(),
      })
      .returns(a.ref('WriteResult'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    updateObject: a
      .mutation()
      .arguments({
        objectId: a.string().required(),
        // The revision the caller last saw. This is the compare-and-swap.
        expectedRevisionId: a.string().required(),
        title: a.string(),
        content: a.string(),
        tags: a.string().array(),
        status: a.string(),
        /** A calendar day, `YYYY-MM-DD`. Tasks only; refused in any other shape. */
        dueAt: a.string(),
        priority: a.integer(),
        actorId: a.string(),
        agent: a.string(),
        /** False when the caller has no time for the `lately` block. Absent means it does. */
        withLately: a.boolean(),
      })
      .returns(a.ref('WriteResult'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    deleteObject: a
      .mutation()
      .arguments({
        objectId: a.string().required(),
        expectedRevisionId: a.string().required(),
        actorId: a.string(),
        agent: a.string(),
      })
      .returns(a.ref('WriteResult'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Named apart from the model.
     *
     * A custom operation must not share a name with one derived from a model —
     * `Object` would generate `getObject` and `listObjects` — because the field
     * signatures merge even when every generated operation is disabled. The
     * result is a field with this resolver and the generated arguments, which
     * fails at call time asking for a `workspaceId` nobody passes.
     */
    listObjectsByKind: a
      .query()
      .arguments({
        kind: a.string().required(),
        limit: a.integer(),
        cursor: a.string(),
        // Reads resolve a member too: a listing is data, and a banned member's
        // agent must not page through it either.
        actorId: a.string(),
      })
      .returns(a.ref('ObjectPage'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * The objects whose titles begin with what somebody typed, in title order.
     *
     * The one reader of `byKindTitle`, which until now was written on every
     * create and every rename and queried by nothing. Its sort key is the
     * normalised title itself, so `begins_with` is the only condition it takes:
     * **a prefix of a title matches, the middle of a title does not, and no body
     * is read.** Said here as well as in the tool description and on the screen,
     * because a search that looks like a full-text search is one that silently
     * misses things.
     *
     * `kinds` defaults to notes and tasks. Every kind carries the index's keys,
     * so a caller may name a file or a directory; those two have the tree to be
     * found in.
     */
    searchTitles: a
      .query()
      .arguments({
        /** Matched against the normalised title. Blank space is refused, not widened. */
        prefix: a.string().required(),
        kinds: a.string().array(),
        limit: a.integer(),
        cursor: a.string(),
        // Reads resolve a member too, for the reason the listing beside this one
        // does: a banned member's agent must not search through it either.
        actorId: a.string(),
      })
      .returns(a.ref('ObjectPage'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * What changed in this workspace, oldest first, from a cursor.
     *
     * Driven by `byWorkspaceUpdated`, whose sort key ends in the object id, so a
     * cursor needs no overlap and no de-duplication. Deletions are included:
     * a feed that omitted them would force every agent to reconcile against a
     * full listing to notice one, which is the read the feed exists to avoid.
     */
    /**
     * The tags in use, optionally within one namespace.
     *
     * One Query over one partition, ordered by tag, so `project:` comes back
     * together and in order — which is what makes suggesting an existing tag
     * cheap enough to do on every call.
     */
    /**
     * What is already known about an anchor — a repository, a document, a
     * project — before planning work on it again.
     *
     * Drives on `byTag`, hydrates the objects, and filters by type here,
     * because a tag row carries neither the type nor the status and a
     * `FilterExpression` cannot span models.
     */
    /**
     * Files and directories.
     *
     * Every one of these is a single `TransactWriteItems` carrying a check that
     * the parent is an undeleted directory, the parent's child counter, and a
     * compare-and-swap on `Workspace.treeVersion` — which is what stops two
     * concurrent moves from each passing an ancestor walk and leaving a cycle.
     *
     * Identity is `objectId`. Nothing here takes a path: names are not unique
     * within a directory, so a path can address more than one node.
     */
    /**
     * Membership administration.
     *
     * Each of these checks the caller's own `Member` row for `role = admin`,
     * read strongly consistent — a demotion has to bite immediately rather than
     * when a token expires. Role changes carry the workspace's admin count in
     * the same transaction, conditioned on staying above one, so two
     * administrators cannot demote each other into an empty room.
     */
    /**
     * File bodies.
     *
     * An upload is reserved, sent straight to S3 against a signed URL that
     * covers its checksum, and then committed — at which point the exact
     * version that was checked is copied where lifecycle rules cannot reach it,
     * and a revision records that version. Nothing else ever touches the bucket.
     */
    initiateUpload: a
      .mutation()
      .arguments({
        objectId: a.string().required(),
        size: a.integer().required(),
        /** Base64 SHA-256, as S3 expects it. Signed into the URL and checked again at commit. */
        checksumSha256: a.string().required(),
        declaredMimeType: a.string(),
        /**
         * `ephemeral` or `permanent`, and permanent by default here: an upload
         * against a node somebody placed in the tree is something they decided
         * to keep. The period is not an argument — it is a constant, because a
         * lifetime offered is a lifetime that has to be chosen every time.
         */
        retention: a.string(),
        actorId: a.string(),
      })
      .returns(a.ref('UploadReservation'))
      .handler(a.handler.function(artifacts))
      .authorization((allow) => [allow.authenticated()]),

    completeUpload: a
      .mutation()
      .arguments({
        artifactId: a.string().required(),
        objectId: a.string().required(),
        expectedRevisionId: a.string().required(),
        actorId: a.string(),
        agent: a.string(),
      })
      .returns(a.ref('UploadResult'))
      .handler(a.handler.function(artifacts))
      .authorization((allow) => [allow.authenticated()]),

    getDownloadUrl: a
      .query()
      .arguments({
        objectId: a.string().required(),
        /** Defaults to the current revision. Any earlier one still resolves to its own bytes. */
        revisionId: a.string(),
        actorId: a.string(),
      })
      .returns(a.ref('DownloadLink'))
      .handler(a.handler.function(artifacts))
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
      .handler(a.handler.function(members))
      .authorization((allow) => [allow.authenticated()]),

    /** Everyone waiting to be let in, a page at a time. Admin-only, as `listMembers` is. */
    listPendingSignUps: a
      .query()
      .arguments({ limit: a.integer(), cursor: a.string() })
      .returns(a.ref('PendingPage'))
      .handler(a.handler.function(members))
      .authorization((allow) => [allow.authenticated()]),

    approveMember: a
      .mutation()
      .arguments({ username: a.string().required() })
      .returns(a.ref('MembershipChange'))
      .handler(a.handler.function(members))
      .authorization((allow) => [allow.authenticated()]),

    setMemberRole: a
      .mutation()
      .arguments({ memberId: a.string().required(), role: a.string().required() })
      .returns(a.ref('MembershipChange'))
      .handler(a.handler.function(members))
      .authorization((allow) => [allow.authenticated()]),

    banMember: a
      .mutation()
      .arguments({ memberId: a.string().required() })
      .returns(a.ref('MembershipChange'))
      .handler(a.handler.function(members))
      .authorization((allow) => [allow.authenticated()]),

    /** Every membership change, newest first, a page at a time. Admin-only, as `listMembers` is. */
    listMembershipEvents: a
      .query()
      .arguments({ limit: a.integer(), cursor: a.string() })
      .returns(a.ref('MembershipEventList'))
      .handler(a.handler.function(members))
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
      .handler(a.handler.function(members))
      .authorization((allow) => [allow.authenticated()]),

    createNode: a
      .mutation()
      .arguments({
        kind: a.string().required(),
        parentObjectId: a.string().required(),
        title: a.string().required(),
        content: a.string(),
        tags: a.string().array(),
        /**
         * Make it, but keep it out of its parent's listing until something
         * publishes it.
         *
         * For a file whose bytes are still on their way. The node has to exist
         * before an upload can be reserved against it, and a node that is
         * listed before its bytes arrive is a file that can be seen and cannot
         * be opened — which is what stays behind when the browser doing the
         * uploading is closed. `completeUpload` publishes it.
         */
        unlisted: a.boolean(),
        actorId: a.string(),
        agent: a.string(),
      })
      .returns(a.ref('WriteResult'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    renameNode: a
      .mutation()
      .arguments({
        objectId: a.string().required(),
        expectedRevisionId: a.string().required(),
        title: a.string().required(),
        actorId: a.string(),
        agent: a.string(),
      })
      .returns(a.ref('WriteResult'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    moveNode: a
      .mutation()
      .arguments({
        objectId: a.string().required(),
        expectedRevisionId: a.string().required(),
        newParentObjectId: a.string().required(),
        actorId: a.string(),
        agent: a.string(),
      })
      .returns(a.ref('WriteResult'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    deleteNode: a
      .mutation()
      .arguments({
        objectId: a.string().required(),
        expectedRevisionId: a.string().required(),
        actorId: a.string(),
        agent: a.string(),
      })
      .returns(a.ref('WriteResult'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Destroy what a file's revisions said, leaving the revisions standing.
     *
     * The one operation in this system that takes something out of history
     * rather than adding to it, and it is shaped by that. It is **reserved to
     * people**: the caller is `identity.sub` and nothing else, with no fall
     * back to an `actorId` argument — which is why the argument is not here to
     * be sent. An IAM-signed call carries no `sub`, so an agent is refused even
     * when the key it holds belongs to the creator, and purge appears in no MCP
     * tool list. Destroying content is not a thing an agent should be able to
     * be talked into.
     *
     * The second axis is the object: whoever created it, or an admin. It is the
     * only place in this system where who you are decides what may be done to
     * data, and it is two axes rather than one because routing "I just pasted a
     * secret" through somebody else only makes the mistake live longer.
     *
     * There is no `expectedRevisionId`. A compare-and-swap says "destroy this
     * version and not the one after it", and partial redaction is refused: the
     * unit is one object with all of its revisions. Re-sending is the same
     * request and answers with the same job.
     */
    purgeObject: a
      .mutation()
      .arguments({
        objectId: a.string().required(),
      })
      .returns(a.ref('PurgeRequest'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    listDirectory: a
      .query()
      .arguments({
        parentObjectId: a.string().required(),
        limit: a.integer(),
        cursor: a.string(),
        actorId: a.string(),
      })
      .returns(a.ref('DirectoryPage'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    findContext: a
      .query()
      .arguments({
        /** At most five. Each is a driving stream the merge needs a head from. */
        anchors: a.string().array().required(),
        /** Which findings, and notes only: a task carries no `type:` tag. */
        types: a.string().array(),
        /**
         * `note`, `task`, or both — which is the default when neither this nor
         * `types` is given. Naming `types` alone asks for notes, because that
         * is what those callers were asking for before tasks were answerable.
         */
        kinds: a.string().array(),
        limit: a.integer(),
        cursor: a.string(),
        actorId: a.string(),
        /** False when the caller has no time for the `lately` block. Absent means it does. */
        withLately: a.boolean(),
      })
      .returns(a.ref('ContextList'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Record what an investigation or a plan concluded, and retire what it
     * replaces.
     *
     * The retiring is why this is not `createObject` with tags: a store of
     * plans fails by having an old one read as current, and that cannot rest on
     * an agent remembering to go back and mark it.
     */
    recordFinding: a
      .mutation()
      .arguments({
        anchors: a.string().array().required(),
        type: a.string().required(),
        title: a.string().required(),
        content: a.string().required(),
        /**
         * How widely this claims to hold: `here`, `organization`, `anywhere`.
         * Required, because a judgement nobody is asked for is one nobody makes.
         */
        holds: a.string().required(),
        /**
         * What this is about, in a word or two — and what decides whether a
         * later finding replaces it. Anchors say where a record is filed, and
         * two records filed together are not thereby about the same thing.
         */
        subject: a.string().required(),
        /** Where this was *first* recorded, when writing a copy of it. */
        originRef: a.string(),
        originObjectId: a.string(),
        /**
         * The tasks this finished, by objectId — the ones the previous reply's
         * `openTasks` named. Each is closed with what this call wrote as the
         * evidence of what came of it.
         *
         * At most `COMPLETES_PER_WRITE`, refused before anything is written. A
         * task that cannot be closed comes back in `notCompleted` instead: the
         * write has committed by then, and failing it would have the caller
         * write it again.
         */
        completes: a.string().array(),
        actorId: a.string(),
        agent: a.string(),
        /** False when the caller has no time for the `lately` block. Absent means it does. */
        withLately: a.boolean(),
      })
      .returns(a.ref('FindingResult'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Where the vocabulary needs a hand, as evidence rather than verdicts.
     *
     * The server can see that two tags are spelt alike, that one excludes
     * almost nothing, that two never appear apart. Whether they mean the same
     * thing is judgement, and it belongs to whoever is tidying.
     */
    reviewVocabulary: a
      .query()
      .arguments({ limit: a.integer(), actorId: a.string() })
      .returns(a.ref('VocabularyReview'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Rename a tag everywhere it appears, or remove it.
     *
     * Tidying without this means one compare-and-swap per object carrying the
     * tag, which is why nobody would tidy. Each object still gets a revision:
     * the tidying is work, and work belongs in the history like any other.
     */
    retag: a
      .mutation()
      .arguments({
        from: a.string().required(),
        /** Absent removes the tag rather than renaming it. */
        to: a.string(),
        /** Only these objects, when a tag is being split rather than merged. */
        objectIds: a.string().array(),
        actorId: a.string(),
        agent: a.string(),
      })
      .returns(a.ref('RetagResult'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    listTags: a
      .query()
      .arguments({ prefix: a.string(), limit: a.integer(), actorId: a.string() })
      .returns(a.ref('TagUsageList'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Tasks in one status, by due date — the screen and the index are the same
     * shape on purpose. A screen that cannot name the index it pages is a
     * screen that eventually scans.
     */
    /**
     * The third channel: how this workspace is actually being used.
     *
     * The server's instructions and the tool descriptions ship with the code
     * and cannot know anything about *this* workspace. This is read from the
     * database, embedded in `instructions` when a session connects, and
     * available here to refresh mid-session.
     */
    /**
     * An object's history. Immutable history is what stands in place of access
     * control, and it is only a property of the product if it can be seen.
     */
    /**
     * Write a guide. Agents use the ordinary write path with the id `orient`
     * returns; this exists because a person editing conventions in the web UI
     * should not have to know whether the document exists yet.
     */
    saveGuide: a
      .mutation()
      .arguments({
        scope: a.string().required(),
        title: a.string(),
        content: a.string().required(),
        actorId: a.string(),
        agent: a.string(),
      })
      .returns(a.ref('WriteResult'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    listRevisions: a
      .query()
      .arguments({
        objectId: a.string().required(),
        limit: a.integer(),
        cursor: a.string(),
        actorId: a.string(),
      })
      .returns(a.ref('RevisionList'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    orient: a
      .query()
      .arguments({
        limit: a.integer(),
        actorId: a.string(),
        /**
         * False when the caller already has the workspace's identity and does
         * not want it assembled again. Absent means it does.
         *
         * The connecting session is the one caller that already has it: it
         * reads `readWorkspaceIdentity` first and renders that, so the block
         * `orient` would build is counted, paged and then thrown away — and
         * the count walks the `Member` partition strongly consistent, so it is
         * the expensive half. A session calling `orient` later sends nothing
         * and gets the identity, which is how it notices a change without
         * reconnecting.
         */
        withIdentity: a.boolean(),
      })
      .returns(a.ref('Orientation'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Hand over a small file without deciding where it goes.
     *
     * It lands in a dated directory under `tmp`, which exists so that passing
     * something along costs no thought about placement. Files that belong
     * somewhere go through `createNode` and the presigned upload.
     */
    putFile: a
      .mutation()
      .arguments({
        name: a.string().required(),
        contentBase64: a.string().required(),
        tags: a.string().array(),
        /** From a previous call, to keep a set of files together. */
        bucket: a.string(),
        declaredMimeType: a.string(),
        /**
         * `ephemeral` or `permanent`, and **ephemeral by default here**. This
         * path exists so that handing something over costs no decision, and
         * bytes that go away on their own are what makes that true. Pass
         * `permanent` for something meant to be kept.
         */
        retention: a.string(),
        actorId: a.string(),
        agent: a.string(),
      })
      .returns(a.ref('FileDrop'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Write back what a file turned out to be, against the bytes it is about.
     *
     * The one path that gives a file a body. Every upload path writes an empty
     * one, so a file is opaque to the feed and to anything else that reads
     * without opening; this is where that stops being true, and it is why the
     * text is worth writing at all — the bytes may expire, and what was written
     * about them does not.
     *
     * Two compare-and-swaps in one transaction, and both are load-bearing.
     * `expectedRevisionId` says the object has not moved on; `artifactId` is
     * checked against `FileFacet.currentArtifactId` and says the bytes have not
     * been replaced. A caller that retries a conflict by re-reading the
     * revision id would satisfy the first while still describing the bytes it
     * looked at — and a replacement in between would publish that description
     * as the snippet of bytes nobody has seen.
     */
    describeFile: a
      .mutation()
      .arguments({
        objectId: a.string().required(),
        /** The bytes being described — what the revision you read names. */
        artifactId: a.string().required(),
        expectedRevisionId: a.string().required(),
        content: a.string().required(),
        actorId: a.string(),
        agent: a.string(),
      })
      .returns(a.ref('WriteResult'))
      .handler(a.handler.function(objects))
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
      .handler(a.handler.function(workspace))
      .authorization((allow) => [allow.authenticated()]),

    /** Open to every member: which alayashiki you are on is not a secret. */
    readWorkspaceIdentity: a
      .query()
      .arguments({ actorId: a.string() })
      .returns(a.ref('WorkspaceIdentity'))
      .handler(a.handler.function(workspace))
      .authorization((allow) => [allow.authenticated()]),

    capture: a
      .mutation()
      .arguments({
        /**
         * One line per task, for the lines nobody has decided anything about.
         * An item containing newlines becomes several.
         *
         * No longer required, and that is the whole of what `decided` changed
         * about it: a call carrying only decided lines would otherwise have to
         * send an empty list to say so. Both empty is still refused — by the
         * resolver, which is where "there is nothing to capture" has always
         * been said.
         */
        items: a.string().array(),
        /**
         * The lines the caller can already say what would finish. These land in
         * `next` rather than `inbox`, carrying their criteria at the top of the
         * body, and `context:agent` where `forAgent` says so.
         *
         * `next` only. A date, or a decision that something is not for now, is
         * `clarifyTask`'s — this is one judgement capture will take, not a
         * route into every status.
         */
        decided: a.ref('CapturedDecision').array(),
        /**
         * Where these are filed: `repo:`, `url:` or `project:` tags, the same
         * ones `findContext` takes and kept as they are given. How many lines
         * fit depends on how many of these there are.
         */
        anchors: a.string().array(),
        /** A bare project name, for callers written before `anchors`. */
        project: a.string(),
        actorId: a.string(),
        agent: a.string(),
        /** False when the caller has no time for the `lately` block. Absent means it does. */
        withLately: a.boolean(),
      })
      .returns(a.ref('CaptureResult'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Take a task.
     *
     * Taking, finishing and getting stuck are things that happen to a task, not
     * revisions of it, so none of them ask the caller for the revision they last
     * saw: the compare-and-swap is resolved server-side. A caller made to read
     * first, hold an id and handle a conflict simply does not claim, and an
     * unclaimed task is one two agents start at once.
     *
     * Refuses a task held by somebody else, and one not offered to agents at
     * all. Both are answers, not conflicts.
     */
    claimTask: a
      .mutation()
      .arguments({ objectId: a.string().required(), note: a.string(), actorId: a.string(), agent: a.string(), withLately: a.boolean() })
      .returns(a.ref('TaskWriteResult'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    /** Finish a task, releasing whoever held it. */
    completeTask: a
      .mutation()
      .arguments({
        objectId: a.string().required(),
        note: a.string(),
        /**
         * The objectId of what came of it — usually the finding written at the
         * end of the work. Stored as an `objectId:` tag, which is the same
         * vocabulary a retired finding uses to name what replaced it, so the
         * link can be read back rather than only read.
         *
         * Checked inside the write's own transaction: an object read a moment
         * earlier can be deleted before the tag naming it lands, and a tag
         * pointing at nothing is worse than no tag.
         */
        evidence: a.string(),
        actorId: a.string(),
        agent: a.string(),
        /** False when the caller has no time for the `lately` block. Absent means it does. */
        withLately: a.boolean(),
      })
      .returns(a.ref('TaskWriteResult'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Say what a captured line actually is: which state it belongs in, and what
     * would make it finished.
     *
     * The step between capture and claim, and the one that had no tool. Without
     * it the only way out of `inbox` was a generic update carrying the whole
     * body and the revision it was read at — which is not a step performed in
     * passing, so it was not performed, and nothing ever left the inbox.
     *
     * `waiting` and `done` are refused: those are `block_task` and
     * `complete_task`, each of which takes something this does not carry — the
     * member who can answer, and the evidence of what came of it.
     */
    clarifyTask: a
      .mutation()
      .arguments({
        objectId: a.string().required(),
        /** One of `next`, `scheduled` or `someday`. */
        status: a.string().required(),
        /**
         * What would make this finished, concretely enough that somebody else
         * could tell. Required, because a task whose completion only its author
         * can judge is one only its author can do.
         *
         * Kept as a marked paragraph at the top of the body, so clarifying again
         * replaces it rather than leaving two answers to one question.
         */
        criteria: a.string().required(),
        /** Whether an agent may take it: sets or clears `context:agent`. Omitted leaves it. */
        forAgent: a.boolean(),
        /** Required by `scheduled`, which says nothing without it. A calendar day, `YYYY-MM-DD`. */
        dueAt: a.string(),
        actorId: a.string(),
        agent: a.string(),
        /** False when the caller has no time for the `lately` block. Absent means it does. */
        withLately: a.boolean(),
      })
      .returns(a.ref('TaskWriteResult'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Hand a task to whoever can unblock it, with the question that stopped it.
     * An agent escalating to a person is this call.
     */
    blockTask: a
      .mutation()
      .arguments({
        objectId: a.string().required(),
        /** The member who can answer. Left out, the task simply waits. */
        waitingOn: a.string(),
        /**
         * What has to happen before this can go on: a sentence, or a URL.
         *
         * The condition, where `waitingOn` is the address, and the two are
         * genuinely different things. `waitingOn` becomes a `user:` tag, which
         * is what `holders`, `availability` and `clarifiableBy` all read — so a
         * release, a reply from outside or a date put *there* invents a member
         * and hands them the task. This takes no tag and touches neither
         * holders nor availability; it is kept in the task's own body, between
         * markers, which is where `bodyWithUntil` explains why.
         */
        until: a.string(),
        note: a.string(),
        actorId: a.string(),
        agent: a.string(),
        /** False when the caller has no time for the `lately` block. Absent means it does. */
        withLately: a.boolean(),
      })
      .returns(a.ref('TaskWriteResult'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    listTasksByTag: a
      .query()
      .arguments({
        tags: a.string().array(),
        /**
         * Addressed to the caller. Says "mine" without the caller having to be
         * told its own member id, so the address stays a fact the server holds.
         */
        mine: a.boolean(),
        /**
         * Finished by the caller. The other half of `mine`, and built by the
         * server for the same reason: `finishedBy:` names a member id the
         * caller is never told, so without this the tag answers to people and
         * not to agents. Refused alongside `mine` — finishing releases the
         * address, so nothing is ever both.
         */
        finished: a.boolean(),
        status: a.string(),
        /**
         * Only tasks nobody holds — what `orient` offers to agents, and the
         * only way to read the rest of that offer. Refused alongside `mine`,
         * which asks for the tasks the caller already holds.
         */
        unheld: a.boolean(),
        limit: a.integer(),
        cursor: a.string(),
        actorId: a.string(),
      })
      .returns(a.ref('TaskPage'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    listTasks: a
      .query()
      .arguments({
        status: a.string().required(),
        limit: a.integer(),
        cursor: a.string(),
        actorId: a.string(),
      })
      .returns(a.ref('TaskPage'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    listChanges: a
      .query()
      .arguments({ since: a.string(), limit: a.integer(), actorId: a.string() })
      .returns(a.ref('ChangePage'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    /**
     * Append a line to a project's work log.
     *
     * Writing progress has to be one call. Read-keep-the-revision-send is the
     * shape of an edit a person makes deliberately; an agent recording what it
     * just did will not do it, and the record that is never written is worth
     * nothing. The conflict resolution happens server-side here.
     */
    recordProgress: a
      .mutation()
      .arguments({
        /**
         * Which log to append to. Still required, and still a single name: it
         * is the log's identity — `log-{project}` — rather than a description
         * of the work, so a call carrying only anchors would not say which
         * object to write into.
         */
        project: a.string().required(),
        summary: a.string().required(),
        detail: a.string(),
        /**
         * What this step was about, for finding the tasks still open on it.
         * Read, never stored: a log is one object appended to for the life of a
         * project, and a tag per call would reach the forty-tag cap.
         */
        anchors: a.string().array(),
        /**
         * The tasks this finished, by objectId — the ones the previous reply's
         * `openTasks` named. Each is closed with what this call wrote as the
         * evidence of what came of it.
         *
         * At most `COMPLETES_PER_WRITE`, refused before anything is written. A
         * task that cannot be closed comes back in `notCompleted` instead: the
         * write has committed by then, and failing it would have the caller
         * write it again.
         */
        completes: a.string().array(),
        actorId: a.string(),
        agent: a.string(),
        /** False when the caller has no time for the `lately` block. Absent means it does. */
        withLately: a.boolean(),
      })
      .returns(a.ref('WriteResult'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    readObject: a
      .query()
      .arguments({
        objectId: a.string().required(),
        /**
         * An older revision to read instead of the current one, from
         * `listRevisions`.
         *
         * It is looked up inside this object's history, so a revision of
         * another object is refused rather than read. Naming one is also the
         * only way to read a deleted object — the history of a tombstone stays
         * readable, and this is the path to it.
         */
        revisionId: a.string(),
        actorId: a.string(),
      })
      .returns(a.ref('ObjectDetail'))
      .handler(a.handler.function(objects))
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
      .arguments({ agentLabel: a.string().required(), expiresInDays: a.integer() })
      .returns(a.ref('IssuedApiKey'))
      .handler(a.handler.function(apiKeys))
      .authorization((allow) => [allow.authenticated()]),

    listApiKeys: a
      .query()
      .returns(a.ref('ApiKeyList'))
      .handler(a.handler.function(apiKeys))
      .authorization((allow) => [allow.authenticated()]),

    revokeApiKey: a
      .mutation()
      .arguments({ keyId: a.string().required() })
      .returns(a.ref('RevokedApiKey'))
      .handler(a.handler.function(apiKeys))
      .authorization((allow) => [allow.authenticated()]),

    claimBootstrap: a
      .mutation()
      .arguments({ userName: a.string().required() })
      // A named field rather than `a.json()`: the caller branches on this value,
      // and an untyped blob leaves it guessing whether it holds an object or a
      // string — a guess that fails silently, as a claim that quietly declines.
      .returns(a.ref('OperationOutcome'))
      .handler(a.handler.function(bootstrap))
      .authorization((allow) => [allow.groups([INTERNAL_ONLY])]),

    completeBootstrap: a
      .mutation()
      .arguments({
        userName: a.string().required(),
        memberId: a.string().required(),
        email: a.string(),
      })
      .returns(a.ref('OperationOutcome'))
      .handler(a.handler.function(bootstrap))
      .authorization((allow) => [allow.groups([INTERNAL_ONLY])]),

    createApprovedMember: a
      .mutation()
      .arguments({
        memberId: a.string().required(),
        email: a.string(),
        /** From Cognito's event, not from a client: the approval is keyed by it. */
        userName: a.string().required(),
      })
      .returns(a.ref('OperationOutcome'))
      .handler(a.handler.function(bootstrap))
      .authorization((allow) => [allow.groups([INTERNAL_ONLY])]),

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
    // `gone:`, `invalid:`, `importing:`.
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
      content: a.string().required(),
      contentBytes: a.integer().required(),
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
      lately: a.ref('PageLately'),
    }),

    PageCommentResult: a.customType({
      pageId: a.string().required(),
      commentId: a.string().required(),
      commentSk: a.string().required(),
      updatedAt: a.string().required(),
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
    }),

    PageHistory: a.customType({
      pageId: a.string().required(),
      /** At most `limit`, and fewer when the comment bodies among them would make the answer too large. */
      entries: a.ref('PageHistoryEntry').array().required(),
      /** Where the next page of history starts. Absent at the end. Good for this page only. */
      cursor: a.string(),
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
      lastEditedByActorId: a.string(),
      activeCommentCount: a.integer().required(),
      deleted: a.boolean().required(),
    }),

    PageSummaryList: a.customType({
      pages: a.ref('PageSummary').array().required(),
      cursor: a.string(),
      /** On the first page of `recent`: where to start `listPageChanges` for what comes after. */
      since: a.string(),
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
        actorId: a.string(),
      })
      .returns(a.ref('PageView'))
      .handler(a.handler.function(objects))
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
      .handler(a.handler.function(objects))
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
      .handler(a.handler.function(objects))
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
      .handler(a.handler.function(objects))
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
      .handler(a.handler.function(objects))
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
      .handler(a.handler.function(objects))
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
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    /** `open_issues`, `closed_issues`, `recent`, `ancient` or `longest` — or, with `prefix` instead, titles beginning with it. */
    listDerivedPages: a
      .query()
      .arguments({
        list: a.string(),
        prefix: a.string(),
        /** For `ancient` and `prefix`: `document` (the default) or `issue`. */
        type: a.string(),
        limit: a.integer(),
        cursor: a.string(),
        actorId: a.string(),
      })
      .returns(a.ref('PageSummaryList'))
      .handler(a.handler.function(objects))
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
      .handler(a.handler.function(objects))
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
      .handler(a.handler.function(objects))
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
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),

    /** Puts the seed pages in place until that has finished once (#123 §4). Never fails for a page. */
    seedPages: a
      .mutation()
      .arguments({
        actorId: a.string(),
        agent: a.string(),
      })
      .returns(a.ref('SeedResult'))
      .handler(a.handler.function(objects))
      .authorization((allow) => [allow.authenticated()]),
  })
  /**
   * The schema-level rules grant the two Cognito triggers, and nobody else.
   *
   * `allow.resource` is not expressible on a custom operation, so the grant
   * lives here while the operations themselves carry a rule no account can
   * satisfy. Every model declares its own `allow.authenticated()`, so nothing
   * inherits from here.
   */
  .authorization((allow) => [
    allow.resource(preSignUp).to(['mutate']),
    allow.resource(postConfirmation).to(['mutate']),
    // The MCP handler is a client of this API, not a second implementation of
    // it: an agent's write goes through the same operations the web UI calls.
    allow.resource(mcp).to(['query', 'mutate']),
  ])

export type Schema = ClientSchema<typeof schema>

export const data = defineData({
  schema,
  authorizationModes: {
    // No public surface: every page is behind login, and no API key mode exists
    // to widen it. Declarative rules compose with OR, so an added public rule
    // could only ever grant more.
    defaultAuthorizationMode: 'userPool',
  },
})
