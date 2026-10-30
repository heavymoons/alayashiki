import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  GetCommand,
  BatchGetCommand,
  PutCommand,
  QueryCommand,
  TransactGetCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb'
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb'

import { createHash } from 'node:crypto'

import {
  CAPTURE_MAX_CRITERIA_LENGTH,
  CAPTURE_MAX_ROUTING_TAGS,
  CAPTURE_MAX_TITLE_LENGTH,
  CLEANUP_REQUEST_BUDGET_MS,
  COMPLETES_PER_WRITE,
  CONTEXT_DEFAULT_INCLUDES_TASKS,
  DEFAULT_TASK_STATUS,
  DRIVE_PAGE_SIZE,
  EVENT_TYPE,
  FINDING_CANDIDATE_LIMIT,
  FINDING_HOLDS,
  FINDING_INDEX_COMPLETE_PHASE,
  GUIDE_CHARACTER_CAP,
  LATELY_DEADLINE_MS,
  LATELY_MAX_BYTES,
  LATELY_MAX_PAGES,
  LATELY_RESOLVER_RESERVE_MS,
  LATELY_ROWS_READ,
  LATELY_ROWS_SHOWN,
  LATELY_SNIPPET_BYTES,
  LATELY_TAGS_PER_NAMESPACE,
  MAX_ANCESTOR_HOPS,
  MAX_CONTEXT_ANCHORS,
  MAX_DRIVE_PAGES,
  MAX_FINDING_INDEX_ROWS,
  MAX_INLINE_FILE_BYTES,
  MAX_TRANSACT_ACTIONS,
  OPEN_TASKS_SHOWN,
  PURGED_TITLE,
  PURGE_ENABLED,
  PURGE_SETTLE_MS,
  PURGE_STATE_REQUESTED,
  RESERVATION_MS,
  ROOT_OBJECT_ID,
  SWEEP_GRACE_MS,
  TEMP_DIRECTORY_OBJECT_ID,
  WORKSPACE_GUIDE_OBJECT_ID,
  WORKSPACE_ID,
  captureMaxItems,
  personalGuideObjectId,
} from '../../shared/constants'
import type { CleanupKind, ObjectKind, Retention, TaskStatus } from '../../shared/constants'
import { storesInline, utf8ByteLength } from '../../shared/content'
import {
  artifactKey,
  asRetention,
  epochSeconds,
  readWindow,
  retentionExpiry,
} from '../../shared/retention'
import { anchorMerge } from '../shared/anchors'
import type { AnchorPager, AnchorPositions, DrivenItem } from '../shared/anchors'
import { batchGetAll } from '../shared/batches'
import type { BatchKey } from '../shared/batches'
import { blobLive, blobReservation, reserveBlob } from '../shared/blobs'
import { backfillFinishedAt, backfillHasSettled } from '../shared/backfill'
import {
  cleanupJobItem,
  openCleanupJobs,
  pairWithheld,
  runCleanupJob,
  withheldAround,
} from '../shared/cleanup'
import { bumpTagPairs, updateTagStats } from '../shared/tagstats'
import { artifactSnapshotOf, recoverSnapshot } from '../shared/snapshots'
import type { ArtifactSnapshot } from '../shared/snapshots'
import { cancelledGuard, isConflict } from '../shared/conflict'
import { isPageField, pageLatelyBlock, resolvePageField } from './page-resolvers'
import type { PageResolverDeps } from './page-resolvers'
import { countActiveMembers } from '../shared/members'
import { ensureWorkspaceRef } from '../shared/workspace'
import {
  NOT_IMPORTING,
  NOT_IMPORTING_VALUES,
  fenceForImport,
  heldTransfer,
  importInProgressMessage,
  refusedByImport,
} from '../shared/transfer'
import type { HeldTransfer } from '../shared/transfer'
import { newId, snippetOf } from '../../shared/ids'
import {
  actorPk,
  actorSk,
  addressedTag,
  cleanupOpenPk,
  findingCurrentPk,
  finishedByTag,
  kindTitlePk,
  kindUpdatedPk,
  kindUpdatedSk,
  linkTag,
  normalizeName,
  parentNamePk,
  parentNameSk,
  pendingPk,
  statusDuePk,
  statusDueSk,
  tagPk,
  tagSk,
  workspaceObjectId,
  wsUpdatedPk,
  wsUpdatedSk,
} from '../../shared/keys'
import {
  attributedActor,
  attributedAgent,
  SUBJECT_PREFIX,
  belongsInLately,
  carriesLately,
  carriesPageLately,
  latelyDeadline,
  latelyReachesCaller,
  packLately,
  wantsLately,
  findingIndexFits,
  findingKeyId,
  findingKeysOf,
  findingsToSupersede,
  mergedTaskFacet,
  storedDueAt,
  transactionBudgetRefusal,
  validateFinding,
} from '../../shared/decisions'
import type { FindingKey, Lately, LatelyNamespace, LatelyRow } from '../../shared/decisions'
import {
  addressedTo,
  captureDecided,
  captureLines,
  workLogTag,
  placementAdvice,
  openCursor,
  sealCursor,
  captureProjectTag,
  bodyWithCriteria,
  bodyWithUntil,
  claimableByAgent,
  clarifiableBy,
  clarifiedTags,
  contentKeepsCriteria,
  contextKinds,
  contextQuota,
  contextTypes,
  descriptionOversize,
  finishedTags,
  holdersOf,
  matchesContext,
  OFFER_EXITS,
  offerNeedsCriteria,
  taskAvailability,
  taskStatusEditable,
  titleMergeKey,
  titleSearchKinds,
  titleSearchPrefix,
  untouchedForDays,
  validateClarification,
  validateCompletes,
  validateDueAt,
  vocabularySignals,
} from '../../shared/decisions'
import type { CapturedLine, DecidedCapture } from '../../shared/decisions'
import { diffTags, mergeMachineTags } from '../../shared/tags'
import {
  RECENT_WEEKS,
  captureRoutingTags,
  isoWeek,
  namespaceOf,
  normalizeTagValue,
  normalizeTags,
  weekAttribute,
} from '../../shared/vocabulary'

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const s3 = new S3Client({})

const bucket = (): string => {
  const name = process.env.ARTIFACT_BUCKET
  if (!name) throw new Error('ARTIFACT_BUCKET is not set')
  return name
}

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

type ResolverEvent<Args> = {
  fieldName: string
  arguments: Args
  // A Cognito caller carries `sub`; an IAM caller carries `userArn`. Only the
  // MCP handler's role is granted IAM access to these operations, so the second
  // case is that function and nothing else.
  identity?: { sub?: string; userArn?: string } | null
}

type Member = { memberId: string; role: string; status: string }

type ObjectRow = {
  objectId: string
  kind: ObjectKind
  title: string
  snippet?: string
  currentRevisionId: string
  createdAt: string
  updatedAt: string
  deletedAt?: string
  createdByActorId?: string
  lastEditedByActorId?: string
}

/**
 * Who this request acts as.
 *
 * A signed-in person is their own token's subject, and any `actorId` argument
 * they send is discarded — otherwise anyone could write history in somebody
 * else's name. The MCP handler is the one caller allowed to name an actor,
 * because it has already verified an API key and read the member off that row;
 * it reaches this API under an IAM identity no browser can obtain.
 */
/**
 * Which agent this write is attributed to.
 *
 * A signed-in person is the web UI, always, whatever the request says. Only the
 * MCP handler may name an agent, because it takes the label from the `ApiKey`
 * row it verified — an argument from a browser is a claim about somebody else's
 * identity.
 */
const agentOf = (event: ResolverEvent<unknown>): string | undefined =>
  attributedAgent(event.identity, (event.arguments as { agent?: string | null } | undefined)?.agent)

const actorOf = (event: ResolverEvent<unknown>): string => {
  const actor = attributedActor(
    event.identity,
    (event.arguments as { actorId?: string } | undefined)?.actorId,
  )
  if (!actor) throw new Error('unauthenticated')
  return actor
}

/**
 * Authorization happens here, once, for every operation.
 *
 * The row is read strongly consistent and by primary key — `memberId` is the
 * Cognito subject, so identity and key are the same value. The token's claims
 * are never the authority: a demotion or a ban has to bite immediately, not
 * when the token happens to expire.
 */
const requireMember = async (event: ResolverEvent<unknown>): Promise<Member> => {
  const memberId = actorOf(event)

  const { Item } = await client.send(
    new GetCommand({
      TableName: table('MEMBER_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, memberId },
      ConsistentRead: true,
    }),
  )
  // The row decides for an agent exactly as it does for a person: a banned
  // member's key authorizes nothing, without waiting for revocation to sweep.
  if (!Item || Item.status !== 'active') {
    console.log(JSON.stringify({ event: 'authz.denied', memberId, status: Item?.status ?? 'none' }))
    throw new Error('not an active member of this workspace')
  }
  return { memberId, role: String(Item.role), status: String(Item.status) }
}

const loadObject = async (objectId: string): Promise<ObjectRow> => {
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('OBJECT_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  if (!Item || Item.deletedAt) throw new Error('object not found')
  return Item as ObjectRow
}

/**
 * The object row as a reader of its history sees it: tombstone included.
 *
 * Separate from `loadObject` rather than a flag on it, so that the refusal
 * every write path depends on cannot be relaxed by a caller passing something:
 * a reader of history asks for this one by name, and nothing that writes can
 * reach it.
 */
const loadDeletedOrLive = async (objectId: string): Promise<ObjectRow> => {
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('OBJECT_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  if (!Item) throw new Error('object not found')
  return Item as ObjectRow
}

const loadTags = async (objectId: string): Promise<string[]> => {
  const { Items } = await client.send(
    new QueryCommand({
      TableName: table('OBJECT_TAG_TABLE'),
      KeyConditionExpression: 'workspaceObjectId = :k',
      ExpressionAttributeValues: { ':k': workspaceObjectId(WORKSPACE_ID, objectId) },
      ConsistentRead: true,
    }),
  )
  return (Items ?? []).map((item) => String(item.tag))
}

/**
 * A revision, read strongly.
 *
 * The object row is read consistently and names its current revision, so an
 * eventually consistent read here can miss a revision that certainly exists —
 * and every caller that rewrites an object reads the body this way and writes
 * it back. A stale miss there is not a slow read; it is the body being replaced
 * with nothing.
 */
const loadRevision = async (objectId: string, revisionId: string) => {
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('REVISION_TABLE'),
      Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId), revisionId },
      ConsistentRead: true,
    }),
  )
  return Item
}

/**
 * Keeps the tag usage counts roughly right.
 *
 * Deliberately outside the write transaction. These counts feed suggestions —
 * "`project:alayashiki` already exists, with forty objects in it" — and a
 * suggestion does not need to be provable. Inside the transaction, two actions
 * per changed tag would push a forty-tag object past the hundred-action limit
 * the tag budget exists to respect.
 *
 * A failure here is logged and swallowed: a write that succeeded must not be
 * reported as failed because a counter could not be nudged.
 */
/** Tag rows the transaction writes: new ones, dead ones, and survivors whose sort key moves. */
const tagActions = (
  objectId: string,
  updatedAt: string,
  before: readonly string[],
  after: readonly string[],
): NonNullable<TransactWriteCommandInput['TransactItems']> => {
  const { added, removed, kept } = diffTags(before, after)
  const key = workspaceObjectId(WORKSPACE_ID, objectId)

  const write = (tag: string) => ({
    Put: {
      TableName: table('OBJECT_TAG_TABLE'),
      Item: {
        workspaceObjectId: key,
        tag,
        workspaceId: WORKSPACE_ID,
        objectId,
        tagPk: tagPk(WORKSPACE_ID, tag),
        // Every surviving row is rewritten on every write. `byTag` orders by it,
        // so a stale one would page a tagged object into the wrong position.
        tagSk: tagSk(updatedAt, objectId),
        updatedAt,
        __typename: 'ObjectTag',
      },
    },
  })

  return [
    ...added.map(write),
    ...kept.map(write),
    ...removed.map((tag) => ({
      Delete: { TableName: table('OBJECT_TAG_TABLE'), Key: { workspaceObjectId: key, tag } },
    })),
  ]
}

/**
 * The `FindingCurrent` rows one write adds and takes away.
 *
 * Beside `tagActions` and used by the same three transactions, because it is
 * the same fact told twice: `status:current` on a note carrying a durable
 * `type:` and an anchor is a claim to be the current finding about something,
 * and this table is where that claim can actually be *asked about*. The rows
 * go into the caller's transaction rather than after it — a separate write
 * would leave a window where the tags say one thing and the index another, and
 * the entire worth of the index is that it cannot.
 *
 * Only the difference is written. A finding edited without changing its
 * anchors, type, subject or status costs nothing here, which is what keeps this
 * bounded: the extra actions are proportional to what the write *changed*.
 *
 * The cap is refused rather than trimmed. Silently indexing the first five
 * anchors of six would be exactly the failure this whole table exists to end —
 * a rule that holds until the data gets big enough, and then quietly does not.
 * Refusing is visible at the door that did it, and `record_finding` refuses the
 * same number one step earlier with a message about anchors rather than about
 * rows.
 */
const findingIndexActions = (
  objectId: string,
  updatedAt: string,
  kind: string,
  before: readonly string[],
  after: readonly string[],
): NonNullable<TransactWriteCommandInput['TransactItems']> => {
  const wanted = findingKeysOf(kind, after)
  const already = findingKeysOf(kind, before)

  /*
   * The door rule, and it bounds **growth** rather than size.
   *
   * Asked of what the object claims rather than of what will be written:
   * putting it after the affordability filter below would let a note claiming
   * eighty pairs through by the very fact that it is too big to index.
   *
   * But a flat refusal on the resulting size makes an already-over-cap finding
   * not merely unindexable — *uneditable*. `record_finding` had no anchor cap
   * before this, and two `type:` tags on `create_object` reach the same place,
   * so those notes exist; a rule on the result alone refuses a change of title,
   * refuses a `retag` (which reports `changed: 0` and skips), and — the one
   * that matters — refuses the edit that would bring it back under the cap. The
   * only way out of the state would be barred by the rule that defines it.
   *
   * So: no new claim past the cap, and no growth of an old one, while shrinking
   * and standing still are always allowed. Between them this and
   * `findingIndexFits` below divide the work — this one governs what a caller
   * may *claim*, that one whether a claim of that size is *stored*, and the
   * second is what keeps every write about such a note cheap enough to make.
   */
  if (wanted.length > MAX_FINDING_INDEX_ROWS && wanted.length > already.length) {
    throw new Error(
      `a finding may be current under at most ${MAX_FINDING_INDEX_ROWS} anchor and type pairs:` +
        ` this one would be current under ${wanted.length}` +
        (already.length > 0 ? ` (it is under ${already.length} now, and may only shrink)` : ''),
    )
  }

  /*
   * Both sides filtered by whether an object that size is indexed at all, and
   * the `before` side is the one that matters.
   *
   * A note the old rules allowed — twenty anchors and four durable types — has
   * eighty keys and no rows, because the migration refuses to index it for
   * exactly the reason this filter exists. Taking its keys at face value would
   * put eighty deletes into every write about it, for rows that were never
   * written: its delete would need a hundred and ten actions, and the ordinary
   * way out of the state — editing it down to five anchors — a hundred and
   * eleven. The only ways to remove the rows would be writes that cannot be
   * sent, and the note would be stuck for good.
   *
   * So the same question decides both: an object too large to index has no
   * rows, and therefore nothing to delete. `findingIndexFits` is what the
   * backfill asks too, which is what keeps the two from disagreeing about which
   * objects have rows at all.
   */
  const keep = (tags: readonly string[], keys: FindingKey[]) =>
    findingIndexFits(tags.length, keys.length) ? keys : []

  const had = new Map(keep(before, already).map((key) => [findingKeyId(key), key]))
  const has = new Map(keep(after, wanted).map((key) => [findingKeyId(key), key]))

  const key = (of: FindingKey) => ({
    findingPk: findingCurrentPk(WORKSPACE_ID, of.anchor, of.type, of.subject),
    objectId,
  })

  const actions: NonNullable<TransactWriteCommandInput['TransactItems']> = []
  for (const [id, of] of has) {
    if (had.has(id)) continue
    actions.push({
      Put: {
        TableName: table('FINDING_CURRENT_TABLE'),
        Item: {
          ...key(of),
          workspaceId: WORKSPACE_ID,
          anchor: of.anchor,
          type: of.type,
          subject: of.subject,
          updatedAt,
          __typename: 'FindingCurrent',
        },
      },
    })
  }
  for (const [id, of] of had) {
    if (has.has(id)) continue
    actions.push({ Delete: { TableName: table('FINDING_CURRENT_TABLE'), Key: key(of) } })
  }
  return actions
}

/**
 * The transaction, checked against the limit it is actually held to.
 *
 * `findingIndexActions` bounds the rows a write **ends up** claiming and says
 * nothing about the ones it takes away, which is the half that bites: the
 * deletes for an object's old keys go into the same transaction with no limit
 * of their own. A note the old rules allowed — twenty anchors and four durable
 * types — carries eighty index rows, and its delete then needs a hundred and
 * ten actions against a hard hundred, or a hundred and eleven when the
 * tombstone's body goes to the bucket.
 *
 * Counting the assembled list is the only count that cannot be out of step with
 * what is sent. Refusing with a sentence naming the tags and the rows is the
 * point of it: DynamoDB's own answer is `Member must have length less than or
 * equal to 100`, which tells a caller nothing about which object, or that the
 * way out is to file it under fewer things.
 */
const withinBudget = (
  items: NonNullable<TransactWriteCommandInput['TransactItems']>,
  about: { objectId: string; doing: string; tags: number; rows: number },
): NonNullable<TransactWriteCommandInput['TransactItems']> => {
  const refusal = transactionBudgetRefusal({ ...about, actions: items.length })
  if (!refusal) return items
  console.error(JSON.stringify({ event: 'object.over_budget', ...about, actions: items.length }))
  throw new Error(refusal)
}

/**
 * Refuses a write while an import is restoring this deployment, at the door.
 *
 * The other half of the same rule `sendFenced` states below, and it exists
 * because four of these transactions cannot afford the action the fence costs.
 * `createObject`, `writeRevision`, `deleteObject` and `capture` are each
 * bounded by `MAX_TRANSACT_ACTIONS` **exactly**: `findingIndexFits` allows a
 * note whose retirement is a hundred actions and whose delete — carrying one
 * action for a body spilled to the bucket — comes to within one of it, and
 * `captureMaxItems` allows the number of lines that fills the hundred. Taking
 * an action for the fence would mean the largest object the rules allow could
 * no longer be written — or, worse, no longer deleted, since the way out of
 * that state is a write of the same size.
 *
 * So for those four the question is asked before the write instead of inside
 * it, strongly, off the row the import conditions on. That leaves a window
 * between this read and the transaction, and the window is closed from the
 * other end: an import checks that the deployment holds nothing the archive
 * does not carry before it moves to `cleanup`, and stops with its hold and its
 * archive intact if it does. A write that slipped through is therefore caught
 * and named rather than quietly kept.
 */
const assertNotImporting = async (): Promise<void> => {
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('WORKSPACE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID },
      ConsistentRead: true,
    }),
  )
  const held = heldTransfer(Item)
  if (held?.transferKind !== 'import') return
  console.log(JSON.stringify({ event: 'write.import_held', importId: held.transferId, at: 'door' }))
  throw new Error(importInProgressMessage(held))
}

/**
 * Sends a write transaction with the import fence on it.
 *
 * The rule itself — what the fence is and why an ordinary write carries one —
 * is in `shared/transfer.ts`, because `artifacts/handler.ts` writes too and a
 * rule about when a workspace may be written that lived in one of them would be
 * a rule the other could quietly disagree with.
 *
 * Used by every write whose transaction has room for one more action. The four
 * that have not are covered by `assertNotImporting` above.
 */
const sendFenced = async (
  items: NonNullable<TransactWriteCommandInput['TransactItems']>,
): Promise<void> => {
  const fenced = fenceForImport(items)
  /*
   * And the one case where the fence has to be left out.
   *
   * Four of these transactions are sized to fill `MAX_TRANSACT_ACTIONS`
   * exactly — `findingIndexFits` allows a note whose retirement is a hundred
   * actions, `captureMaxItems` allows the lines that fill it — so at the
   * ceiling there is no hundred-and-first action to spend. Every object under
   * it, which is all but the largest the rules allow, is fenced atomically; the
   * ceiling relies on `assertNotImporting` at the door and on the settling
   * window that makes the door check sound. Dropping the fence is therefore
   * narrowing the guarantee rather than losing it, and it happens where the
   * alternative would be refusing to write an object the rules allow — or,
   * worse, refusing to delete one.
   */
  const room = fenced.items.length <= MAX_TRANSACT_ACTIONS
  if (!room) {
    console.log(JSON.stringify({ event: 'write.fence_skipped', actions: items.length }))
  }
  try {
    await client.send(new TransactWriteCommand({ TransactItems: room ? fenced.items : items }))
  } catch (error) {
    const held = room ? refusedByImport(error, fenced.at) : undefined
    if (held) {
      console.log(JSON.stringify({ event: 'write.import_held', importId: held.transferId }))
      throw new Error(importInProgressMessage(held))
    }
    throw error
  }
}

/**
 * What a deletion owes the vocabulary, written into the deletion itself.
 *
 * The action goes into the caller's transaction, beside the `ObjectTag` deletes
 * whose consequences it describes. It cannot follow them — after that
 * transaction commits, `ObjectTag` is empty and `Object.tags` is empty, and no
 * read of this workspace could say which counts had just become wrong.
 *
 * Every object carries at least its `userId:` tag, so there is no case where
 * nothing is owed and no branch here for one.
 */
const cleanupAfterDelete = (
  objectId: string,
  tags: readonly string[],
  now: string,
): { jobId: string; action: NonNullable<TransactWriteCommandInput['TransactItems']>[number] } => {
  const jobId = newId()
  return { jobId, action: cleanupJobItem({ jobId, objectId, kind: 'vocabulary', tags, now }) }
}

/**
 * Carries the job the request just wrote, without making the caller wait for a
 * sweep.
 *
 * The same request, right after its transaction: this is work that request was
 * already doing — badly, outside any transaction — so the latency is not new,
 * and a job carried here is a job the schedule never sees. What is new is what
 * happens when it does not finish. A failure is logged and left, because the
 * write has committed and telling the caller it failed would be a lie; the row
 * is still open, and the sweep picks it up.
 *
 * **A purge comes here for the same reason and stops sooner.** Leaving it to
 * the hourly sweep would mean the tag strings a purge exists to destroy sat in
 * `TagStat`'s keys for up to an hour, and — because a reader withholds the tags
 * of every open job whatever its kind — a shared tag that live objects carry
 * would be missing from `list_tags`, `orient` and `review_vocabulary` for that
 * hour too. The bounded half of the correction is the same size as the one a
 * delete does here already. What it cannot do is finish: a purge may not
 * complete before `notBefore`, which is an hour away by construction, so the
 * best this run reaches is the wait. Everything after that is the sweep's, and
 * the budget is what hands it over.
 *
 * Only the id and the kind are the caller's. Everything the run acts on — the
 * phase, the position, the tags, `notBefore` — is read back inside the
 * conditional write that takes the lease, because a job may have been inherited
 * from a delete and be part-way through its list already.
 */
const startCleanup = async (
  job: { jobId: string },
  objectId: string,
  kind: CleanupKind,
  now: Date,
): Promise<void> => {
  try {
    await runCleanupJob(
      client,
      { jobId: job.jobId, objectId, kind, phase: 'vocabulary', tags: [], processed: 0 },
      { now, deadline: Date.now() + CLEANUP_REQUEST_BUDGET_MS },
    )
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'cleanup.request_failed',
        jobId: job.jobId,
        objectId,
        kind,
        message: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      }),
    )
  }
}

/**
 * The snapshot the *current* revision of a file ought to carry.
 *
 * Its own, when it has one. When it has not — every file renamed or moved
 * before those two learned to carry it — the one for the bytes the facet still
 * names. Scoped to the current revision on purpose: the facet says what a file
 * is now and says nothing about what an earlier revision named, so an older
 * revision missing its snapshot stays missing rather than being handed the
 * current bytes under a past date.
 *
 * Whatever comes back is written onto the revision the caller is about to
 * produce, so a file needs recovering at most once.
 */
const currentSnapshot = async (
  objectId: string,
  kind: ObjectKind,
  revision: Record<string, unknown> | undefined,
): Promise<ArtifactSnapshot | undefined> => {
  const carried = artifactSnapshotOf(revision)
  // A directory names no bytes, and reading its facet to be told so is a round
  // trip on every rename in the tree.
  if (carried || kind !== 'file') return carried

  const facet = await loadFacet(objectId)
  if (!facet.currentArtifactId) return undefined
  return recoverSnapshot(client, table('REVISION_TABLE'), objectId, String(facet.currentArtifactId))
}

const revisionItem = (args: {
  objectId: string
  revisionId: string
  parentRevisionId?: string
  content?: string
  contentS3Key?: string
  contentBytes: number
  actorId: string
  agent?: string | null
  createdAt: string
  /** Written, but not yet somebody's recent work: a file whose bytes are still coming. */
  unattributed?: boolean
  /**
   * The bytes this revision is about, for the paths that have some. Everything
   * else — a note, a task, a rename — writes a revision that names none.
   */
  artifact?: ArtifactSnapshot
}) => ({
  Put: {
    TableName: table('REVISION_TABLE'),
    Item: {
      workspaceObjectId: workspaceObjectId(WORKSPACE_ID, args.objectId),
      revisionId: args.revisionId,
      workspaceId: WORKSPACE_ID,
      objectId: args.objectId,
      parentRevisionId: args.parentRevisionId,
      content: args.content,
      contentS3Key: args.contentS3Key,
      contentBytes: args.contentBytes,
      // Derived from the caller's identity, never from an argument: an argument
      // would let a caller write history in somebody else's name.
      createdByActorId: args.actorId,
      createdByAgent: args.agent ?? undefined,
      createdAt: args.createdAt,
      // `byActor` is sparse, so withholding the keys keeps this revision out of
      // it entirely rather than leaving a reader to exclude it.
      ...(args.unattributed
        ? {}
        : {
            actorPk: actorPk(WORKSPACE_ID, args.actorId),
            actorSk: actorSk(args.createdAt, args.revisionId),
          }),
      ...(args.artifact ?? {}),
      __typename: 'ObjectRevision',
    },
    ConditionExpression: 'attribute_not_exists(revisionId)',
  },
})

const taskFacetItem = (
  objectId: string,
  status: TaskStatus,
  dueAt: string | null | undefined,
  priority: number | null | undefined,
  /** When the task was created, which is what orders undated ones. */
  createdAt: string,
  /**
   * The item's position in the write that created it. Only `capture` writes
   * several at once; everything else is the first and only item.
   */
  seq = 0,
) => {
  // The one place a facet is built, which is why the conversion is here. Three
  // of the four callers carry a date through that they read rather than one a
  // caller gave, and `validateDueAt` never sees those — see `storedDueAt`.
  const day = storedDueAt(dueAt)
  return {
    Put: {
      TableName: table('TASK_FACET_TABLE'),
      Item: {
        workspaceId: WORKSPACE_ID,
        objectId,
        status,
        dueAt: day,
        priority: priority ?? undefined,
        completedAt: status === 'done' ? new Date().toISOString() : undefined,
        statusDuePk: statusDuePk(WORKSPACE_ID, status),
        statusDueSk: statusDueSk(day, createdAt, seq, objectId),
        __typename: 'TaskFacet',
      },
    },
  }
}

type WritableKind = 'note' | 'task'

function assertWritableKind(kind: string): asserts kind is WritableKind {
  if (kind !== 'note' && kind !== 'task') {
    // Files and directories are part of the first slice, but their transaction
    // carries parent checks, a child counter and the tree version CAS. Refusing
    // here is honest; a half-built tree write is not.
    throw new Error(`kind ${kind} is not writable through this operation yet`)
  }
}

/** Where a body ended up: inline in the item, or under a key in the bucket. */
type StoredBody = { content?: string; contentS3Key?: string }

/**
 * Where a revision's body goes.
 *
 * Under the limit it rides in the item; over it, it goes to S3 and the item
 * keeps a key. The threshold sits far below DynamoDB's own so that the S3 path
 * runs often enough to work — a path taken only at the ceiling is broken by the
 * time it is needed.
 *
 * The key includes the revision id, so nothing is ever overwritten: a revision
 * that existed keeps resolving to the bytes it was written with.
 */
const storeBody = async (
  objectId: string,
  revisionId: string,
  content: string,
): Promise<StoredBody> => {
  if (storesInline(content)) return { content }

  const key = `content/${objectId}/${revisionId}`
  // The row before the bytes. A crash between the two leaves a reservation the
  // sweeper settles; the other order leaves a version in a versioned bucket
  // that no strongly consistent read can reach.
  //
  // On its own, and with nothing else conditioned on it: the object this body
  // belongs to may not exist yet — `createObject` and `createNode` write it in
  // the very transaction this reservation is preparing for — so the only thing
  // to assert is that the key is fresh.
  await client.send(
    new PutCommand(blobReservation({ objectId, s3Key: key, revisionId, now: new Date() })),
  )
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: key,
      Body: content,
      ContentType: 'text/plain; charset=utf-8',
    }),
  )
  return { contentS3Key: key }
}

/**
 * The action confirming a body's bytes, where there are bytes to confirm.
 *
 * A body that rode inline named nothing in S3, so there is no row and nothing
 * to move. Every caller of `storeBody` spreads this into its own transaction,
 * so that going live and the revision that makes those bytes matter commit
 * together or not at all.
 */
const bodyLiveActions = (
  objectId: string,
  body: StoredBody,
  now: string,
): NonNullable<TransactWriteCommandInput['TransactItems']> =>
  body.contentS3Key ? [blobLive(objectId, body.contentS3Key, now)] : []

/** Reads a revision's body from wherever it was put. */
/**
 * The text of a revision.
 *
 * A missing revision throws rather than reading as empty. The two are not the
 * same thing, and treating them as the same turns a failed read into a write
 * that empties the object — every rewrite path reads the body and writes it
 * back, so this is the difference between a retry and losing what was there.
 */
const readBody = async (revision: Record<string, unknown> | undefined): Promise<string> => {
  if (!revision) throw new Error('the revision this object names could not be read')
  if (!revision.contentS3Key) return String(revision.content ?? '')
  const object = await s3.send(
    new GetObjectCommand({ Bucket: bucket(), Key: String(revision.contentS3Key) }),
  )
  return (await object.Body?.transformToString('utf-8')) ?? ''
}

type CreateArgs = {
  agent?: string | null
  kind: string
  title: string
  content?: string | null
  tags?: string[] | null
  status?: string | null
  dueAt?: string | null
  priority?: number | null
}

const createObject = async (event: ResolverEvent<CreateArgs>, explicitObjectId?: string) => {
  const member = await requireMember(event)
  await assertNotImporting()
  const { kind, title } = event.arguments
  assertWritableKind(kind)
  const content = event.arguments.content ?? ''
  const status = (event.arguments.status ?? DEFAULT_TASK_STATUS) as TaskStatus

  // The same door `updateObject` closes, on the way in. A body arriving with a
  // criteria block already in it would be a task that looks agreed without
  // `clarify_task` having agreed it — and from the next edit onwards the guard
  // there would defend it. Refusing on both sides is what makes "criteria are
  // written by one route" a fact rather than a habit of the update path.
  if (kind === 'task') {
    const arriving = contentKeepsCriteria('', content)
    if (!arriving.ok) throw new Error(arriving.reason)
  }

  // Before anything is written, because a due date is part of the sort key and
  // a key of the wrong length puts the whole partition in an order nobody
  // chose. This is one of the three doors that can write one; the other two are
  // `updateObject` and `clarifyTask`, and all three ask the same question.
  const dated = validateDueAt(event.arguments.dueAt)
  if (!dated.ok) throw new Error(dated.reason)

  /*
   * A task written down as already finished is signed by whoever wrote it.
   *
   * Recording work after the fact is a legitimate thing to do, so this is not
   * refused. What was wrong is that `finishedBy:` is only ever written on the
   * way *into* `done`, and every route back out of `done` is closed — so a task
   * born there was the one kind that could never be signed at all, and stayed
   * outside `list_tasks(finished: true)` forever. That listing is the whole
   * reason the namespace is separate from `user:`.
   *
   * Normalised first, and that order is the whole of it. `finishedTags`
   * releases the hold by dropping `user:` tags, and it reads them as they are
   * stored; handed what a caller typed, ` User:someone ` walks past the release
   * and *then* becomes `user:someone` in `mergeMachineTags` — a finished task
   * sitting in that member's owed list for good. Signed before the cap is
   * counted too, so the signature is inside the budget rather than past it.
   */
  const asked = normalizeTags(event.arguments.tags ?? [])
  const tags = mergeMachineTags(
    kind === 'task' && status === 'done' ? finishedTags(asked, member.memberId) : asked,
    member.memberId,
  )

  // The rule, at the door a task comes in by, where it can never be satisfied:
  // the criteria block is refused a few lines above, so no body this call could
  // carry would pass. Creating a task straight into `next` and offered is
  // therefore refused outright, and everything else is let through.
  if (kind === 'task') {
    const offer = offerNeedsCriteria({ status, tags, body: content }, OFFER_EXITS.creating)
    if (!offer.ok) throw new Error(offer.reason)
  }

  // Callers that must find the object again without a lookup — the per-project
  // work log — supply the id; everything else gets a fresh one.
  const objectId = explicitObjectId ?? newId()
  const revisionId = newId()
  const body = await storeBody(objectId, revisionId, content)
  const now = new Date().toISOString()

  const items: NonNullable<TransactWriteCommandInput['TransactItems']> = [
    revisionItem({
      objectId,
      revisionId,
      ...body,
      contentBytes: utf8ByteLength(content),
      actorId: member.memberId,
      agent: agentOf(event),
      createdAt: now,
    }),
    {
      Put: {
        TableName: table('OBJECT_TABLE'),
        Item: {
          workspaceId: WORKSPACE_ID,
          objectId,
          kind,
          title,
          normalizedTitle: normalizeName(title),
          currentRevisionId: revisionId,
          snippet: snippetOf(content),
          createdByActorId: member.memberId,
          lastEditedByActorId: member.memberId,
          // The same tags the ObjectTag rows carry, copied for the feed.
          tags,
          createdAt: now,
          updatedAt: now,
          wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID),
          wsUpdatedSk: wsUpdatedSk(now, objectId),
          kindUpdatedPk: kindUpdatedPk(WORKSPACE_ID, kind),
          kindUpdatedSk: kindUpdatedSk(now, objectId),
          kindTitlePk: kindTitlePk(WORKSPACE_ID, kind),
          __typename: 'Object',
        },
        ConditionExpression: 'attribute_not_exists(objectId)',
      },
    },
    ...(kind === 'task'
      ? [taskFacetItem(objectId, status, event.arguments.dueAt, event.arguments.priority, now)]
      : []),
    ...bodyLiveActions(objectId, body, now),
    ...tagActions(objectId, now, [], tags),
    // In the same transaction as the tags it mirrors, not after them.
    ...findingIndexActions(objectId, now, kind, [], tags),
  ]

  await sendFenced(
    withinBudget(items, {
      objectId,
      doing: 'create',
      tags: tags.length,
      rows: findingKeysOf(kind, tags).length,
    }),
  )
  await updateTagStats(client, tags, [], now, { objectId })
  await bumpTagPairs(client, [], tags, now, { objectId })
  console.log(JSON.stringify({ event: 'object.created', objectId, kind, actorId: member.memberId }))
  return { objectId, revisionId, updatedAt: now }
}

type UpdateArgs = {
  agent?: string | null
  objectId: string
  expectedRevisionId: string
  title?: string | null
  content?: string | null
  tags?: string[] | null
  status?: string | null
  dueAt?: string | null
  priority?: number | null
}

/**
 * The update transaction, without the argument handling around it.
 *
 * One `TransactWriteItems`: the new revision, the `Object` with a
 * compare-and-swap on the revision the caller last saw, and every tag row —
 * including the survivors, whose sort key moves on each write.
 */
const writeRevision = async (args: {
  objectId: string
  expectedRevisionId: string
  title: string
  content: string
  actorId: string
  agent?: string | null
  beforeTags: readonly string[]
  afterTags: readonly string[]
  now: string
  kind: ObjectKind
  facet?: NonNullable<TransactWriteCommandInput['TransactItems']>
  /**
   * Conditions this write must not proceed without, each with what to say when
   * it is the one that refused.
   *
   * A row this write only *refers* to — an object named as evidence — cannot be
   * checked by reading it first: between the read and the write it can be
   * deleted, and what is left behind is a reference to nothing. Checking it in
   * the same transaction is the only way the reference and the row it names are
   * decided together.
   *
   * They lead the transaction because `CancellationReasons` is positional, and
   * their position is how a refusal here is told apart from a lost race.
   */
  guards?: readonly {
    check: NonNullable<TransactWriteCommandInput['TransactItems']>[number]
    failure: string
  }[]
  /**
   * Carried forward onto the new revision, for a write about a file's bytes
   * rather than about its body. Without it a revision would say the file has
   * no bytes, which is what every reader takes "no snapshot" to mean.
   */
  artifact?: ArtifactSnapshot
}): Promise<{ objectId: string; revisionId: string; updatedAt: string }> => {
  // Before the body is stored, because storing one reserves a key in the
  // bucket: a write refused after that has left a reservation for the sweep.
  await assertNotImporting()
  const revisionId = newId()
  const { objectId, now } = args
  const body = await storeBody(objectId, revisionId, args.content)

  const guards = args.guards ?? []
  const items: NonNullable<TransactWriteCommandInput['TransactItems']> = [
    // First, so that a cancelled transaction can be read by position.
    ...guards.map((guard) => guard.check),
    revisionItem({
      objectId,
      revisionId,
      parentRevisionId: args.expectedRevisionId,
      ...body,
      contentBytes: utf8ByteLength(args.content),
      actorId: args.actorId,
      agent: args.agent,
      createdAt: now,
      artifact: args.artifact,
    }),
    {
      Update: {
        TableName: table('OBJECT_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        UpdateExpression:
          'SET currentRevisionId = :rev, title = :title, normalizedTitle = :norm, snippet = :snip,' +
          ' updatedAt = :now, lastEditedByActorId = :actor, wsUpdatedSk = :wsSk, kindUpdatedSk = :kindSk,' +
          ' tags = :tags',
        // Compare-and-swap on the revision the caller last saw. A mismatch is a
        // conflict, not a lost write.
        //
        // And the purge fence, for the three file writes that come through here
        // — `describeFile`, `renameNode`, `moveNode`. It is stated as a
        // condition rather than checked before the call because a check before
        // the call is a TOCTOU: a purge landing between the read and this
        // transaction would otherwise get a new revision written behind it, and
        // the worker has already walked the pages it would have been on.
        ConditionExpression:
          'currentRevisionId = :expected AND attribute_not_exists(deletedAt)' +
          ' AND attribute_not_exists(purgeState)',
        ExpressionAttributeValues: {
          ':rev': revisionId,
          ':title': args.title,
          ':norm': normalizeName(args.title),
          ':snip': snippetOf(args.content),
          ':now': now,
          ':actor': args.actorId,
          ':wsSk': wsUpdatedSk(now, objectId),
          ':kindSk': kindUpdatedSk(now, objectId),
          ':expected': args.expectedRevisionId,
          ':tags': args.afterTags,
        },
      },
    },
    ...(args.facet ?? []),
    ...bodyLiveActions(objectId, body, now),
    ...tagActions(objectId, now, args.beforeTags, args.afterTags),
    // Every edit of a note's tags arrives here — `update_object`, `retag`, and
    // the retirement `record_finding` performs — so this is where the index
    // follows them, once, rather than at each of those doors.
    ...findingIndexActions(objectId, now, args.kind, args.beforeTags, args.afterTags),
  ]

  // The rows named are the ones this write has to *touch*, which for a
  // retirement is every row the object had rather than the none it keeps.
  const touched = new Set([
    ...findingKeysOf(args.kind, args.beforeTags).map(findingKeyId),
    ...findingKeysOf(args.kind, args.afterTags).map(findingKeyId),
  ])

  try {
    await sendFenced(
      withinBudget(items, {
        objectId,
        doing: 'write',
        tags: args.afterTags.length,
        rows: touched.size,
      }),
    )
  } catch (error) {
    const refused = cancelledGuard(error, guards.length)
    // Thrown as itself rather than as a conflict: nothing about retrying this
    // would make the missing row appear.
    if (refused !== undefined) throw new Error(guards[refused]!.failure)
    throw error
  }
  const changed = diffTags(args.beforeTags, args.afterTags)
  await updateTagStats(client, changed.added, changed.removed, now, { objectId })
  await bumpTagPairs(client, args.beforeTags, args.afterTags, now, { objectId })
  return { objectId, revisionId, updatedAt: now }
}

const updateObject = async (event: ResolverEvent<UpdateArgs>) => {
  const member = await requireMember(event)
  const { objectId, expectedRevisionId } = event.arguments
  const current = await loadObject(objectId)
  assertWritableKind(current.kind)

  // The MCP tool stopped taking `dueAt` in #38's work D, so what reaches here
  // is the task screen and raw GraphQL. Both get the same answer: an omitted
  // date means unchanged, and a date that is there is a calendar day.
  const dated = validateDueAt(event.arguments.dueAt)
  if (!dated.ok) throw new Error(dated.reason)

  const previous = await loadRevision(objectId, current.currentRevisionId)
  const body = await readBody(previous)
  const content = event.arguments.content ?? body
  const title = event.arguments.title ?? current.title

  // What would finish a task is not a paragraph of its body that any writer may
  // rewrite. `clarify_task` is what changes it, and this is the route every
  // other client reaches the body through — so the rule is checked here rather
  // than on the screen, where a raw call, an old client or a concurrent edit
  // would go straight past it. The compare-and-swap below is what makes the
  // body read here the one being written over.
  if (current.kind === 'task') {
    const kept = contentKeepsCriteria(body, content)
    if (!kept.ok) throw new Error(kept.reason)
  }

  const now = new Date().toISOString()
  const before = await loadTags(objectId)
  // Read the facet before writing it: an update that only changes the title
  // must not send a `done` task back to `todo`, and an omitted due date means
  // "unchanged", not "cleared".
  const facet =
    current.kind === 'task'
      ? (
          await client.send(
            new GetCommand({
              TableName: table('TASK_FACET_TABLE'),
              Key: { workspaceId: WORKSPACE_ID, objectId },
              ConsistentRead: true,
            }),
          )
        ).Item
      : undefined
  const merged = mergedTaskFacet(facet, event.arguments)
  const status = merged.status as TaskStatus
  const { dueAt, priority } = merged
  const was = facet?.status === undefined ? undefined : String(facet.status)

  // A finished task stays finished on this door too. `complete_task`,
  // `block_task` and `clarify_task` each refuse to move one out of `done`, and
  // this is the only route that did not — which made the refusal a property of
  // which tool a caller reached for rather than of the task.
  if (current.kind === 'task') {
    const moved = taskStatusEditable(was, status)
    if (!moved.ok) throw new Error(moved.reason)
  }

  /*
   * Arriving at `done` here is finishing, and is written down as such.
   *
   * The task screen saves its status field through this mutation, so this was
   * the one path that could leave a finished task with its holder still on it —
   * where `list_tasks(mine: true)` went on reporting it as that member's, since
   * that listing is only filtered by status when a caller asks for one.
   *
   * Only on the way in. A later edit to a task that was already done would
   * otherwise sign it over to whoever last touched its title.
   */
  const finishing = current.kind === 'task' && status === 'done' && was !== 'done'
  // Normalised before `finishedTags` reads them, for the reason `createObject`
  // gives: the release drops `user:` as it is stored, so a hold spelled any
  // other way survives it and is normalised into one afterwards. Tags already
  // on the object came out of storage in that form; only the argument has not.
  const asked = event.arguments.tags
    ? normalizeTags(event.arguments.tags)
    : before.filter((tag) => !tag.startsWith('userId:'))
  const after = mergeMachineTags(
    finishing ? finishedTags(asked, member.memberId) : asked,
    member.memberId,
  )

  /*
   * The same rule, on the door the task screen and raw GraphQL save through.
   *
   * This is where it was walked past: a task captured into `inbox` carrying
   * `context:agent` — which is allowed, and is not yet an offer — moved to
   * `next` here and became one, with nothing saying what would finish it. The
   * body is the one written by this call, and `contentKeepsCriteria` above has
   * already refused to let an existing block be dropped or rewritten, so what
   * is read here is what the task will say.
   */
  if (current.kind === 'task') {
    const offer = offerNeedsCriteria({ status, tags: after, body: content }, OFFER_EXITS.editing)
    if (!offer.ok) throw new Error(offer.reason)
  }

  let written
  try {
    written = await writeRevision({
      objectId,
      expectedRevisionId,
      kind: current.kind,
      title,
      content,
      actorId: member.memberId,
      agent: agentOf(event),
      beforeTags: before,
      afterTags: after,
      now,
      facet:
        current.kind === 'task'
          ? [taskFacetItem(objectId, status, dueAt, priority, String(current.createdAt))]
          : undefined,
    })
  } catch (error) {
    if (isConflict(error)) {
      console.log(JSON.stringify({ event: 'object.conflict', objectId, expectedRevisionId }))
      throw new Error('conflict: this object changed since you loaded it')
    }
    throw error
  }

  console.log(JSON.stringify({ event: 'object.updated', objectId, actorId: member.memberId }))
  return written
}

type DeleteArgs = { objectId: string; expectedRevisionId: string; agent?: string | null }

/**
 * A tombstone, not a removal.
 *
 * `deletedAt` is set and the listing index keys are stripped, so the object
 * leaves every listing because *those* indexes no longer key it — no filter
 * expression appears in any read path. `wsUpdatedPk/Sk` deliberately survive:
 * that index is the change feed, and a feed that omits deletions forces every
 * agent to reconcile against a full listing to notice one.
 *
 * The revisions are untouched. There is no path that erases history.
 */
const deleteObject = async (event: ResolverEvent<DeleteArgs>) => {
  const member = await requireMember(event)
  await assertNotImporting()
  const { objectId, expectedRevisionId } = event.arguments
  const current = await loadObject(objectId)
  assertWritableKind(current.kind)

  const revisionId = newId()
  const at = new Date()
  const now = at.toISOString()
  const before = await loadTags(objectId)
  const cleanup = cleanupAfterDelete(objectId, before, now)
  const previous = await loadRevision(objectId, current.currentRevisionId)
  /*
   * The tombstone's body is placed the same way every other revision's is.
   *
   * `readBody` hands back the text wherever it was kept, so writing that
   * straight into the item put a body that had been spilled to the bucket back
   * inline — the same bytes stored twice for anything over 64KB, and for
   * anything over DynamoDB's own item limit a transaction that could not
   * commit at all. A note that could be written could not be deleted.
   *
   * A key of its own, never the previous revision's. A purge deletes the keys
   * one object named and a revision's body is fixed once written; sharing one
   * key between two revisions would break both of those at once.
   */
  const body = await storeBody(objectId, revisionId, await readBody(previous))

  const items: NonNullable<TransactWriteCommandInput['TransactItems']> = [
    revisionItem({
      objectId,
      revisionId,
      parentRevisionId: current.currentRevisionId,
      ...body,
      contentBytes: Number(previous?.contentBytes ?? 0),
      actorId: member.memberId,
      agent: agentOf(event),
      createdAt: now,
    }),
    {
      Update: {
        TableName: table('OBJECT_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        UpdateExpression:
          'SET deletedAt = :now, updatedAt = :now, currentRevisionId = :rev,' +
          ' lastEditedByActorId = :actor, wsUpdatedSk = :wsSk, tags = :tags' +
          ' REMOVE kindUpdatedPk, kindUpdatedSk, kindTitlePk',
        ConditionExpression: 'currentRevisionId = :expected AND attribute_not_exists(deletedAt)',
        ExpressionAttributeValues: {
          ':now': now,
          ':rev': revisionId,
          ':actor': member.memberId,
          ':wsSk': wsUpdatedSk(now, objectId),
          ':expected': expectedRevisionId,
          // The tag rows are deleted outright, so the cache goes with them.
          ':tags': [],
        },
      },
    },
    ...(current.kind === 'task'
      ? [
          {
            Update: {
              TableName: table('TASK_FACET_TABLE'),
              Key: { workspaceId: WORKSPACE_ID, objectId },
              UpdateExpression: 'REMOVE statusDuePk, statusDueSk',
            },
          },
        ]
      : []),
    // One action when the tombstone's body went to the bucket, none when it
    // rode inline — the same action every other `storeBody` caller spreads in,
    // for the same reason: the bytes go live with the revision that names them
    // or not at all. It sits inside the overhead `FINDING_WRITE_OVERHEAD`
    // already allows for, so the budget below is unchanged.
    ...bodyLiveActions(objectId, body, now),
    ...tagActions(objectId, now, before, []),
    // A tombstone is not current about anything. Its rows go with its tags.
    ...findingIndexActions(objectId, now, current.kind, before, []),
    cleanup.action,
  ]

  try {
    await sendFenced(
      withinBudget(items, {
        objectId,
        doing: 'delete',
        tags: before.length,
        rows: findingKeysOf(current.kind, before).length,
      }),
    )
  } catch (error) {
    if (isConflict(error)) {
      throw new Error('conflict: this object changed since you loaded it')
    }
    throw error
  }

  await startCleanup(cleanup, objectId, 'vocabulary', at)
  console.log(JSON.stringify({ event: 'object.deleted', objectId, actorId: member.memberId }))
  return { objectId, revisionId, updatedAt: now }
}

type ListArgs = { kind: string; limit?: number | null; cursor?: string | null; actorId?: string | null }

/**
 * One page of a listing, driven by `byKindUpdated`.
 *
 * The index's own keys are gone from a tombstoned object, so deletions leave
 * the listing without any filter expression in this path. A short page is
 * normal; only a missing cursor means there is nothing more.
 */
const listObjects = async (event: ResolverEvent<ListArgs>) => {
  await requireMember(event)
  const { kind } = event.arguments
  const limit = Math.min(event.arguments.limit ?? 25, DRIVE_PAGE_SIZE)

  const ref = await workspaceRef()
  const opened = openCursor(ref, event.arguments.cursor)
  const startKey = opened.kind === 'ours' ? (opened.k as Record<string, unknown>) : undefined

  const { Items, LastEvaluatedKey } = await client.send(
    new QueryCommand({
      TableName: table('OBJECT_TABLE'),
      IndexName: 'byKindUpdated',
      KeyConditionExpression: 'kindUpdatedPk = :pk',
      ExpressionAttributeValues: { ':pk': kindUpdatedPk(WORKSPACE_ID, kind as ObjectKind) },
      ScanIndexForward: false,
      Limit: limit,
      ExclusiveStartKey: startKey,
    }),
  )

  return {
    items: (Items ?? []).map((item) => ({
      objectId: String(item.objectId),
      kind: String(item.kind),
      title: String(item.title),
      snippet: item.snippet ? String(item.snippet) : undefined,
      tags: (item.tags ?? []) as string[],
      currentRevisionId: String(item.currentRevisionId),
      updatedAt: String(item.updatedAt),
      lastEditedByActorId: item.lastEditedByActorId ? String(item.lastEditedByActorId) : undefined,
    })),
    cursor: LastEvaluatedKey ? sealCursor(ref, LastEvaluatedKey) : undefined,
  }
}

type SearchTitlesArgs = {
  prefix: string
  kinds?: string[] | null
  limit?: number | null
  cursor?: string | null
  actorId?: string | null
}

/**
 * One page of the objects whose titles begin with what was typed.
 *
 * Driven by `byKindTitle`, whose sort key is the normalised title itself — so
 * `begins_with` is the only condition it can take. **The middle of a title does
 * not match, and no body is read at all.** That is not an omission to be fixed
 * here: a sort key answers prefixes, and anything else over this index would be
 * a scan dressed up as a search. Whoever repeats that sentence to the caller —
 * the tool description, the screen — is doing the only thing that keeps the
 * limit from being discovered as a missing result.
 *
 * The index's own keys are gone from a tombstoned object, so deletions leave
 * this answer without any filter expression, exactly as they leave `listObjects`
 * — the three delete paths and `reconcile` all `REMOVE kindTitlePk`.
 *
 * Two kinds are two partitions, so they are two streams and `anchorMerge` reads
 * them as one list with one cursor. It runs `ascending` here: titles read A to
 * Z, where every earlier caller of the merge wanted the newest first.
 */
const searchTitles = async (event: ResolverEvent<SearchTitlesArgs>) => {
  await requireMember(event)
  const prefix = titleSearchPrefix(event.arguments.prefix)
  const kinds = titleSearchKinds(event.arguments.kinds)
  const limit = Math.min(event.arguments.limit ?? 25, DRIVE_PAGE_SIZE)

  const ref = await workspaceRef()
  const opened = openCursor(ref, event.arguments.cursor)
  const from = opened.kind === 'ours' ? (opened.k as AnchorPositions) : undefined

  /**
   * The rows the pager read, kept by id.
   *
   * Unlike `byTag`, the driving rows here *are* the objects: every index on
   * this table projects the whole item — which is what lets `listObjects`
   * answer with a title and a snippet out of `byKindUpdated` — so hydrating
   * what the merge names would be a second read of something already in
   * memory. The merge only ever names a row this pager built, which is why the
   * lookup below cannot miss.
   */
  const read = new Map<string, Record<string, unknown>>()

  /** One page of one kind's titles, forward from the prefix. */
  const pager: AnchorPager = async (kind, startKey) => {
    const { Items, LastEvaluatedKey } = await client.send(
      new QueryCommand({
        TableName: table('OBJECT_TABLE'),
        IndexName: 'byKindTitle',
        KeyConditionExpression: 'kindTitlePk = :pk AND begins_with(normalizedTitle, :prefix)',
        ExpressionAttributeValues: {
          ':pk': kindTitlePk(WORKSPACE_ID, kind as ObjectKind),
          ':prefix': prefix,
        },
        ScanIndexForward: true,
        Limit: DRIVE_PAGE_SIZE,
        ExclusiveStartKey: startKey,
      }),
    )
    const items = (Items ?? []).map((item): DrivenItem => {
      const objectId = String(item.objectId)
      read.set(objectId, item)
      return {
        objectId,
        sortKey: titleMergeKey(String(item.normalizedTitle), objectId),
        // The whole key, table and index alike: an `ExclusiveStartKey` on a
        // global secondary index has to name both, and a partial one is refused.
        key: {
          workspaceId: item.workspaceId,
          objectId: item.objectId,
          kindTitlePk: item.kindTitlePk,
          normalizedTitle: item.normalizedTitle,
        },
      }
    })
    return { items, nextStartKey: LastEvaluatedKey as Record<string, unknown> | undefined }
  }

  const merge = anchorMerge({
    anchors: kinds,
    pager,
    budget: MAX_DRIVE_PAGES,
    order: 'ascending',
    from,
  })
  // Taken exactly once, because nothing here is filtered after the merge: every
  // row the index returned is a row that matched, and every row consumed is a
  // row returned. That is what makes the position after the last one the right
  // place for the cursor — `find_context` has to carry a position per row
  // precisely because it keeps only some of them.
  const taken = await merge.take(limit)
  const after = taken.length > 0 ? taken[taken.length - 1]!.positions : merge.positions()

  return {
    items: taken.map((item) => {
      const object = read.get(item.objectId)!
      return {
        objectId: String(object.objectId),
        kind: String(object.kind),
        title: String(object.title),
        snippet: object.snippet ? String(object.snippet) : undefined,
        tags: (object.tags ?? []) as string[],
        currentRevisionId: String(object.currentRevisionId),
        updatedAt: String(object.updatedAt),
        lastEditedByActorId: object.lastEditedByActorId
          ? String(object.lastEditedByActorId)
          : undefined,
      }
    }),
    // Nothing is owed only once every stream has ended. A page that filled up
    // carries a cursor even if it happened to end on the last row, and the end
    // arrives as an empty page without one — the convention every listing here
    // follows. A page cut short by the page budget carries one for the same
    // reason `find_context` does: the caller has to be able to carry on.
    cursor: merge.exhausted ? undefined : sealCursor(ref, after),
  }
}

type TagsArgs = { prefix?: string | null; limit?: number | null; actorId?: string | null }

/**
 * The tags in use, in order, optionally within one namespace.
 *
 * One Query over one partition. A row whose count is not above zero is left out
 * here and deleted by nothing on this path: a cleanup job lowers the count and
 * leaves the row, because an add from a create can still be on its way to it,
 * and the sweep takes the row once none can be.
 */
/**
 * How many objects one pass will rewrite.
 *
 * Each is a read and a transaction, inside a thirty-second Lambda. Doing as
 * many as exist would time out partway and return nothing, leaving the caller
 * unable to tell what had already changed — so it stops while it can still
 * answer, and says there is more.
 */
const RETAG_MAX_OBJECTS = 60

type RetagArgs = {
  from: string
  to?: string | null
  objectIds?: string[] | null
  actorId?: string | null
  agent?: string | null
}

/**
 * Everything the tag statistics know, for a pass over the vocabulary.
 *
 * Read whole rather than paged: tidying is about the shape of the vocabulary,
 * and a page of it has no shape. It runs when somebody asks, not on a path
 * anything waits behind.
 */
/**
 * Every row of a workspace-keyed table.
 *
 * Paged rather than capped at one query. A partial read of the pairs is worse
 * than no read: a pair that was not fetched looks like two tags that have
 * never been recorded together, which is exactly the signal this reports.
 */
const readAll = async (
  tableName: string,
): Promise<{ rows: Record<string, unknown>[]; complete: boolean }> => {
  const rows: Record<string, unknown>[] = []
  let startKey: Record<string, unknown> | undefined
  for (let page = 0; page < 20; page += 1) {
    const { Items, LastEvaluatedKey } = await client.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'workspaceId = :ws',
        ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
        ExclusiveStartKey: startKey,
      }),
    )
    rows.push(...((Items ?? []) as Record<string, unknown>[]))
    startKey = LastEvaluatedKey as Record<string, unknown> | undefined
    if (!startKey) return { rows, complete: true }
  }
  return { rows, complete: false }
}

/**
 * How many objects exist now, for the shares that judge a tag too broad.
 *
 * Counted over `byKindUpdated`, not the change feed. The feed keeps tombstones
 * on purpose — that is how a deletion reaches other agents — so counting there
 * puts deleted objects in the denominator while the tag counts, which fall on
 * deletion, are only of live ones. A share between those two is not a share.
 *
 * Returns what it counted and whether it reached the end, because a number
 * that quietly stopped early would judge every tag too broad.
 */
const countObjects = async (): Promise<{ total: number; complete: boolean }> => {
  let total = 0
  let complete = true

  for (const kind of ['note', 'task', 'file', 'directory'] as const) {
    let startKey: Record<string, unknown> | undefined
    let pages = 0
    do {
      const { Count, LastEvaluatedKey } = await client.send(
        new QueryCommand({
          TableName: table('OBJECT_TABLE'),
          IndexName: 'byKindUpdated',
          KeyConditionExpression: 'kindUpdatedPk = :pk',
          ExpressionAttributeValues: { ':pk': kindUpdatedPk(WORKSPACE_ID, kind) },
          Select: 'COUNT',
          ExclusiveStartKey: startKey,
        }),
      )
      total += Count ?? 0
      startKey = LastEvaluatedKey as Record<string, unknown> | undefined
      pages += 1
      if (pages >= 20 && startKey) {
        complete = false
        break
      }
    } while (startKey)
  }

  return { total, complete }
}

const reviewVocabulary = async (event: ResolverEvent<{ limit?: number | null; actorId?: string | null }>) => {
  await requireMember(event)

  // A tag an open job is about to correct is counted wrongly right now, and
  // reporting it would put a number nobody can act on into the one report that
  // exists to be acted on. A pair is as wrong as either of its tags. Read on
  // both sides of the vocabulary, for the reason `withheldAround` gives.
  const withheld = await withheldAround(client, async () =>
    Promise.all([readAll(table('TAG_STAT_TABLE')), readAll(table('TAG_PAIR_TABLE'))]),
  )
  const [tagRows, pairRows] = withheld.value
  const tags = tagRows.rows
    // A name nothing carries is not vocabulary to tidy, whatever it once was.
    // The rows outlive their last carrier now — a cleanup job lowers the count
    // and leaves the row for the sweep — so this is what keeps a dead name from
    // being reported as a near-duplicate of a live one, which is advice the
    // reader cannot act on.
    .filter((row) => Number(row.count ?? 0) > 0)
    .filter((row) => !withheld.tags.has(String(row.tag)))
    .map((row) => ({ tag: String(row.tag), count: Number(row.count ?? 0) }))
  // What the shares are measured against. The `userId:` counts were a tempting
  // stand-in and a wrong one: with more than one member each counts a share of
  // the objects, not the whole, and a share against the wrong denominator is
  // not a share. This counts, over an index that already exists.
  const counted = await countObjects()

  // Shares mean nothing against a partial count, so a count that stopped early
  // reports no over-broad tags rather than reporting the wrong ones.
  // Every signal here depends on having seen the whole vocabulary: a pair not
  // fetched reads as two tags never recorded together, and a share against a
  // partial count is not a share. An incomplete read reports nothing and says
  // so, rather than reporting what it half-saw.
  // The list of what to withhold counts the same way: half of it would leave a
  // tag in the answer whose count is about to change, which is the case this
  // whole report is not allowed to guess at.
  const complete = counted.complete && tagRows.complete && pairRows.complete && withheld.complete
  const signals = complete
    ? vocabularySignals({
        tags,
        pairs: pairRows.rows
          .filter((row) => !pairWithheld(String(row.pair), withheld.tags))
          .map((row) => ({ pair: String(row.pair), count: Number(row.count ?? 0) })),
        totalObjects: counted.total,
      })
    : []

  return {
    signals: signals.slice(0, Math.min(event.arguments?.limit ?? 50, 200)),
    totalObjects: counted.total,
    complete,
  }
}

/**
 * Rename or remove a tag wherever it appears.
 *
 * One object at a time, each with its own compare-and-swap, because a tag
 * rewrite is an ordinary edit and gets an ordinary revision. What this saves is
 * not the writes but the caller: thirty round trips and thirty revision ids to
 * carry is why nobody tidies a vocabulary by hand.
 *
 * A conflict skips that object rather than failing the pass. Tidying is
 * resumable — run it again and what was missed is still there — and a pass that
 * abandons twenty-nine good rewrites over one conflict is worse than one that
 * reports it.
 */
const retag = async (event: ResolverEvent<RetagArgs>) => {
  const member = await requireMember(event)
  const from = event.arguments.from.trim()
  if (!from) throw new Error('which tag to change is required')
  const to = event.arguments.to?.trim() || undefined
  if (to === from) throw new Error('the tag is already that')
  if (from.startsWith('userId:') || to?.startsWith('userId:')) {
    // The participation index is derived from the revision history and rebuilt
    // by writes. Editing it by hand puts it out of step with what it indexes.
    throw new Error('userId: tags are maintained by the transaction, not by hand')
  }

  const only = event.arguments.objectIds ? new Set(event.arguments.objectIds) : undefined

  // Named objects are addressed directly. Filtering a page of the index would
  // find nothing whenever they sit past its first page, and report that as
  // having changed nothing.
  const objectIds: string[] = []
  let more = false
  if (only) {
    // The bound is about what one invocation can finish, so naming the objects
    // does not lift it. Without this, a caller passing a thousand ids gets a
    // timeout partway with no result and no way to know where it stopped.
    objectIds.push(...[...only].slice(0, RETAG_MAX_OBJECTS))
    more = only.size > RETAG_MAX_OBJECTS
  } else {
    let startKey: Record<string, unknown> | undefined
    const seen = new Set<string>()
    for (let page = 0; page < 5 && objectIds.length < RETAG_MAX_OBJECTS; page += 1) {
      const { Items, LastEvaluatedKey } = await client.send(
        new QueryCommand({
          TableName: table('OBJECT_TAG_TABLE'),
          IndexName: 'byTag',
          KeyConditionExpression: 'tagPk = :pk',
          ExpressionAttributeValues: { ':pk': tagPk(WORKSPACE_ID, from) },
          Limit: DRIVE_PAGE_SIZE,
          ExclusiveStartKey: startKey,
        }),
      )
      for (const item of Items ?? []) {
        const objectId = String(item.objectId)
        if (seen.has(objectId)) continue
        seen.add(objectId)
        if (objectIds.length < RETAG_MAX_OBJECTS) objectIds.push(objectId)
        else more = true
      }
      startKey = LastEvaluatedKey as Record<string, unknown> | undefined
      if (!startKey) break
      if (objectIds.length >= RETAG_MAX_OBJECTS) more = true
    }
  }

  const skipped: string[] = []
  let changed = 0

  for (const objectId of objectIds) {
    try {
      const current = await loadObject(objectId)
      if (current.deletedAt) continue
      // Files and directories carry tags too, and their writes need the parent
      // checks and the tree version that this path does not perform. Saying so
      // beats a silent skip that leaves the tag behind on half the workspace.
      if (current.kind !== 'note' && current.kind !== 'task') {
        skipped.push(`${objectId}: ${current.kind} — retag only rewrites notes and tasks`)
        continue
      }

      const before = await loadTags(objectId)
      if (!before.includes(from)) continue
      const after = mergeMachineTags(
        [...before.filter((tag) => tag !== from && tag !== 'userId:' + member.memberId), ...(to ? [to] : [])],
        member.memberId,
      )

      const revision = await loadRevision(objectId, String(current.currentRevisionId))
      const body = await readBody(revision)

      /*
       * The same rule, on the door that adds the tag without touching the task.
       *
       * `retag('project:x' -> 'context:agent')` offers every `next` task
       * carrying the old name, and none of them was ever clarified. The status
       * is read only when the rewrite would leave the tag on — the rule cannot
       * fire otherwise, and a retag of an ordinary tag should not pay for a
       * facet read per object.
       *
       * Skipped rather than thrown, like the kind check above: a tidying pass
       * that abandons the rest of the workspace over one task is worse than one
       * that says which task it left alone.
       */
      if (current.kind === 'task' && after.includes('context:agent')) {
        const facet = (
          await client.send(
            new GetCommand({
              TableName: table('TASK_FACET_TABLE'),
              Key: { workspaceId: WORKSPACE_ID, objectId },
              ConsistentRead: true,
            }),
          )
        ).Item
        const offer = offerNeedsCriteria(
          { status: String(facetOf(objectId, facet, 'retag').status), tags: after, body },
          OFFER_EXITS.renaming,
        )
        if (!offer.ok) {
          skipped.push(`${objectId}: ${offer.reason}`)
          continue
        }
      }

      const now = new Date().toISOString()
      await writeRevision({
        objectId,
        expectedRevisionId: String(current.currentRevisionId),
        kind: current.kind as WritableKind,
        title: String(current.title),
        content: body,
        actorId: member.memberId,
        agent: agentOf(event),
        beforeTags: before,
        afterTags: after,
        now,
      })
      changed += 1
    } catch (error) {
      const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      // The caller gets a line it can read; the log gets the object and the
      // kind of failure, because "some were skipped" is not something anybody
      // can act on a week later.
      console.error(JSON.stringify({ event: 'vocabulary.retag.skipped', objectId, from, to, reason }))
      skipped.push(`${objectId}: ${reason}`)
    }
  }

  console.log(
    JSON.stringify({ event: 'vocabulary.retagged', from, to, changed, skipped: skipped.length, more }),
  )
  return { changed, skipped, more }
}

const listTags = async (event: ResolverEvent<TagsArgs>) => {
  await requireMember(event)
  const prefix = event.arguments.prefix
  const limit = Math.min(event.arguments.limit ?? 200, 500)

  // A tag whose object has just been deleted still has a row here, with a count
  // nothing has corrected yet. Suggesting it would offer a name for what was
  // removed — and where the removal was a purge, the name is the thing being
  // destroyed. It comes back when the job that owns it is done.
  //
  // Read on both sides of the rows it excludes from: a job that finished while
  // they were being fetched is in neither the rows themselves nor a set read
  // after them.
  const withheld = await withheldAround(client, async () => {
    const answer = await client.send(
      new QueryCommand({
        TableName: table('TAG_STAT_TABLE'),
        KeyConditionExpression: prefix
          ? 'workspaceId = :ws AND begins_with(tag, :prefix)'
          : 'workspaceId = :ws',
        ExpressionAttributeValues: prefix
          ? { ':ws': WORKSPACE_ID, ':prefix': prefix }
          : { ':ws': WORKSPACE_ID },
        Limit: limit,
      }),
    )
    return answer.Items
  })
  const Items = withheld.value

  /*
   * A list of what to withhold that ran out of pages is not a list.
   *
   * There is no field here to say so — `reviewVocabulary` has `complete` and
   * this does not — so the answer is no tags rather than the tags it happened
   * to reach. That is the same choice made there, at the only volume this
   * answer has: a caller offered a name that should have been withheld cannot
   * tell, and `suggest_tags` stands on exactly this call, so the name comes
   * back to an agent as one the workspace already uses. Answering nothing costs
   * a suggestion; answering from half the list costs the thing the withholding
   * is for.
   */
  if (!withheld.complete) {
    console.error(JSON.stringify({ event: 'listtags.withheld_incomplete' }))
    return { items: [] }
  }

  // "Recent" is summed on read, so the window can change without rewriting
  // anything: the buckets are the record, the window is a question about them.
  const recentWeeks = new Set(
    Array.from({ length: RECENT_WEEKS }, (_, i) =>
      weekAttribute(isoWeek(new Date(Date.now() - i * 7 * 86_400_000))),
    ),
  )

  return {
    items: (Items ?? [])
      .filter((item) => Number(item.count ?? 0) > 0)
      .filter((item) => !withheld.tags.has(String(item.tag)))
      .map((item) => ({
        tag: String(item.tag),
        count: Number(item.count ?? 0),
        recentCount: Object.entries(item)
          .filter(([key]) => recentWeeks.has(key))
          .reduce((total, [, value]) => total + Number(value ?? 0), 0),
        lastUsedAt: item.lastUsedAt ? String(item.lastUsedAt) : undefined,
      })),
  }
}

type TasksArgs = {
  status: string
  limit?: number | null
  cursor?: string | null
  actorId?: string | null
}

/**
 * One page of tasks in a status, by due date.
 *
 * Driven by `byStatusDue`, which is the index the screen exists to consume:
 * anything that cannot be paged this way does not belong on this screen. Tasks
 * with no due date sort under the sentinel rather than dropping out of the
 * index, so "undated" still appears — at the end, where it belongs.
 */
const listTasks = async (event: ResolverEvent<TasksArgs>) => {
  const member = await requireMember(event)
  const status = event.arguments.status as TaskStatus
  const limit = Math.min(event.arguments.limit ?? 50, DRIVE_PAGE_SIZE)

  const ref = await workspaceRef()
  const opened = openCursor(ref, event.arguments.cursor)
  const startKey = opened.kind === 'ours' ? (opened.k as Record<string, unknown>) : undefined

  const { Items, LastEvaluatedKey } = await client.send(
    new QueryCommand({
      TableName: table('TASK_FACET_TABLE'),
      IndexName: 'byStatusDue',
      KeyConditionExpression: 'statusDuePk = :pk',
      ExpressionAttributeValues: { ':pk': statusDuePk(WORKSPACE_ID, status) },
      Limit: limit,
      ExclusiveStartKey: startKey,
    }),
  )

  const facets = Items ?? []
  const objects = facets.length > 0 ? await batchGetObjects(facets.map((f) => String(f.objectId))) : []
  const byId = new Map(objects.map((object) => [String(object.objectId), object]))

  return {
    items: facets
      // Hydrate, then filter: the driving index knows nothing about tombstones,
      // and a listing must not show one.
      .map((facet) => ({ facet, object: byId.get(String(facet.objectId)) }))
      .filter((row) => row.object && !row.object.deletedAt)
      .map(({ facet, object }) => {
        const tags = (object!.tags ?? []) as string[]
        const status = String(facet.status)
        return {
          objectId: String(facet.objectId),
          title: String(object!.title),
          snippet: object!.snippet ? String(object!.snippet) : undefined,
          tags,
          status,
          dueAt: facet.dueAt ? String(facet.dueAt) : undefined,
          priority: facet.priority !== undefined ? Number(facet.priority) : undefined,
          // Every producer of a `TaskRow` answers these, so that a row without
          // them means "nobody holds it" rather than "this listing did not
          // look" — which are the two readings a null would have.
          holders: holdersOf(tags),
          availability: taskAvailability({ status, tags, memberId: member.memberId }),
          currentRevisionId: String(object!.currentRevisionId),
          updatedAt: String(object!.updatedAt),
          untouchedForDays: untouchedForDays(String(object!.updatedAt)),
        }
      }),
    cursor: LastEvaluatedKey ? sealCursor(ref, LastEvaluatedKey) : undefined,
  }
}

type CaptureArgs = {
  items?: string[] | null
  /**
   * The lines the caller already knows what to do with.
   *
   * A second argument rather than a richer `items`, because that is what the
   * difference is: `items` are the lines nobody has decided anything about, and
   * these are the ones somebody has. Mixing the two into one list of strings
   * and structures would make the GraphQL input a union for the sake of hiding
   * a distinction `capture` has always had.
   */
  decided?: DecidedCapture[] | null
  anchors?: string[] | null
  project?: string | null
  actorId?: string | null
  agent?: string | null
}

/**
 * Everything one `capture` writes, built without touching AWS.
 *
 * Exported so a test can build the real transaction for a full batch and count
 * its actions. Two hand-written constants multiplied together would not notice
 * a new machine tag; this does, because it is the same code production runs.
 */
export const captureTransactItems = (args: {
  lines: readonly CapturedLine[]
  objectIds: readonly string[]
  routingTags?: readonly string[]
  memberId: string
  agent?: string | null
  now: string
}): NonNullable<TransactWriteCommandInput['TransactItems']> => {
  const { lines, objectIds, memberId, now } = args
  const routing = args.routingTags ?? []

  return lines.flatMap((line, index) => {
    const { title, body } = line
    const objectId = objectIds[index]!
    const revisionId = `${objectId}-initial`
    /*
     * `userId:` is machine-maintained and always present. Beyond it a captured
     * line still carries nothing but routing — no context:, no user: — because
     * deciding who does it is triage and triage is not capture.
     *
     * A decided line is the one exception, and it is not a relaxation of that:
     * `context:agent` goes on only where the caller said `forAgent` *and* said
     * what would finish it, which is the pair `clarify_task` has always written
     * together. Still no `user:` — offering work to agents is not handing it to
     * one, and `claim_task` is what takes it.
     */
    const tags = mergeMachineTags(
      [...routing, ...(line.offered ? ['context:agent'] : [])],
      memberId,
    )

    /*
     * The rule every write path that can leave a task offered is held to, asked
     * here for the same reason it is asked of a transition: what is checked is
     * the state this leaves behind, not which tool asked for it.
     *
     * `captureDecided` has already refused blank criteria and criteria carrying
     * the markers, so nothing reachable trips this — which is exactly the
     * claim worth having a guard for rather than a comment about. It is asked
     * inside the builder rather than in the resolver so that a test building
     * the real transaction cannot build one the rule would have refused.
     */
    const offer = offerNeedsCriteria(
      { status: line.status, tags, body },
      OFFER_EXITS.capturing,
    )
    if (!offer.ok) throw new Error(offer.reason)

    return [
      revisionItem({
        objectId,
        revisionId,
        content: body,
        contentBytes: utf8ByteLength(body),
        actorId: memberId,
        agent: args.agent,
        createdAt: now,
      }),
      {
        Put: {
          TableName: table('OBJECT_TABLE'),
          Item: {
            workspaceId: WORKSPACE_ID,
            objectId,
            kind: 'task',
            title,
            normalizedTitle: normalizeName(title),
            currentRevisionId: revisionId,
            snippet: snippetOf(body),
            createdByActorId: memberId,
            lastEditedByActorId: memberId,
            tags,
            createdAt: now,
            updatedAt: now,
            wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID),
            wsUpdatedSk: wsUpdatedSk(now, objectId),
            kindUpdatedPk: kindUpdatedPk(WORKSPACE_ID, 'task'),
            kindUpdatedSk: kindUpdatedSk(now, objectId),
            kindTitlePk: kindTitlePk(WORKSPACE_ID, 'task'),
            __typename: 'Object',
          },
          ConditionExpression: 'attribute_not_exists(objectId)',
        },
      },
      // One capture is one transaction and therefore one `createdAt`, so the
      // position is what keeps the batch in the order it was written in.
      taskFacetItem(objectId, line.status, undefined, undefined, now, index),
      ...tagActions(objectId, now, [], tags),
    ]
  })
}

/**
 * Write down several things at once, deciding nothing about most of them.
 *
 * The cost of capture is what determines whether it happens at all: an agent
 * that must choose a kind, a status and a set of tags for each line will end a
 * turn having named its remaining work only in a sentence to the user, where
 * the next session cannot find it. So `items` asks for lines and for where they
 * are filed, and nothing else; everything it writes lands in `inbox` —
 * captured, not yet decided on.
 *
 * `decided` is the other half, and it exists because deciding nothing turned
 * out to mean deciding never. A line captured into `inbox` needs a second call
 * before anybody can take it, and the second call was not made: every task in
 * the real workspace sat at `needsClarification`, so the inbox filled and
 * nothing left it. A caller that can say what would finish a line can say it
 * here, in the call it is already making, and that line lands in `next`.
 *
 * Only `next`. A date, or a decision that something is not for now, is
 * `clarify_task`'s — this is the one judgement capture is widened to take, not
 * a route into every status.
 *
 * How many lines fit depends on how many tags they carry, because both are
 * spent out of the one transaction, and an offered line carries one tag more
 * than a captured one. The count is worked out from the mix the caller actually
 * sent, before the lines are counted, so the refusal can name the limit that
 * really applied.
 *
 * All or nothing. With a return value that says only what was written, a
 * partial success would leave the caller unable to tell what to retry, and a
 * retry would duplicate.
 */
const capture = async (event: ResolverEvent<CaptureArgs>) => {
  const member = await requireMember(event)
  await assertNotImporting()
  const projectTag = captureProjectTag(event.arguments.project)
  const routingTags = captureRoutingTags([
    ...(event.arguments.anchors ?? []),
    ...(projectTag ? [projectTag] : []),
  ])
  if (routingTags.length > CAPTURE_MAX_ROUTING_TAGS) {
    throw new Error(
      `a capture may carry at most ${CAPTURE_MAX_ROUTING_TAGS} routing tags; this has ` +
        `${routingTags.length}. Use create_object for something that needs more.`,
    )
  }
  /*
   * The decided half first, because the rest of the call is measured against
   * it: its lines are what an `items` line may not duplicate, and how many of
   * them asked for `context:agent` is what the transaction's budget comes out
   * of. Its own refusals — a blank criteria, criteria carrying the markers, a
   * line with a newline in it — land before anything is counted, which is where
   * a caller can still act on them.
   */
  const decided = captureDecided(event.arguments.decided ?? [], {
    maxTitleLength: CAPTURE_MAX_TITLE_LENGTH,
    maxCriteriaLength: CAPTURE_MAX_CRITERIA_LENGTH,
  })
  const offeredCount = decided.filter((line) => line.offered).length
  // Said in the terms the caller chose, and only about what it chose: a batch
  // that offered nothing reads the same sentence it always did.
  const because =
    `with ${routingTags.length} routing tag${routingTags.length === 1 ? '' : 's'}` +
    (offeredCount > 0 ? ` and ${offeredCount} offered to agents` : '')
  const captured = captureLines(event.arguments.items ?? [], {
    maxItems: captureMaxItems(routingTags.length, offeredCount),
    maxTitleLength: CAPTURE_MAX_TITLE_LENGTH,
    maxItemsBecause: because,
    beside: decided.map((line) => line.title),
  })
  /*
   * Captured lines first, decided ones after, which is the order the arguments
   * are read in rather than an ordering of the tasks. The two land in different
   * statuses, so their positions never sort against each other: `seq` orders a
   * batch inside one status partition, and these are two.
   */
  const lines: CapturedLine[] = [
    ...captured.map((title) => ({ title, body: '', status: 'inbox' as const, offered: false })),
    ...decided,
  ]
  const now = new Date().toISOString()
  const objectIds = lines.map(() => newId())

  await sendFenced(
    captureTransactItems({
      lines,
      objectIds,
      routingTags,
      memberId: member.memberId,
      agent: agentOf(event),
      now,
    }),
  )

  // Once, for the whole batch, and after the transaction: statistics are not
  // worth failing a write over.
  //
  // The one call with no object to fence against, and the one that needs none.
  // These tags belong to a batch of objects rather than to one, and every
  // object in it is a task written a moment ago — while purge refuses anything
  // that is not a file. There is no purged object whose tag string this could
  // put back.
  await updateTagStats(
    client,
    mergeMachineTags(
      [...routingTags, ...(offeredCount > 0 ? ['context:agent'] : [])],
      member.memberId,
    ),
    [],
    now,
    { unfenced: 'a batch of tasks, and purge is for files' },
  )
  console.log(
    JSON.stringify({
      event: 'objects.captured',
      count: lines.length,
      decided: decided.length,
      offered: offeredCount,
      anchors: routingTags,
      actorId: member.memberId,
    }),
  )

  return {
    items: lines.map((line, index) => ({ objectId: objectIds[index]!, title: line.title })),
  }
}

type TaskActionArgs = {
  objectId: string
  note?: string | null
  waitingOn?: string | null
  /**
   * Blocking only; see `bodyWithUntil`, which is what keeps it. The condition,
   * as against `waitingOn`, which is the address.
   */
  until?: string | null
  evidence?: string | null
  /** Clarifying only; see `clarifyTask`, which is what fills these in. */
  status?: string | null
  criteria?: string | null
  forAgent?: boolean | null
  dueAt?: string | null
  actorId?: string | null
  agent?: string | null
}

/**
 * Moving a task through its states, as an action rather than an edit.
 *
 * Taking a task, finishing it and getting stuck are things that happen, not
 * revisions someone composes. Making the caller carry a revision id for them —
 * read, keep, send, handle the conflict — is the friction that stops an agent
 * doing it at all, and a task nobody claimed is a task two agents start.
 *
 * The compare-and-swap is still there; it is just resolved here, by re-reading
 * and re-applying, which is what a caller would have had to do anyway.
 */
const transitionTask = async (
  event: ResolverEvent<TaskActionArgs>,
  intent: {
    status: TaskStatus
    address?: 'self' | 'argument' | 'release'
    /**
     * The task is over: nobody holds it any more, and this member is who
     * finished it.
     *
     * It stands where `address: 'release'` used to, because releasing was only
     * half of what finishing does to the address — see `finishedTags`.
     */
    finished?: boolean
    requireClaimable?: boolean
    /** Whether this transition is one an object can be named as the outcome of. */
    acceptsEvidence?: boolean
    /**
     * The states this transition refuses to move a task out of.
     *
     * `done` wherever it is set, for one reason in two shapes: a finished task
     * has already said what came of it. Finishing it again with other evidence
     * leaves two `objectId:` tags and nothing saying which closing was the real
     * one, and clarifying it reopens work nobody said was unfinished — from a
     * tool whose job is to say what a task is, not to decide it is not done.
     * Claiming a task that is already `next` is the ordinary path, which is why
     * that transition sets none of this.
     */
    refuseFrom?: readonly TaskStatus[]
    /**
     * Deciding what the task is, rather than moving it between states somebody
     * has already decided.
     *
     * It writes the body and the tags where the other three write a line and an
     * address, so it is the one intent that carries arguments of its own.
     */
    clarify?: { criteria: string; forAgent?: boolean | null; dueAt?: string | null }
    /**
     * Whether this transition may record what the task is waiting *for*.
     *
     * Only `block_task` sets it, and the flag is here rather than the argument
     * being read unconditionally for the reason `acceptsEvidence` is: an
     * argument a transition has no use for is an argument a caller can send to
     * `claim_task` and have silently ignored.
     */
    acceptsUntil?: boolean
    line?: (actor: string) => string
  },
) => {
  const member = await requireMember(event)
  const { objectId } = event.arguments

  /*
   * What came of the task, as a link rather than a sentence.
   *
   * `objectId:` is the vocabulary a retired finding already uses to point at
   * what replaced it, so a task closed against a finding is reachable the same
   * way. A line in the body would read as well and index as nothing: the point
   * is that somebody later can ask what this finding closed.
   */
  const evidence = intent.acceptsEvidence
    ? event.arguments.evidence?.trim() || undefined
    : undefined
  if (evidence === objectId) {
    // "The evidence that this is finished is this task" states nothing. It is
    // also a second action on the same key, which a transaction refuses in
    // words about DynamoDB rather than about the task.
    throw new Error('a task cannot be its own evidence: name what came of it')
  }

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = await loadObject(objectId)
    if (current.kind !== 'task') throw new Error('this is not a task')

    const before = await loadTags(objectId)

    /*
     * What state the task is in, read before anything is decided about it.
     *
     * Every guard below is about where the task already is, and until this was
     * read there was nothing to guard with: `claim_task` took tasks straight out
     * of `inbox`, and `complete_task` finished a finished task a second time.
     * Consistently, because a stale status here would let both back in.
     */
    const facet = (
      await client.send(
        new GetCommand({
          TableName: table('TASK_FACET_TABLE'),
          Key: { workspaceId: WORKSPACE_ID, objectId },
          ConsistentRead: true,
        }),
      )
    ).Item
    const status = String(facetOf(objectId, facet, 'transitionTask').status)

    if (intent.refuseFrom?.includes(status as TaskStatus)) {
      throw new Error(`this task is already ${status}, and what came of it is already recorded`)
    }

    if (intent.requireClaimable) {
      // Not offered to agents, not actionable now, or somebody else is holding
      // it. All three are refusals a caller can act on, and none is a conflict.
      const claimable = claimableByAgent({ status, tags: before, memberId: member.memberId })
      if (!claimable.ok) throw new Error(claimable.reason)
    }

    if (intent.clarify) {
      const allowed = clarifiableBy(before, member.memberId)
      if (!allowed.ok) throw new Error(allowed.reason)
    }

    const previous = await loadRevision(objectId, current.currentRevisionId)
    const body = await readBody(previous)
    const now = new Date().toISOString()
    const note = event.arguments.note?.trim()
    let content = intent.line
      ? [body, `${intent.line(member.memberId)}${note ? `: ${note}` : ''} (${now})`]
          .filter(Boolean)
          .join('\n\n')
      : body

    if (intent.clarify) {
      const rewritten = bodyWithCriteria(body, intent.clarify.criteria)
      // Refused rather than repaired, and refused before anything is written:
      // the body is the only place the task says what it is.
      if (!rewritten.ok) throw new Error(rewritten.reason)
      content = rewritten.content
    }

    /*
     * What the task is waiting for, written where the transition already
     * writes.
     *
     * After the note line rather than instead of it: the note is the question
     * as it was asked at this moment and belongs to the history, while the
     * condition is the one fact about the task that is still true tomorrow — so
     * blocking a task twice leaves two notes and one condition.
     *
     * Refused rather than repaired, as the criteria are. A body whose markers
     * cannot be read is a body this must not rewrite, and the alternative to
     * refusing is moving text nobody asked to touch.
     */
    const until = intent.acceptsUntil ? event.arguments.until?.trim() || undefined : undefined
    if (until) {
      const rewritten = bodyWithUntil(content, until)
      if (!rewritten.ok) throw new Error(rewritten.reason)
      content = rewritten.content
    }

    // Who the task is addressed to is the whole of who holds it, so a transition
    // that changes hands must replace the address rather than add to it.
    const addressed =
      intent.address === 'self'
        ? member.memberId
        : intent.address === 'argument'
          ? (event.arguments.waitingOn?.trim() || undefined)
          : undefined
    const kept = before.filter((tag) => !tag.startsWith('userId:'))
    // Clarifying says who a task is *offered* to and, putting it away, that the
    // caller no longer owes it. Finishing says who did it, which is the one
    // thing releasing the address used to throw away. The rest say who holds it
    // now.
    const routed = intent.clarify
      ? clarifiedTags({
          tags: kept,
          status: intent.status,
          forAgent: intent.clarify.forAgent,
          memberId: member.memberId,
        })
      : intent.finished
        ? finishedTags(kept, member.memberId)
        : addressedTo(kept, addressed, intent.address !== undefined)
    let after: string[]
    try {
      after = mergeMachineTags(
        [...routed, ...(evidence ? [linkTag(evidence)] : [])],
        member.memberId,
      )
    } catch (error) {
      // The cap is the caller's to resolve, and the generic refusal does not say
      // how. Finishing signs the task, which needs the slot the released hold
      // gives up — so a task at the cap can still be finished, and only one
      // carrying evidence as well is one tag over. Naming both ways out is the
      // difference between a caller that can carry on and one that cannot.
      if (evidence && intent.finished && error instanceof Error) {
        throw new Error(
          `${error.message}. Finishing signs this task with finishedBy:, so evidence needs one ` +
            'more slot than there is: close it without evidence and add the link with retag, or ' +
            'retag a tag away first.',
        )
      }
      throw error
    }

    /*
     * The same rule, on the two transitions that can reach `next`.
     *
     * Asked of all four, because what is checked is the state the transition
     * leaves rather than which tool asked for it — but only `claim_task` and
     * `clarify_task` move a task to `next`, so only those two can trip it.
     * `block_task` leaves it `waiting` and `complete_task` leaves it `done`,
     * and neither of those is anybody's to take, so a task written before this
     * rule can still be parked or closed. Stopping the person tidying up is not
     * what this is for.
     *
     * `clarify_task` satisfies it with the criteria it just wrote — they are
     * already in `content` by this point — and `forAgent: false` has already
     * taken the tag off. What is left for this to catch is `claim_task` on a
     * task that is `next` and offered and says nothing, which nothing reachable
     * produces any more.
     */
    const offer = offerNeedsCriteria(
      { status: intent.status, tags: after, body: content },
      OFFER_EXITS.transitioning,
    )
    if (!offer.ok) throw new Error(offer.reason)

    // Omitted means unchanged, as everywhere else a task is edited in part.
    const dueAt = intent.clarify?.dueAt?.trim() || (facet?.dueAt as string | undefined)

    try {
      const written = await writeRevision({
        objectId,
        expectedRevisionId: current.currentRevisionId,
        kind: 'task',
        title: current.title,
        content,
        actorId: member.memberId,
        agent: agentOf(event),
        beforeTags: before,
        afterTags: after,
        now,
        facet: [
          taskFacetItem(
            objectId,
            intent.status,
            dueAt,
            facet?.priority as number | undefined,
            String(current.createdAt),
          ),
        ],
        // Checked here rather than read first. A read says the object was there
        // a moment ago; this says it is there as the tag naming it is written,
        // which is the only claim the tag is worth making.
        guards: evidence
          ? [
              {
                check: {
                  ConditionCheck: {
                    TableName: table('OBJECT_TABLE'),
                    Key: { workspaceId: WORKSPACE_ID, objectId: evidence },
                    ConditionExpression:
                      'attribute_exists(objectId) AND attribute_not_exists(deletedAt)',
                  },
                },
                failure: `no object ${evidence} to point at: evidence must name something that exists and has not been deleted`,
              },
            ]
          : undefined,
      })
      console.log(
        JSON.stringify({
          event: 'task.transition',
          objectId,
          status: intent.status,
          actorId: member.memberId,
        }),
      )
      return { ...written, status: intent.status }
    } catch (error) {
      if (isConflict(error) && attempt < 3) continue
      throw error
    }
  }

  throw new Error('this task is being changed faster than this can retry')
}

/**
 * Finishing a task: one intent, dispatched from two places.
 *
 * `complete_task` is one of them. The other is a write that ends a phase —
 * `record_progress`, `record_finding` — closing the tasks its own reply just
 * named. Extracted rather than written twice because every line of it is a
 * decision about what finishing *means*: that nobody holds a finished task,
 * that the member closing it signs it, that it takes an outcome to point at,
 * and that it is refused on a task already closed. A second copy would be a
 * second answer to all four, and the one that drifted would be the one nobody
 * was reading.
 *
 * Nothing here asks the caller to be holding the task. That is not an omission
 * and not a loosening for this change: `transitionTask` consults
 * `claimableByAgent` only under `requireClaimable`, which `claim_task` alone
 * sets, so anybody has always been able to close anybody's task and
 * `finishedBy:` has always meant "who closed it".
 */
const COMPLETE_TASK: Parameters<typeof transitionTask>[1] = {
  status: 'done',
  // Nobody holds a finished task, and leaving the address on would keep
  // it in the holder's own queries forever — but releasing it alone threw
  // away the only tag saying who did the work, which is why this writes
  // `finishedBy:` in the same move.
  finished: true,
  // The one transition with an outcome to point at. Taking a task and
  // getting stuck on one produce nothing to name.
  acceptsEvidence: true,
  // Which is also why finishing twice is refused: the second call would
  // add a second `objectId:` tag beside the first.
  refuseFrom: ['done'],
  line: (actor) => `Finished by ${actor}`,
}

/** A task a write was asked to close and did not, and what stopped it. */
type NotCompleted = { objectId: string; reason: string }

/**
 * Closing the tasks a write just finished, with what it wrote as the evidence.
 *
 * This is the whole point of the argument it serves. The reply to a phase-ending
 * write names the tasks still open under the same anchors, and for six weeks it
 * also told the caller to close one of them with `complete_task` — an
 * instruction that was never followed once, because by the time it is read the
 * agent has finished and moved on. So finishing happens here, in the call that
 * is already being made.
 *
 * **Nothing in here may fail the write.** The log entry or the finding has
 * already committed by the time this runs, and a caller told the call failed
 * writes it again: a second finding, a second log entry. So every way a
 * completion can go wrong comes back named in `notCompleted` rather than
 * thrown, and each in its own words — "already done", "deleted", "not a task"
 * and "not there" are four different things to do about it, and one vague
 * sentence covering all four tells the caller nothing it can act on.
 *
 * The kind and the tombstone are read here rather than left to
 * `transitionTask`, which answers both of them with `object not found`. That
 * read is not a guard — a task deleted between it and the transaction simply
 * comes back with whatever the transaction said instead — it is only how the
 * reason gets to be specific.
 *
 * One transaction each, sequentially. They touch different objects, so there is
 * nothing to batch them into, and `COMPLETES_PER_WRITE` is what keeps the tail
 * of them short enough to run after a write that has already answered.
 */
const closeTasksNamedBy = async (args: {
  event: ResolverEvent<{ actorId?: string | null; agent?: string | null }>
  objectIds: readonly string[]
  /** What came of them: the object this very call wrote. */
  evidence: string
  where: string
}): Promise<{ completed?: string[]; notCompleted?: NotCompleted[] }> => {
  const completed: string[] = []
  const notCompleted: NotCompleted[] = []

  for (const objectId of args.objectIds) {
    try {
      if (objectId === args.evidence) {
        // "What came of this task is this task" states nothing, and it is also
        // two actions on one key, which a transaction refuses in words about
        // DynamoDB. A caller passing back the objectId it was just handed is
        // the likely way to arrive here, so the reason says which id it was.
        notCompleted.push({
          objectId,
          reason:
            'this is the object this call just wrote, so it cannot be both the task and what ' +
            'came of it',
        })
        continue
      }
      const { Item } = await client.send(
        new GetCommand({
          TableName: table('OBJECT_TABLE'),
          Key: { workspaceId: WORKSPACE_ID, objectId },
          ConsistentRead: true,
        }),
      )
      if (!Item) {
        notCompleted.push({ objectId, reason: 'there is no object with this id' })
        continue
      }
      if (Item.deletedAt) {
        notCompleted.push({ objectId, reason: 'this task has been deleted' })
        continue
      }
      if (Item.kind !== 'task') {
        notCompleted.push({ objectId, reason: `this is a ${String(Item.kind)}, not a task` })
        continue
      }
      await transitionTask(
        {
          fieldName: 'completeTask',
          identity: args.event.identity,
          arguments: {
            objectId,
            evidence: args.evidence,
            actorId: args.event.arguments.actorId,
            agent: args.event.arguments.agent,
          },
        },
        COMPLETE_TASK,
      )
      completed.push(objectId)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      // Logged as well as reported. The reply reaches one agent at the end of
      // its turn; a workspace where these are failing for a reason nobody
      // passed in has nowhere else to say so.
      console.error(
        JSON.stringify({
          event: 'task.complete_after_write_failed',
          where: args.where,
          objectId,
          evidence: args.evidence,
          message: reason,
        }),
      )
      notCompleted.push({ objectId, reason })
    }
  }

  return {
    // Absent rather than empty, both of them, which is the convention every
    // other field on these replies follows: an empty list is a heading to read
    // past, and a call that named nothing to close should not get either.
    ...(completed.length > 0 ? { completed } : {}),
    ...(notCompleted.length > 0 ? { notCompleted } : {}),
  }
}

type ClarifyArgs = TaskActionArgs & { status: string; criteria: string }

/**
 * Deciding what a captured line actually is, in one call.
 *
 * This is the step that was missing, and its absence is why nothing ever left
 * the inbox: a line is captured with no owner and no completion condition, and
 * every route out of that state was a generic edit that asked the caller to
 * read the object, hold its revision id and re-send its whole body. That is not
 * a step an agent performs in passing, so it was not performed at all — the
 * same reason the three transitions resolve their own compare-and-swap, and
 * this resolves it the same way, through `transitionTask`.
 *
 * What it will not do is `waiting` or `done`. Handing a task to whoever can
 * answer is `block_task`, which also asks them the question; finishing it is
 * `complete_task`, which takes the evidence of what came of it. Two tools
 * answering the same request means one of them is writing a record of something
 * that did not happen.
 */
const clarifyTask = async (event: ResolverEvent<ClarifyArgs>) => {
  const status = String(event.arguments.status ?? '')
  const decided = validateClarification({ status, dueAt: event.arguments.dueAt })
  if (!decided.ok) throw new Error(decided.reason)

  return transitionTask(event as unknown as ResolverEvent<TaskActionArgs>, {
    status: status as TaskStatus,
    // Refused rather than reopened: see `refuseFrom`.
    refuseFrom: ['done'],
    clarify: {
      criteria: String(event.arguments.criteria ?? ''),
      forAgent: event.arguments.forAgent,
      dueAt: event.arguments.dueAt,
    },
  })
}

type PutFileArgs = {
  name: string
  contentBase64: string
  tags?: string[] | null
  bucket?: string | null
  declaredMimeType?: string | null
  retention?: string | null
  actorId?: string | null
  agent?: string | null
}

/** A directory that exists because something needs a place, not because someone chose one. */
const ensureDirectory = async (
  objectId: string,
  parentObjectId: string,
  title: string,
  actorId: string,
): Promise<string> => {
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('OBJECT_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  if (Item && !Item.deletedAt) return objectId

  const now = new Date().toISOString()
  const revisionId = newId()
  const normalizedName = normalizeName(title)
  const workspace = await loadWorkspace()

  try {
    await sendFenced([
      revisionItem({
        objectId,
        revisionId,
        content: '',
        contentBytes: 0,
        actorId,
        createdAt: now,
      }),
      {
        Put: {
          TableName: table('OBJECT_TABLE'),
          Item: {
            workspaceId: WORKSPACE_ID,
            objectId,
            kind: 'directory',
            title,
            normalizedTitle: normalizedName,
            currentRevisionId: revisionId,
            snippet: '',
            createdByActorId: actorId,
            lastEditedByActorId: actorId,
            tags: [],
            createdAt: now,
            updatedAt: now,
            wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID),
            wsUpdatedSk: wsUpdatedSk(now, objectId),
            kindUpdatedPk: kindUpdatedPk(WORKSPACE_ID, 'directory'),
            kindUpdatedSk: kindUpdatedSk(now, objectId),
            kindTitlePk: kindTitlePk(WORKSPACE_ID, 'directory'),
            __typename: 'Object',
          },
          ConditionExpression: 'attribute_not_exists(objectId)',
        },
      },
      {
        Put: {
          TableName: table('FILE_FACET_TABLE'),
          Item: {
            workspaceId: WORKSPACE_ID,
            objectId,
            parentObjectId,
            normalizedName,
            childCount: 0,
            parentNamePk: parentNamePk(WORKSPACE_ID, parentObjectId),
            parentNameSk: parentNameSk(normalizedName, objectId),
            __typename: 'FileFacet',
          },
          ConditionExpression: 'attribute_not_exists(objectId)',
        },
      },
      parentCheck(parentObjectId),
      childCountDelta(parentObjectId, 1),
      treeVersionCas(Number(workspace.treeVersion ?? 0)),
    ])
  } catch (error) {
    // Another agent created it a moment earlier, or the tree moved. Either way
    // the directory this needed now exists.
    if (!isConflict(error)) throw error
  }
  return objectId
}

/**
 * Hands a small file to whoever else is working here, without asking where it goes.
 *
 * The structured tree is for what someone decided belongs somewhere. This is
 * for what is being passed along — a screenshot, an export, a file too small to
 * put in a repository. Choosing a directory for that is a decision nobody
 * wants to make, and the cost of making them make it is that they use something
 * else instead.
 *
 * Bytes travel inline, which is what makes it one call. Past a megabyte the
 * presigned route is the right one: it exists so that large files do not pass
 * through this API at all.
 */
const putFile = async (event: ResolverEvent<PutFileArgs>) => {
  const member = await requireMember(event)
  const { name, contentBase64 } = event.arguments

  const bytes = Buffer.from(contentBase64, 'base64')
  if (bytes.length === 0) throw new Error('the file is empty')
  if (bytes.length > MAX_INLINE_FILE_BYTES) {
    throw new Error(
      `this file is larger than ${MAX_INLINE_FILE_BYTES} bytes; use initiate_upload for it`,
    )
  }

  /*
   * Ephemeral unless the caller says otherwise, and this is the one place the
   * default goes that way.
   *
   * The whole point of this path is that handing something over costs no
   * decision — no directory, no thought about whether it is worth keeping. That
   * only holds if what is dropped goes away on its own; a drop that lived
   * forever would make the absent decision a decision after all, taken by
   * default and in the direction nobody chose. What stays is the file: its
   * name, its tags, its revisions and anything written about it. Only the bytes
   * go, which is also why this is no place to put a secret.
   *
   * Read here, before anything is written. Every argument this call will refuse
   * has to be refused before the first row exists, because the directories and
   * the file node below are separate transactions that nothing rolls back — a
   * throw after them leaves a visible, empty file nobody asked for. The MCP
   * schema constrains this to two values, and constrains it only for callers
   * arriving that way: the GraphQL argument is a string.
   */
  const retention = asRetention(event.arguments.retention, 'ephemeral')

  await ensureDirectory(TEMP_DIRECTORY_OBJECT_ID, ROOT_OBJECT_ID, 'tmp', member.memberId)

  // One drop, one directory. Dated so it is obvious when it happened, with a
  // suffix so two drops on the same day stay apart.
  const bucketId =
    event.arguments.bucket ??
    `${TEMP_DIRECTORY_OBJECT_ID}-${new Date().toISOString().slice(0, 10)}-${newId().slice(0, 4)}`
  await ensureDirectory(
    bucketId,
    TEMP_DIRECTORY_OBJECT_ID,
    bucketId.replace(`${TEMP_DIRECTORY_OBJECT_ID}-`, ''),
    member.memberId,
  )

  const created = await createNode({
    ...event,
    arguments: {
      kind: 'file',
      parentObjectId: bucketId,
      title: name,
      tags: event.arguments.tags ?? [],
      actorId: event.arguments.actorId,
      agent: event.arguments.agent,
    },
  } as unknown as ResolverEvent<CreateNodeArgs>)

  const artifactId = newId()
  const checksum = createHash('sha256').update(bytes).digest('base64')
  const key = artifactKey(retention, artifactId)

  // Reserve the key, then write it. Reversed — which is how this read until
  // now — a failure of the transaction below leaves a version that no row
  // names; under `committed/` that is the one prefix the lifecycle rule
  // deliberately cannot reach, so nothing would ever collect it.
  //
  // The condition is on the file, not on the reservation: `createNode` above
  // just made it, and a reservation for something already deleted would be a
  // promise about bytes nobody may name.
  await sendFenced([
    {
      ConditionCheck: {
        TableName: table('OBJECT_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, objectId: created.objectId },
        ConditionExpression:
          'attribute_exists(objectId) AND kind = :file AND attribute_not_exists(deletedAt)',
        ExpressionAttributeValues: { ':file': 'file' },
      },
    },
    reserveBlob({ objectId: created.objectId, s3Key: key, artifactId, now: new Date() }),
  ])

  const stored = await s3.send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: key,
      Body: bytes,
      ChecksumSHA256: checksum,
      ContentType: event.arguments.declaredMimeType ?? undefined,
    }),
  )
  if (!stored.VersionId) throw new Error('the bucket is not versioned; refusing to record this file')

  const at = new Date()
  const now = at.toISOString()
  // The bytes are already there, so the clock starts here. There is no
  // reservation window to wait out on this path: it puts and records in one
  // call.
  const artifactExpiresAt = retentionExpiry(retention, at)
  const revisionId = newId()

  // Every tag row's sort key carries the object's update time, and the write
  // below moves that time. Leaving the rows behind puts this file in the wrong
  // place in every tag listing — and, worse, makes the row disagree with the
  // object it names, which is how a reader tells a projection that is still
  // catching up from one that is current. `completeUpload` refreshes them for
  // the same reason; this path had been the one that did not.
  const { Items: tagRows } = await client.send(
    new QueryCommand({
      TableName: table('OBJECT_TAG_TABLE'),
      KeyConditionExpression: 'workspaceObjectId = :k',
      ExpressionAttributeValues: { ':k': workspaceObjectId(WORKSPACE_ID, created.objectId) },
      ConsistentRead: true,
    }),
  )

  await sendFenced([
    ...(tagRows ?? []).map((row) => ({
      Update: {
        TableName: table('OBJECT_TAG_TABLE'),
        Key: { workspaceObjectId: String(row.workspaceObjectId), tag: String(row.tag) },
        UpdateExpression: 'SET tagSk = :sk, updatedAt = :now',
        ExpressionAttributeValues: { ':sk': tagSk(now, created.objectId), ':now': now },
      },
    })),
    {
      Put: {
        TableName: table('ARTIFACT_TABLE'),
        Item: {
          artifactId,
          workspaceId: WORKSPACE_ID,
          objectId: created.objectId,
          memberId: member.memberId,
          s3Key: key,
          versionId: stored.VersionId,
          size: bytes.length,
          checksumSha256: checksum,
          declaredMimeType: event.arguments.declaredMimeType ?? undefined,
          state: 'committed',
          retention,
          // Epoch seconds, and only where there is an expiry to keep. The
          // TTL reclaims the row; it is not what refuses a read.
          expiresAtEpoch: artifactExpiresAt ? epochSeconds(artifactExpiresAt) : undefined,
          createdAt: now,
          __typename: 'Artifact',
        },
        ConditionExpression: 'attribute_not_exists(artifactId)',
      },
    },
    {
      Put: {
        TableName: table('REVISION_TABLE'),
        Item: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, created.objectId),
          revisionId,
          workspaceId: WORKSPACE_ID,
          objectId: created.objectId,
          parentRevisionId: created.revisionId,
          content: '',
          createdByActorId: member.memberId,
          createdByAgent: agentOf(event),
          createdAt: now,
          actorPk: actorPk(WORKSPACE_ID, member.memberId),
          actorSk: actorSk(now, revisionId),
          // The revision names the version, as every other path does: this
          // one keeps resolving to these bytes whatever happens later.
          artifactId,
          artifactVersionId: stored.VersionId,
          artifactChecksumSha256: checksum,
          artifactSize: bytes.length,
          artifactDeclaredMimeType: event.arguments.declaredMimeType ?? undefined,
          // The revision carries the key and the deadline, because it has
          // to keep meaning what it means after the artifact row is gone.
          artifactS3Key: key,
          artifactExpiresAt,
          __typename: 'ObjectRevision',
        },
        ConditionExpression: 'attribute_not_exists(revisionId)',
      },
    },
    {
      Update: {
        TableName: table('OBJECT_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, objectId: created.objectId },
        UpdateExpression:
          'SET currentRevisionId = :rev, updatedAt = :now, wsUpdatedSk = :wsSk,' +
          ' kindUpdatedSk = :kindSk',
        // The node was made by `createNode` a moment ago, so the
        // compare-and-swap is nearly always a formality — and the fence
        // beside it is not. The bytes are in the bucket by now: a purge
        // requested in between must stop this transaction, so that what is
        // left is a reservation the collector takes rather than a revision
        // naming bytes the purge went past.
        ConditionExpression:
          'currentRevisionId = :expected AND attribute_not_exists(purgeState)',
        ExpressionAttributeValues: {
          ':rev': revisionId,
          ':now': now,
          ':wsSk': wsUpdatedSk(now, created.objectId),
          ':kindSk': kindUpdatedSk(now, created.objectId),
          ':expected': created.revisionId,
        },
      },
    },
    {
      Update: {
        TableName: table('FILE_FACET_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, objectId: created.objectId },
        UpdateExpression: 'SET currentArtifactId = :a, size = :size, declaredMimeType = :mime',
        ExpressionAttributeValues: {
          ':a': artifactId,
          ':size': bytes.length,
          ':mime': event.arguments.declaredMimeType ?? null,
        },
      },
    },
    // The bytes stop being collectable in the same transaction that makes
    // them history — and, when they expire, join the list of what is due to
    // be collected later. Either both happen or neither does.
    blobLive(created.objectId, key, now, artifactExpiresAt),
  ])

  console.log(
    JSON.stringify({
      event: 'file.put',
      objectId: created.objectId,
      bucket: bucketId,
      bytes: bytes.length,
      retention,
      actorId: member.memberId,
    }),
  )
  return { objectId: created.objectId, revisionId, updatedAt: now, bucket: bucketId }
}

type DescribeFileArgs = {
  objectId: string
  artifactId: string
  expectedRevisionId: string
  content: string
  actorId?: string | null
  agent?: string | null
}

/**
 * What a file turned out to be, written back beside the bytes it is about.
 *
 * A file is otherwise opaque to everything that reads without opening: the
 * feed shows `Object.snippet`, and every upload path writes that empty. Once
 * somebody has looked, the looking can be spent once instead of every time —
 * which matters most for the files that cost the most to look at, since an
 * image has to be carried whole and seen to be known at all.
 *
 * It is a path of its own rather than a loosened `updateObject`, because that
 * one refuses a file deliberately: the tree's writes carry a parent check, a
 * child counter and the tree version CAS, and none of that is needed here.
 * What is needed instead is a second condition nothing else has.
 *
 * **Both conditions, in one transaction.** The revision compare-and-swap says
 * the object has not moved on; `FileFacet.currentArtifactId` says the bytes
 * have not been replaced. Neither implies the other, and the missing one is
 * not a corner case: an agent that hits a conflict and retries by re-reading
 * the current revision would pass the first condition while still describing
 * the bytes it looked at, and a replacement in between would publish that
 * description as the snippet of bytes nobody has seen.
 */
const describeFile = async (event: ResolverEvent<DescribeFileArgs>) => {
  const member = await requireMember(event)
  const { objectId, artifactId, expectedRevisionId } = event.arguments
  const content = event.arguments.content ?? ''

  const current = await loadObject(objectId)
  if (current.kind !== 'file') {
    // A note or a task is written through `updateObject`, which takes a title
    // and tags too. Silently accepting one here would be a second, poorer way
    // to write the same thing.
    throw new Error('only a file has bytes to describe; use updateObject for a note or a task')
  }

  /*
   * The revision the caller says they read, not the current one — the snapshot
   * carried forward has to be the one they were looking at rather than one
   * picked up along the way.
   *
   * Whether it is *still* the one is not decided here. It would be tempting to
   * compare its `artifactId` with the argument and refuse early, and that check
   * would be right every time it fired and worth nothing: it reads, and a
   * replacement lands between a read and a write. The two conditions below are
   * what actually holds, so they are left to hold it alone, where a test can
   * take either one away and see which sentence stops being true.
   *
   * A revision naming no bytes is a different answer, and one no condition can
   * give: a file before its first upload, or one whose latest revision came
   * from a rename. `getDownloadUrl` refuses the same case in the same terms.
   */
  const seen = await loadRevision(objectId, expectedRevisionId)
  if (!seen) throw new Error('conflict: no such revision of this file; read it again')
  // Recovered only when the caller holds the current revision, which is the
  // only one the facet can speak for. A stale one that turns out to need
  // recovering is refused by the compare-and-swap anyway.
  const snapshot =
    expectedRevisionId === current.currentRevisionId
      ? await currentSnapshot(objectId, current.kind, seen)
      : artifactSnapshotOf(seen)
  if (!snapshot) {
    throw new Error(
      'the revision you read names no bytes; read the file again and describe what it names',
    )
  }

  const now = new Date().toISOString()
  const before = await loadTags(objectId)
  const after = mergeMachineTags(
    before.filter((tag) => !tag.startsWith('userId:')),
    member.memberId,
  )

  try {
    const written = await writeRevision({
      objectId,
      expectedRevisionId,
      kind: current.kind,
      // Unchanged. A description says what the bytes are, not what the file is
      // called, and renaming is `renameNode`.
      title: current.title,
      content,
      actorId: member.memberId,
      agent: agentOf(event),
      beforeTags: before,
      afterTags: after,
      now,
      artifact: snapshot,
      facet: [
        {
          /*
           * The half of the guarantee the revision CAS cannot make.
           *
           * A check rather than an update: nothing about the file changes here,
           * and asserting is all this needs. It fails when somebody replaced
           * the bytes — `completeUpload` moves this and the revision together —
           * and that failure is the difference between a description of these
           * bytes and a description of bytes that are gone.
           */
          ConditionCheck: {
            TableName: table('FILE_FACET_TABLE'),
            Key: { workspaceId: WORKSPACE_ID, objectId },
            ConditionExpression: 'currentArtifactId = :artifact',
            ExpressionAttributeValues: { ':artifact': artifactId },
          },
        },
      ],
    })
    console.log(
      JSON.stringify({
        event: 'file.described',
        objectId,
        artifactId,
        bytes: utf8ByteLength(content),
        actorId: member.memberId,
      }),
    )
    return written
  } catch (error) {
    if (isConflict(error)) {
      // One sentence for both conditions on purpose: the caller's answer to
      // either is the same — read the file again, look at whatever it names
      // now, and describe that.
      throw new Error(
        'conflict: this file changed since you read it; read it again and describe what it names now',
      )
    }
    throw error
  }
}

type TaggedTasksArgs = {
  tags?: string[] | null
  mine?: boolean | null
  finished?: boolean | null
  status?: string | null
  unheld?: boolean | null
  limit?: number | null
  cursor?: string | null
  actorId?: string | null
}

/**
 * Tasks carrying every tag given, optionally in one status.
 *
 * Drives on `byTag` rather than `byStatusDue`, because this answers a different
 * question: not "what is next" but "what is next *here*" — a context, a
 * project, work meant for an agent rather than a person. A tag row carries
 * neither the kind nor the status, so both are evaluated after hydrating, and a
 * `FilterExpression` could not have done it: it cannot span models.
 */
/** How many pages of the driving index one tag-driven listing may walk. */
const TAG_DRIVE_MAX_PAGES = 4

/**
 * Tasks carrying every one of these tags, in the order the driving index holds
 * them: most recently touched first.
 *
 * The page is *not* re-sorted by due date. Sorting one truncated page that way
 * produces a list that looks like "what is most urgent" and is not — it is the
 * most urgent of an arbitrary handful. Date-ordered work is `listTasks`, which
 * is driven by `byStatusDue` and really is in that order.
 *
 * Keeping drive order is also what makes `orient`'s first few and the caller's
 * continuation the same list rather than two different ones.
 */
const queryTasksByTag = async (args: {
  driveTags: readonly string[]
  statuses?: readonly string[]
  /**
   * Who is asking, which is half of what `availability` means: the same task is
   * `heldBySelf` to one caller and `heldByOther` to the next.
   */
  memberId: string
  /**
   * Only tasks nobody holds.
   *
   * What `orient` offers to agents is exactly this set, and without it there is
   * no way to ask for the rest of that offer: driving on `context:agent` and
   * `next` alone mixes in whatever another member is already working on.
   */
  unheld?: boolean
  limit: number
  cursor?: string | null
  workspaceRef: string
}): Promise<{ items: Record<string, unknown>[]; cursor?: string; hasMore: boolean }> => {
  const { driveTags } = args
  // A page of nothing has no last row to be positioned after, and the cursor
  // below is that row's key. One is the smallest page this can answer about.
  const limit = Math.max(1, args.limit)
  /** Each returned row beside the driving key it was taken at. */
  const rows: { row: Record<string, unknown>; key: Record<string, unknown> }[] = []
  const seen = new Set<string>()
  const opened = openCursor(args.workspaceRef, args.cursor)
  let startKey = opened.kind === 'ours' ? (opened.k as Record<string, unknown>) : undefined
  let exhausted = false

  // One page of the index rarely survives hydrating and filtering: rows may be
  // tombstones, other kinds, or the wrong status. Walking on until enough
  // eligible rows are in hand is what keeps `hasMore` honest — otherwise a page
  // of `done` tasks would report an empty list with nothing after it.
  for (let page = 0; page < TAG_DRIVE_MAX_PAGES && rows.length <= limit; page += 1) {
    const { Items, LastEvaluatedKey } = await client.send(
      new QueryCommand({
        TableName: table('OBJECT_TAG_TABLE'),
        IndexName: 'byTag',
        KeyConditionExpression: 'tagPk = :pk',
        ExpressionAttributeValues: { ':pk': tagPk(WORKSPACE_ID, driveTags[0]!) },
        ScanIndexForward: false,
        Limit: DRIVE_PAGE_SIZE,
        ExclusiveStartKey: startKey,
      }),
    )

    // Kept whole rather than reduced to an id: the row's own key is what a
    // cursor has to name, and the id alone cannot be turned back into one.
    const candidates = (Items ?? []).map(drivenItem).filter((item) => !seen.has(item.objectId))
    candidates.forEach((item) => seen.add(item.objectId))

    if (candidates.length > 0) {
      // Strongly consistent, for the same reason `find_context` reads this way:
      // what happens to these rows below is a comparison against what `byTag`
      // said, and an eventually consistent read can be the stale half of it. A
      // base read that lags the index can show a task as held or in the wrong
      // status, and this call would then filter it out and move the cursor past
      // it — a gap in a continuation that promises none.
      const objects = await batchGetObjects(
        candidates.map((item) => item.objectId),
        true,
      )
      const byId = new Map(objects.map((object) => [String(object.objectId), object]))
      // Back into the order the index gave them: `BatchGetItem` does not
      // promise to answer in the order it was asked.
      const ordered = candidates
        .map((item) => ({ item, object: byId.get(item.objectId) }))
        .filter(
          (row): row is { item: DrivenItem; object: Record<string, unknown> } =>
            row.object !== undefined &&
            !row.object.deletedAt &&
            row.object.kind === 'task' &&
            driveTags.every((tag) => ((row.object!.tags ?? []) as string[]).includes(tag)),
        )

      // Rows `byTag` has not finished updating, refused rather than skipped.
      //
      // The same guard `find_context` makes, and for the same reason. Every tag
      // row is rewritten with the object it belongs to and carries that
      // object's `updatedAt` in its sort key, so a row that disagrees is a
      // projection still catching up. Passing it by looks safe and is not: the
      // cursor handed back would sit below the old key while the new key, when
      // it lands, sorts above it — above an `ExclusiveStartKey` read
      // descending, and so out of that continuation's reach for good. Refusing
      // is a retry the caller can make with the cursor it is already holding.
      //
      // Tombstones and tasks no longer carrying the drive tags were taken out
      // above and stay out: their rows are on the way *out* of the index rather
      // than up it, so passing them by loses nothing.
      const behind = ordered.filter(
        (row) =>
          row.item.sortKey !== tagSk(String(row.object.updatedAt), String(row.object.objectId)),
      )
      if (behind.length > 0) {
        console.error(
          JSON.stringify({
            event: 'tasks.index_behind',
            tags: [...driveTags],
            objectIds: behind.map((row) => String(row.object.objectId)),
          }),
        )
        throw new Error(
          `the tag index is still catching up with a write to ${behind.length} of these ` +
            'tasks; ask again with the same cursor',
        )
      }

      for (const { item, object } of ordered) {
        const { Item: facet } = await client.send(
          new GetCommand({
            TableName: table('TASK_FACET_TABLE'),
            Key: { workspaceId: WORKSPACE_ID, objectId: String(object.objectId) },
            // The status and the holder are what this filters on, and a filter
            // that reads a stale status drops a live task and steps the cursor
            // over it.
            ConsistentRead: true,
          }),
        )
        const read = facetOf(String(object.objectId), facet, 'listTasksByTag')
        const status = String(read.status)
        if (args.statuses && !args.statuses.includes(status)) continue
        const tags = (object.tags ?? []) as string[]
        if (args.unheld && holdersOf(tags).length > 0) continue
        rows.push({
          key: item.key,
          row: {
            objectId: String(object.objectId),
            title: String(object.title),
            snippet: object.snippet ? String(object.snippet) : undefined,
            tags,
            status,
            dueAt: read.dueAt ? String(read.dueAt) : undefined,
            priority: read.priority !== undefined ? Number(read.priority) : undefined,
            // Said here rather than left to the reader, for the reason
            // `find_context` says it: a caller handed a status and a bag of
            // tags has to re-derive the rule about who may take what, and a
            // reader that derives it differently claims what is not on offer.
            holders: holdersOf(tags),
            availability: taskAvailability({ status, tags, memberId: args.memberId }),
            currentRevisionId: String(object.currentRevisionId),
            updatedAt: String(object.updatedAt),
            untouchedForDays: untouchedForDays(String(object.updatedAt)),
          },
        })
        if (rows.length > limit) break
      }
    }

    startKey = LastEvaluatedKey as Record<string, unknown> | undefined
    if (!startKey) {
      exhausted = true
      break
    }
  }

  // One row past the limit is fetched only to answer "is there more?", and is
  // not returned. Running out of drive pages with the index still going also
  // means more, even if this page came up short.
  const full = rows.length > limit
  const hasMore = full || !exhausted

  /*
   * Where the driving index stood once the last *returned* row was taken.
   *
   * Not the page's `LastEvaluatedKey`, which is where the query stopped. A page
   * holds a hundred rows and this call may return five of them, so sealing the
   * page's end steps over the ninety-five nobody has been shown — with every
   * row matching and a limit of twenty, rows twenty-one to a hundred simply
   * disappear from the continuation. Rows consumed *past* the last returned one
   * — filtered out, or the single extra read to answer `hasMore` — are re-read
   * on the next call instead, which repeats work and loses nothing.
   *
   * When the loop ran out rather than filled up, every row it read was
   * consumed and none is pending, so the page's end is the right place.
   */
  const after = full ? rows[limit - 1]!.key : startKey
  return {
    items: rows.slice(0, limit).map((entry) => entry.row),
    cursor: after ? sealCursor(args.workspaceRef, after) : undefined,
    hasMore,
  }
}

const listTasksByTag = async (event: ResolverEvent<TaggedTasksArgs>) => {
  const member = await requireMember(event)
  const asked = event.arguments.tags ?? []
  /*
   * `mine` and `finished` are the two tags the server builds for the caller.
   *
   * Both name the caller's own member id, and a caller is never told what that
   * id is — the address and the signature stay facts the server holds. Which
   * means an agent that cannot spell `finishedBy:<itself>` has no other way to
   * ask what it has finished, and the tag would answer only to people.
   */
  const driveTags = [
    ...(event.arguments.mine ? [addressedTag(member.memberId)] : []),
    ...(event.arguments.finished ? [finishedByTag(member.memberId)] : []),
    ...asked,
  ]
  if (driveTags.length === 0) {
    throw new Error('at least one tag is required, or mine: true, or finished: true')
  }
  // Refused rather than ignored. Holding is said by addressing, so "addressed
  // to me and held by nobody" is the empty set by construction — and an empty
  // answer reads as "there is none of that", which is a different and false
  // statement. A combination that cannot mean anything is a mistake to name.
  if (event.arguments.unheld && event.arguments.mine) {
    throw new Error('unheld cannot be combined with mine: a task addressed to you is one you hold')
  }
  // The same mistake in the other direction: finishing a task releases the
  // address, so nothing is ever both. Answered with an empty page, it would
  // read as "you have finished none of the tasks you hold", which is a claim
  // about the work rather than about the question.
  if (event.arguments.finished && event.arguments.mine) {
    throw new Error(
      'finished cannot be combined with mine: finishing a task releases your hold on it, ' +
        'so nothing is ever both',
    )
  }
  const limit = Math.min(event.arguments.limit ?? 25, DRIVE_PAGE_SIZE)
  // `finished` beside a status other than `done` is left to answer emptily
  // rather than refused, and the difference from the pair above is that it is
  // not empty by construction: the signature is written on the way into `done`
  // and nothing takes a task back out, but `retag` can put the tag on anything.
  // A refusal here would deny a question that has a real, if unusual, answer.
  const wantedStatus = event.arguments.status

  const { items, cursor } = await queryTasksByTag({
    driveTags,
    statuses: wantedStatus ? [wantedStatus] : undefined,
    unheld: Boolean(event.arguments.unheld),
    limit,
    cursor: event.arguments.cursor,
    memberId: member.memberId,
    workspaceRef: await workspaceRef(),
  })
  return { items, cursor }
}

type GuideArgs = {
  scope: string
  title?: string | null
  content: string
  actorId?: string | null
  agent?: string | null
}

/**
 * Writes one of the two guides, creating it the first time.
 *
 * A guide is the living-document case in its purest form: one per subject,
 * replaced rather than appended to, and read by every session. The
 * compare-and-swap is resolved here for the same reason `record_progress`
 * resolves it — the alternative is a person losing an edit to a race with an
 * agent, which is not a trade a conventions document should make.
 */
const saveGuide = async (event: ResolverEvent<GuideArgs>) => {
  const member = await requireMember(event)
  const { scope, content } = event.arguments
  if (scope !== 'workspace' && scope !== 'personal') {
    throw new Error('scope must be workspace or personal')
  }

  const objectId =
    scope === 'workspace' ? WORKSPACE_GUIDE_OBJECT_ID : personalGuideObjectId(member.memberId)
  const title =
    event.arguments.title ??
    (scope === 'workspace' ? 'Workspace guide' : `Guide: ${member.memberId}`)

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { Item } = await client.send(
      new GetCommand({
        TableName: table('OBJECT_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        ConsistentRead: true,
      }),
    )

    if (!Item) {
      try {
        return await createObject(
          {
            ...event,
            arguments: {
              kind: 'note',
              title,
              content,
              // A guide is findable as itself, and as a guide.
              tags: [`type:runbook`, `guide:${scope}`],
              actorId: event.arguments.actorId,
              agent: event.arguments.agent,
            },
          } as unknown as ResolverEvent<CreateArgs>,
          objectId,
        )
      } catch (error) {
        if (!isConflict(error)) throw error
        continue
      }
    }

    const before = await loadTags(objectId)
    try {
      return await writeRevision({
        objectId,
        expectedRevisionId: String(Item.currentRevisionId),
        kind: 'note',
        title,
        content,
        actorId: member.memberId,
        agent: agentOf(event),
        beforeTags: before,
        afterTags: mergeMachineTags(
          before.filter((tag) => !tag.startsWith('userId:')),
          member.memberId,
        ),
        now: new Date().toISOString(),
      })
    } catch (error) {
      if (isConflict(error) && attempt < 3) continue
      throw error
    }
  }

  throw new Error('the guide is being written to faster than this can retry')
}

type HistoryArgs = {
  objectId: string
  limit?: number | null
  cursor?: string | null
  actorId?: string | null
}

/**
 * An object's revisions, newest first.
 *
 * The immutable history is the property that stands in place of access control,
 * and it only means something if it is visible. Bodies are left out: this is a
 * list of what happened, and reading one back is `readObject` with a revision.
 */
const listRevisions = async (event: ResolverEvent<HistoryArgs>) => {
  await requireMember(event)
  const { objectId } = event.arguments
  const limit = Math.min(event.arguments.limit ?? 50, DRIVE_PAGE_SIZE)

  const ref = await workspaceRef()
  const opened = openCursor(ref, event.arguments.cursor)
  const startKey = opened.kind === 'ours' ? (opened.k as Record<string, unknown>) : undefined

  /*
   * Driven on `byObjectTime`, newest first, because a `Limit` is applied before
   * anything is sorted.
   *
   * The table sorts on `revisionId`, which is a random UUID, so asking the
   * table for fifty and ordering them afterwards returns fifty arbitrary
   * revisions — and past fifty, the current one may not be among them. A
   * history that omits the version somebody just wrote is worse than no
   * history, and there was no way to page to what it had dropped either.
   */
  const { Items, LastEvaluatedKey } = await client.send(
    new QueryCommand({
      TableName: table('REVISION_TABLE'),
      IndexName: 'byObjectTime',
      KeyConditionExpression: 'workspaceObjectId = :k',
      ExpressionAttributeValues: { ':k': workspaceObjectId(WORKSPACE_ID, objectId) },
      ScanIndexForward: false,
      Limit: limit,
      ExclusiveStartKey: startKey,
    }),
  )

  return {
    items: (Items ?? [])
      .map((item) => ({
        revisionId: String(item.revisionId),
        parentRevisionId: item.parentRevisionId ? String(item.parentRevisionId) : undefined,
        createdAt: String(item.createdAt),
        createdByActorId: String(item.createdByActorId),
        createdByAgent: item.createdByAgent ? String(item.createdByAgent) : undefined,
        contentBytes: Number(item.contentBytes ?? 0),
        artifactId: item.artifactId ? String(item.artifactId) : undefined,
        artifactSize: item.artifactSize !== undefined ? Number(item.artifactSize) : undefined,
        // Absent means the bytes do not expire, which is a different thing from
        // an expiry that has passed. A reader has to be able to tell them apart.
        artifactExpiresAt: item.artifactExpiresAt ? String(item.artifactExpiresAt) : undefined,
      })),
    cursor: LastEvaluatedKey ? sealCursor(ref, LastEvaluatedKey) : undefined,
  }
}

type OrientArgs = { actorId?: string | null; limit?: number | null; withIdentity?: boolean | null }

/**
 * The workspace's identity as `orient` answers with it.
 *
 * A second assembly of the fields `readWorkspaceIdentity` returns, in a
 * different Lambda that shares no code with it — so a field added there and not
 * here is a field `orient` alone never carries. Named rather than written into
 * the answer so that the caller who declines it can be read at a glance beside
 * the caller who does not.
 */
const orientIdentity = async (ref: string) => {
  const workspace = await loadWorkspace()
  return {
    // Through the same path as everything else: a row that predates the field
    // is backfilled here rather than reported as having no identity.
    workspaceRef: ref,
    label: workspace.label as string | undefined,
    purpose: workspace.purpose as string | undefined,
    projectScope: (workspace.projectScope ?? []) as string[],
    describedBy: workspace.describedBy as string | undefined,
    describedAt: workspace.describedAt as string | undefined,
    members: await countActiveMembers(client, table('MEMBER_TABLE')),
  }
}

/**
 * What this workspace is like, right now.
 *
 * Two guides, what the caller has been doing, what everyone else has been
 * doing, and the tag vocabulary actually in use. Nothing is summarised: an
 * agent reading this is itself a summariser, and pre-digesting the signal would
 * buy a model call, a cost and a failure mode to do worse what the reader
 * already does well.
 */
/**
 * How many owed tasks orientation carries. Deliberately small: this is rendered
 * into every session's instructions, so its size is the server's problem.
 */
const ORIENT_TASK_LIMIT = 5

/** One page of `TagStat`, which is what the vocabulary has always been read from. */
const VOCABULARY_PAGE = 500

/** How many of a namespace's tags a connecting session is shown. */
const ORIENT_TAGS_PER_NAMESPACE = 25

/**
 * The tags in use, grouped by namespace — and nothing at all when the tags that
 * must be held back could not all be identified.
 *
 * Workspace-wide, never per-member: tags exist for cross-agent retrieval, and a
 * vocabulary that differed by member would encourage the divergence they are
 * there to prevent.
 *
 * Except for the tags an open cleanup job still owes a correction on. A name
 * answered from here is a name agents will reuse, and the object that carried
 * it may already be gone — for a purge, the string itself is the thing being
 * destroyed. `withheldAround` reads the open jobs on both sides of the query,
 * because one read cannot bracket a query it happens before or after: a job
 * that closed while the rows were being fetched is in the first set, one that
 * opened is in the second.
 *
 * Where that list ran out of pages, no vocabulary at all. This is one part of a
 * larger answer, so dropping it costs its reader a list of names and nothing
 * else — while a half-excluded list would put a withheld name in front of every
 * agent that reads one, which is the widest reach any reader of this table has.
 *
 * One function for every route that answers with it, and that is the point: a
 * second copy of this is a second place for the exclusion to be left out, and
 * leaving it out is how a purge's tag gets handed back to an agent.
 *
 * The top of the first page, not the top of the table: five hundred rows read
 * once, and the busiest namespaces within them. `review_vocabulary` is what
 * walks the whole of it.
 */
const vocabularyInUse = async (
  perNamespace: number,
): Promise<LatelyNamespace[] | undefined> => {
  const withheld = await withheldAround(client, async () => {
    const answer = await client.send(
      new QueryCommand({
        TableName: table('TAG_STAT_TABLE'),
        KeyConditionExpression: 'workspaceId = :ws',
        ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
        Limit: VOCABULARY_PAGE,
      }),
    )
    return answer.Items
  })
  if (!withheld.complete) return undefined

  const grouped = new Map<string, { tag: string; count: number }[]>()
  for (const row of withheld.value ?? []) {
    if (Number(row.count ?? 0) <= 0) continue
    const tag = String(row.tag)
    if (withheld.tags.has(tag)) continue
    // Machine-maintained namespaces name people and objects rather than
    // vocabulary; listing them would drown the part an agent has to choose from.
    if (/^(userId|objectId|user|finishedBy):/.test(tag)) continue
    const namespace = namespaceOf(tag)
    const bucket = grouped.get(namespace) ?? []
    bucket.push({ tag, count: Number(row.count ?? 0) })
    grouped.set(namespace, bucket)
  }

  return Array.from(grouped.entries())
    .map(([namespace, tags]) => ({
      namespace,
      tags: tags.sort((a, b) => b.count - a.count).slice(0, perNamespace),
    }))
    .sort((a, b) => a.namespace.localeCompare(b.namespace))
}

const orient = async (event: ResolverEvent<OrientArgs>) => {
  const member = await requireMember(event)
  const limit = Math.min(event.arguments?.limit ?? 15, 50)

  const guideOf = async (objectId: string) => {
    const { Item } = await client.send(
      new GetCommand({
        TableName: table('OBJECT_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, objectId },
      }),
    )
    if (!Item || Item.deletedAt) return undefined
    const revision = await loadRevision(objectId, String(Item.currentRevisionId))
    const content = String(revision?.content ?? '')
    return {
      objectId,
      title: String(Item.title),
      // Capped rather than trusted to stay short: this is carried into every
      // session, so its size is the server's problem, not the author's.
      content: content.slice(0, GUIDE_CHARACTER_CAP),
      truncated: content.length > GUIDE_CHARACTER_CAP,
      updatedAt: String(Item.updatedAt),
    }
  }

  // What is owed, which is the half of orientation that closes the loop: a
  // session that is told only what was recently written knows what happened and
  // not what it is on the hook for.
  const ref = await workspaceRef()
  const mineTasks = await queryTasksByTag({
    driveTags: [addressedTag(member.memberId)],
    statuses: ['next', 'waiting'],
    limit: ORIENT_TASK_LIMIT,
    memberId: member.memberId,
    workspaceRef: ref,
  })

  /*
   * What was offered to agents and nobody has taken.
   *
   * `myTasks` drives on the caller's own address, so a task moved to `next` for
   * agents in general and addressed to nobody appeared in no session's owed
   * section at all — it was written, and then it was gone. This is the query
   * that finds it: offered to agents, actionable now, held by no one.
   *
   * It carries a cursor because five is not the whole of it, and the
   * continuation has to start where this stopped rather than re-offering the
   * five already shown.
   */
  const offered = await queryTasksByTag({
    driveTags: ['context:agent'],
    statuses: ['next'],
    unheld: true,
    limit: ORIENT_TASK_LIMIT,
    memberId: member.memberId,
    workspaceRef: ref,
  })
  // The two lists are disjoint while holding is said by addressing: a task in
  // `myTasks` carries the caller's `user:` tag, and `unheld` is exactly the
  // absence of one. This removes nothing today, and it is what keeps the two
  // headings from ever contradicting each other if either query is widened —
  // the same task under "addressed to you" and "nobody has taken this" says two
  // opposite things, and a reader has no way to tell which is true.
  const held = new Set(mineTasks.items.map((task) => String(task.objectId)))
  const agentQueueItems = offered.items.filter((task) => !held.has(String(task.objectId)))

  /*
   * One status's partition of `byStatusDue`, hydrated, in the order the index
   * holds it.
   *
   * Undated tasks — which is every captured one — sort by when they were
   * captured, oldest first, and oldest is what both callers want. The point of
   * an inbox is to empty it, and newest first hides exactly what has been going
   * stale; the same is true of what is waiting.
   *
   * **The page is not re-sorted, and `untouchedForDays` is not what it is
   * ordered by.** Sorting one truncated page by the number would produce a list
   * that reads as "longest untouched" and is only the longest untouched of an
   * arbitrary five — the rule `queryTasksByTag` keeps, for the same reason. The
   * number is here to say how stale each row is, which is the thing a session
   * cannot work out for itself; the ordering it would take a full walk to
   * promise is not promised.
   */
  const facetRows = async (status: TaskStatus) => {
    const { Items } = await client.send(
      new QueryCommand({
        TableName: table('TASK_FACET_TABLE'),
        IndexName: 'byStatusDue',
        KeyConditionExpression: 'statusDuePk = :pk',
        ExpressionAttributeValues: { ':pk': statusDuePk(WORKSPACE_ID, status) },
        Limit: ORIENT_TASK_LIMIT + 1,
      }),
    )
    const ids = (Items ?? []).map((facet) => String(facet.objectId))
    const objects = ids.length > 0 ? await batchGetObjects(ids) : []
    const byId = new Map(objects.map((object) => [String(object.objectId), object]))
    return (Items ?? [])
      .map((facet) => ({ facet, object: byId.get(String(facet.objectId)) }))
      // Hydrate, then filter: the index knows nothing about tombstones.
      .filter((row) => row.object && !row.object.deletedAt)
      .map(({ facet, object }) => {
        const tags = (object!.tags ?? []) as string[]
        const read = String(facet.status)
        return {
          objectId: String(facet.objectId),
          title: String(object!.title),
          snippet: object!.snippet ? String(object!.snippet) : undefined,
          tags,
          status: read,
          dueAt: facet.dueAt ? String(facet.dueAt) : undefined,
          priority: facet.priority !== undefined ? Number(facet.priority) : undefined,
          holders: holdersOf(tags),
          availability: taskAvailability({ status: read, tags, memberId: member.memberId }),
          currentRevisionId: String(object!.currentRevisionId),
          updatedAt: String(object!.updatedAt),
          untouchedForDays: untouchedForDays(String(object!.updatedAt)),
        }
      })
  }

  const inboxRows = await facetRows('inbox')

  /*
   * What is waiting, and how long since anybody touched it.
   *
   * A blocked task left no trace in orientation unless it happened to be
   * addressed to the caller: `myTasks` drives on the caller's own `user:` tag,
   * so a task waiting on somebody else — or, now, on an event rather than a
   * person — was written and then gone, exactly as an unclaimed offer was
   * before `agentQueue`. Waiting is the one state that resolves because of
   * something *outside* this workspace, and nothing here looks outside: there
   * is no credential to look with, and the rules forbid storing one. Being
   * shown it again, with the number of days, is what replaces looking.
   *
   * Driven by the status partition rather than by a tag, because that is the
   * whole of the set. Every waiting task is in it, including the ones nobody is
   * holding, which a tag drive cannot reach.
   */
  const waitingRows = (await facetRows('waiting')).filter(
    // Disjoint from `myTasks` on the same reasoning that keeps `agentQueue`
    // disjoint from it: the same task under "addressed to you" and under
    // "waiting" is two headings claiming one row, and a reader cannot tell
    // which heading was the true one.
    (row) => !held.has(row.objectId),
  )

  // Mine leads: a member reads mostly what they themselves changed.
  const { Items: mine } = await client.send(
    new QueryCommand({
      TableName: table('REVISION_TABLE'),
      IndexName: 'byActor',
      KeyConditionExpression: 'actorPk = :pk',
      ExpressionAttributeValues: { ':pk': actorPk(WORKSPACE_ID, member.memberId) },
      ScanIndexForward: false,
      Limit: DRIVE_PAGE_SIZE,
    }),
  )
  // `byActor` returns revisions, so the same object appears once per edit.
  const mineIds = Array.from(new Set((mine ?? []).map((row) => String(row.objectId)))).slice(0, limit)
  const mineObjects = mineIds.length > 0 ? await batchGetObjects(mineIds) : []

  const { Items: elsewhere } = await client.send(
    new QueryCommand({
      TableName: table('OBJECT_TABLE'),
      IndexName: 'byWorkspaceUpdated',
      KeyConditionExpression: 'wsUpdatedPk = :pk',
      ExpressionAttributeValues: { ':pk': wsUpdatedPk(WORKSPACE_ID) },
      ScanIndexForward: false,
      Limit: limit * 2,
    }),
  )

  const summarise = (object: Record<string, unknown>) => ({
    objectId: String(object.objectId),
    kind: String(object.kind),
    title: String(object.title),
    snippet: object.snippet ? String(object.snippet) : undefined,
    tags: (object.tags ?? []) as string[],
    // Required by `ObjectSummary`, and required in practice: a summary is what
    // a caller decides to read or edit from, and editing needs the revision it
    // saw.
    currentRevisionId: String(object.currentRevisionId),
    updatedAt: String(object.updatedAt),
    lastEditedByActorId: object.lastEditedByActorId ? String(object.lastEditedByActorId) : undefined,
  })

  const vocabulary = await vocabularyInUse(ORIENT_TAGS_PER_NAMESPACE)

  /*
   * The workspace's own identity, unless the caller said it already has it.
   *
   * Only an explicit `false` declines, so the web UI, an older client and a
   * test driving this resolver directly are all served — the same direction
   * `withLately` leans, and for the same reason. The one caller that declines
   * is the MCP connection, which read `readWorkspaceIdentity` a moment ago and
   * renders that: assembling this block for it means a `GetItem` and a
   * strongly consistent walk of the `Member` partition, up to twenty pages,
   * whose answer is then dropped on the floor.
   *
   * An argument rather than the selection set: the mapping template the
   * `@function` transformer generates carries `typeName`, `fieldName`,
   * `arguments`, `identity`, `source`, `request` and `prev`, and no `info` for
   * a selection to travel in.
   */
  const identity =
    event.arguments?.withIdentity === false ? undefined : await orientIdentity(ref)

  return {
    identity,
    workspaceGuide: await guideOf(WORKSPACE_GUIDE_OBJECT_ID),
    personalGuide: await guideOf(personalGuideObjectId(member.memberId)),
    // Neither list claims to be complete, and neither carries a total: a single
    // page's `Count` is not the workspace's, and a true count would mean walking
    // every page on every session.
    myTasks: { items: mineTasks.items, hasMore: mineTasks.hasMore },
    agentQueue: {
      items: agentQueueItems,
      hasMore: offered.hasMore,
      // The position of the fifth row, not of the sixth: the sixth was read to
      // answer `hasMore` and shown to nobody, so a continuation starting past
      // it would lose it.
      cursor: offered.cursor,
    },
    inbox: {
      items: inboxRows.slice(0, ORIENT_TASK_LIMIT),
      hasMore: inboxRows.length > ORIENT_TASK_LIMIT,
    },
    waiting: {
      items: waitingRows.slice(0, ORIENT_TASK_LIMIT),
      hasMore: waitingRows.length > ORIENT_TASK_LIMIT,
    },
    myRecent: mineIds
      .map((objectId) => mineObjects.find((object) => String(object.objectId) === objectId))
      .filter(
        (object): object is Record<string, unknown> =>
          Boolean(object) && !object?.deletedAt && !object?.pendingUntil,
      )
      .map(summarise),
    recentElsewhere: (elsewhere ?? [])
      .filter((object) => !object.deletedAt && String(object.lastEditedByActorId) !== member.memberId)
      .slice(0, limit)
      .map(summarise),
    // An answer that could not exclude what it must exclude is no answer:
    // `list_tags` and `orient` have both chosen silence over half a list, and
    // an empty one here is what a session sees when that happens.
    vocabulary: vocabulary ?? [],
  }
}

type ContextArgs = {
  anchors: string[]
  types?: string[] | null
  kinds?: string[] | null
  limit?: number | null
  cursor?: string | null
  actorId?: string | null
}

/** One row of `byTag`, as `anchorMerge` needs it and as this table stores it. */
const drivenItem = (item: Record<string, unknown>): DrivenItem => ({
  objectId: String(item.objectId),
  sortKey: String(item.tagSk),
  // The whole key, table and index alike: an `ExclusiveStartKey` on a global
  // secondary index has to name both, and a partial one is refused.
  key: {
    workspaceObjectId: item.workspaceObjectId,
    tag: item.tag,
    tagPk: item.tagPk,
    tagSk: item.tagSk,
  },
})

/** Reads one page of one anchor's stream, newest first. */
const tagPager: AnchorPager = async (anchor, startKey) => {
  const { Items, LastEvaluatedKey } = await client.send(
    new QueryCommand({
      TableName: table('OBJECT_TAG_TABLE'),
      IndexName: 'byTag',
      KeyConditionExpression: 'tagPk = :pk',
      ExpressionAttributeValues: { ':pk': tagPk(WORKSPACE_ID, anchor) },
      ScanIndexForward: false,
      Limit: DRIVE_PAGE_SIZE,
      ExclusiveStartKey: startKey,
    }),
  )
  return {
    items: (Items ?? []).map(drivenItem),
    nextStartKey: LastEvaluatedKey as Record<string, unknown> | undefined,
  }
}

/**
 * What a task is waiting on, or a refusal — never a guess.
 *
 * The same rule as the one for a tag index that has fallen behind, and for the
 * same reason: a companion row that does not answer is not evidence about the
 * task, and every caller here would otherwise turn it into evidence. Both used
 * to read `status ?? 'inbox'`, which says "captured, nobody has decided what
 * this is" — so a task waiting on somebody, or offered to agents, or finished,
 * came back as one a person must triage.
 *
 * In `find_context` the worse half is a facet read that lands on `done`: the
 * row is dropped and the cursor moves past it, and that continuation never
 * shows the task again. That is the gap the strongly consistent read below
 * closes, and this is what closes the rest of it.
 *
 * There is no ordinary way to be here. Every write that creates a task writes
 * its facet in the same transaction, deleting a task strips the facet's index
 * keys and leaves the row, and both callers have already dropped tombstones by
 * this point — so under a consistent read a missing facet is a broken row
 * rather than a slow one, which is why this asks for a person as well as a
 * retry.
 */
const facetOf = (
  objectId: string,
  facet: Record<string, unknown> | undefined,
  where: string,
): Record<string, unknown> => {
  if (facet && typeof facet.status === 'string') return facet
  console.error(JSON.stringify({ event: 'task.facet_unreadable', where, objectId }))
  throw new Error(
    `task ${objectId} has no status row, so this answer would have to guess at what it is ` +
      'waiting on; ask again, and tell whoever runs this workspace if it keeps happening',
  )
}

/**
 * The status and due date of several tasks at once.
 *
 * `TaskFacet` is a separate table, so what a task is waiting on is a second
 * read whatever else has been fetched. One `BatchGetItem` per page of
 * candidates rather than one `GetItem` per task: a listing that asks for
 * fifty tasks one at a time is fifty round trips inside a Lambda, and the two
 * shapes cost the same in read units.
 */
const batchGetTaskFacets = async (
  objectIds: readonly string[],
): Promise<Map<string, Record<string, unknown>>> => {
  if (objectIds.length === 0) return new Map()

  const found = await batchGetAll(
    objectIds.map((objectId) => ({ workspaceId: WORKSPACE_ID, objectId })),
    async (chunk) => {
      const response = await client.send(
        new BatchGetCommand({
          RequestItems: {
            [table('TASK_FACET_TABLE')]: {
              Keys: chunk,
              // Strongly, because what is done with these decides whether a row
              // is returned at all: a stale `done` drops a live task and steps
              // the cursor over it, and that continuation never comes back to
              // it. The rows this is compared against were read consistently
              // for the same reason.
              ConsistentRead: true,
            },
          },
        }),
      )
      return {
        found: (response.Responses?.[table('TASK_FACET_TABLE')] ?? []) as Record<string, unknown>[],
        unprocessed: (response.UnprocessedKeys?.[table('TASK_FACET_TABLE')]?.Keys ?? []) as BatchKey[],
      }
    },
    'task facets',
  )

  return new Map(found.map((facet) => [String(facet.objectId), facet]))
}

type OpenTask = { objectId: string; title: string; status: string }
type OpenTasks = { openTasks?: OpenTask[]; moreOpenTasks?: boolean }

/**
 * What is still open under the anchors a phase was just written against.
 *
 * The end of a phase is when somebody would close a task, and closing it is a
 * second act nobody performs: a workspace can hold a fortnight of findings, a
 * dozen captured lines and not one `complete_task`. The only cure is for the
 * thing already being called to say what is open, so that finishing is a reply
 * to something in front of the caller rather than something to remember.
 *
 * The anchors are a union, not an intersection. A finding filed under `repo:R`
 * and `url:PR` sits beside a task carrying only `repo:R`, and that is the
 * ordinary case rather than the corner one — requiring every anchor would drop
 * exactly the task most likely to be the one this write finished.
 * `queryTasksByTag` cannot answer it: it drives on the first tag and then keeps
 * only rows carrying all of them. So this drives every anchor and merges, the
 * way `find_context` does.
 *
 * Cutting to three happens after the merge, never per stream: three from each
 * of two anchors, cut afterwards, is the newest three; three taken from each
 * stream first is the newest three *of the six that survived*, which is a
 * different and usually wrong list.
 *
 * The tag rows a stream is behind on are not refused here, as they are in
 * `find_context`. There is no cursor to be stepped over — this answers once and
 * hands back no continuation — and every row is hydrated and its status read
 * strongly, so what is shown is what is true now even when the index row that
 * led to it is stale. The most it costs is an ordering a beat out of date.
 */
const openTasksUnder = async (anchors: readonly string[]): Promise<OpenTasks> => {
  /*
   * Normalised before anything is driven on them, because that is the form the
   * rows are in.
   *
   * Every tag reaches storage through `mergeMachineTags`, which case-folds it
   * and turns runs of whitespace into hyphens — so `url:.../HeavyMoons/...` is
   * stored lowercased while the anchor the caller passed is not. Driving
   * `byTag` on the raw string reads a partition that does not exist, and an
   * empty partition ends immediately: the merge would report itself exhausted
   * and this would answer that nothing is open, which is the one claim here
   * that must never be made without having looked.
   *
   * `normalizeTags` also dedupes, so the count below is a count of distinct
   * anchors.
   */
  const unique = normalizeTags(anchors)
  // Past the cap the merge cannot hold a head for them all, so the anchors
  // beyond it are not read — and what is not read cannot be ruled out.
  const searched = unique.slice(0, MAX_CONTEXT_ANCHORS)
  if (searched.length === 0) return {}
  let more = searched.length < unique.length

  const merge = anchorMerge({ anchors: searched, pager: tagPager, budget: MAX_DRIVE_PAGES })
  const wanted = new Set(searched)
  const found: OpenTask[] = []

  // One past what is shown. The extra row is the whole of the difference
  // between "there are more" and "there might be": it is a task that was
  // actually read and actually open, rather than a guess from a stream that had
  // not ended.
  while (found.length <= OPEN_TASKS_SHOWN && !merge.exhausted) {
    const taken = await merge.take(DRIVE_PAGE_SIZE)
    // Empty means stalled or ended; `merge.exhausted` below says which.
    if (taken.length === 0) break

    const objects = await batchGetObjects(
      taken.map((item) => item.objectId),
      true,
    )
    const byId = new Map(objects.map((object) => [String(object.objectId), object]))
    const tasks = taken
      .map((item) => byId.get(item.objectId))
      .filter(
        (object): object is Record<string, unknown> =>
          object !== undefined &&
          !object.deletedAt &&
          object.kind === 'task' &&
          // The tags as the object itself holds them, not as `byTag` remembers
          // them: a tag row on its way out of the index still drives a stream.
          ((object.tags ?? []) as string[]).some((tag) => wanted.has(tag)),
      )

    const facets = await batchGetTaskFacets(tasks.map((object) => String(object.objectId)))
    for (const object of tasks) {
      const objectId = String(object.objectId)
      const facet = facets.get(objectId)
      if (!facet || typeof facet.status !== 'string') {
        // A task whose status row does not answer. `find_context` refuses the
        // whole answer here; this one cannot, because the write it is replying
        // to has already happened. So it is left out and counted as not ruled
        // out, which is the difference between an incomplete list and a wrong
        // one.
        console.error(JSON.stringify({ event: 'task.facet_unreadable', where: 'openTasksUnder', objectId }))
        more = true
        continue
      }
      const status = facet.status
      if (status === 'done') continue
      found.push({ objectId, title: String(object.title), status })
      if (found.length > OPEN_TASKS_SHOWN) break
    }
  }

  // Only a merge read to its end, with the fourth open task never met, can say
  // there is nothing more. Running out of page budget cannot: the streams stop
  // where the budget did, not where the tasks did.
  if (found.length > OPEN_TASKS_SHOWN || !merge.exhausted) more = true
  if (found.length === 0 && !more) return {}
  // Absent rather than empty, whichever way the list came to be empty: a search
  // that found none and a search that failed say the same thing about what is
  // open here, and giving them two shapes invites a reader to tell them apart
  // by a difference that means nothing.
  //
  // Not filtered by who holds them, either. The task this caller is most likely
  // to be finishing is the one it is holding itself, and a list of only unheld
  // work would leave that one out.
  return {
    ...(found.length > 0 ? { openTasks: found.slice(0, OPEN_TASKS_SHOWN) } : {}),
    moreOpenTasks: more,
  }
}

/**
 * The same, for a reply that must survive this failing.
 *
 * Every caller runs this *after* its write has committed. Letting a listing
 * failure throw would lose the reply to a write that happened, and the caller
 * would write it again — a second finding, a second log entry — which is a
 * worse outcome than an incomplete reply. So the failure is logged and
 * answered with the conservative half of the contract: something may be open,
 * and here is where to look.
 */
const openTasksAfterWrite = async (
  anchors: readonly string[],
  where: string,
): Promise<OpenTasks> => {
  try {
    return await openTasksUnder(anchors)
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'open_tasks.failed',
        where,
        anchors: [...anchors],
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    return { moreOpenTasks: true }
  }
}

/**
 * What has happened here lately, for the answers that carry it.
 *
 * The most recently touched notes and tasks, and the tags in use. Nothing about
 * this call decides what goes in it: there is no cursor, no per-key mark of
 * what was last sent, and no attempt to leave out what the caller wrote itself.
 * Several agents share one API key, so a mark on the key would have them eating
 * each other's news, and only the receiver knows what it has already seen.
 *
 * The caller's own write is therefore not excluded — and is not promised to be
 * here either. `byWorkspaceUpdated` is a global secondary index, so the row
 * this very request wrote may not have reached it yet. Those two are different
 * claims and the tests hold them apart.
 *
 * More rows are read than are shown, because the filter runs after the read:
 * that index carries files, directories and tombstones beside the notes. And
 * more than one page of them, for the same reason taken seriously — a
 * workspace where somebody had just dropped thirty files answered with an empty
 * `recent`, which a reader cannot tell from a workspace where nothing has
 * happened. Those are opposite facts, and telling one of them is the whole
 * point.
 *
 * Bounded rather than "read until five are found": the tail of that index is
 * unbounded and this runs after a write has already committed. When the pages
 * run out with fewer than five in hand, that is said — `cutShort` — rather than
 * answered with a short list that means something else.
 */
const latelyRows = async (): Promise<{ rows: LatelyRow[]; cutShort: boolean }> => {
  const rows: LatelyRow[] = []
  let startKey: Record<string, unknown> | undefined

  for (let page = 0; page < LATELY_MAX_PAGES; page += 1) {
    const { Items, LastEvaluatedKey } = await client.send(
      new QueryCommand({
        TableName: table('OBJECT_TABLE'),
        IndexName: 'byWorkspaceUpdated',
        KeyConditionExpression: 'wsUpdatedPk = :pk',
        ExpressionAttributeValues: { ':pk': wsUpdatedPk(WORKSPACE_ID) },
        ScanIndexForward: false,
        Limit: LATELY_ROWS_READ,
        ExclusiveStartKey: startKey,
      }),
    )
    for (const item of Items ?? []) {
      if (!belongsInLately(item)) continue
      rows.push({
        objectId: String(item.objectId),
        kind: String(item.kind),
        title: String(item.title),
        snippet: item.snippet ? String(item.snippet) : undefined,
        tags: (item.tags ?? []) as string[],
        updatedAt: String(item.updatedAt),
      })
    }
    startKey = LastEvaluatedKey as Record<string, unknown> | undefined
    // Enough in hand, or the index really is that short. Neither is being cut
    // off: the second is the one case where a short list means what it looks
    // like it means.
    if (rows.length >= LATELY_ROWS_SHOWN || !startKey) return { rows, cutShort: false }
  }

  return { rows, cutShort: rows.length < LATELY_ROWS_SHOWN }
}

/**
 * The block, or nothing, and never a throw.
 *
 * Every caller runs this *after* its own work has committed, so a failure here
 * has to cost the news and nothing else — the same contract
 * `openTasksAfterWrite` keeps, and for the same reason: a caller handed an
 * error for a write that happened writes it again.
 */
const latelyBlock = async (where: string): Promise<Lately | undefined> => {
  try {
    const [recent, vocabulary] = await Promise.all([
      latelyRows(),
      vocabularyInUse(LATELY_TAGS_PER_NAMESPACE),
    ])
    return packLately({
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

/** What the race answers with when the clock won it. Not a value the work can return. */
const LATE = Symbol('lately.deadline')

/**
 * The block, under a deadline.
 *
 * A `try`/`catch` catches a fetch that fails and does nothing at all about one
 * that is merely slow, which is the case that actually costs a caller
 * something: the write is already committed, the objects Lambda has thirty
 * seconds for the whole invocation, and a throttled index can spend all of them
 * without ever throwing. When the clock wins, the answer goes out without the
 * block. The read carries on and its result is discarded, which is the right
 * trade — the thing being protected is the reply to a write that happened.
 *
 * The deadline is passed in rather than read from the constant, because the
 * constant is a cap and not an entitlement: a resolver reached near the end of
 * an invocation has less time than it assumes, and this is the part that gives
 * way. This is the second guard, for one slow call; the first is the MCP
 * layer's, which stops asking at all when a batch cannot afford twenty of
 * these.
 */
const latelyFor = async <Block>(
  where: string,
  ms: number,
  /** Which block: the object one, or the page one for the page fields. */
  block: (where: string) => Promise<Block | undefined> = latelyBlock as never,
): Promise<{ lately?: Block }> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => resolve(LATE), ms)
  })
  try {
    const answer = await Promise.race([block(where), deadline])
    if (answer === LATE) {
      console.error(JSON.stringify({ event: 'lately.deadline', where, ms }))
      return {}
    }
    return answer ? { lately: answer } : {}
  } finally {
    clearTimeout(timer)
  }
}

/** What a file in a context answer is made of, and whether its bytes can still be read. */
type FileBytes = {
  mimeType?: string
  sizeBytes?: number
  /** Absent on a file whose bytes nothing names: there are none to keep or collect. */
  retention?: Retention
  bytesExpireAt?: string
  status: 'readable' | 'expired' | 'empty'
}

/**
 * Where a file's metadata is read from, in the order `getDownloadUrl` reads it.
 *
 * The snapshot the current revision carries; failing that, the one an earlier
 * revision still carries, found by `recoverSnapshot` against the artifact the
 * facet names. That second step is not an optimisation and not a nicety: a file
 * uploaded ephemerally and then renamed has a current revision that names no
 * bytes and an upload revision that names them with their deadline, and a read
 * path that stopped at the facet would call those bytes permanent and readable
 * while `getDownloadUrl` refuses them for having expired. Both go through the
 * same function for that reason — a rule about what a revision means that is
 * implemented twice is a rule that gets fixed in one of them.
 *
 * A file nothing resolves is `empty`, which covers both a file nobody has
 * uploaded to and one whose facet names bytes no revision ever recorded. They
 * are the same answer to a reader: there is nothing any path can hand over —
 * `getDownloadUrl` says so in those words. What the facet knows about the file
 * itself, its type and its length, is still true and is still returned.
 *
 * The facets are fetched for the files whose revision said nothing, and for no
 * others: on a settled workspace that is none of them.
 */
const fileBytesOf = async (
  objects: readonly Record<string, unknown>[],
  at: Date,
): Promise<Map<string, FileBytes>> => {
  const answer = new Map<string, FileBytes>()
  if (objects.length === 0) return answer

  const revisions = await batchGetAll(
    objects.map((object) => ({
      workspaceObjectId: workspaceObjectId(WORKSPACE_ID, String(object.objectId)),
      revisionId: String(object.currentRevisionId),
    })),
    async (chunk) => {
      const response = await client.send(
        new BatchGetCommand({
          // Strongly, like the objects these came from: a revision written a
          // moment ago reads as one naming no bytes, which is the same answer
          // as a file nobody has uploaded to.
          RequestItems: { [table('REVISION_TABLE')]: { Keys: chunk, ConsistentRead: true } },
        }),
      )
      return {
        found: (response.Responses?.[table('REVISION_TABLE')] ?? []) as Record<string, unknown>[],
        unprocessed: (response.UnprocessedKeys?.[table('REVISION_TABLE')]?.Keys ?? []) as BatchKey[],
      }
    },
    'file revisions',
  )

  const snapshots = new Map<string, ArtifactSnapshot>()
  for (const revision of revisions) {
    const snapshot = artifactSnapshotOf(revision)
    if (snapshot) snapshots.set(String(revision.objectId), snapshot)
  }

  const unsaid = objects.filter((object) => !snapshots.has(String(object.objectId)))

  /*
   * The facet, and the bytes an earlier revision still names — read the way
   * `getDownloadUrl` reads them, which is one `TransactGetItems` per file and
   * a check that the file has not moved.
   *
   * A batch of facets beside the revisions above would be cheaper and would be
   * a different version. `ConsistentRead` makes each read current; it does not
   * make two reads the same moment. A replacement committing between them is
   * ordinary — `completeUpload` writes the object, the facet and the revision
   * together — and the answer would then carry the description and the
   * `updatedAt` of the version this call hydrated beside the type, the length
   * and the deadline of bytes nobody has looked at, which is an old sentence
   * published as a description of new bytes. So the object is read again in the
   * same transaction as the facet, and a `currentRevisionId` that has moved is
   * refused rather than mixed.
   *
   * The carried path needs none of this: a revision that names its own bytes is
   * already of one version with the row beside it, and this call answers with
   * that version whatever has happened since.
   *
   * Refusing the whole answer is what this function's caller already does when
   * an object and its tag row disagree at the same moment, and it heals itself:
   * the write that moved the file wrote a revision carrying its snapshot, so
   * the call the caller makes next does not come down here at all.
   *
   * Together rather than one after another, and bounded before it starts: one
   * of these per file whose revision said nothing, and the file quota decides
   * how many files a page carries — five beside notes and tasks, the caller's
   * limit when files are what was asked for, and that limit is capped at a
   * hundred. So a hundred at the very most, which is why it fans out rather
   * than being chunked. On a workspace whose files have all been written since
   * renames learned to carry the snapshot forward, the set is empty and this
   * costs nothing.
   */
  const byObject = new Map<string, Record<string, unknown>>()
  const recovered = new Map<string, ArtifactSnapshot>()
  await Promise.all(
    unsaid.map(async (object) => {
      const objectId = String(object.objectId)
      const { Responses } = await client.send(
        new TransactGetCommand({
          TransactItems: [
            {
              Get: {
                TableName: table('OBJECT_TABLE'),
                Key: { workspaceId: WORKSPACE_ID, objectId },
              },
            },
            {
              Get: {
                TableName: table('FILE_FACET_TABLE'),
                Key: { workspaceId: WORKSPACE_ID, objectId },
              },
            },
          ],
        }),
      )
      const current = Responses?.[0]?.Item
      const facet = Responses?.[1]?.Item

      if (String(current?.currentRevisionId) !== String(object.currentRevisionId)) {
        console.error(JSON.stringify({ event: 'context.file_moved', objectId }))
        throw new Error('this file changed while the answer was being made; ask again')
      }

      if (facet) byObject.set(objectId, facet)
      if (!facet?.currentArtifactId) return
      const snapshot = await recoverSnapshot(
        client,
        table('REVISION_TABLE'),
        objectId,
        String(facet.currentArtifactId),
      )
      if (snapshot) recovered.set(objectId, snapshot)
    }),
  )

  for (const object of objects) {
    const objectId = String(object.objectId)
    const snapshot = snapshots.get(objectId) ?? recovered.get(objectId)
    if (snapshot) {
      const expiry = snapshot.artifactExpiresAt
      answer.set(objectId, {
        mimeType: snapshot.artifactDeclaredMimeType,
        sizeBytes: snapshot.artifactSize,
        retention: expiry ? 'ephemeral' : 'permanent',
        bytesExpireAt: expiry,
        // The deadline decides this, not the lifecycle rule that eventually
        // collects the bytes — the same call every read path asks. Nothing is
        // being handed out here, so there is no link life to cap.
        status: readWindow(expiry, at, 0).ok ? 'readable' : 'expired',
      })
      continue
    }
    const facet = byObject.get(objectId)
    answer.set(objectId, {
      // Still true about the file, whatever became of the bytes.
      mimeType: facet?.declaredMimeType ? String(facet.declaredMimeType) : undefined,
      sizeBytes: facet?.size === undefined ? undefined : Number(facet.size),
      // No retention and no deadline, because there are no bytes to keep: the
      // facet says what this file is, never how long anything lasts.
      status: 'empty',
    })
  }

  return answer
}

/**
 * What is already known about something, and what is still owed on it.
 *
 * Drive, hydrate, filter — the pattern the whole schema is built for. `byTag`
 * drives on each anchor and returns tag rows, which carry neither the kind nor
 * the type nor the status, so the objects are fetched and the remaining
 * conditions evaluated here. A `FilterExpression` could not do it: it cannot
 * span models.
 *
 * The anchors are merged rather than concatenated, so the answer is one list in
 * one order with one cursor. That cursor is where each stream stopped, and it
 * moves past every row this call consumed whether or not the row matched —
 * otherwise a page of tasks in a note-only search would hand back a cursor
 * pointing at the tasks it had just skipped, and the next call would skip them
 * again forever.
 *
 * There is no `hasMore`. Answering it means reading one row further than the
 * caller asked for, and with a filter this loose that row is often a page away;
 * a cursor that is present says the same thing at the price the caller already
 * agreed to.
 */
const findContext = async (event: ResolverEvent<ContextArgs>) => {
  const member = await requireMember(event)
  // Counted after uniquing, and merged after uniquing. Neither GraphQL nor the
  // tool schema says an array's elements are distinct, so the same anchor twice
  // is something a caller may really send — and it asks for nothing a caller
  // has not already asked for, so refusing it would be refusing a question that
  // has an answer.
  const anchors = Array.from(new Set(event.arguments.anchors ?? []))
  if (anchors.length > MAX_CONTEXT_ANCHORS) {
    throw new Error(`at most ${MAX_CONTEXT_ANCHORS} anchors: ${anchors.length} were given`)
  }

  // Empty when the caller named none, and empty means no filter at all rather
  // than every type: a note with no `type:` tag has to be reachable, or an
  // empty answer cannot be read as "nothing is recorded here".
  const types = contextTypes(event.arguments.types)
  const kinds = contextKinds(
    event.arguments.kinds,
    event.arguments.types,
    CONTEXT_DEFAULT_INCLUDES_TASKS,
  )
  const limit = Math.min(event.arguments.limit ?? 20, DRIVE_PAGE_SIZE)
  const quota = contextQuota(kinds, limit)
  const ref = await workspaceRef()
  const opened = openCursor(ref, event.arguments.cursor)
  const from = opened.kind === 'ours' ? (opened.k as AnchorPositions) : undefined

  const merge = anchorMerge({ anchors, pager: tagPager, budget: MAX_DRIVE_PAGES, from })
  const items: Record<string, unknown>[] = []
  /**
   * Where the streams stood when the last returned row was taken.
   *
   * Not where they stand now: a page of driving rows is consumed to fill one
   * answer, and the rows past the last one returned have not been shown to
   * anybody. Sealing the merge's current position would skip them.
   */
  let after: AnchorPositions | undefined
  let full = false
  /**
   * What each pool has spent, kept apart from `items.length`.
   *
   * The notes and tasks are what the caller asked a number of; the files ride
   * along in a budget of their own, so counting the answer as one list would
   * let a stretch of files end the page the findings were being read for.
   */
  let notesAndTasks = 0
  let files = 0
  /**
   * The files this page kept, and the item each one is going into.
   *
   * Their metadata is a revision away and sometimes a facet after that, and
   * resolving it inside the walk would pay for the files the budget drops.
   */
  const takenFiles: { object: Record<string, unknown>; built: Record<string, unknown> }[] = []

  while (!full && !merge.exhausted) {
    // A page's worth at a time. Taking exactly what is still wanted would cost
    // a hydrate per matching row on a stream where most rows are filtered out.
    const taken = await merge.take(DRIVE_PAGE_SIZE)
    if (taken.length === 0) break

    // Strongly consistent, because what is done with it below is a comparison
    // against what `byTag` said, and an eventually consistent read could be the
    // stale half of it.
    const objects = await batchGetObjects(
      taken.map((item) => item.objectId),
      true,
    )
    const byId = new Map(objects.map((object) => [String(object.objectId), object]))
    const eligible = taken
      .map((item) => ({ item, object: byId.get(item.objectId) }))
      .filter(
        (row): row is { item: (typeof taken)[number]; object: Record<string, unknown> } =>
          // Tombstones, and files whose bytes never arrived. `byTag` reaches
          // both: a pending file has no listing key anywhere else, but its tag
          // rows are written with it.
          row.object !== undefined && !row.object.deletedAt && !row.object.pendingUntil,
      )
      .filter((row) =>
        matchesContext(
          { kind: String(row.object.kind), tags: (row.object.tags ?? []) as string[] },
          kinds,
          types,
        ),
      )

    // Rows the index has not finished updating, and the reason this refuses
    // rather than skipping them.
    //
    // Every tag row is rewritten with the object it belongs to and carries the
    // object's own `updatedAt` in its sort key, so a row that disagrees is a
    // projection still catching up. Dropping it looks safe and is not: while
    // `byTag` catches up there is a moment when *only* the old row is visible,
    // and the cursor this call hands back would then sit below the old key
    // while the new key, when it lands, sorts above it — above an
    // `ExclusiveStartKey` read descending, which is to say out of reach of that
    // continuation for good. Skipping a row is a gap nobody can see; refusing
    // is a retry the caller can make with the cursor already in its hand.
    //
    // Tombstones and pending files were taken out above, and stay out: their
    // rows are on the way out of the index rather than on the way up it, so
    // passing them by loses nothing. (A pending file's row does move up when
    // the bytes land, and a continuation drawn below it will not show it. That
    // is what every edit made while somebody pages does, and it is not the
    // disagreement this refusal is about: here the object and its row are
    // saying different things at the same moment.)
    const behind = eligible.filter(
      (row) =>
        row.item.sortKey !== tagSk(String(row.object.updatedAt), String(row.object.objectId)),
    )
    if (behind.length > 0) {
      console.error(
        JSON.stringify({
          event: 'context.index_behind',
          objectIds: behind.map((row) => String(row.object.objectId)),
        }),
      )
      throw new Error(
        `the tag index is still catching up with a write to ${behind.length} of these ` +
          'objects; ask again with the same cursor',
      )
    }

    const facets = await batchGetTaskFacets(
      eligible.filter((row) => row.object.kind === 'task').map((row) => String(row.object.objectId)),
    )

    for (const { item, object } of eligible) {
      const tags = (object.tags ?? []) as string[]
      const common = {
        objectId: String(object.objectId),
        kind: String(object.kind),
        title: String(object.title),
        snippet: object.snippet ? String(object.snippet) : undefined,
        tags,
        updatedAt: String(object.updatedAt),
        lastEditedByActorId: object.lastEditedByActorId
          ? String(object.lastEditedByActorId)
          : undefined,
      }

      if (object.kind === 'file') {
        /*
         * Over the budget, and dropped — the cursor moves past it with
         * everything else this page consumed, and nothing comes back to it.
         *
         * Deliberate. Carrying it to the next page needs a second position to
         * read files from, and the call after that re-reads the stretch the
         * findings have already been through; on a tag dense with files that
         * spends the page budget without the findings moving at all. A caller
         * that wants every file asks with `kinds: ["file"]`, where they take
         * the whole limit and none are lost.
         */
        if (files >= quota.files) continue
        files += 1
        const built: Record<string, unknown> = { ...common }
        items.push(built)
        takenFiles.push({ object, built })
      } else if (object.kind !== 'task') {
        items.push({
          ...common,
          status: tags.find((tag) => tag.startsWith('status:'))?.replace('status:', '') ?? 'current',
        })
        notesAndTasks += 1
      } else {
        const facet = facetOf(
          String(object.objectId),
          facets.get(String(object.objectId)),
          'findContext',
        )
        const status = String(facet.status)
        // What is finished is not context. Everything else is, `inbox`
        // included: dropping it would hide exactly the lines an agent captured
        // against this anchor and asked a person to decide on.
        if (status === 'done') continue
        const dueAt = facet.dueAt
        items.push({
          ...common,
          // A task's `status` is its GTD state, where a note's says whether
          // something later replaced it. One field, because a row carries the
          // one that means something for its kind.
          status,
          dueAt: dueAt ? String(dueAt) : undefined,
          holders: holdersOf(tags),
          availability: taskAvailability({ status, tags, memberId: member.memberId }),
        })
        notesAndTasks += 1
      }

      // One pool ends the page, and files are not it unless they were the only
      // thing asked for. That is what keeps the findings on a tag with a
      // thousand files the same findings as on a tag with none.
      const ended =
        quota.endsOn === 'files' ? files >= quota.files : notesAndTasks >= quota.notesAndTasks
      if (ended) {
        after = item.positions
        full = true
        break
      }
    }
  }

  if (takenFiles.length > 0) {
    const bytes = await fileBytesOf(
      takenFiles.map(({ object }) => object),
      new Date(),
    )
    for (const { object, built } of takenFiles) {
      Object.assign(built, bytes.get(String(object.objectId)))
    }
  }

  // Nothing was left behind when the loop ran out rather than filled up, so the
  // cursor may stand where the merge stopped — past every row it consumed.
  if (!full) after = merge.positions()

  return {
    items,
    // Nothing is owed once every stream has ended with room to spare. Otherwise
    // a cursor, even with nothing to show for this call: a caller that ran out
    // of page budget before it found a match has to be able to carry on.
    cursor: merge.exhausted && !full ? undefined : sealCursor(ref, after),
  }
}

/**
 * The candidates `record_finding` decides retirement from.
 *
 * This is `find_context` as it was before it learned to merge streams, page and
 * answer about tasks — kept as its own function, and reached by nothing else,
 * because the order and the reach are not implementation details here. They
 * decide *which findings are retired*: change what falls inside the first fifty
 * and a finding that used to be superseded stays marked current beside the one
 * that replaced it.
 *
 * So the six steps are the contract, in this order.
 *
 *   1. one page of `byTag` per anchor, in the order the anchors were given
 *   2. flatten, and dedupe object ids first-seen
 *   3. cut to the first hundred *unique* ids
 *   4. hydrate, and drop tombstones, pending files and the wrong `type:`
 *   5. sort by `updatedAt`, newest first
 *   6. cut to the caller's limit
 *
 * Step 2 is why this is not "flatten and take a hundred": an object carrying
 * two of the anchors is the ordinary case, not the exception, and counting it
 * twice spends the budget on rows that were already in hand while pushing real
 * candidates out of reach.
 *
 * This is no longer what decides a retirement. `record_finding` reads
 * `FindingCurrent` — the base table's own partitions, strongly consistent,
 * intersected across the anchors — because neither of this function's two
 * weaknesses is survivable in a write. One page per anchor means fifty newer
 * findings about another subject hide the real predecessor, and `byTag` is
 * eventually consistent, so a finding written moments ago may not be here at
 * all. Both are answers about *absence*, and an index cannot give one.
 *
 * What is left for it is `find_context`'s own reach, where approximate is the
 * right shape: a reader shown the newest fifty and told there may be more has
 * lost nothing. It is also still the fallback `record_finding` uses until the
 * `FindingCurrent` backfill has settled, because until then the exact answer
 * would be exactly and silently empty.
 *
 * Exported so a test can pin the order it returns. Asserting through
 * `record_finding` would only show which findings were retired, and the steps
 * that decide the rest of the window would go unwatched.
 */
type FindingCandidate = {
  objectId: string
  kind: string
  title: string
  snippet?: string
  tags: string[]
  updatedAt: string
  status: string
  lastEditedByActorId?: string
}

export const findingCandidates = async (args: {
  anchors: readonly string[]
  types: readonly string[]
  limit: number
}): Promise<FindingCandidate[]> => {
  const wanted = new Set(args.types.map((type) => `type:${type}`))

  const driven = await Promise.all(
    args.anchors.map(async (anchor) => {
      const { Items } = await client.send(
        new QueryCommand({
          TableName: table('OBJECT_TAG_TABLE'),
          IndexName: 'byTag',
          KeyConditionExpression: 'tagPk = :pk',
          ExpressionAttributeValues: { ':pk': tagPk(WORKSPACE_ID, anchor) },
          ScanIndexForward: false,
          Limit: DRIVE_PAGE_SIZE,
        }),
      )
      return (Items ?? []).map((item) => String(item.objectId))
    }),
  )

  const objectIds = Array.from(new Set(driven.flat())).slice(0, DRIVE_PAGE_SIZE)
  if (objectIds.length === 0) return []

  const hydrated = await batchGetObjects(objectIds)

  return hydrated
    .filter((object) => !object.deletedAt && !object.pendingUntil)
    .filter((object) => ((object.tags ?? []) as string[]).some((tag) => wanted.has(tag)))
    .map((object) => ({
      objectId: String(object.objectId),
      kind: String(object.kind),
      title: String(object.title),
      snippet: object.snippet ? String(object.snippet) : undefined,
      tags: (object.tags ?? []) as string[],
      updatedAt: String(object.updatedAt),
      status:
        ((object.tags ?? []) as string[])
          .find((tag) => tag.startsWith('status:'))
          ?.replace('status:', '') ?? 'current',
      lastEditedByActorId: object.lastEditedByActorId ? String(object.lastEditedByActorId) : undefined,
    }))
    // Newest first: what was decided most recently is what is most likely to
    // still hold.
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, args.limit)
}

/**
 * Fetches objects by id, in batches, retrying what DynamoDB could not do.
 *
 * `UnprocessedKeys` are retried before anything is filtered, and the request
 * fails if any survive that: treating them as absent silently drops matching
 * results, and a paged reader would move its cursor past them and never come
 * back to them.
 *
 * `consistent` is for the one caller that compares what it reads here against
 * what a global secondary index said. An eventually consistent read can be
 * behind the index rather than ahead of it, and a comparison between two stale
 * reads answers about neither.
 */
const batchGetObjects = async (objectIds: readonly string[], consistent = false) =>
  batchGetAll(
    objectIds.map((objectId) => ({ workspaceId: WORKSPACE_ID, objectId })),
    async (chunk) => {
      const response = await client.send(
        new BatchGetCommand({
          RequestItems: { [table('OBJECT_TABLE')]: { Keys: chunk, ConsistentRead: consistent } },
        }),
      )
      return {
        found: (response.Responses?.[table('OBJECT_TABLE')] ?? []) as Record<string, unknown>[],
        unprocessed: (response.UnprocessedKeys?.[table('OBJECT_TABLE')]?.Keys ?? []) as BatchKey[],
      }
    },
    'objects',
  )

type ChangesArgs = { since?: string | null; limit?: number | null; actorId?: string | null }

/**
 * The change feed: what moved in this workspace since a cursor, oldest first.
 *
 * Tombstones are included — an object whose `deletedAt` is set appears as an
 * ordinary change carrying `deleted: true`, which is how an agent learns of a
 * removal without re-listing everything.
 *
 * The rows are thin on purpose. Titles, snippets and tags are what an agent
 * needs to decide whether something touches its own work; bodies come from
 * `readObject`, one at a time, for the few that do.
 */
const listChanges = async (event: ResolverEvent<ChangesArgs>) => {
  await requireMember(event)
  const limit = Math.min(event.arguments.limit ?? 50, DRIVE_PAGE_SIZE)
  const ref = await workspaceRef()
  const opened = openCursor(ref, event.arguments.since)
  const since = opened.kind === 'ours' ? (opened.k as string) : undefined

  const { Items, LastEvaluatedKey } = await client.send(
    new QueryCommand({
      TableName: table('OBJECT_TABLE'),
      IndexName: 'byWorkspaceUpdated',
      // `> :since` needs no overlap: the sort key ends in the object id, so two
      // objects written in the same millisecond stay distinguishable.
      KeyConditionExpression: since
        ? 'wsUpdatedPk = :pk AND wsUpdatedSk > :since'
        : 'wsUpdatedPk = :pk',
      ExpressionAttributeValues: since
        ? { ':pk': wsUpdatedPk(WORKSPACE_ID), ':since': since }
        : { ':pk': wsUpdatedPk(WORKSPACE_ID) },
      ScanIndexForward: true,
      Limit: limit,
    }),
  )

  const items = (Items ?? []).map((item) => ({
    objectId: String(item.objectId),
    kind: String(item.kind),
    title: String(item.title),
    snippet: item.snippet ? String(item.snippet) : undefined,
    tags: (item.tags ?? []) as string[],
    updatedAt: String(item.updatedAt),
    lastEditedByActorId: item.lastEditedByActorId ? String(item.lastEditedByActorId) : undefined,
    deleted: Boolean(item.deletedAt),
  }))

  // The cursor is the last row's own sort key, not the query's LastEvaluatedKey:
  // the caller resumes from what it has actually consumed.
  const last = (Items ?? [])[Items?.length ? Items.length - 1 : 0]
  return {
    items,
    cursor:
      items.length > 0 && last
        ? sealCursor(ref, String(last.wsUpdatedSk))
        : LastEvaluatedKey && since
          ? sealCursor(ref, since)
          : undefined,
  }
}

type GetArgs = { objectId: string; actorId?: string | null; revisionId?: string | null }

/**
 * One object, at its current revision or at an older one.
 *
 * Reading an older revision is the only route into a tombstone, and it is a
 * route `delete_object` has always described: deletion leaves the revisions
 * readable, and until there was a way to name one that was a promise with
 * nothing behind it. So the object row is read without `loadObject`'s refusal
 * *only* when a revision is named — a read of "the object as it is now" still
 * stops at `object not found`, and nothing about the write paths changes, since
 * every one of them goes through `loadObject`.
 *
 * The revision is fetched by its full key, inside this object's partition, so a
 * revision id belonging to another object misses rather than crossing over.
 */
const getObject = async (event: ResolverEvent<GetArgs>) => {
  await requireMember(event)
  const asked = event.arguments.revisionId ?? undefined
  const object = asked
    ? await loadDeletedOrLive(event.arguments.objectId)
    : await loadObject(event.arguments.objectId)
  const revisionId = asked ?? object.currentRevisionId
  const revision = await loadRevision(object.objectId, revisionId)
  // Named and not there: either no such revision, or one of another object's.
  // The caller cannot tell those apart and does not need to — both mean this
  // object never had it.
  if (asked && !revision) throw new Error('this object has no such revision')
  const tags = await loadTags(object.objectId)
  // A task's state lives on its facet, and a caller that has just read the task
  // in full should not have to make a second call to learn whether it is done.
  const facet =
    object.kind === 'task'
      ? (
          await client.send(
            new GetCommand({
              TableName: table('TASK_FACET_TABLE'),
              Key: { workspaceId: WORKSPACE_ID, objectId: object.objectId },
            }),
          )
        ).Item
      : undefined

  // A purged revision has no body to read and says so on the row. Asking
  // `readBody` would answer with an empty string that reads exactly like a
  // revision whose body was empty, and "the content is gone" and "there never
  // was any" are the two things a history must not confuse.
  const redactedAt = revision?.redactedAt ? String(revision.redactedAt) : undefined

  return {
    objectId: object.objectId,
    kind: object.kind,
    title: object.title,
    content: redactedAt ? '' : await readBody(revision),
    revisionId,
    redactedAt,
    deletedAt: object.deletedAt ? String(object.deletedAt) : undefined,
    currentRevisionId: object.currentRevisionId,
    updatedAt: object.updatedAt,
    createdAt: object.createdAt,
    createdByActorId: object.createdByActorId,
    lastEditedByActorId: object.lastEditedByActorId,
    tags,
    status: facet?.status as string | undefined,
    dueAt: facet?.dueAt as string | undefined,
    priority: facet?.priority as number | undefined,
  }
}

type ProgressArgs = {
  project: string
  summary: string
  detail?: string | null
  anchors?: string[] | null
  /**
   * The tasks this entry finished, which the previous call's `openTasks` is
   * where the caller got the ids from.
   */
  completes?: string[] | null
  actorId?: string | null
  agent?: string | null
}

/** How much of a log's history stays in the current snapshot. The rest lives in revisions. */
const LOG_TRIM_BYTES = 48 * 1024

/**
 * Append to a project's work log, creating it on first use.
 *
 * One object per project rather than one per entry: another agent reads a
 * single object and has the thread of what happened, which is the point of
 * writing it down at all.
 *
 * The compare-and-swap is resolved here rather than pushed onto the caller. An
 * agent recording what it just did will not carry a revision id around, and a
 * record that is never written is worth nothing. A conflict means another agent
 * wrote first, so the entry is re-applied on top of theirs.
 */
const appendToLog = async (event: ResolverEvent<ProgressArgs>): Promise<{ objectId: string; revisionId: string; updatedAt: string }> => {
  const member = await requireMember(event)
  const { project, summary } = event.arguments
  const agent = event.arguments.agent ?? 'unknown-agent'
  // Deterministic, so every agent working on a project finds the same log
  // without a lookup by name — names are not identity anywhere else here.
  const objectId = `log-${normalizeName(project)}`

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const now = new Date().toISOString()
    const entry = [
      `## ${now} — ${agent}`,
      summary,
      event.arguments.detail ? `\n${event.arguments.detail}` : '',
    ]
      .filter(Boolean)
      .join('\n')

    const { Item } = await client.send(
      new GetCommand({
        TableName: table('OBJECT_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        ConsistentRead: true,
      }),
    )

    if (!Item) {
      try {
        return await createObject({
          ...event,
          arguments: {
            kind: 'note',
            title: `Work log: ${project}`,
            content: entry,
            tags: [workLogTag(project), `type:${EVENT_TYPE}`, `agent:${agent}`],
            actorId: event.arguments.actorId,
            agent,
          },
        } as unknown as ResolverEvent<CreateArgs>, objectId)
      } catch (error) {
        // Another agent created it between the read and the write.
        if (!isConflict(error)) throw error
        continue
      }
    }

    const previous = await loadRevision(objectId, String(Item.currentRevisionId))
    const existing = String(previous?.content ?? '')
    let content = existing ? `${existing}\n\n${entry}` : entry
    if (utf8ByteLength(content) > LOG_TRIM_BYTES) {
      // The current snapshot keeps recent entries; older ones stay readable in
      // the revisions that carried them. Nothing is erased.
      const entries = content.split('\n\n## ')
      while (entries.length > 1 && utf8ByteLength(entries.join('\n\n## ')) > LOG_TRIM_BYTES) {
        entries.shift()
      }
      content = entries.join('\n\n## ')
      if (!content.startsWith('## ')) content = `## ${content}`
    }

    /*
     * The tags the log carries after this entry, and `type:progress` is here
     * rather than only on the creation path above so that the logs written
     * before it existed acquire it on their next entry, with no migration job
     * to run and nothing to go wrong halfway through one. A log nobody writes
     * to again stays untyped and is still reachable, because naming no `types`
     * now filters on none.
     *
     * No `status:current`, and that is the whole of why a log is safe to type.
     * `findingKeysOf` gates on that tag before it looks at the type, so a log
     * claims no `FindingCurrent` row and is neither retired by the next entry
     * nor able to retire a finding beside it — which is the difference between
     * an event and a state, kept by the tags rather than by a special case.
     */
    const tags = mergeMachineTags(
      Array.from(
        new Set([
          ...((Item.tags ?? []) as string[]),
          `project:${normalizeName(project)}`,
          `type:${EVENT_TYPE}`,
          `agent:${agent}`,
        ]),
      ).filter((tag) => !tag.startsWith('userId:')),
      member.memberId,
    )

    try {
      return await writeRevision({
        objectId,
        expectedRevisionId: String(Item.currentRevisionId),
        kind: 'note' as const,
        title: String(Item.title),
        content,
        actorId: member.memberId,
        agent,
        beforeTags: (Item.tags ?? []) as string[],
        afterTags: tags,
        now,
      })
    } catch (error) {
      if (isConflict(error) && attempt < 3) continue
      throw error
    }
  }

  throw new Error('could not append to the log: it is being written to faster than this can retry')
}

/**
 * The log entry, and what is still open on the thing it was about.
 *
 * The anchors are read and not written. A log is one object appended to for the
 * life of a project, so a tag added per call would reach the forty-tag cap and
 * start failing every write — the log's own filing stays `workLogTag(project)`,
 * which is what it has always been.
 *
 * With none given, the project's tag stands in — built with
 * `captureProjectTag`, which is the function `capture` files a line under, and
 * not `workLogTag`, which is where the log itself is filed. The two agree on an
 * ordinary name and part company on `Repo: Foo Bar`, where one keeps the space
 * after the colon as a hyphen and the other trims it. What is being looked for
 * here is a line `capture` wrote, so it is built the way `capture` built it.
 */
const recordProgress = async (event: ResolverEvent<ProgressArgs>) => {
  // Before the entry is appended, because this is the only moment a refusal is
  // honest: afterwards the write has happened, and a caller told it failed
  // writes the entry again.
  const closing = validateCompletes(event.arguments.completes, COMPLETES_PER_WRITE)
  if (!closing.ok) throw new Error(closing.reason)

  const written = await appendToLog(event)
  const asked = event.arguments.anchors ?? []
  const fallback = captureProjectTag(event.arguments.project)
  const anchors = asked.length > 0 ? asked : fallback ? [fallback] : []
  return {
    ...written,
    ...(await openTasksAfterWrite(anchors, 'recordProgress')),
    // The entry itself is what came of the task. That is the whole reason this
    // takes no evidence argument: the object this call just wrote is the answer
    // to "what came of it", and asking for it again would be asking the caller
    // to copy back the id in the same reply.
    ...(await closeTasksNamedBy({
      event,
      objectIds: closing.objectIds,
      evidence: written.objectId,
      where: 'recordProgress',
    })),
  }
}

type FindingArgs = {
  anchors: string[]
  type: string
  title: string
  content: string
  holds: string
  subject: string
  originRef?: string | null
  originObjectId?: string | null
  /**
   * The tasks this finding finished, which the previous call's `openTasks` is
   * where the caller got the ids from.
   */
  completes?: string[] | null
  actorId?: string | null
  agent?: string | null
}

/** Workspace refs are UUIDs. Whether one exists elsewhere is unknowable here. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Every object currently claiming one `(anchor, type, subject)`, read strongly.
 *
 * The base table's own partition, not an index, because the question is about
 * absence — "is there anything else current about this" — and an index that has
 * not caught up says nothing about absence. It is the same reason the open
 * cleanup jobs are a base-table partition.
 *
 * Read to the end rather than to a page. A page was the whole of the old fault,
 * and the ceiling here is not a page size but the number of findings that are
 * current about one subject under one anchor, which is one in health.
 *
 * Running out of the page budget answers with what was read, and says so.
 * That is the same policy as the retirement below, for the same reason written
 * out there: a finding written whose predecessor was not retired leaves two
 * things marked current — visible, and repaired by the next finding about that
 * subject — while refusing loses the finding, and refusing again on the next
 * attempt loses it again, because nothing about retrying makes the partition
 * smaller. Both directions of "not everything was read" are safe here: a
 * truncated set makes the intersection *smaller*, so the failure is a
 * predecessor left current and never a finding retired that should not have
 * been.
 *
 * The budget itself is not something a test reaches — a partition would have to
 * hold ten pages, and a page is a megabyte of rows a hundred bytes wide — so
 * the log line is the whole of what a workspace in that state gets.
 */
const findingRowsUnder = async (
  anchor: string,
  type: string,
  subject: string,
): Promise<Set<string>> => {
  const ids = new Set<string>()
  let startKey: Record<string, unknown> | undefined
  for (let page = 0; page < MAX_DRIVE_PAGES; page += 1) {
    const { Items, LastEvaluatedKey } = await client.send(
      new QueryCommand({
        TableName: table('FINDING_CURRENT_TABLE'),
        KeyConditionExpression: 'findingPk = :pk',
        ExpressionAttributeValues: { ':pk': findingCurrentPk(WORKSPACE_ID, anchor, type, subject) },
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }),
    )
    for (const item of Items ?? []) ids.add(String(item.objectId))
    startKey = LastEvaluatedKey as Record<string, unknown> | undefined
    if (!startKey) return ids
  }
  console.error(
    JSON.stringify({
      event: 'finding.partition_truncated',
      anchor,
      type,
      subject,
      pages: MAX_DRIVE_PAGES,
      read: ids.size,
    }),
  )
  return ids
}

/**
 * The findings a new one covers: current under **every** one of its anchors.
 *
 * The intersection is the `⊇` rule and not an approximation of it. An object
 * appears in the partition of each anchor it carries, so it survives every
 * intersection exactly when its anchors include all of the new finding's — and
 * a finding about `[A]` is therefore untouched by one about `[A, B]`, while one
 * about `[A, B, C]` is not. That rule used to be re-derived by comparing tag
 * lists on whatever candidates a search happened to return; here it falls out
 * of the reads themselves.
 *
 * Anchors are asked in order and the intersection narrows as it goes, so an
 * empty one ends the work.
 */
const findingsCurrentUnder = async (
  anchors: readonly string[],
  type: string,
  subject: string,
): Promise<string[]> => {
  let covered: Set<string> | undefined
  for (const anchor of anchors) {
    const here = await findingRowsUnder(anchor, type, subject)
    covered = covered === undefined ? here : new Set([...covered].filter((id) => here.has(id)))
    if (covered.size === 0) return []
  }
  return [...(covered ?? [])]
}

/** What the reply has to say about a finding it retired or is offering to. */
type FindingRow = { objectId: string; title: string }

/**
 * The rows behind those ids, read from the base table.
 *
 * The index says which; the object says what it is called. A row the index
 * names and the table has lost — a tombstone written by a path that somehow
 * left the index behind — is dropped here rather than retired, because there is
 * nothing left to write a revision of.
 */
const hydrateFindings = async (objectIds: readonly string[]): Promise<FindingRow[]> => {
  if (objectIds.length === 0) return []
  const objects = await batchGetObjects(objectIds, true)
  return objects
    .filter((object) => !object.deletedAt && !object.pendingUntil)
    .map((object) => ({ objectId: String(object.objectId), title: String(object.title) }))
}

/**
 * Record what an investigation or a plan concluded, and retire what it replaces.
 *
 * The reason this is not just `create_object` with tags is the retiring. The
 * failure a store of plans invites is an old one being read as current, and no
 * convention survives contact with an agent that has finished its work and
 * moved on. So superseding is done here, mechanically: anything carrying the
 * same anchors and the same type, still marked current, is marked superseded,
 * and the new object links back to it.
 */
const recordFinding = async (event: ResolverEvent<FindingArgs>) => {
  const member = await requireMember(event)
  const { type, title, content, holds } = event.arguments
  const subject = event.arguments.subject?.trim()
  if (!subject) throw new Error('a subject is required: what this finding is about, in a word or two')
  // Judged here, with the rest of the arguments, because once the finding is
  // written a refusal is a lie: the caller writes it a second time.
  const closing = validateCompletes(event.arguments.completes, COMPLETES_PER_WRITE)
  if (!closing.ok) throw new Error(closing.reason)
  /*
   * Normalised and deduplicated at the door, before anything is decided on them.
   *
   * Two reasons, and the first is the one that has bitten this repository
   * before. Tags reach storage through `normalizeTags`, so `url:.../HeavyMoons`
   * is stored folded while the argument is not — and every key below, the index
   * partitions included, has to be built from the form the rows are actually
   * in. Look under the anchor as it is stored, not as somebody typed it.
   *
   * The second is arithmetic. The same anchor passed twice used to cost a
   * second query and now would cost a second partition read, for a duplicate.
   * Deduplicating first also means the cap counts distinct anchors, so nobody
   * is refused for a repetition.
   */
  const anchors = normalizeTags(event.arguments.anchors ?? [])
  const valid = validateFinding(type, anchors)
  if (!valid.ok) throw new Error(valid.reason)
  // The subject, in the form the `subject:` tag will carry — which is what the
  // index partitions on, and what `findingsToSupersede` compares.
  const storedSubject = normalizeTagValue(subject)
  if (!(FINDING_HOLDS as readonly string[]).includes(holds)) {
    throw new Error(`holds must be one of ${FINDING_HOLDS.join(', ')}`)
  }

  // Where a copy came from, as a pair. Half a pair is a mistake worth naming
  // rather than storing: a ref with no object points nowhere, and an object id
  // with no ref names a row in a workspace nobody said.
  const originRef = event.arguments.originRef?.trim() || undefined
  const originObjectId = event.arguments.originObjectId?.trim() || undefined
  if (Boolean(originRef) !== Boolean(originObjectId)) {
    throw new Error('give both originRef and originObjectId, or neither')
  }
  if (originRef && !UUID.test(originRef)) throw new Error('originRef is not a workspace ref')

  /*
   * Which of the two answers to "what does this replace" this deployment may use.
   *
   * The exact one reads `FindingCurrent`, and that table only tells the truth
   * about findings written since the writers that maintain it were deployed.
   * Before the backfill has given the older ones their rows, an exact read
   * would find nothing and retire nothing — which is worse than the search it
   * replaces, because it would be silently, confidently wrong. So the old path
   * stays in force until the backfill says otherwise, exactly as `purgeObject`
   * refuses until its own backfill has settled.
   *
   * Settled rather than merely finished, and the grace is not superstition
   * here: a Lambda that started under the previous deployment writes no index
   * rows, and one still running when the scan ends would put a finding into the
   * world that this table has never heard of. The grace period is how long that
   * can go on for, which is the same question the sweep asks about bytes.
   */
  const indexFinishedAt = await backfillFinishedAt(
    client,
    table('BACKFILL_STATE_TABLE'),
    FINDING_INDEX_COMPLETE_PHASE,
  )
  const exact = backfillHasSettled(
    indexFinishedAt,
    new Date(Date.now() - SWEEP_GRACE_MS).toISOString(),
  )

  let superseded: FindingRow[]
  let unclaimed: FindingRow[]
  if (exact) {
    /*
     * Read before the new finding is written, so that it cannot retire itself,
     * and read strongly, so that a finding written a moment ago is seen.
     *
     * Both partitions: the subject's own, which is what this replaces, and the
     * empty one, which holds the findings written before subjects existed.
     * Those are never retired automatically — guessing at what an unlabelled
     * finding was about is how #13 happened — so they are named back to the
     * caller to decide on.
     */
    const [covers, unlabelled] = await Promise.all([
      findingsCurrentUnder(anchors, type, storedSubject),
      findingsCurrentUnder(anchors, type, ''),
    ])
    ;[superseded, unclaimed] = await Promise.all([
      hydrateFindings(covers),
      hydrateFindings(unlabelled),
    ])
  } else {
    // The search this replaces, unchanged: one eventually consistent page per
    // anchor, cut to fifty, narrowed by comparing tags. Its two failures are
    // written up on `findingCandidates` and are why the table above exists.
    const previous = await findingCandidates({
      anchors,
      types: [type],
      limit: FINDING_CANDIDATE_LIMIT,
    })
    const narrowed = findingsToSupersede(previous, anchors, subject)
    superseded = narrowed.superseded.map((item) => ({
      objectId: item.objectId,
      title: String(item.title),
    }))
    unclaimed = narrowed.unclaimed.map((item) => ({
      objectId: item.objectId,
      title: String(item.title),
    }))
  }

  const created = await createObject({
    ...event,
    arguments: {
      kind: 'note',
      title,
      content,
      tags: [
        ...anchors,
        `type:${type}`,
        'status:current',
        // What this is about, which is what decides whether a later finding
        // replaces it. Anchors say where it is filed, and two records filed
        // together are not thereby about the same thing.
        `${SUBJECT_PREFIX}${subject}`,
        // How widely this claims to hold, kept rather than only answered with:
        // a later reader, and any workspace this is copied into, has no other
        // way to know what breadth was claimed.
        `holds:${holds}`,
        // Provenance as one tag, not two. `objectId:` already carries the
        // supersession backlinks, so a bare `objectId:<origin>` beside them
        // could not be told apart from one of those — the pair has to travel
        // together. `at:` is the projection that makes "what did I learn in
        // that workspace" answerable, since a tag index matches exactly and
        // cannot search a prefix.
        ...(originRef && originObjectId ? [`origin:${originRef}:${originObjectId}`, `at:${originRef}`] : []),
        ...superseded.map((item) => `objectId:${item.objectId}`),
      ],
      actorId: event.arguments.actorId,
      agent: agentOf(event),
    },
  } as unknown as ResolverEvent<CreateArgs>)

  /*
   * Two findings born at the same instant are both left current, deliberately.
   *
   * Two agents recording the same subject at once both read an empty partition
   * and both write, and a conditional write could stop that. It is not put in,
   * for two reasons. With an exact index the state **self-heals**: the next
   * finding about that subject intersects the same partitions and retires both
   * of them, which is the same mechanism as the failed retirement below. And it
   * matches the decision already taken for tasks — roughly knowing what is
   * piled up and what is done is enough, and a little duplicated effort is
   * cheaper than strict exclusion (issue #38, 2026-09-05).
   *
   * What was worth fixing here is "past fifty it silently breaks", not "two in
   * the same millisecond".
   */
  const retired: string[] = []
  const notSuperseded: NotCompleted[] = []
  for (const item of superseded) {
    try {
      const current = await loadObject(item.objectId)
      const tags = ((await loadTags(item.objectId)) ?? []).filter(
        (tag) => tag !== 'status:current' && !tag.startsWith('userId:'),
      )
      const revision = await loadRevision(item.objectId, current.currentRevisionId)
      await writeRevision({
        objectId: item.objectId,
        expectedRevisionId: current.currentRevisionId,
        kind: 'note' as const,
        title: current.title,
        content: await readBody(revision),
        actorId: member.memberId,
        agent: agentOf(event),
        beforeTags: await loadTags(item.objectId),
        afterTags: mergeMachineTags(
          [...tags, 'status:superseded', `objectId:${created.objectId}`],
          member.memberId,
        ),
        now: new Date().toISOString(),
      })
      retired.push(item.objectId)
    } catch (error) {
      /*
       * Carried on from, and named in the reply — which it was not.
       *
       * Three things are true about a retirement that fails, and the first two
       * are why carrying on is right rather than merely least bad.
       *
       * **Nothing contradicts anything.** The retirement's index row is deleted
       * by the very transaction that marks it superseded, so a failure leaves
       * the tags and the index **agreeing**: both still say that finding is
       * current. There is no state here in which one says otherwise, which was
       * the thing to be afraid of when the index became the authority.
       *
       * **It repairs itself.** The next finding recorded about that subject
       * intersects the same partitions and retires **both** — the same
       * mechanism two findings written in the same instant rely on, and pinned
       * by the same test.
       *
       * **And until then there are two findings claiming to be current about
       * one subject**, which is the thing findings exist to prevent: the next
       * reader has no way to choose. So it has to be said, and this used to
       * claim it already was — "the reply names exactly which ones were
       * retired, so the shortfall is visible to the caller". It was not. A
       * caller never saw the candidates, so three names in
       * `supersededObjectIds` say nothing at all about a fourth that failed.
       * `notSuperseded` is what makes that sentence true, and the reason
       * travels with the id because "could not" and "could not, because the
       * object is gone" ask for different things next.
       *
       * Failing the whole call instead would be worse in the way that matters:
       * the new finding is already written by this point, and a caller told the
       * call failed writes it again.
       */
      notSuperseded.push({
        objectId: item.objectId,
        reason: error instanceof Error ? error.message : String(error),
      })
      console.error(
        JSON.stringify({
          event: 'finding.supersede_failed',
          objectId: item.objectId,
          message: error instanceof Error ? error.message : String(error),
        }),
      )
    }
  }

  console.log(
    JSON.stringify({
      event: 'finding.recorded',
      objectId: created.objectId,
      type,
      anchors,
      superseded: retired,
      actorId: member.memberId,
    }),
  )
  const workspace = await loadWorkspace()
  return {
    ...created,
    supersededObjectIds: retired,
    // Named, not just counted: a caller told "two were retired" cannot tell
    // whether the right two were.
    supersededTitles: superseded
      .filter((item) => retired.includes(item.objectId))
      .map((item) => String(item.title)),
    // Absent when every retirement went through, which is the ordinary case and
    // the convention every other optional field on this reply follows.
    ...(notSuperseded.length > 0 ? { notSuperseded } : {}),
    // Same anchors, no subject of their own. Possibly the same thing, and not
    // something to decide on somebody's behalf.
    mayReplace: unclaimed.map((item) => `${item.objectId}: ${item.title}`),
    placement: placementAdvice({
      purpose: workspace.describedAt ? (workspace.purpose as string | undefined) : undefined,
      holds,
      isCopy: Boolean(originRef),
      originRef,
      // Read from the stored row, because that is what a session was shown —
      // or, in this case, was not shown. The advice and the instructions have
      // to agree about which workspaces cannot say what they cover.
      descriptionOversize: descriptionOversize({
        label: workspace.label as string | undefined,
        projectScope: (workspace.projectScope ?? []) as string[],
      }),
    }),
    // Last, and after the write: a phase that just ended is when a task under
    // the same anchors is finished, and nothing else would put it in front of
    // whoever could finish it.
    ...(await openTasksAfterWrite(anchors, 'recordFinding')),
    // And the finding is what came of them. A caller that knew which task this
    // closed when it sat down to write the finding no longer has to make a
    // second call to say so — which is the call that was never made.
    ...(await closeTasksNamedBy({
      event,
      objectIds: closing.objectIds,
      evidence: created.objectId,
      where: 'recordFinding',
    })),
  }
}

type TreeKind = 'file' | 'directory'

type CreateNodeArgs = {
  kind: string
  parentObjectId: string
  title: string
  content?: string | null
  tags?: string[] | null
  unlisted?: boolean | null
  actorId?: string | null
  agent?: string | null
}

type RenameNodeArgs = {
  objectId: string
  expectedRevisionId: string
  title: string
  actorId?: string | null
  agent?: string | null
}

type MoveNodeArgs = {
  objectId: string
  expectedRevisionId: string
  newParentObjectId: string
  actorId?: string | null
  agent?: string | null
}

type DeleteNodeArgs = {
  objectId: string
  expectedRevisionId: string
  actorId?: string | null
  agent?: string | null
}

type ListDirectoryArgs = {
  parentObjectId: string
  limit?: number | null
  cursor?: string | null
  actorId?: string | null
}

function assertTreeKind(kind: string): asserts kind is TreeKind {
  if (kind !== 'file' && kind !== 'directory') {
    throw new Error('kind must be file or directory')
  }
}

/**
 * The root exists, and cannot be renamed, moved or deleted.
 *
 * Refused here rather than by a condition inside a transaction: an empty root
 * satisfies `childCount = 0` and would otherwise delete cleanly, taking the
 * basis of the tree with it.
 */
const refuseRoot = (objectId: string, operation: string): void => {
  if (objectId === ROOT_OBJECT_ID) throw new Error(`the root directory cannot be ${operation}`)
}

const loadFacet = async (objectId: string) => {
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('FILE_FACET_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  if (!Item) throw new Error('this object is not part of the tree')
  return Item
}

/**
 * This deployment's ref, resolved once per container.
 *
 * It never changes after the first write, so re-reading it per request would
 * buy nothing. Cached at module scope, which is per warm Lambda.
 */
let cachedRef: string | undefined
const workspaceRef = async (): Promise<string> => {
  cachedRef ??= await ensureWorkspaceRef(client, table('WORKSPACE_TABLE'))
  return cachedRef
}

const loadWorkspace = async () => {
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('WORKSPACE_TABLE'),
      Key: { workspaceId: WORKSPACE_ID },
      ConsistentRead: true,
    }),
  )
  if (!Item) throw new Error('workspace not found')
  return Item
}

/**
 * Serialises structural change. Every create, move and delete carries it.
 *
 * `unheld` is for a purge, and only for a purge: it adds the transfer hold to
 * the same condition, because a live file's purge already updates this row and
 * a transaction cannot name one item twice. It also asks for the row back on
 * failure, which is how the purge tells a hold from a moved tree without
 * reading again. Nothing else is fenced by a hold — an export does not stop
 * writes — so every other caller leaves it off.
 */
const treeVersionCas = (current: number, options: { unheld?: boolean } = {}) => ({
  Update: {
    TableName: table('WORKSPACE_TABLE'),
    Key: { workspaceId: WORKSPACE_ID },
    UpdateExpression: 'SET treeVersion = :next',
    // Walking the ancestors is not enough on its own: two moves that each read
    // the old tree can both pass and leave a cycle. Committing against the
    // version that walk saw is what closes that window.
    //
    // And the import fence, for every caller but the purge — a structural write
    // is a write like any other and must not land in a deployment an import is
    // restoring. The purge asks for more than this (no hold of any kind), so
    // its condition stands in for this one rather than beside it.
    ConditionExpression:
      'treeVersion = :current' +
      (options.unheld ? ' AND attribute_not_exists(transferId)' : ` AND (${NOT_IMPORTING})`),
    ExpressionAttributeValues: {
      ':next': current + 1,
      ':current': current,
      ...(options.unheld ? {} : NOT_IMPORTING_VALUES),
    },
    // Asked for on both branches now: the purge tells a hold from a moved tree
    // by it, and everybody else tells an import from a moved tree by it.
    ReturnValuesOnConditionCheckFailure: 'ALL_OLD' as const,
  },
})

/**
 * How long a file made for an upload is waited for.
 *
 * The same window a reservation gets, because it is the same wait seen from one
 * level up — the upload it is waiting for holds an `ObjectBlob` reservation for
 * exactly that long, and past it `completeUpload` cannot commit anyway.
 */
const pendingDeadline = (): string => new Date(Date.now() + RESERVATION_MS).toISOString()

/** The parent must exist, be undeleted, and be a directory. Checked on the Object. */
const parentCheck = (parentObjectId: string) => ({
  ConditionCheck: {
    TableName: table('OBJECT_TABLE'),
    Key: { workspaceId: WORKSPACE_ID, objectId: parentObjectId },
    ConditionExpression:
      'attribute_exists(objectId) AND kind = :directory AND attribute_not_exists(deletedAt)',
    ExpressionAttributeValues: { ':directory': 'directory' },
  },
})

/** The counter lives on the parent's FileFacet — a different item, so a different action. */
const childCountDelta = (parentObjectId: string, delta: number) => ({
  Update: {
    TableName: table('FILE_FACET_TABLE'),
    Key: { workspaceId: WORKSPACE_ID, objectId: parentObjectId },
    UpdateExpression: 'ADD childCount :delta',
    ConditionExpression: 'attribute_exists(objectId)',
    ExpressionAttributeValues: { ':delta': delta },
  },
})

/**
 * Walks up from a directory, refusing to enter its own descendant.
 *
 * Bounded twice — a visited set and a hop limit — and fails closed on either.
 * Pre-existing corruption or an unexpected depth must not become an unbounded
 * read inside a Lambda.
 */
const assertNotDescendant = async (movingObjectId: string, newParentObjectId: string) => {
  const visited = new Set<string>()
  let cursor: string | undefined = newParentObjectId

  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && cursor; hop += 1) {
    if (cursor === movingObjectId) throw new Error('a directory cannot be moved inside itself')
    if (visited.has(cursor)) throw new Error('the tree above this point contains a cycle')
    visited.add(cursor)
    const facet = await loadFacet(cursor)
    // The root has no parent, and only the root: the walk ends there.
    cursor = facet.parentObjectId ? String(facet.parentObjectId) : undefined
  }

  if (cursor) throw new Error(`the tree is deeper than ${MAX_ANCESTOR_HOPS} levels above this point`)
}

const createNode = async (event: ResolverEvent<CreateNodeArgs>) => {
  const member = await requireMember(event)
  const { kind, parentObjectId, title } = event.arguments
  assertTreeKind(kind)
  const content = event.arguments.content ?? ''
  // Only a file can be waiting for bytes; a directory has nothing to wait for.
  const unlisted = Boolean(event.arguments.unlisted) && kind === 'file'

  const workspace = await loadWorkspace()
  const objectId = newId()
  const revisionId = newId()
  const body = await storeBody(objectId, revisionId, content)
  const now = new Date().toISOString()
  const tags = mergeMachineTags(event.arguments.tags ?? [], member.memberId)
  const normalizedName = normalizeName(title)

  /*
   * Held in variables rather than built inline, so the refusal below can find
   * them by identity. `CancellationReasons` is positional and these two are the
   * conditions worth telling apart; `indexOf` answers where each one ended up
   * without anybody counting the actions around them, which is the kind of
   * count that goes stale the next time one is added.
   */
  const parent = parentCheck(parentObjectId)
  const tree = treeVersionCas(Number(workspace.treeVersion ?? 0))

  const items: NonNullable<TransactWriteCommandInput['TransactItems']> = [
    revisionItem({
      objectId,
      revisionId,
      ...body,
      contentBytes: utf8ByteLength(content),
      actorId: member.memberId,
      agent: agentOf(event),
      createdAt: now,
      // `orient` finds what somebody worked on through `byActor` on revisions,
      // so a pending file kept out of every object index would still arrive
      // there by way of its first revision. The revision stays — history
      // records that this was begun — it is simply not yet somebody's recent
      // work. The revision `completeUpload` writes carries the keys, which is
      // the moment there is something to show.
      unattributed: unlisted,
    }),
    {
      Put: {
        TableName: table('OBJECT_TABLE'),
        Item: {
          workspaceId: WORKSPACE_ID,
          objectId,
          kind,
          title,
          normalizedTitle: normalizedName,
          currentRevisionId: revisionId,
          snippet: snippetOf(content),
          createdByActorId: member.memberId,
          lastEditedByActorId: member.memberId,
          tags,
          createdAt: now,
          updatedAt: now,
          /*
           * Every key that puts this in front of somebody is withheld until the
           * bytes arrive — the change feed, the kind listing, the title index,
           * and on the facet below the directory listing. Hiding it from one of
           * them and not the others left an empty file in `list_changes` and in
           * `orient` for about a day, which is how long a reader had to wonder
           * about a file they could not open.
           *
           * The feed keys go too, and nothing puts them back. A creation the
           * feed never carried needs no deletion to balance it: the promise
           * that a reader who saw something appear will see it go is kept by
           * their never having seen it. What is announced is what committed.
           *
           * `pendingUntil` is when it stops being worth waiting for. Nothing
           * about this depends on whoever started the upload coming back:
           * `completeUpload` publishes it, and a sweep collects it if that
           * never happens.
           */
          ...(unlisted
            ? { pendingUntil: pendingDeadline(), pendingPk: pendingPk(WORKSPACE_ID) }
            : {
                wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID),
                wsUpdatedSk: wsUpdatedSk(now, objectId),
                kindUpdatedPk: kindUpdatedPk(WORKSPACE_ID, kind),
                kindUpdatedSk: kindUpdatedSk(now, objectId),
                kindTitlePk: kindTitlePk(WORKSPACE_ID, kind),
              }),
          __typename: 'Object',
        },
        ConditionExpression: 'attribute_not_exists(objectId)',
      },
    },
    {
      Put: {
        TableName: table('FILE_FACET_TABLE'),
        Item: {
          workspaceId: WORKSPACE_ID,
          objectId,
          parentObjectId,
          normalizedName,
          // Directories count their children; files carry no such attribute, and
          // requiring one would make every file deletion fail.
          ...(kind === 'directory' ? { childCount: 0 } : {}),
          /*
           * The keys of the directory listing, and the whole of what "shown"
           * means. Withheld when the caller says this node is not ready to be
           * seen — a file whose bytes are still on their way — because a node
           * that has to exist before an upload can be reserved against it would
           * otherwise be a file that can be seen and cannot be opened. This is
           * the same sparse-index trick `deleteNode` uses to take a tombstone
           * out of a listing, run the other way round.
           */
          ...(unlisted
            ? {}
            : {
                parentNamePk: parentNamePk(WORKSPACE_ID, parentObjectId),
                parentNameSk: parentNameSk(normalizedName, objectId),
              }),
          __typename: 'FileFacet',
        },
        ConditionExpression: 'attribute_not_exists(objectId)',
      },
    },
    parent,
    // The counter counts what is shown, which is what it guards: a directory
    // has to be empty before it can be deleted, and a node nobody can see is
    // not something a person is being stopped from tidying away.
    ...(unlisted ? [] : [childCountDelta(parentObjectId, 1)]),
    tree,
    ...bodyLiveActions(objectId, body, now),
    ...tagActions(objectId, now, [], tags),
  ]

  try {
    await sendFenced(items)
  } catch (error) {
    if (isConflict(error)) {
      /*
       * Which of them refused it, because they are not the same thing to know.
       *
       * One sentence used to cover three causes and said "the parent changed",
       * which is false for the common one. `treeVersion` is a single counter on
       * the `Workspace` row and every structural write commits against it, so
       * two `create_node` calls under *different* parents refuse each other —
       * measured: eight at once, one through and seven refused, every one of
       * them told its parent had changed when nothing about its parent had.
       * Somebody reading that goes to look at a directory that is exactly as
       * they left it, and the thing to do — send it again — is what the
       * sentence talks them out of.
       *
       * Read by position, like every other reading of `CancellationReasons`.
       * The parent is asked about first: a parent that is gone is a reason
       * retrying will not help, and it is the only one of the three that is
       * about what the caller asked for. An import hold shares the tree's
       * action and is already answered by `sendFenced`, so it cannot be what
       * reaches here.
       */
      const reasons =
        (error as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? []
      const refused = (action: unknown) =>
        reasons[items.indexOf(action as never)]?.Code === 'ConditionalCheckFailed'

      if (refused(parent)) {
        throw new Error('the parent is gone or is no longer a directory; re-read and retry')
      }
      if (refused(tree)) {
        throw new Error(
          'another change to the tree landed first; nothing was written — re-read and retry',
        )
      }
      // Neither condition was false, so this is DynamoDB refusing a
      // transaction that collided with another one: nothing was wrong with the
      // write, and sending it again is the whole of what it asks for.
      throw new Error('this write lost a race with another; nothing was written — re-read and retry')
    }
    throw error
  }

  await updateTagStats(client, tags, [], now, { objectId })
  await bumpTagPairs(client, [], tags, now, { objectId })
  console.log(
    JSON.stringify({
      event: 'node.created',
      objectId,
      kind,
      parentObjectId,
      unlisted,
      actorId: member.memberId,
    }),
  )
  return { objectId, revisionId, updatedAt: now }
}

/**
 * A rename touches the display name and its index key together.
 *
 * They are a value and the key derived from it; letting them drift means a file
 * that cannot be found by its own name.
 */
const renameNode = async (event: ResolverEvent<RenameNodeArgs>) => {
  const member = await requireMember(event)
  const { objectId, expectedRevisionId, title } = event.arguments
  refuseRoot(objectId, 'renamed')

  const current = await loadObject(objectId)
  const previous = await loadRevision(objectId, current.currentRevisionId)
  const snapshot = await currentSnapshot(objectId, current.kind, previous)
  const now = new Date().toISOString()
  const normalizedName = normalizeName(title)
  const before = await loadTags(objectId)
  const after = mergeMachineTags(
    before.filter((tag) => !tag.startsWith('userId:')),
    member.memberId,
  )

  const items: NonNullable<TransactWriteCommandInput['TransactItems']> = [
    {
      Update: {
        TableName: table('FILE_FACET_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        UpdateExpression: 'SET normalizedName = :name, parentNameSk = :sk',
        ExpressionAttributeValues: {
          ':name': normalizedName,
          ':sk': parentNameSk(normalizedName, objectId),
        },
      },
    },
  ]

  try {
    const written = await writeRevision({
      objectId,
      expectedRevisionId,
      kind: current.kind,
      title,
      /*
       * Read, not lifted off the item.
       *
       * A body over the inline limit is not in `content` at all — it is in the
       * bucket, and the item holds a key. Copying the attribute therefore
       * renamed a file and emptied it in the same write, silently, with the
       * revision that held the text still there and no longer current.
       * `deleteNode` has always read it properly; these two did not.
       *
       * `readBody` throws on a revision it cannot read rather than reading it as
       * empty, which is the difference between a rename that fails and one that
       * succeeds at losing the body.
       */
      content: await readBody(previous),
      /*
       * And what the old revision named, carried onto the new one.
       *
       * A revision with no snapshot says the file has no bytes — that is what
       * `getDownloadUrl` and `describeFile` both take it to mean — so a rename
       * left a file nobody could download and nobody could describe until
       * something uploaded to it again. The bytes never moved; only the
       * revision pointing at them stopped being current.
       *
       * For a file renamed before that was true, there is nothing on the
       * previous revision to carry, and `currentSnapshot` goes and finds it.
       * Writing it here is what makes the repair stick: the next rename has
       * something to copy and needs no recovery.
       */
      artifact: snapshot,
      actorId: member.memberId,
      agent: agentOf(event),
      beforeTags: before,
      afterTags: after,
      now,
      facet: items,
    })
    console.log(JSON.stringify({ event: 'node.renamed', objectId, actorId: member.memberId }))
    return written
  } catch (error) {
    if (isConflict(error)) throw new Error('conflict: this object changed since you loaded it')
    throw error
  }
}

const moveNode = async (event: ResolverEvent<MoveNodeArgs>) => {
  const member = await requireMember(event)
  const { objectId, expectedRevisionId, newParentObjectId } = event.arguments
  refuseRoot(objectId, 'moved')

  const current = await loadObject(objectId)
  const facet = await loadFacet(objectId)
  const oldParentObjectId = facet.parentObjectId ? String(facet.parentObjectId) : undefined
  if (!oldParentObjectId) throw new Error('this object has no parent and cannot be moved')
  if (oldParentObjectId === newParentObjectId) {
    // Both counters would address the same item, which TransactWriteItems
    // rejects. Refusing here says what happened; the transaction would not.
    throw new Error('this object is already in that directory')
  }
  /*
   * A file whose bytes have not arrived is not in a directory yet, and is not
   * moved out of one.
   *
   * The listing keys are the whole of what being in one means — `createNode`
   * withholds them, and the counter counts what carries them — so a move that
   * took one off the old parent's `childCount` discounted a child that was
   * never in it. That counter is what decides whether a directory may be
   * deleted, so the directory holding the ordinary file beside it became
   * deletable, and the ordinary file was left under a tombstone, reachable by
   * nothing that walks the tree. Setting `parentNamePk` on the way would also
   * have listed a file nobody could open, with `pendingUntil` still on the row.
   *
   * Refused rather than carried: the two parents' counters and the listing keys
   * would otherwise have to be left alone until `completeUpload`, and that call
   * publishes into whichever parent its own read found — so the move would have
   * to be a thing `completeUpload` could see, when it cannot see one and the
   * node it would move is in no listing any screen could offer. Nothing
   * reaches this with an unlisted node today; the refusal is what keeps that
   * true, and `complete the upload first` is an instruction the caller can act
   * on.
   *
   * `attribute_exists(parentNamePk)` on the facet update below is the same
   * decision made again inside the transaction, because `completeUpload` can
   * land between this read and that write. It only ever *adds* that key, so
   * the direction this read can be wrong in is the harmless one — a refusal
   * the caller clears by reading again — while the key going away under a
   * concurrent delete or purge is what the condition catches.
   */
  if (!facet.parentNamePk) {
    throw new Error(
      'this file is still waiting for its upload and is not in a directory yet; complete the' +
        ' upload, or delete it, before moving it',
    )
  }

  const workspace = await loadWorkspace()
  // Read the version, walk, then commit against that version: between the walk
  // and the write, the tree cannot have moved.
  await assertNotDescendant(objectId, newParentObjectId)

  const previous = await loadRevision(objectId, current.currentRevisionId)
  const snapshot = await currentSnapshot(objectId, current.kind, previous)
  const now = new Date().toISOString()
  const normalizedName = String(facet.normalizedName ?? normalizeName(current.title))
  const before = await loadTags(objectId)
  const after = mergeMachineTags(
    before.filter((tag) => !tag.startsWith('userId:')),
    member.memberId,
  )

  const structural: NonNullable<TransactWriteCommandInput['TransactItems']> = [
    {
      Update: {
        TableName: table('FILE_FACET_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        UpdateExpression: 'SET parentObjectId = :parent, parentNamePk = :pk, parentNameSk = :sk',
        // Listed when this commits, and not merely when it was read. The two
        // counters beside it are only right for a node the old parent counted;
        // the refusal above is the same question asked of a read, and this is
        // the one that decides.
        ConditionExpression: 'attribute_exists(parentNamePk)',
        ExpressionAttributeValues: {
          ':parent': newParentObjectId,
          ':pk': parentNamePk(WORKSPACE_ID, newParentObjectId),
          ':sk': parentNameSk(normalizedName, objectId),
        },
      },
    },
    parentCheck(newParentObjectId),
    childCountDelta(newParentObjectId, 1),
    childCountDelta(oldParentObjectId, -1),
    treeVersionCas(Number(workspace.treeVersion ?? 0)),
  ]

  try {
    const written = await writeRevision({
      objectId,
      expectedRevisionId,
      kind: current.kind,
      title: current.title,
      // Both for the same reasons as the rename above, recovery included: a
      // body in the bucket is not in `content`, and a revision without a
      // snapshot names no bytes. Moving a file is no more a reason to empty it
      // than renaming one is.
      content: await readBody(previous),
      artifact: snapshot,
      actorId: member.memberId,
      agent: agentOf(event),
      beforeTags: before,
      afterTags: after,
      now,
      facet: structural,
    })
    console.log(
      JSON.stringify({ event: 'node.moved', objectId, from: oldParentObjectId, to: newParentObjectId }),
    )
    return written
  } catch (error) {
    if (isConflict(error)) {
      throw new Error('the tree changed while this move was being prepared; re-read and retry')
    }
    throw error
  }
}

/**
 * Deleting a node leaves a tombstone and takes it out of its parent's listing.
 *
 * The listing keys live on the FileFacet, so stripping them is a FileFacet
 * update. Leaving them would keep a deleted file in its parent's directory —
 * exactly the failure the sparse-index scheme exists to prevent.
 */
const deleteNode = async (event: ResolverEvent<DeleteNodeArgs>) => {
  const member = await requireMember(event)
  const { objectId, expectedRevisionId } = event.arguments
  refuseRoot(objectId, 'deleted')

  const current = await loadObject(objectId)
  const facet = await loadFacet(objectId)
  const parentObjectId = facet.parentObjectId ? String(facet.parentObjectId) : undefined
  if (!parentObjectId) throw new Error('this object has no parent and cannot be deleted')

  const workspace = await loadWorkspace()
  const previous = await loadRevision(objectId, current.currentRevisionId)
  const at = new Date()
  const now = at.toISOString()
  const before = await loadTags(objectId)
  const cleanup = cleanupAfterDelete(objectId, before, now)

  const deleteRevisionId = newId()
  // The same placement `deleteObject` explains: a file's description can be
  // spilled to the bucket exactly as a note's body can, and `createNode` takes
  // content, so the deleting half needs the storing half.
  const body = await storeBody(objectId, deleteRevisionId, await readBody(previous))
  const items: NonNullable<TransactWriteCommandInput['TransactItems']> = [
    revisionItem({
      objectId,
      revisionId: deleteRevisionId,
      parentRevisionId: current.currentRevisionId,
      ...body,
      contentBytes: Number(previous?.contentBytes ?? 0),
      actorId: member.memberId,
      agent: agentOf(event),
      createdAt: now,
    }),
    {
      Update: {
        TableName: table('OBJECT_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        UpdateExpression:
          'SET deletedAt = :now, updatedAt = :now, currentRevisionId = :rev,' +
          ' lastEditedByActorId = :actor, wsUpdatedSk = :wsSk, tags = :tags' +
          // `pendingUntil` and its partition among them, and `REMOVE` on what is
          // not there is a no-op, so an ordinary file pays nothing for it. A
          // file deleted while it was still being waited for is settled: the
          // deadline has stopped meaning anything. Left on the row it stayed in
          // `byPending`, where the sweep reads oldest-deadline-first and its
          // burial is conditioned on `attribute_not_exists(deletedAt)` — so such
          // a row fails every run, for ever, and the failure is read as "settled
          // elsewhere". Two hundred of them fill the page the sweep takes, and no
          // genuinely abandoned upload behind them is ever buried. `completeUpload`
          // and that sweep were the only two that took these off; now every exit
          // from the pending state does.
          ' REMOVE kindUpdatedPk, kindUpdatedSk, kindTitlePk, pendingUntil, pendingPk',
        // The fence too: a purge already tombstones, so a delete arriving after
        // one would write a second tombstone revision — content the purge's
        // worker has no reason to look for again.
        ConditionExpression:
          'currentRevisionId = :expected AND attribute_not_exists(deletedAt)' +
          ' AND attribute_not_exists(purgeState)',
        ExpressionAttributeValues: {
          ':now': now,
          // The tombstone is a revision like any other, and the object has to
          // point at it: leaving `currentRevisionId` behind would make the
          // deletion invisible to anything that reads the current revision.
          ':rev': deleteRevisionId,
          ':actor': member.memberId,
          ':wsSk': wsUpdatedSk(now, objectId),
          ':expected': expectedRevisionId,
          ':tags': [],
        },
      },
    },
    {
      Update: {
        TableName: table('FILE_FACET_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        UpdateExpression: 'REMOVE parentNamePk, parentNameSk',
        // A directory has to be empty. `byParentName` is a GSI and cannot be
        // read consistently, so querying it for zero children proves nothing;
        // the counter, maintained in these same transactions, does.
        ...(current.kind === 'directory'
          ? {
              ConditionExpression: 'childCount = :zero',
              ExpressionAttributeValues: { ':zero': 0 },
            }
          : {}),
      },
    },
    // Only what was counted is discounted. A node created for an upload that
    // never arrived was never in its parent's listing and never in the count,
    // and taking one off for it would make the counter say a directory holds
    // fewer children than it does — which is the number that decides whether it
    // may be deleted.
    ...(facet.parentNamePk ? [childCountDelta(parentObjectId, -1)] : []),
    treeVersionCas(Number(workspace.treeVersion ?? 0)),
    // After `treeVersionCas`, where `createNode` puts it too. The fence reads
    // this transaction by position — `treeVersionCas` already names the
    // `Workspace` row, so that is the index `refusedByImport` is given — and
    // an action added ahead of it would move it.
    ...bodyLiveActions(objectId, body, now),
    ...tagActions(objectId, now, before, []),
    cleanup.action,
  ]

  try {
    await sendFenced(items)
  } catch (error) {
    if (isConflict(error)) {
      throw new Error(
        current.kind === 'directory'
          ? 'this directory is not empty, or the tree changed while this was being prepared'
          : 'conflict: this object changed since you loaded it',
      )
    }
    throw error
  }

  await startCleanup(cleanup, objectId, 'vocabulary', at)
  console.log(JSON.stringify({ event: 'node.deleted', objectId, kind: current.kind, actorId: member.memberId }))
  return { objectId, revisionId: deleteRevisionId, updatedAt: now }
}

type PurgeArgs = { objectId: string }

/**
 * Who may ask for content to be destroyed, decided from the request itself.
 *
 * `event.identity.sub` and nothing else. There is no `actorId` argument on this
 * mutation to fall back to, and that absence is the design: an IAM-signed call
 * carries no `sub`, so an agent is refused even when the key it presents
 * belongs to the creator or to an admin. It makes the caller a fact about the
 * request rather than a claim inside it, which is what destroying content
 * needs — an agent should not be able to be talked into it.
 *
 * The same shape `requireAdmin` has in `members/handler.ts`, and deliberately
 * not the shape `actorOf` has here.
 */
const purgeCaller = async (event: ResolverEvent<PurgeArgs>): Promise<Member> => {
  const memberId = event.identity?.sub
  if (!memberId) {
    console.log(JSON.stringify({ event: 'purge.refused', reason: 'no-subject' }))
    throw new Error('a purge is asked for by a person; an agent cannot request one')
  }
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('MEMBER_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, memberId },
      ConsistentRead: true,
    }),
  )
  if (!Item || Item.status !== 'active') {
    console.log(JSON.stringify({ event: 'purge.refused', reason: 'not-a-member', memberId }))
    throw new Error('not an active member of this workspace')
  }
  return { memberId, role: String(Item.role), status: String(Item.status) }
}

/**
 * That content was destroyed, written by the transaction that destroyed it.
 *
 * The one act here that takes something out of history rather than adding to
 * it, so the record of it is what keeps "the past cannot be quietly rewritten"
 * true. It is an action of the same transaction for the reason the cleanup job
 * is: a record written a moment later is a record that is not written at all
 * whenever the moment does not arrive.
 */
const purgeAuditItem = (args: {
  actorId: string
  objectId: string
  jobId: string
  occurredAt: string
}): NonNullable<TransactWriteCommandInput['TransactItems']>[number] => {
  const eventId = newId()
  return {
    Put: {
      TableName: table('AUDIT_EVENT_TABLE'),
      Item: {
        workspaceId: WORKSPACE_ID,
        eventSk: `${args.occurredAt}#${eventId}`,
        eventId,
        occurredAt: args.occurredAt,
        // Never from an argument — the caller's own subject, resolved above.
        actorId: args.actorId,
        action: 'purge',
        objectId: args.objectId,
        jobId: args.jobId,
        __typename: 'AuditEvent',
      },
      ConditionExpression: 'attribute_not_exists(eventSk)',
    },
  }
}

/**
 * What a purge refused by a transfer hold says, naming the way out.
 *
 * Worded apart from every other refusal on purpose: nothing in it says the file
 * changed, because nothing did, and asking again will be refused again for as
 * long as the hold stands.
 */
const transferHeldMessage = (held: HeldTransfer): string => {
  const kind = held.transferKind ?? 'unknown'
  const phase = held.transferPhase ?? 'unknown'
  const release =
    held.transferKind === 'export'
      ? `invoke the export's delete for ${held.transferId}, which removes its archive from the` +
        ' bucket and releases the hold'
      : held.transferKind === 'import'
        ? `let import ${held.transferId} run to completion, which removes its archive from the` +
          ' bucket and releases the hold'
        : 'finish or remove that transfer to release the hold'
  return (
    `purge is held by a workspace transfer: ${kind} ${held.transferId} (phase ${phase}) keeps a` +
    ' copy of this workspace in the bucket, and a purge now would leave that copy behind. To' +
    ` purge, ${release}`
  )
}

/**
 * Everything a purge destroys that is bounded, in one transaction.
 *
 * The bound is the tag limit: forty tags is forty `ObjectTag` rows, and with
 * the revision, the object, the facet, the parent's counter, the tree version,
 * the audit row and the job that is forty-seven actions against a hundred — the
 * tree version's update also carries the transfer hold. The tombstone branch
 * writes no revision, touches no counter and no tree version, and checks the
 * hold on its own, so its ceiling is forty-five — and its real worst case is
 * five, because the delete took the tag rows already and `before` comes back
 * empty. What
 * has no bound — every S3 version of every artifact every revision ever named,
 * the revisions themselves, seven hundred and eighty tag pairs — is the job's,
 * and the job is written here so that the request cannot succeed without it.
 *
 * **Why any of it is here rather than all of it in the worker.** `listChanges`
 * answers from the object row: `title`, `snippet` and the tag cache, without
 * reading a revision. Leaving those for a worker leaves them readable for as
 * long as the worker takes, and the feed keys that make them readable are ones
 * this deliberately keeps. So the request is what makes the content
 * unreachable, and the worker is what makes it gone.
 */
const purgeObject = async (event: ResolverEvent<PurgeArgs>) => {
  /*
   * The outer of two refusals: whether this deployment's *code* can finish one.
   *
   * Before anything is read and long before anything is written, because what a
   * half-done purge leaves behind is not a failed request — it is a committed
   * one with no second half. The title and the tags are gone, the job never
   * closes, every S3 version stays in the bucket, and that object's tags stay
   * withheld from the vocabulary for ever. `PURGE_ENABLED` says whether the
   * worker that carries one out exists, and the change that lands it flips it.
   */
  if (!PURGE_ENABLED) {
    console.log(JSON.stringify({ event: 'purge.refused', reason: 'not-enabled' }))
    throw new Error(
      'purge is not enabled in this deployment: the worker that carries one out has not been' +
        ' deployed, and a request without it would destroy what a reader can see and leave the' +
        ' bytes in place for ever',
    )
  }

  const member = await purgeCaller(event)
  const { objectId } = event.arguments
  refuseRoot(objectId, 'purged')

  // Not `loadObject`: that one refuses a tombstone, and a tombstone is one of
  // the two states a purge is asked for from.
  const { Item } = await client.send(
    new GetCommand({
      TableName: table('OBJECT_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  if (!Item) throw new Error('object not found')
  const current = Item as ObjectRow & { purgeState?: string }

  if (current.kind !== 'file') {
    // Everything below is file-shaped: the facet's artifact fields, the tree
    // actions, the bytes the job will walk. A note or a task is deleted with
    // `deleteObject`, and giving them a second, half-applicable path here would
    // promise a destruction this does not perform.
    throw new Error('only a file can be purged')
  }

  /*
   * The second axis, and the only place in this system where who you are
   * decides what may be done to data.
   *
   * Whoever placed it, or an admin. Admin alone would not be "each person can
   * destroy their own mistake" but "any admin can destroy anybody's file", and
   * the common case is the person who pasted a secret a minute ago — routing
   * that through somebody else only makes the mistake live longer. The admin
   * stays because the creator may have left.
   */
  if (current.createdByActorId !== member.memberId && member.role !== 'admin') {
    console.log(
      JSON.stringify({ event: 'purge.refused', reason: 'not-creator-or-admin', objectId, memberId: member.memberId }),
    )
    throw new Error('a purge is for whoever placed this file, or for an administrator')
  }

  /*
   * The inner of the two: whether this deployment's *data* can be purged.
   *
   * `ObjectBlob` arrived after bytes had already been written, so a file stored
   * before it names nothing at all. The worker walks that relation with a
   * strongly consistent query, reads zero, and completes with every version of
   * every artifact still in the bucket — a purge that reported success and
   * destroyed none of the bytes. The backfill is what gives those keys their
   * rows, and its flag has to have stood long enough for them to be readable
   * everywhere the worker will look: the same question the daily sweep asks
   * before it deletes on an absence, answered in `shared/backfill.ts` so the
   * two cannot come to different conclusions about one deployment.
   *
   * Said separately from the switch above on purpose. One is about code that
   * does not exist yet and the other about data that has not caught up, and
   * whoever flips the switch and is refused anyway has to be told which.
   */
  const finishedAt = await backfillFinishedAt(client, table('BACKFILL_STATE_TABLE'))
  if (!backfillHasSettled(finishedAt, new Date(Date.now() - SWEEP_GRACE_MS).toISOString())) {
    console.log(
      JSON.stringify({ event: 'purge.refused', reason: 'backfill-unsettled', objectId, finishedAt }),
    )
    throw new Error(
      'purge cannot run until the ObjectBlob backfill has finished and settled: a file stored' +
        ' before those rows existed would be purged with its bytes left in the bucket',
    )
  }

  /*
   * What is already outstanding for this object, read from the one partition
   * that can prove there is nothing.
   *
   * Two questions at once. A purge already requested must not make a second job
   * — two jobs over one object would each hold a copy of what the other is
   * destroying — so a repeat answers with the first one. And a delete whose
   * vocabulary job is still open is the case where the tag strings are in that
   * job's copy and in `TagStat`'s keys with nothing else naming them, so the
   * purge has to take that job over rather than start beside it.
   */
  const deleted = Boolean(current.deletedAt)
  const open = await openCleanupJobs(client)
  /*
   * Whole, but only where being whole decides anything.
   *
   * The listing gives up past a thousand open jobs and says so, and swallowing
   * that would be the mistake #46 found in `list_tags`. Refusing every purge on
   * it is the opposite mistake: purge is what somebody reaches for a minute
   * after pasting a secret, and a backlog of cleanup jobs is exactly when they
   * are most likely to need it.
   *
   * Only the tombstone branch turns on the answer. There the delete has already
   * taken the tag rows, so its `vocabulary` job is the last thing holding the
   * strings — missing it because the listing was cut short leaves them in
   * `TagStat`'s keys with nothing left that names them. A live file carries its
   * own tags into the job this request writes, and a second request is refused
   * by `attribute_not_exists(purgeState)` in the transaction rather than by
   * this listing; a repeat that cannot find its job answers with no id, which
   * is the same answer it gives for a job that has finished.
   */
  if (deleted && !open.complete) {
    throw new Error('the open cleanup jobs could not be read whole; try again shortly')
  }
  const outstanding = open.jobs.filter((job) => job.objectId === objectId)
  const openPurge = outstanding.find((job) => job.kind === 'purge')

  if (current.purgeState) {
    // Asking twice is not an error — the first answer may never have arrived.
    // The job may also have finished and taken its row with it, which is why
    // the id is allowed to be absent rather than invented.
    console.log(JSON.stringify({ event: 'purge.repeated', objectId, jobId: openPurge?.jobId }))
    return {
      objectId,
      jobId: openPurge?.jobId,
      requestedAt: current.updatedAt,
      alreadyRequested: true,
    }
  }

  const at = new Date()
  const now = at.toISOString()
  const before = await loadTags(objectId)

  /*
   * The job, one way or the other.
   *
   * A live file's tags are being deleted by this very transaction, so the job
   * has to carry them: afterwards nothing in the workspace could say which
   * counts became wrong. An already-deleted file's delete did that already, and
   * carried the same list into a `vocabulary` job — so if that job is still
   * open, taking it over is how the strings reach the purge at all. "Deleted,
   * therefore no vocabulary work" only holds while every delete's job succeeds,
   * and a resumable job that failed and stayed open is the ordinary case it was
   * made resumable for.
   *
   * Taking it over evicts whoever holds it: the lease it was read with is the
   * condition, and the update removes it. A worker still applying chunks then
   * fails its next one — `applyChunk` conditions on `leaseOwner = :me` — and,
   * more to the point, fails the delete that would have ended the job and taken
   * the purge's own row with it. Its finished chunks are kept, because
   * `processed` is a position in a list this does not change.
   */
  const inherited = deleted ? outstanding.find((job) => job.kind === 'vocabulary') : undefined
  const jobId = inherited?.jobId ?? newId()
  const notBefore = new Date(at.getTime() + PURGE_SETTLE_MS).toISOString()

  const jobAction: NonNullable<TransactWriteCommandInput['TransactItems']>[number] = inherited
    ? {
        Update: {
          TableName: table('CLEANUP_JOB_TABLE'),
          Key: { jobPk: cleanupOpenPk(WORKSPACE_ID), jobId: inherited.jobId },
          UpdateExpression:
            'SET kind = :purge, notBefore = :notBefore, requestedByActorId = :actor,' +
            ' updatedAt = :now REMOVE leaseOwner, leaseUntil',
          ConditionExpression:
            'attribute_exists(jobId) AND kind = :vocabulary AND #processed = :processed AND ' +
            (inherited.leaseUntil ? 'leaseUntil = :lease' : 'attribute_not_exists(leaseUntil)'),
          ExpressionAttributeNames: { '#processed': 'processed' },
          ExpressionAttributeValues: {
            ':purge': 'purge',
            ':vocabulary': 'vocabulary',
            ':processed': inherited.processed,
            ':notBefore': notBefore,
            ':actor': member.memberId,
            ':now': now,
            ...(inherited.leaseUntil ? { ':lease': inherited.leaseUntil } : {}),
          },
        },
      }
    : {
        ...(cleanupJobItem({ jobId, objectId, kind: 'purge', tags: deleted ? [] : before, now }) as {
          Put: { TableName: string; Item: Record<string, unknown>; ConditionExpression: string }
        }),
      }
  if ('Put' in jobAction && jobAction.Put) {
    // The clock the last phase waits on, fixed when the fence goes up rather
    // than worked out later from what a worker happens to see; and whoever
    // asked, because the worker runs long after they have gone and every
    // revision it redacts has to be able to say who took its content away.
    jobAction.Put.Item = { ...jobAction.Put.Item, notBefore, requestedByActorId: member.memberId }
  }

  /*
   * Everything the object row still answers with, taken off it.
   *
   * `title` is replaced rather than dropped: it is required on `Object` and on
   * `ObjectSummary`, and making it nullable would break the contract for every
   * reader to spare these few rows. `snippet` is a copy of the body that
   * `listChanges` returns without reading a revision, `tags` is the feed's copy
   * of the tag rows this transaction deletes, and `kindTitlePk` with
   * `normalizedTitle` are the title index — a sparse key, so removing it is
   * what takes the row out of the index rather than leaving a reader to filter.
   */
  const strip =
    'SET title = :purged, purgeState = :state, updatedAt = :now, lastEditedByActorId = :actor,' +
    ' wsUpdatedSk = :wsSk, tags = :tags' +
    (deleted ? '' : ', deletedAt = :now, currentRevisionId = :rev') +
    // `pendingUntil` and `pendingPk` too, on either branch: a purge is the last
    // thing that will ever happen to this row, so a deadline it still carried
    // would sit in `byPending` failing the burial sweep's condition for ever —
    // the same thing `deleteNode` was leaving behind, and the delete that comes
    // before a tombstone purge is the path that put it there.
    ' REMOVE normalizedTitle, snippet, kindTitlePk, kindUpdatedPk, kindUpdatedSk,' +
    ' pendingUntil, pendingPk'

  const purgeRevisionId = newId()
  const workspace = deleted ? undefined : await loadWorkspace()
  const facet = await loadFacet(objectId)
  const parentObjectId = facet.parentObjectId ? String(facet.parentObjectId) : undefined
  if (!deleted && !parentObjectId) {
    throw new Error('this object has no parent and cannot be purged')
  }

  const items: NonNullable<TransactWriteCommandInput['TransactItems']> = [
    /*
     * The transfer hold, first, on either branch.
     *
     * An export or import that holds the workspace has a copy of this file's
     * bytes under a prefix the worker never walks, so a purge that ran now
     * would report the bytes destroyed and leave that copy. Conditioned here
     * rather than read at the door, because the hold is taken by a conditional
     * update on this same row: whichever of the two commits first, the other
     * sees it.
     *
     * One action per branch, because a transaction cannot name one item twice.
     * A live file already moves `treeVersion`, so the hold joins that
     * condition; a tombstone does not touch the tree, so it gets a
     * `ConditionCheck` of its own. Index 0 on both, so the refusal below can
     * say it was this row by position, and the row comes back with it.
     */
    deleted
      ? {
          ConditionCheck: {
            TableName: table('WORKSPACE_TABLE'),
            Key: { workspaceId: WORKSPACE_ID },
            ConditionExpression: 'attribute_not_exists(transferId)',
            ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
          },
        }
      : treeVersionCas(Number(workspace!.treeVersion ?? 0), { unheld: true }),
    /*
     * A live file is tombstoned by this transaction, and an already-deleted one
     * is not touched by the tree at all.
     *
     * `deleteNode`'s object update requires `attribute_not_exists(deletedAt)`
     * and always takes one off the parent's `childCount`. Doing that to a file
     * that is already a tombstone either fails the transaction or, with the
     * condition dropped, discounts the same child twice — and that counter is
     * what decides whether the parent may ever be deleted. So the tree, the
     * listing, the counter and `treeVersion` belong to the live branch only.
     *
     * The tombstone revision is written empty. `deleteNode` copies the previous
     * body onto the revision it writes, which here would only be one more copy
     * of what is being destroyed; what the purge happened is recorded by the
     * audit row instead.
     */
    ...(deleted
      ? []
      : [
          revisionItem({
            objectId,
            revisionId: purgeRevisionId,
            parentRevisionId: current.currentRevisionId,
            content: '',
            contentBytes: 0,
            actorId: member.memberId,
            createdAt: now,
          }),
        ]),
    {
      Update: {
        TableName: table('OBJECT_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        UpdateExpression: strip,
        /*
         * The revision this destruction was built from, held to.
         *
         * A caller passes no `expectedRevisionId` and should not have to: a
         * purge's unit is the object with all of its revisions, so "destroy
         * this version and not the one after it" is not a thing to ask for.
         * That is about *which* revisions go, and it is not what this
         * condition is about. This one is about the list of actions beside it
         * still describing the object: the `ObjectTag` deletes and the job's
         * copy of the tags were both built from a read, and a write that lands
         * between that read and this transaction leaves a row nothing deletes
         * and a tag no job will ever correct.
         *
         * `treeVersion` does not cover it. `describeFile` writes a revision
         * and can add the writer's `userId:` tag without touching the tree, so
         * an ordinary member's ordinary write grows the tag set of a file they
         * did not place — and that tag is exactly the one that would survive.
         *
         * A conflict refuses rather than rebuilding. Retrying inside would put
         * unbounded destruction work against an active writer, and a purge is
         * a person's deliberate act: asking again is something they can do.
         *
         * The rest is the state this branch was chosen for, and that the fence
         * is not already up — re-sending answers with the first job rather
         * than writing a second.
         */
        ConditionExpression:
          (deleted ? 'attribute_exists(deletedAt)' : 'attribute_not_exists(deletedAt)') +
          ' AND attribute_not_exists(purgeState) AND currentRevisionId = :expected',
        ExpressionAttributeValues: {
          ':purged': PURGED_TITLE,
          ':state': PURGE_STATE_REQUESTED,
          ':now': now,
          ':actor': member.memberId,
          ':wsSk': wsUpdatedSk(now, objectId),
          ':tags': [],
          ':expected': current.currentRevisionId,
          ...(deleted ? {} : { ':rev': purgeRevisionId }),
        },
      },
    },
    {
      Update: {
        TableName: table('FILE_FACET_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        // The file name is content too — `normalizedName` is what a directory
        // listing sorts and searches by — and the three artifact fields are
        // what the facet says the current bytes are. The listing keys are
        // already gone on a tombstone, and `REMOVE` on what is not there is a
        // no-op, so one expression serves both branches.
        UpdateExpression:
          'REMOVE parentNamePk, parentNameSk, currentArtifactId, size, declaredMimeType,' +
          ' normalizedName',
      },
    },
    // Only what was counted is discounted, exactly as `deleteNode` has it: a
    // file made for an upload that never arrived was never in the listing and
    // never in the count.
    ...(!deleted && facet.parentNamePk && parentObjectId
      ? [childCountDelta(parentObjectId, -1)]
      : []),
    /*
     * The tag rows themselves, because a tag is any string a caller chose.
     *
     * A file name or the secret itself goes in one as easily as `topic:`
     * does, which is the same reason the title goes. Bounded by
     * `MAX_TAGS_PER_OBJECT`, which is what keeps this transaction inside its
     * hundred actions.
     */
    ...tagActions(objectId, now, before, []),
    purgeAuditItem({ actorId: member.memberId, objectId, jobId, occurredAt: now }),
    jobAction,
  ]

  try {
    /*
     * Sent unfenced, and it is the one write that is.
     *
     * A purge refuses under *any* hold, an import's included, and it says so in
     * its own words below — naming the transfer, its phase and how to release
     * it. Putting the import fence in front of that would answer a purge with
     * the sentence meant for an ordinary write and lose the one refusal a
     * person can act on.
     */
    await client.send(new TransactWriteCommand({ TransactItems: items }))
  } catch (error) {
    /*
     * A hold, told apart from a moved tree by the row that refused.
     *
     * On a live file both are the same condition on the same action, so the
     * position alone cannot separate them — the row as it stood when the
     * condition failed can, and it arrives in the same answer. Reading it again
     * afterwards would not do: the hold may have been released, or taken, in
     * between. When both hold at once the hold is what is said, because it
     * lasts until somebody acts on it and the moved tree is gone on the next
     * attempt.
     */
    if (cancelledGuard(error, 1) === 0) {
      const reasons = (error as { CancellationReasons?: { Item?: unknown }[] }).CancellationReasons
      const held = heldTransfer(reasons?.[0]?.Item)
      if (held) {
        console.log(
          JSON.stringify({
            event: 'purge.refused',
            reason: 'transfer-held',
            objectId,
            transferId: held.transferId,
            transferKind: held.transferKind,
            transferPhase: held.transferPhase,
            transferSince: held.transferSince,
          }),
        )
        throw new Error(transferHeldMessage(held))
      }
    }
    if (isConflict(error)) {
      throw new Error('this file changed while the purge was being prepared; read it again and retry')
    }
    throw error
  }

  console.log(
    JSON.stringify({
      event: 'object.purge_requested',
      objectId,
      jobId,
      inherited: Boolean(inherited),
      wasDeleted: deleted,
      tags: before.length,
      actorId: member.memberId,
    }),
  )

  /*
   * And the job starts here rather than at the top of the next hour.
   *
   * The vocabulary correction is what cannot wait. Until it runs, the tag
   * strings this purge exists to destroy are still in `TagStat`'s and
   * `TagPair`'s keys — and every reader of the vocabulary withholds the tags of
   * an open job whatever its kind, so a tag this file shared with live objects
   * is missing from `list_tags`, `orient` and `review_vocabulary` for as long
   * as the job is open. An hour of both, for work the delete path already does
   * inside its own request.
   *
   * It will not finish. `notBefore` is the fence plus the longest reservation,
   * so the most this reaches is the wait at `verify`, and on a large file it
   * spends its budget somewhere before that. Either way the job stays open with
   * its phase and its place written down, which is what the sweep is for — and
   * a failure here is logged rather than raised, because the transaction above
   * has committed and the purge has happened.
   */
  await startCleanup({ jobId }, objectId, 'purge', at)

  return { objectId, jobId, requestedAt: now, alreadyRequested: false }
}

/**
 * What is directly inside a directory, by display name.
 *
 * Names are not unique here, so every row pairs a name with the id that is the
 * actual identity — nothing addresses a node by path.
 */
const listDirectory = async (event: ResolverEvent<ListDirectoryArgs>) => {
  await requireMember(event)
  const { parentObjectId } = event.arguments
  const limit = Math.min(event.arguments.limit ?? 50, DRIVE_PAGE_SIZE)

  const ref = await workspaceRef()
  const opened = openCursor(ref, event.arguments.cursor)
  const startKey = opened.kind === 'ours' ? (opened.k as Record<string, unknown>) : undefined

  const { Items, LastEvaluatedKey } = await client.send(
    new QueryCommand({
      TableName: table('FILE_FACET_TABLE'),
      IndexName: 'byParentName',
      KeyConditionExpression: 'parentNamePk = :pk',
      ExpressionAttributeValues: { ':pk': parentNamePk(WORKSPACE_ID, parentObjectId) },
      Limit: limit,
      ExclusiveStartKey: startKey,
    }),
  )

  const objectIds = (Items ?? []).map((item) => String(item.objectId))
  const objects = objectIds.length > 0 ? await batchGetObjects(objectIds) : []
  const byId = new Map(objects.map((object) => [String(object.objectId), object]))

  return {
    items: objectIds
      .map((objectId) => byId.get(objectId))
      .filter((object): object is Record<string, unknown> => Boolean(object) && !object?.deletedAt)
      .map((object) => ({
        objectId: String(object.objectId),
        kind: String(object.kind),
        title: String(object.title),
        currentRevisionId: String(object.currentRevisionId),
        updatedAt: String(object.updatedAt),
        tags: (object.tags ?? []) as string[],
      })),
    cursor: LastEvaluatedKey ? sealCursor(ref, LastEvaluatedKey) : undefined,
  }
}

/** What the page fields are given from here: the client, who is calling, and the ref. */
const pageDeps: PageResolverDeps = {
  client,
  requireMember: (event) => requireMember(event as ResolverEvent<unknown>),
  actorOf: (event) => actorOf(event as ResolverEvent<unknown>),
  agentOf: (event) => agentOf(event as ResolverEvent<unknown>),
  workspaceRef,
}

/**
 * Which resolver answers which field. Everything above it, and nothing else.
 */
const route = async (event: ResolverEvent<never>): Promise<unknown> => {
  switch (event.fieldName) {
    case 'createObject':
      return createObject(event as unknown as ResolverEvent<CreateArgs>)
    case 'updateObject':
      return updateObject(event as unknown as ResolverEvent<UpdateArgs>)
    case 'deleteObject':
      return deleteObject(event as unknown as ResolverEvent<DeleteArgs>)
    case 'createNode':
      return createNode(event as unknown as ResolverEvent<CreateNodeArgs>)
    case 'renameNode':
      return renameNode(event as unknown as ResolverEvent<RenameNodeArgs>)
    case 'moveNode':
      return moveNode(event as unknown as ResolverEvent<MoveNodeArgs>)
    case 'deleteNode':
      return deleteNode(event as unknown as ResolverEvent<DeleteNodeArgs>)
    case 'purgeObject':
      return purgeObject(event as unknown as ResolverEvent<PurgeArgs>)
    case 'listDirectory':
      return listDirectory(event as unknown as ResolverEvent<ListDirectoryArgs>)
    case 'findContext':
      return findContext(event as unknown as ResolverEvent<ContextArgs>)
    case 'recordFinding':
      return recordFinding(event as unknown as ResolverEvent<FindingArgs>)
    case 'listTags':
      return listTags(event as unknown as ResolverEvent<TagsArgs>)
    case 'reviewVocabulary':
      return reviewVocabulary(event as unknown as ResolverEvent<{ limit?: number | null }>)
    case 'retag':
      return retag(event as unknown as ResolverEvent<RetagArgs>)
    case 'capture':
      return capture(event as unknown as ResolverEvent<CaptureArgs>)
    case 'claimTask':
      return transitionTask(event as unknown as ResolverEvent<TaskActionArgs>, {
        status: 'next',
        address: 'self',
        requireClaimable: true,
        line: (actor) => `Taken by ${actor}`,
      })
    case 'completeTask':
      return transitionTask(event as unknown as ResolverEvent<TaskActionArgs>, COMPLETE_TASK)
    case 'clarifyTask':
      return clarifyTask(event as unknown as ResolverEvent<ClarifyArgs>)
    case 'blockTask':
      return transitionTask(event as unknown as ResolverEvent<TaskActionArgs>, {
        status: 'waiting',
        // Handing it to whoever can unblock it — an agent escalating to a person
        // is exactly this call.
        address: 'argument',
        // And the other half of what "waiting" means, which this call could not
        // say until now: `address` takes the person, and this takes the event.
        // A task waiting on something no member can be asked about — a release,
        // a reply from outside, a date — used to have to put that in `waitingOn`
        // and invent a member to hold it.
        acceptsUntil: true,
        // And not out of `done`, for the reason the other two refuse it: a
        // finished task has already recorded what came of it, and this would
        // quietly make it unfinished again — while addressing it to somebody
        // who was never asked anything.
        refuseFrom: ['done'],
        line: (actor) => `Blocked, raised by ${actor}`,
      })
    case 'putFile':
      return putFile(event as unknown as ResolverEvent<PutFileArgs>)
    case 'describeFile':
      return describeFile(event as unknown as ResolverEvent<DescribeFileArgs>)
    case 'listTasksByTag':
      return listTasksByTag(event as unknown as ResolverEvent<TaggedTasksArgs>)
    case 'saveGuide':
      return saveGuide(event as unknown as ResolverEvent<GuideArgs>)
    case 'listRevisions':
      return listRevisions(event as unknown as ResolverEvent<HistoryArgs>)
    case 'orient':
      return orient(event as unknown as ResolverEvent<OrientArgs>)
    case 'listTasks':
      return listTasks(event as unknown as ResolverEvent<TasksArgs>)
    case 'listChanges':
      return listChanges(event as unknown as ResolverEvent<ChangesArgs>)
    case 'recordProgress':
      return recordProgress(event as unknown as ResolverEvent<ProgressArgs>)
    case 'listObjectsByKind':
      return listObjects(event as unknown as ResolverEvent<ListArgs>)
    case 'searchTitles':
      return searchTitles(event as unknown as ResolverEvent<SearchTitlesArgs>)
    case 'readObject':
      return getObject(event as unknown as ResolverEvent<GetArgs>)
    default:
      // The page fields (#123 stage 2a) live in a module of their own, and are
      // handed over as a set rather than one case each.
      if (isPageField(event.fieldName)) return resolvePageField(pageDeps, event)
      throw new Error(`unsupported field ${event.fieldName}`)
  }
}

/**
 * The resolver, plus the news, for the fields that carry it.
 *
 * Here rather than inside each of the eleven, for two reasons. One door means
 * the list in `decisions.ts` is what decides, rather than eleven separate acts
 * of remembering — the shape this repository keeps getting wrong. And it means
 * the block is assembled only for a call that arrived as one of these fields:
 * `createObject` is also reached from inside `putFile`, `saveGuide` and the
 * work log, and none of those should pay four reads for news nobody asked for.
 *
 * After the work, always. Whatever this adds must not be able to take away the
 * answer it is added to, and the only way to hold to that is to have nothing to
 * add until the answer exists.
 */
export const handler = async (
  event: ResolverEvent<never>,
  /**
   * The invocation's own clock, where the platform provides one.
   *
   * Optional because a test drives this directly and because nothing above it
   * depends on it: with no clock the deadline is the constant, which is what it
   * was before this existed.
   */
  context?: { getRemainingTimeInMillis?: () => number },
) => {
  const answer = await route(event)
  const pages = carriesPageLately(event.fieldName)
  if (!carriesLately(event.fieldName) && !pages) return answer
  // Not for a person at a screen. They have `/search`, the notes and tasks
  // screens and `/files` — this information presented properly, whenever they
  // want it — so the block is a field their page never renders and the reads
  // behind it are spent on nothing.
  if (!latelyReachesCaller(event.identity)) return answer
  // And not for a caller that has said it has no time for this. The MCP layer
  // keeps the clock for a whole invocation and sends `withLately: false` when
  // what is left will not pay for the rest of a batch — and this is where that
  // decision stops the reads rather than merely hiding their result.
  //
  // An argument, because an argument is what arrives. The mapping template the
  // `@function` transformer generates carries `typeName`, `fieldName`,
  // `arguments`, `identity`, `source`, `request` and `prev`, and nothing else.
  if (!wantsLately(event.arguments)) return answer
  // The smaller of the constant and what this invocation actually has left.
  // None left is not a short deadline, it is no fetch: the write has committed
  // and the reply is what the remaining time is for.
  const ms = latelyDeadline({
    msLeft: context?.getRemainingTimeInMillis?.() ?? Number.POSITIVE_INFINITY,
    cap: LATELY_DEADLINE_MS,
    reserve: LATELY_RESOLVER_RESERVE_MS,
  })
  if (ms <= 0) return answer
  return {
    ...(answer as Record<string, unknown>),
    ...(await (pages
      ? latelyFor(event.fieldName, ms, (where) => pageLatelyBlock(client, where))
      : latelyFor(event.fieldName, ms))),
  }
}
