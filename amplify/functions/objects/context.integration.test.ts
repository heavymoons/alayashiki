import {
  DynamoDBDocumentClient,
  BatchWriteCommand,
  GetCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  CONTEXT_DEFAULT_INCLUDES_TASKS,
  MAX_CONTEXT_ANCHORS,
  MAX_DRIVE_PAGES,
  MIXED_ANSWER_FILE_LIMIT,
  ROOT_OBJECT_ID,
  WORKSPACE_ID,
} from '../../shared/constants'
import type { Retention, TaskStatus } from '../../shared/constants'
import {
  actorPk,
  actorSk,
  kindTitlePk,
  kindUpdatedPk,
  kindUpdatedSk,
  normalizeName,
  parentNamePk,
  parentNameSk,
  statusDuePk,
  statusDueSk,
  tagPk,
  tagSk,
  workspaceObjectId,
  wsUpdatedPk,
  wsUpdatedSk,
} from '../../shared/keys'
import { workLogTag } from '../../shared/decisions'
import { artifactKey } from '../../shared/retention'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * What an anchor answers with, against a real DynamoDB.
 *
 * Two things brought this into its own file. One is the proxy: how many pages
 * of the driving index a request reads is the property that bounds it, and it
 * cannot be seen in the answer. The other is the size of the fixtures — the
 * rules worth pinning here are the ones that only bite past a hundred rows,
 * and a suite that shares tables with them would be reading them by accident.
 */
const suffix = `ctx${Date.now()}`
const available = await localAvailable()
const client = localClient()
const db = DynamoDBDocumentClient.from(client)
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler
let findingCandidates: (args: {
  anchors: readonly string[]
  types: readonly string[]
  limit: number
}) => Promise<{ objectId: string; title: string }[]>
let proxy: DdbProxy
let fakeS3: FakeS3
const bucketName = 'alayashiki-context-test'

const member = 'member-1'
const other = 'member-2'
const identity = { sub: member }

const call = (fieldName: string, args: Record<string, unknown>) =>
  handler({ typeName: 'Query', fieldName, arguments: args, identity })

type ContextResult = {
  items: {
    objectId: string
    kind: string
    title: string
    snippet?: string
    status: string
    dueAt?: string
    holders?: string[]
    availability?: string
    mimeType?: string
    sizeBytes?: number
    retention?: string
    bytesExpireAt?: string
  }[]
  cursor?: string
}

const find = (args: Record<string, unknown>) =>
  call('findContext', args) as unknown as Promise<ContextResult>

/**
 * A row written the way the handlers write one, without going through them.
 *
 * The fixtures below need a hundred and forty objects in a known order, and a
 * known order means choosing `updatedAt` rather than taking whatever clock the
 * writes happened to land on — two objects created in the same millisecond sort
 * by a random id, which is a test that fails on a fast machine.
 *
 * The hazard of a fixture is that it writes a shape production does not, so
 * every key here comes from the same builders `createObject` uses, and a test
 * below compares a seeded row against a really created one attribute by
 * attribute.
 */
type Seed = {
  objectId: string
  kind: 'note' | 'task' | 'file'
  title: string
  tags: string[]
  updatedAt: string
  /** What a reader is shown without opening it. `describe_file` writes a file's. */
  snippet?: string
  /** Only where a test replaces a file: the revision its object points at now. */
  revisionId?: string
  status?: TaskStatus
  dueAt?: string
  deleted?: boolean
  /** Files only: the bytes the file names, if it names any. */
  file?: FileSeed
  /** Per tag, the time the index still holds for it. Absent means it agrees. */
  projectedAt?: Record<string, string>
  /**
   * A task written without the facet row every write path creates with it.
   *
   * The state a strongly consistent read can still land in — a broken row
   * rather than a slow one — and the one the answer used to render as `inbox`,
   * which is a claim about the task rather than an absence of one.
   */
  noFacet?: boolean
}

/**
 * The bytes a seeded file names, as the writers really record them.
 *
 * Two rows say it and they do not say the same thing. `FileFacet` carries what
 * the file is now — the artifact it names, its length, the type the uploader
 * declared — and the revision carries a snapshot of the same bytes plus the one
 * thing the facet never has: when they stop being readable. A fixture that
 * wrote only the first would be a file no read path can date, and the tests
 * about expiry would be passing against a shape production never writes.
 */
type FileSeed = {
  /** Absent on a file nobody has uploaded to: the facet names no artifact. */
  artifactId?: string
  size?: number
  mimeType?: string
  retention?: Retention
  /** Only ephemeral bytes have one, and only the revision records it. */
  expiresAt?: string
  /**
   * A current revision with no snapshot on it.
   *
   * What `renameNode` and `moveNode` wrote before they carried one, and the
   * reason every read path falls back to the facet.
   */
  noSnapshot?: boolean
  /**
   * An earlier revision that still names the bytes.
   *
   * The half of the rename fault that is recoverable: the upload wrote a
   * snapshot, the rename wrote a revision without one, and the facet still
   * names the same artifact. `recoverSnapshot` goes and finds it, which is how
   * the deadline survives a rename — and a fixture that only ever wrote the
   * unrecoverable half would let a read path skip the search and pass.
   */
  recoverable?: boolean
}

/**
 * The revision a seeded file is currently at.
 *
 * Named by the seed only where a test replaces a file: what says a file has
 * moved is that its object points at a different revision than the one a reader
 * hydrated, so a replacement that reused the id would be a replacement nothing
 * could detect — including the check being tested.
 */
const fileRevisionId = (seed: Pick<Seed, 'objectId' | 'revisionId'>) =>
  seed.revisionId ?? `${seed.objectId}-initial`

const objectItem = (seed: Seed) => ({
  workspaceId: WORKSPACE_ID,
  objectId: seed.objectId,
  kind: seed.kind,
  title: seed.title,
  normalizedTitle: normalizeName(seed.title),
  currentRevisionId: fileRevisionId(seed),
  // What the writers really put here. A note's is its first line; a file's is
  // `snippetOf('')` — empty — until `describe_file` writes one, and falling
  // back to the title instead would give every undescribed file a snippet
  // production never wrote, in exactly the tests that ask what an undescribed
  // file looks like.
  snippet: seed.snippet ?? (seed.kind === 'file' ? '' : seed.title),
  createdByActorId: member,
  lastEditedByActorId: member,
  tags: seed.tags,
  createdAt: seed.updatedAt,
  updatedAt: seed.updatedAt,
  ...(seed.deleted ? { deletedAt: seed.updatedAt } : {}),
  wsUpdatedPk: wsUpdatedPk(WORKSPACE_ID),
  wsUpdatedSk: wsUpdatedSk(seed.updatedAt, seed.objectId),
  kindUpdatedPk: kindUpdatedPk(WORKSPACE_ID, seed.kind),
  kindUpdatedSk: kindUpdatedSk(seed.updatedAt, seed.objectId),
  kindTitlePk: kindTitlePk(WORKSPACE_ID, seed.kind),
  __typename: 'Object',
})

const tagItems = (seed: Seed) =>
  seed.tags.map((tag) => {
    // `projectedAt` is the one thing here that a write path cannot produce: a
    // tag row whose sort key disagrees with the object it names. That is what
    // `byTag` looks like while it is still catching up with a write, and
    // DynamoDB Local updates its indexes inside the call, so there is no way to
    // catch it in the act. What a reader sees through `byTag` is the same
    // either way, which is what this is standing in for.
    const projected = seed.projectedAt?.[tag] ?? seed.updatedAt
    return {
      workspaceObjectId: workspaceObjectId(WORKSPACE_ID, seed.objectId),
      tag,
      workspaceId: WORKSPACE_ID,
      objectId: seed.objectId,
      tagPk: tagPk(WORKSPACE_ID, tag),
      tagSk: tagSk(projected, seed.objectId),
      updatedAt: projected,
      __typename: 'ObjectTag',
    }
  })

const facetItem = (seed: Seed) => ({
  workspaceId: WORKSPACE_ID,
  objectId: seed.objectId,
  status: seed.status,
  dueAt: seed.dueAt,
  statusDuePk: statusDuePk(WORKSPACE_ID, seed.status as TaskStatus),
  statusDueSk: statusDueSk(seed.dueAt, seed.updatedAt, 0, seed.objectId),
  __typename: 'TaskFacet',
})

/** The tree row, as `createNode` writes it and `put_file` then fills in. */
const fileFacetItem = (seed: Seed) => {
  const normalizedName = normalizeName(seed.title)
  return {
    workspaceId: WORKSPACE_ID,
    objectId: seed.objectId,
    parentObjectId: ROOT_OBJECT_ID,
    normalizedName,
    // Written by the upload, so a file that never had bytes carries none of the
    // three — which is what tells "nothing was ever uploaded" from "the bytes
    // ran out".
    ...(seed.file?.artifactId
      ? {
          currentArtifactId: seed.file.artifactId,
          size: seed.file.size,
          declaredMimeType: seed.file.mimeType ?? null,
        }
      : {}),
    // `deleteNode` removes exactly these two, which is what takes a tombstone
    // out of its parent's listing while the rest of the facet stays.
    ...(seed.deleted
      ? {}
      : {
          parentNamePk: parentNamePk(WORKSPACE_ID, ROOT_OBJECT_ID),
          parentNameSk: parentNameSk(normalizedName, seed.objectId),
        }),
    __typename: 'FileFacet',
  }
}

/** The revision `describe_file` leaves current: the description, and the snapshot carried onto it. */
const fileRevisionItem = (seed: Seed) => {
  const revisionId = fileRevisionId(seed)
  const content = seed.snippet ?? ''
  const file = seed.file ?? {}
  const retention: Retention = file.retention ?? (file.expiresAt ? 'ephemeral' : 'permanent')
  return {
    workspaceObjectId: workspaceObjectId(WORKSPACE_ID, seed.objectId),
    revisionId,
    workspaceId: WORKSPACE_ID,
    objectId: seed.objectId,
    parentRevisionId: `${seed.objectId}-created`,
    content,
    contentBytes: Buffer.byteLength(content, 'utf8'),
    createdByActorId: member,
    createdByAgent: 'web',
    createdAt: seed.updatedAt,
    actorPk: actorPk(WORKSPACE_ID, member),
    actorSk: actorSk(seed.updatedAt, revisionId),
    ...(file.artifactId && !file.noSnapshot
      ? {
          artifactId: file.artifactId,
          artifactVersionId: `${file.artifactId}-v1`,
          artifactChecksumSha256: 'zjJeVv0Uzp1JYPRkZJlSQ2eUJnRhIVLLpEzKrIkYFrE=',
          artifactSize: file.size,
          artifactDeclaredMimeType: file.mimeType,
          artifactS3Key: artifactKey(retention, file.artifactId),
          ...(file.expiresAt ? { artifactExpiresAt: file.expiresAt } : {}),
        }
      : {}),
    __typename: 'ObjectRevision',
  }
}

/**
 * The revision the upload wrote, kept behind the current one.
 *
 * `put_file`'s own shape rather than `describe_file`'s: no description, and
 * the snapshot that names the bytes. It is what `recoverSnapshot` searches the
 * file's history for, matching on the artifact the facet still names.
 */
const fileParentRevisionItem = (seed: Seed) => {
  const file = seed.file ?? {}
  const retention: Retention = file.retention ?? (file.expiresAt ? 'ephemeral' : 'permanent')
  const revisionId = `${seed.objectId}-created`
  return {
    workspaceObjectId: workspaceObjectId(WORKSPACE_ID, seed.objectId),
    revisionId,
    workspaceId: WORKSPACE_ID,
    objectId: seed.objectId,
    parentRevisionId: `${seed.objectId}-first`,
    content: '',
    createdByActorId: member,
    createdByAgent: 'web',
    createdAt: seed.updatedAt,
    actorPk: actorPk(WORKSPACE_ID, member),
    actorSk: actorSk(seed.updatedAt, revisionId),
    artifactId: file.artifactId,
    artifactVersionId: `${file.artifactId}-v1`,
    artifactChecksumSha256: 'zjJeVv0Uzp1JYPRkZJlSQ2eUJnRhIVLLpEzKrIkYFrE=',
    artifactSize: file.size,
    artifactDeclaredMimeType: file.mimeType,
    artifactS3Key: artifactKey(retention, String(file.artifactId)),
    ...(file.expiresAt ? { artifactExpiresAt: file.expiresAt } : {}),
    __typename: 'ObjectRevision',
  }
}

const writeAll = async (table: string, items: Record<string, unknown>[]) => {
  for (let i = 0; i < items.length; i += 25) {
    await db.send(
      new BatchWriteCommand({
        RequestItems: { [table]: items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) },
      }),
    )
  }
}

const seed = async (seeds: readonly Seed[]) => {
  await writeAll(tableName('Object', suffix), seeds.map(objectItem))
  await writeAll(tableName('ObjectTag', suffix), seeds.flatMap(tagItems))
  const tasks = seeds.filter((s) => s.kind === 'task' && !s.noFacet)
  if (tasks.length > 0) await writeAll(tableName('TaskFacet', suffix), tasks.map(facetItem))
  const files = seeds.filter((s) => s.kind === 'file')
  if (files.length > 0) {
    await writeAll(tableName('FileFacet', suffix), files.map(fileFacetItem))
    await writeAll(tableName('ObjectRevision', suffix), files.map(fileRevisionItem))
    const recoverable = files.filter((s) => s.file?.recoverable)
    if (recoverable.length > 0) {
      await writeAll(tableName('ObjectRevision', suffix), recoverable.map(fileParentRevisionItem))
    }
  }
}

/**
 * A file replaced the way an upload replaces one: the object, the facet, the
 * revision and the tag rows in a single transaction.
 *
 * Called from inside a proxy hook, so it lands between two of the handler's
 * reads. It is a whole replacement rather than a poke at one row, because that
 * is what the read pair is exposed to — and the new revision carries its own
 * snapshot, which is what makes the call after it take the carried path and
 * answer whole.
 */
const replaceFile = async (seed: Seed): Promise<Seed> => {
  const replaced: Seed = {
    ...seed,
    revisionId: `${seed.objectId}-replaced`,
    // Nobody has described the new bytes yet, which is what an upload leaves.
    snippet: '',
    updatedAt: at(900),
    file: { artifactId: `${seed.objectId}-new`, size: 777, mimeType: 'image/png' },
  }
  await db.send(
    new TransactWriteCommand({
      TransactItems: [
        { Put: { TableName: tableName('Object', suffix), Item: objectItem(replaced) } },
        { Put: { TableName: tableName('FileFacet', suffix), Item: fileFacetItem(replaced) } },
        {
          Put: {
            TableName: tableName('ObjectRevision', suffix),
            Item: fileRevisionItem(replaced),
          },
        },
        // The sort keys move with the object, as every writer moves them: a tag
        // row left behind is a row the next call refuses for being out of date.
        ...tagItems(replaced).map((Item) => ({
          Put: { TableName: tableName('ObjectTag', suffix), Item },
        })),
      ],
    }),
  )
  return replaced
}

/**
 * Timestamps a test chooses, so that "newest first" means something exact.
 *
 * Real instants a second apart rather than a number pushed into a string: the
 * index sorts these as text, and a hand-built `00:00:200` sorts below
 * `00:00:99` — which silently rearranges a fixture into one that proves
 * something else.
 */
const at = (rank: number) =>
  new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + rank * 1000).toISOString()

const machine = [`userId:${member}`]

// --- Fixture: two anchors, some objects under both ---------------------------

const OVERLAP_A = 'repo:overlap-a'
const OVERLAP_B = 'repo:overlap-b'
const overlap: Seed[] = [
  // Under both anchors, and the ones a union must not return twice.
  { objectId: 'ov-both-old', kind: 'note', title: 'both-old', updatedAt: at(10), tags: [OVERLAP_A, OVERLAP_B, 'type:research', 'status:current', ...machine] },
  { objectId: 'ov-both-new', kind: 'note', title: 'both-new', updatedAt: at(40), tags: [OVERLAP_A, OVERLAP_B, 'type:research', 'status:current', ...machine] },
  { objectId: 'ov-a', kind: 'note', title: 'a-only', updatedAt: at(30), tags: [OVERLAP_A, 'type:research', 'status:current', ...machine] },
  { objectId: 'ov-b', kind: 'note', title: 'b-only', updatedAt: at(20), tags: [OVERLAP_B, 'type:research', 'status:superseded', ...machine] },
  // Reached by the anchors and excluded for reasons the filter owns.
  { objectId: 'ov-wrong-type', kind: 'note', title: 'wrong-type', updatedAt: at(50), tags: [OVERLAP_A, OVERLAP_B, 'type:plan', 'status:current', ...machine] },
  { objectId: 'ov-deleted', kind: 'note', title: 'deleted', updatedAt: at(45), deleted: true, tags: [OVERLAP_A, 'type:research', 'status:current', ...machine] },
]

// --- Fixture: more matching candidates than one finding may retire -----------

const FIFTY = 'repo:fifty'
const fifty: Seed[] = Array.from({ length: 55 }, (_, i) => ({
  objectId: `fifty-${String(i).padStart(2, '0')}`,
  kind: 'note' as const,
  title: `fifty-${String(i).padStart(2, '0')}`,
  updatedAt: at(i),
  tags: [FIFTY, 'type:research', 'status:current', ...machine],
}))

// --- Fixture: duplicates must not spend the hundred --------------------------

/**
 * Forty objects under both anchors, newer than a hundred under one of them.
 *
 * The first anchor's page is those forty. The second anchor's page is the same
 * forty followed by sixty of the hundred. Counting the flattened rows would
 * spend forty of the hundred slots on objects already in hand, and forty of the
 * matching objects would never be looked at.
 */
const DUP_A = 'repo:dup-a'
const DUP_B = 'repo:dup-b'
const dup: Seed[] = [
  ...Array.from({ length: 100 }, (_, i) => ({
    objectId: `dup-want-${String(i).padStart(3, '0')}`,
    kind: 'note' as const,
    title: `want-${String(i).padStart(3, '0')}`,
    updatedAt: at(i),
    tags: [DUP_B, 'type:research', 'status:current', ...machine],
  })),
  ...Array.from({ length: 40 }, (_, i) => ({
    objectId: `dup-noise-${String(i).padStart(3, '0')}`,
    kind: 'note' as const,
    title: `noise-${String(i).padStart(3, '0')}`,
    updatedAt: at(200 + i),
    tags: [DUP_A, DUP_B, 'type:plan', 'status:current', ...machine],
  })),
]

// --- Fixture: tasks, in every state a reader can meet ------------------------

const TASKS = 'repo:tasks'
const tasks: Seed[] = [
  { objectId: 'tk-available', kind: 'task', title: 'available', updatedAt: at(60), status: 'next', dueAt: '2026-03-01T00:00:00.000Z', tags: [TASKS, 'context:agent', ...machine] },
  { objectId: 'tk-held-self', kind: 'task', title: 'held-self', updatedAt: at(59), status: 'next', tags: [TASKS, 'context:agent', `user:${member}`, ...machine] },
  { objectId: 'tk-held-other', kind: 'task', title: 'held-other', updatedAt: at(58), status: 'next', tags: [TASKS, 'context:agent', `user:${other}`, ...machine] },
  { objectId: 'tk-not-offered', kind: 'task', title: 'not-offered', updatedAt: at(57), status: 'next', tags: [TASKS, ...machine] },
  { objectId: 'tk-not-now', kind: 'task', title: 'not-now', updatedAt: at(56), status: 'waiting', tags: [TASKS, 'context:agent', ...machine] },
  { objectId: 'tk-inbox', kind: 'task', title: 'inbox', updatedAt: at(55), status: 'inbox', tags: [TASKS, ...machine] },
  { objectId: 'tk-done', kind: 'task', title: 'done', updatedAt: at(54), status: 'done', tags: [TASKS, 'context:agent', ...machine] },
  { objectId: 'tk-finding', kind: 'note', title: 'a finding here', updatedAt: at(53), tags: [TASKS, 'type:research', 'status:current', ...machine] },
]

// --- Fixture: a task whose status row is not there ---------------------------

const FACETLESS = 'repo:facetless'
const facetless: Seed[] = [
  { objectId: 'fl-note', kind: 'note', title: 'a finding beside it', updatedAt: at(71), tags: [FACETLESS, 'type:research', 'status:current', ...machine] },
  { objectId: 'fl-task', kind: 'task', title: 'no status row', updatedAt: at(70), status: 'next', noFacet: true, tags: [FACETLESS, 'context:agent', ...machine] },
]

// --- Fixture: nothing matches for ten pages ---------------------------------

const DEEP = 'repo:deep'
const deep: Seed[] = [
  { objectId: 'deep-wanted', kind: 'note', title: 'wanted', updatedAt: at(0), tags: [DEEP, 'type:research', 'status:current', ...machine] },
  ...Array.from({ length: MAX_DRIVE_PAGES * 100 }, (_, i) => ({
    objectId: `deep-noise-${String(i).padStart(4, '0')}`,
    kind: 'note' as const,
    title: `deep-noise-${i}`,
    updatedAt: at(100 + i),
    tags: [DEEP, 'type:plan', 'status:current', ...machine],
  })),
]

// --- Fixture: one anchor's row for an object is still catching up ------------

/**
 * The same object under two anchors, seen at two different times.
 *
 * Every tag row is rewritten with its object and carries the object's own
 * update time, so in a settled workspace the two rows sit at the same key and
 * the merge sees one row twice. While `byTag` is catching up they do not, and
 * a cursor drawn between the current row and the stale one hands the object
 * back a second time on the next call.
 */
const SKEW_A = 'repo:skew-a'
const SKEW_B = 'repo:skew-b'
const skew: Seed[] = [
  {
    objectId: 'skew-shared',
    kind: 'note',
    title: 'skew-shared',
    updatedAt: at(80),
    tags: [SKEW_A, SKEW_B, 'type:research', 'status:current', ...machine],
    projectedAt: { [SKEW_B]: at(79) },
  },
  {
    objectId: 'skew-behind',
    kind: 'note',
    title: 'skew-behind',
    updatedAt: at(78),
    tags: [SKEW_B, 'type:research', 'status:current', ...machine],
  },
]

/**
 * The harder half of the same moment: no anchor has the current row yet.
 *
 * Reading one anchor while its row is behind, there is nothing to notice it
 * against — the object says one time and the only row in the index says an
 * earlier one. Passing it by would put the cursor below the old key while the
 * new key, when it lands, sorts above it, and a descending continuation cannot
 * reach back up to it.
 */
const LAG = 'repo:lag'
const lag: Seed[] = [
  {
    objectId: 'lag-only',
    kind: 'note',
    title: 'lag-only',
    updatedAt: at(95),
    tags: [LAG, 'type:research', 'status:current', ...machine],
    projectedAt: { [LAG]: at(94) },
  },
]

// --- Fixture: five anchors, each with more than one page ---------------------

const WIDE = Array.from({ length: MAX_CONTEXT_ANCHORS }, (_, i) => `repo:wide-${i}`)
const wide: Seed[] = WIDE.flatMap((anchor, a) =>
  Array.from({ length: 150 }, (_, i) => ({
    objectId: `wide-${a}-${String(i).padStart(3, '0')}`,
    kind: 'note' as const,
    title: `wide-${a}-${i}`,
    updatedAt: at(300 + i),
    tags: [anchor, 'type:research', 'status:current', ...machine],
  })),
)

// --- Fixture: files, in each state their bytes can be in --------------------

/**
 * One anchor, and every answer a file can give about its bytes.
 *
 * The bytes are what expire; the file is not. A record that stops being
 * answered when its bytes are collected would take the description with it,
 * which is the one thing about a file that a reader can use without fetching
 * it.
 */
const FILES = 'repo:files'
const files: Seed[] = [
  {
    objectId: 'file-permanent',
    kind: 'file',
    title: 'diagram.png',
    snippet: 'a diagram of the four writers that reach the bucket',
    updatedAt: at(500),
    tags: [FILES, ...machine],
    file: { artifactId: 'art-permanent', size: 2048, mimeType: 'image/png' },
  },
  {
    objectId: 'file-expired',
    kind: 'file',
    title: 'rows.json',
    snippet: 'the twelve rows that failed, with their keys',
    updatedAt: at(499),
    tags: [FILES, ...machine],
    // A deadline in the past: put here ephemeral, and read here after it ran
    // out.
    file: {
      artifactId: 'art-expired',
      size: 512,
      mimeType: 'application/json',
      expiresAt: at(1),
    },
  },
  {
    objectId: 'file-empty',
    kind: 'file',
    title: 'reserved.bin',
    updatedAt: at(498),
    tags: [FILES, ...machine],
    // The facet names no artifact, which is a file nobody ever uploaded to.
    file: {},
  },
  {
    objectId: 'file-deleted',
    kind: 'file',
    title: 'gone.bin',
    snippet: 'what used to be here',
    updatedAt: at(497),
    deleted: true,
    tags: [FILES, ...machine],
    file: { artifactId: 'art-deleted', size: 64, mimeType: 'application/octet-stream' },
  },
  {
    objectId: 'file-legacy',
    kind: 'file',
    title: 'renamed.txt',
    snippet: 'a transcript somebody renamed before renames carried a snapshot',
    updatedAt: at(496),
    tags: [FILES, ...machine],
    // No revision of this one ever carried a snapshot: a file uploaded before
    // there was such a thing. Nothing can date these bytes, or hand them over.
    file: { artifactId: 'art-legacy', size: 4096, mimeType: 'text/plain', noSnapshot: true },
  },
  {
    objectId: 'file-recovered',
    kind: 'file',
    title: 'moved.json',
    snippet: 'an export somebody moved after uploading it',
    updatedAt: at(494),
    tags: [FILES, ...machine],
    // The current revision lost the snapshot to a rename; the upload's revision
    // still carries it, deadline and all, and the facet still names that
    // artifact. This is the file whose bytes really are gone, and the one a
    // read path that stops at the facet calls permanent and readable.
    file: {
      artifactId: 'art-recovered',
      size: 8192,
      mimeType: 'application/json',
      expiresAt: at(2),
      noSnapshot: true,
      recoverable: true,
    },
  },
  // A finding under the same anchor, so a files-only answer can be told from an
  // anchor nothing was written against.
  {
    objectId: 'file-note',
    kind: 'note',
    title: 'what is known about these files',
    updatedAt: at(495),
    tags: [FILES, 'type:research', 'status:current', ...machine],
  },
]

// --- Fixture: the same findings, with fifty files in the way and without -----

/**
 * Sixty findings under two anchors; fifty files under only one of them.
 *
 * The pair is the whole test. What a tag knows has to be the same whether one
 * file was dropped under it or a thousand, and the only way to say that without
 * writing a number down is to ask the same question twice and compare the two
 * answers.
 */
const CROWDED = 'repo:crowded'
const CALM = 'repo:uncrowded'
const crowded: Seed[] = [
  ...Array.from({ length: 60 }, (_, i) => ({
    objectId: `crowd-note-${String(i).padStart(2, '0')}`,
    kind: 'note' as const,
    title: `crowd-note-${String(i).padStart(2, '0')}`,
    updatedAt: at(600 + i * 2),
    tags: [CROWDED, CALM, 'type:research', 'status:current', ...machine],
  })),
  // Interleaved with them, so the files are really in the way rather than
  // sitting below everything the page would have reached anyway.
  ...Array.from({ length: 50 }, (_, i) => ({
    objectId: `crowd-file-${String(i).padStart(2, '0')}`,
    kind: 'file' as const,
    title: `crowd-file-${String(i).padStart(2, '0')}.png`,
    snippet: `a screenshot, number ${i}`,
    updatedAt: at(601 + i * 2),
    tags: [CROWDED, ...machine],
    file: {
      artifactId: `art-crowd-${String(i).padStart(2, '0')}`,
      size: 1024 + i,
      mimeType: 'image/png',
    },
  })),
]

// --- Fixture: a file replaced while an answer about it is being made --------

/**
 * Two files under two anchors, told apart by where their bytes are recorded.
 *
 * One is answered from the facet and needs the check; the other carries its own
 * snapshot and cannot be mixed, whatever happens underneath. A single seed
 * would have proved whichever half it happened to be.
 */
const RACE_FALLBACK = 'repo:race-fallback'
const RACE_CARRIED = 'repo:race-carried'
const raced: Seed[] = [
  {
    objectId: 'race-fallback',
    kind: 'file',
    title: 'moving.json',
    snippet: 'what the old bytes were',
    updatedAt: at(700),
    tags: [RACE_FALLBACK, ...machine],
    file: {
      artifactId: 'art-race-old',
      size: 8192,
      mimeType: 'application/json',
      expiresAt: at(2),
      noSnapshot: true,
      recoverable: true,
    },
  },
  {
    objectId: 'race-carried',
    kind: 'file',
    title: 'steady.csv',
    snippet: 'what these bytes were when this answer started',
    updatedAt: at(699),
    tags: [RACE_CARRIED, ...machine],
    file: { artifactId: 'art-race-carried', size: 300, mimeType: 'text/csv' },
  },
]

// --- Fixture: what an anchor answers with when no type was named -------------

/**
 * Three notes under one anchor, and only one of them was reachable before.
 *
 * The untyped one is the case the whole widening is about: nothing could ask
 * for it, because the way to ask was to name a type, and it has none. The
 * `runbook` is a type `suggest_tags` recommends and `find_context` could not
 * filter on, so writing one and then looking for it found nothing. The `plan`
 * is the control — a type that always worked — so that an answer containing all
 * three is evidence about the filter rather than about the anchor.
 */
const UNTYPED = 'repo:untyped'
const untypedNotes: Seed[] = [
  { objectId: 'un-none', kind: 'note', title: 'filed under no type at all', updatedAt: at(82), tags: [UNTYPED, 'status:current', ...machine] },
  { objectId: 'un-runbook', kind: 'note', title: 'how the deploy goes', updatedAt: at(81), tags: [UNTYPED, 'type:runbook', 'status:current', ...machine] },
  { objectId: 'un-plan', kind: 'note', title: 'what we are going to do', updatedAt: at(80), tags: [UNTYPED, 'type:plan', 'status:current', ...machine] },
]

beforeAll(async () => {
  if (!available) return
  await createTables(client, suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  fakeS3 = await startFakeS3(bucketName)
  useLocalEnvironment({ ...env, ARTIFACT_BUCKET: bucketName })
  // The handler builds its client at import, so the proxy has to be the
  // endpoint before that. `db` above talks to the real one, so the fixtures are
  // never counted as the handler's reads.
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  // Read by the SDK at construction, for the same reason. A real `put_file` is
  // what the seeded file rows are checked against.
  process.env.AWS_ENDPOINT_URL_S3 = fakeS3.endpoint
  ;({ handler, findingCandidates } = (await import('./handler')) as never)

  await db.send(
    new BatchWriteCommand({
      RequestItems: {
        [tableName('Member', suffix)]: [member, other].map((memberId) => ({
          PutRequest: {
            Item: {
              workspaceId: WORKSPACE_ID,
              memberId,
              role: 'admin',
              status: 'active',
              createdAt: at(0),
              updatedAt: at(0),
            },
          },
        })),
      },
    }),
  )
  await db.send(
    new BatchWriteCommand({
      RequestItems: {
        [tableName('Workspace', suffix)]: [
          {
            PutRequest: {
              Item: { workspaceId: WORKSPACE_ID, adminCount: 2, treeVersion: 0, createdAt: 'now' },
            },
          },
        ],
      },
    }),
  )

  // The tree's root, which `put_file` needs before it can make a directory to
  // drop anything into. The seeded files below sit under it directly.
  await db.send(
    new BatchWriteCommand({
      RequestItems: {
        [tableName('Object', suffix)]: [
          {
            PutRequest: {
              Item: {
                workspaceId: WORKSPACE_ID,
                objectId: ROOT_OBJECT_ID,
                kind: 'directory',
                title: 'root',
                currentRevisionId: 'root-initial',
                createdAt: at(0),
                updatedAt: at(0),
              },
            },
          },
        ],
        [tableName('FileFacet', suffix)]: [
          {
            PutRequest: {
              Item: {
                workspaceId: WORKSPACE_ID,
                objectId: ROOT_OBJECT_ID,
                normalizedName: 'root',
                childCount: 0,
              },
            },
          },
        ],
      },
    }),
  )

  await seed([
    ...overlap,
    ...fifty,
    ...dup,
    ...tasks,
    ...deep,
    ...wide,
    ...skew,
    ...lag,
    ...facetless,
    ...files,
    ...crowded,
    ...raced,
    ...untypedNotes,
  ])
}, 180_000)

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await fakeS3.close()
  await dropTables(client, suffix)
})

describe.skipIf(!available)('the fixtures are the shape the handlers write', () => {
  it('seeds an object row with the attributes a real write puts on one', async () => {
    // The one hazard of writing rows directly. If `createObject` grows a key
    // and these do not, every assertion below is made against a shape
    // production does not have — and it would pass.
    const created = await handler({
      typeName: 'Mutation',
      fieldName: 'createObject',
      arguments: { kind: 'note', title: 'shape probe', content: 'x', tags: ['repo:shape'] },
      identity,
    })

    const { Item: real } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: created.objectId },
        ConsistentRead: true,
      }),
    )
    const { Item: seeded } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: 'ov-both-new' },
        ConsistentRead: true,
      }),
    )

    expect(Object.keys(seeded ?? {}).sort()).toEqual(Object.keys(real ?? {}).sort())
  })

  it('seeds a file the way put_file and describe_file leave one', async () => {
    // The hazard this file already names, in the one place it bites hardest. A
    // bare object row with `kind: 'file'` would answer every test below and
    // prove nothing: what the read path actually goes to is the facet and the
    // snapshot on the revision, and neither exists on a file a fixture merely
    // called a file.
    const put = (await handler({
      typeName: 'Mutation',
      fieldName: 'putFile',
      arguments: {
        name: 'probe.bin',
        contentBase64: Buffer.from('a real upload').toString('base64'),
        declaredMimeType: 'application/octet-stream',
        tags: ['repo:file-shape'],
      },
      identity,
    })) as { objectId: string; revisionId: string }

    const facetOf = async (objectId: string) => {
      const { Item } = await db.send(
        new GetCommand({
          TableName: tableName('FileFacet', suffix),
          Key: { workspaceId: WORKSPACE_ID, objectId },
          ConsistentRead: true,
        }),
      )
      return Item
    }

    // Described, because that is the state these fixtures are in: a file
    // somebody looked inside and wrote back what it was.
    await handler({
      typeName: 'Mutation',
      fieldName: 'describeFile',
      arguments: {
        objectId: put.objectId,
        artifactId: String((await facetOf(put.objectId))?.currentArtifactId),
        expectedRevisionId: put.revisionId,
        content: 'what the probe turned out to be',
      },
      identity,
    })

    const { Item: realObject } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: put.objectId },
        ConsistentRead: true,
      }),
    )
    const { Item: realRevision } = await db.send(
      new GetCommand({
        TableName: tableName('ObjectRevision', suffix),
        Key: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, put.objectId),
          revisionId: String(realObject?.currentRevisionId),
        },
        ConsistentRead: true,
      }),
    )

    const { Item: seededObject } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: 'file-expired' },
        ConsistentRead: true,
      }),
    )
    const { Item: seededRevision } = await db.send(
      new GetCommand({
        TableName: tableName('ObjectRevision', suffix),
        Key: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, 'file-expired'),
          revisionId: fileRevisionId({ objectId: 'file-expired' }),
        },
        ConsistentRead: true,
      }),
    )

    expect(Object.keys(seededObject ?? {}).sort()).toEqual(Object.keys(realObject ?? {}).sort())
    // `put_file` keeps bytes ephemerally unless told otherwise, so the seeded
    // file compared against it is the ephemeral one — the deadline is an
    // attribute, and a permanent revision simply does not carry it.
    expect(Object.keys(seededRevision ?? {}).sort()).toEqual(
      Object.keys(realRevision ?? {}).sort(),
    )
    expect(Object.keys((await facetOf('file-expired')) ?? {}).sort()).toEqual(
      Object.keys((await facetOf(put.objectId)) ?? {}).sort(),
    )
    // And the snapshot really is a snapshot: the fields the read path reads.
    expect(realRevision?.artifactS3Key).toBeTruthy()
    expect(realRevision?.artifactExpiresAt).toBeTruthy()

    // The upload's own revision, which is the row `recoverSnapshot` searches
    // for once a rename has written a current one without a snapshot. It is a
    // different shape from the described revision above — no description on it
    // — so the seeded parent is held to `put_file` rather than to that.
    const { Item: realUpload } = await db.send(
      new GetCommand({
        TableName: tableName('ObjectRevision', suffix),
        Key: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, put.objectId),
          revisionId: put.revisionId,
        },
        ConsistentRead: true,
      }),
    )
    const { Item: seededUpload } = await db.send(
      new GetCommand({
        TableName: tableName('ObjectRevision', suffix),
        Key: {
          workspaceObjectId: workspaceObjectId(WORKSPACE_ID, 'file-recovered'),
          revisionId: 'file-recovered-created',
        },
        ConsistentRead: true,
      }),
    )
    expect(Object.keys(seededUpload ?? {}).sort()).toEqual(Object.keys(realUpload ?? {}).sort())
  })

  it('seeds a tag row the driving index can be read from', async () => {
    const { Item: seeded } = await db.send(
      new GetCommand({
        TableName: tableName('ObjectTag', suffix),
        Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, 'ov-both-new'), tag: OVERLAP_A },
        ConsistentRead: true,
      }),
    )
    expect(seeded?.tagPk).toBe(tagPk(WORKSPACE_ID, OVERLAP_A))
    expect(seeded?.tagSk).toBe(tagSk(at(40), 'ov-both-new'))
  })
})

describe.skipIf(!available)('what record_finding decides retirement from', () => {
  /**
   * These expectations are the old `findContext`'s answers, taken from it
   * before it was replaced: the same fixtures were run against the previous
   * implementation and the ordered titles recorded here. They are what makes
   * the split a split rather than a rewrite.
   */
  const titles = (rows: { title: string }[]) => rows.map((row) => row.title)

  it('unions the anchors, counts a shared object once, and orders newest first', async () => {
    const rows = await findingCandidates({
      anchors: [OVERLAP_A, OVERLAP_B],
      types: ['research'],
      limit: 50,
    })

    expect(titles(rows)).toEqual(['both-new', 'a-only', 'b-only', 'both-old'])
  })

  it('leaves out what the type filter and the tombstone rule leave out', async () => {
    const rows = await findingCandidates({
      anchors: [OVERLAP_A, OVERLAP_B],
      types: ['research'],
      limit: 50,
    })
    // `wrong-type` is newer than everything and carries both anchors; `deleted`
    // is a tombstone the driving index still holds a row for.
    expect(titles(rows)).not.toContain('wrong-type')
    expect(titles(rows)).not.toContain('deleted')
  })

  it('keeps the newest fifty when more than fifty match', async () => {
    const rows = await findingCandidates({ anchors: [FIFTY], types: ['research'], limit: 50 })

    expect(rows).toHaveLength(50)
    // Newest first, and the cut takes the oldest five — which is what decides
    // whether a finding somebody wrote long ago is retired or left current.
    expect(titles(rows).slice(0, 2)).toEqual(['fifty-54', 'fifty-53'])
    expect(titles(rows).at(-1)).toBe('fifty-05')
  })

  it('does not let an object under two anchors spend the hundred twice', async () => {
    const rows = await findingCandidates({ anchors: [DUP_A, DUP_B], types: ['research'], limit: 50 })

    // Counting the flattened rows leaves twenty of these; deduping first leaves
    // fifty. The difference is thirty findings that would stay marked current
    // beside the one that replaced them.
    expect(rows).toHaveLength(50)
    expect(titles(rows)[0]).toBe('want-099')
    expect(titles(rows).at(-1)).toBe('want-050')
  })

  it('is not moved by what find_context does', async () => {
    const before = await findingCandidates({ anchors: [DUP_A, DUP_B], types: ['research'], limit: 50 })

    // The search reads the same anchors with a different order, a different
    // reach and a cursor. None of it reaches here: the two share no code that
    // decides what is in the window.
    const page = await find({ anchors: [DUP_A, DUP_B], limit: 5 })
    await find({ anchors: [DUP_A, DUP_B], limit: 5, cursor: page.cursor })
    await find({ anchors: [DUP_B, DUP_A], kinds: ['note', 'task'], limit: 100 })

    const after = await findingCandidates({ anchors: [DUP_A, DUP_B], types: ['research'], limit: 50 })
    expect(titles(after)).toEqual(titles(before))
  })
})

describe.skipIf(!available)('find_context answers about tasks', () => {
  const byTitle = (result: ContextResult) => result.items.map((item) => item.title).sort()

  const everythingOpen = [
    'a finding here',
    'available',
    'held-other',
    'held-self',
    'inbox',
    'not-now',
    'not-offered',
  ]

  it('returns the open tasks carrying an anchor, and the findings, together', async () => {
    const found = await find({ anchors: [TASKS], kinds: ['note', 'task'], limit: 50 })

    expect(byTitle(found)).toEqual(everythingOpen)
  })

  it('answers a caller that named neither with whatever the default is today', async () => {
    const found = await find({ anchors: [TASKS], limit: 50 })

    // Read from the constant rather than written out, so this keeps saying
    // something true through the transition instead of having to be remembered
    // on the day it flips. Notes alone while hooks written before tasks were
    // answerable are still installed; both once that is over.
    expect(byTitle(found)).toEqual(
      CONTEXT_DEFAULT_INCLUDES_TASKS ? everythingOpen : ['a finding here'],
    )
  })

  it('leaves out what is finished and keeps what nobody has decided', async () => {
    const found = await find({ anchors: [TASKS], kinds: ['task'], limit: 50 })
    const states = new Map(found.items.map((item) => [item.title, item.availability]))

    // `done` is not context. `inbox` is: dropping it would hide exactly the
    // lines an agent captured against this anchor for a person to decide on.
    expect(states.has('done')).toBe(false)
    expect(states.get('inbox')).toBe('needsClarification')
  })

  it('says what may be done with each task rather than leaving it to be derived', async () => {
    const found = await find({ anchors: [TASKS], kinds: ['task'], limit: 50 })
    const states = new Map(found.items.map((item) => [item.title, item.availability]))

    expect(states.get('available')).toBe('available')
    expect(states.get('held-self')).toBe('heldBySelf')
    // The state no other surface can show: orient reads what is addressed to
    // the caller, and this is addressed to somebody else.
    expect(states.get('held-other')).toBe('heldByOther')
    expect(states.get('not-offered')).toBe('notOffered')
    expect(states.get('not-now')).toBe('notNow')
  })

  it('carries the status, the due date and the holders off the facet and the tags', async () => {
    const found = await find({ anchors: [TASKS], kinds: ['task'], limit: 50 })
    const held = found.items.find((item) => item.title === 'held-other')
    const dated = found.items.find((item) => item.title === 'available')

    expect(held?.holders).toEqual([other])
    expect(dated?.dueAt).toBe('2026-03-01T00:00:00.000Z')
    expect(dated?.status).toBe('next')
  })

  it('does not mix tasks into a call that named types and not kinds', async () => {
    // The compatibility case, and the only thing promised to those callers: the
    // order and the paging changed deliberately.
    const found = await find({ anchors: [TASKS], types: ['research'], limit: 50 })

    expect(byTitle(found)).toEqual(['a finding here'])
  })

  it('returns tasks for kinds:[task] whether or not types were given', async () => {
    const withTypes = await find({ anchors: [TASKS], kinds: ['task'], types: ['research'], limit: 50 })
    const without = await find({ anchors: [TASKS], kinds: ['task'], limit: 50 })

    // A task has no `type:` tag, so a filter applied to both kinds would have
    // made this empty.
    expect(byTitle(withTypes)).toEqual(byTitle(without))
    expect(withTypes.items).not.toHaveLength(0)
    expect(withTypes.items.every((item) => item.kind === 'task')).toBe(true)
  })
})

describe.skipIf(!available)('find_context answers about files', () => {
  const byTitle = (result: ContextResult) => result.items.map((item) => item.title)

  it('shows what a file was described as, under the anchor it carries', async () => {
    const found = await find({ anchors: [FILES], kinds: ['note', 'file'], limit: 50 })
    const described = found.items.find((item) => item.title === 'diagram.png')

    // The description, not the bytes. It is the whole of what a reader can use
    // without fetching the file, and nothing else writes it down.
    expect(described?.kind).toBe('file')
    expect(described?.snippet).toBe('a diagram of the four writers that reach the bucket')
    expect(described?.mimeType).toBe('image/png')
    expect(described?.sizeBytes).toBe(2048)
  })

  it('says nothing about files to a caller that did not name them', async () => {
    const notes = await find({ anchors: [FILES], kinds: ['note'], limit: 50 })

    // The same anchor answers, so an absence here is the kind and not an
    // anchor nothing was written against.
    expect(byTitle(notes)).toEqual(['what is known about these files'])
  })

  it('calls bytes that are still there readable, and dates the ones that will go', async () => {
    const found = await find({ anchors: [FILES], kinds: ['file'], limit: 50 })
    const permanent = found.items.find((item) => item.title === 'diagram.png')

    expect(permanent?.status).toBe('readable')
    expect(permanent?.retention).toBe('permanent')
    // No sentinel date: permanent bytes have no moment, and one far in the
    // future is a deadline every reader has to know to disbelieve.
    expect(permanent?.bytesExpireAt).toBeUndefined()
  })

  it('keeps the record and the description after the bytes have run out', async () => {
    const found = await find({ anchors: [FILES], kinds: ['file'], limit: 50 })
    const expired = found.items.find((item) => item.title === 'rows.json')

    // What expires is the bytes. Dropping the row would take the description
    // with it, which is the part that was still worth having.
    expect(expired?.status).toBe('expired')
    expect(expired?.retention).toBe('ephemeral')
    expect(expired?.bytesExpireAt).toBe(at(1))
    expect(expired?.snippet).toBe('the twelve rows that failed, with their keys')
    expect(expired?.sizeBytes).toBe(512)
  })

  it('calls a file nobody uploaded to empty rather than expired', async () => {
    const found = await find({ anchors: [FILES], kinds: ['file'], limit: 50 })
    const empty = found.items.find((item) => item.title === 'reserved.bin')

    // Two different facts, and a reader acts differently on each: one is worth
    // asking somebody about, the other is worth nothing at all.
    expect(empty?.status).toBe('empty')
    expect(empty?.sizeBytes).toBeUndefined()
  })

  it('answers with a file nobody has described, and says nothing about it', async () => {
    const found = await find({ anchors: [FILES], kinds: ['file'], limit: 50 })
    const undescribed = found.items.find((item) => item.title === 'reserved.bin')

    // Every upload path writes the snippet empty, so this is what a file looks
    // like until somebody calls `describe_file` on it: a title, a kind, and no
    // sentence about what it is. It is still what the tag knows about — leaving
    // it out would hide the files most worth describing — and the answer says
    // nothing rather than repeating the filename back as though it were a
    // description.
    expect(undescribed).toBeDefined()
    expect(undescribed?.snippet).toBeUndefined()
  })

  it('finds the snapshot an earlier revision still carries, deadline and all', async () => {
    const found = await find({ anchors: [FILES], kinds: ['file'], limit: 50 })
    const recovered = found.items.find((item) => item.title === 'moved.json')

    // The rename wrote a revision naming no bytes, so reading the current one
    // alone says nothing. `get_download_url` searches the history for the
    // revision that named the artifact the facet still points at, and this has
    // to give the same answer it does — otherwise one read path calls bytes
    // permanent while the other refuses them for having expired.
    expect(recovered?.status).toBe('expired')
    expect(recovered?.retention).toBe('ephemeral')
    expect(recovered?.bytesExpireAt).toBe(at(2))
    expect(recovered?.mimeType).toBe('application/json')
    expect(recovered?.sizeBytes).toBe(8192)
  })

  it('calls a file whose bytes no revision ever recorded empty, and still says what it was', async () => {
    const found = await find({ anchors: [FILES], kinds: ['file'], limit: 50 })
    const legacy = found.items.find((item) => item.title === 'renamed.txt')

    // Nothing in this file's history names the artifact its facet does, so
    // there is nothing to date the bytes by and nothing to hand a reader:
    // `get_download_url` refuses it in those words, and `empty` is the same
    // answer. The type and the length are still true about the file, so they
    // stay.
    expect(legacy?.status).toBe('empty')
    expect(legacy?.mimeType).toBe('text/plain')
    expect(legacy?.sizeBytes).toBe(4096)
    expect(legacy?.bytesExpireAt).toBeUndefined()
  })

  it('leaves a deleted file out', async () => {
    const found = await find({ anchors: [FILES], kinds: ['file'], limit: 50 })

    expect(byTitle(found)).not.toContain('gone.bin')
  })

  it('answers the same findings whether or not fifty files are in the way', async () => {
    const calm = await find({ anchors: [CALM], kinds: ['note', 'file'], limit: 20 })
    const crowded = await find({ anchors: [CROWDED], kinds: ['note', 'file'], limit: 20 })

    // The same sixty notes, asked for twice: once where fifty files are
    // interleaved with them and once where there are none. Compared against
    // the other answer rather than against a number, because a number written
    // here is a number that can be edited to match whatever the code does.
    expect(calm.items.every((item) => item.kind === 'note')).toBe(true)
    expect(crowded.items.filter((item) => item.kind === 'note').map((item) => item.objectId)).toEqual(
      calm.items.map((item) => item.objectId),
    )
    // And the files really were there to push them out.
    expect(crowded.items.some((item) => item.kind === 'file')).toBe(true)
  })

  it('drops the files past the ride-along budget rather than the findings', async () => {
    const crowded = await find({ anchors: [CROWDED], kinds: ['note', 'file'], limit: 20 })

    expect(crowded.items.filter((item) => item.kind === 'file')).toHaveLength(
      MIXED_ANSWER_FILE_LIMIT,
    )
  })

  it('reaches every file through the cursor when files are what was asked for', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let page = 0; page < 20; page += 1) {
      const answer: ContextResult = await find({
        anchors: [CROWDED],
        kinds: ['file'],
        limit: 7,
        cursor,
      })
      seen.push(...answer.items.map((item) => item.objectId))
      cursor = answer.cursor
      if (!cursor) break
    }

    // The route that loses nothing, and the reason the mixed answer may drop:
    // asked for on their own, files take the limit and the cursor walks all
    // fifty without a gap or a repeat.
    expect(new Set(seen).size).toBe(seen.length)
    expect(seen.sort()).toEqual(
      crowded
        .filter((item) => item.kind === 'file')
        .map((item) => item.objectId)
        .sort(),
    )
  })
})

describe.skipIf(!available)('a file replaced while an answer about it is being made', () => {
  it('refuses rather than joining one version to another', async () => {
    let replaced = false
    /*
     * The moment the fallback goes to the facet.
     *
     * Nothing else in this call reads a transaction, so the operation alone
     * names the window — after the object and its revision were read, before
     * the facet the snapshot is recovered from. Asserting on the answer
     * afterwards could not have shown this: by then the rows agree again.
     */
    proxy.onRequest = async (event) => {
      if (replaced || event.operation !== 'TransactGetItems') return
      replaced = true
      // Cleared before writing, which is the rule for a hook that issues calls.
      proxy.onRequest = undefined
      await replaceFile(raced[0]!)
    }

    await expect(find({ anchors: [RACE_FALLBACK], kinds: ['file'], limit: 50 })).rejects.toThrow(
      /this file changed while the answer was being made/,
    )
    proxy.onRequest = undefined
    // The replacement really happened inside the call, rather than the refusal
    // coming from somewhere else.
    expect(replaced).toBe(true)

    // And nothing carrying the mixture is ever produced. The next call is not a
    // retry of the same reads: the replacement wrote a revision that names its
    // own bytes, so this one answers off the snapshot and never reaches the
    // path that refused.
    const after = await find({ anchors: [RACE_FALLBACK], kinds: ['file'], limit: 50 })
    const item = after.items.find((row) => row.objectId === 'race-fallback')
    expect(item?.mimeType).toBe('image/png')
    expect(item?.sizeBytes).toBe(777)
    expect(item?.status).toBe('readable')
    expect(item?.retention).toBe('permanent')
    // The old description did not survive the new bytes, which is the join the
    // refusal exists to prevent.
    expect(item?.snippet).toBeUndefined()
  })

  it('answers whole when the file it read carried its own snapshot', async () => {
    let replaced = false
    // Between the object hydrate and the revision read, which is the same
    // window one step earlier: this file's bytes are named by the revision, so
    // there is nothing here for a second read to disagree with.
    proxy.onRequest = async (event) => {
      if (replaced || event.operation !== 'BatchGetItem') return
      if (!event.tables?.includes(tableName('ObjectRevision', suffix))) return
      replaced = true
      proxy.onRequest = undefined
      await replaceFile(raced[1]!)
    }

    const found = await find({ anchors: [RACE_CARRIED], kinds: ['file'], limit: 50 })
    proxy.onRequest = undefined
    expect(replaced).toBe(true)

    const item = found.items.find((row) => row.objectId === 'race-carried')
    // One version all the way through: the description and the bytes are both
    // the ones this call hydrated, which is a true answer about a moment that
    // has passed rather than a mixture of two.
    expect(item?.snippet).toBe('what these bytes were when this answer started')
    expect(item?.mimeType).toBe('text/csv')
    expect(item?.sizeBytes).toBe(300)
    expect(item?.status).toBe('readable')

    // The replacement did land, and the call after it says so.
    const after = await find({ anchors: [RACE_CARRIED], kinds: ['file'], limit: 50 })
    expect(after.items.find((row) => row.objectId === 'race-carried')?.mimeType).toBe('image/png')
  })
})

describe.skipIf(!available)('what find_context will read to answer', () => {
  it('refuses more anchors than it can hold heads for', async () => {
    await expect(
      find({ anchors: [...WIDE, 'repo:one-too-many'], limit: 5 }),
    ).rejects.toThrow(/at most 5 anchors/)
  })

  it('reads no more of the driving index than the budget, whatever the anchor count', async () => {
    const queries: string[] = []
    proxy.onRequest = (event) => {
      if (event.operation === 'Query' && event.table === tableName('ObjectTag', suffix)) {
        queries.push(event.table)
      }
    }
    // Five anchors, each holding more than a page, so nothing here ends on its
    // own. The budget is what stops it. That it is counted across the streams
    // rather than per stream is pinned where the counting lives, in
    // `anchors.test.ts`; what this checks is that the real query path is the
    // one being counted.
    await find({ anchors: WIDE, limit: 100 })
    proxy.onRequest = undefined

    expect(queries.length).toBeGreaterThanOrEqual(WIDE.length)
    expect(queries.length).toBeLessThanOrEqual(MAX_DRIVE_PAGES)
  })

  it('hands back a cursor when ten pages went by without a match, and reads on from it', async () => {
    const first = await find({ anchors: [DEEP], types: ['research'], limit: 10 })

    // A thousand rows of the wrong type. Returning no cursor would leave the
    // caller to start again at the top and read the same thousand.
    expect(first.items).toEqual([])
    expect(first.cursor).toBeTruthy()

    const second = await find({
      anchors: [DEEP],
      types: ['research'],
      limit: 10,
      cursor: first.cursor,
    })
    expect(second.items.map((item) => item.title)).toEqual(['wanted'])
  })

  it('pages through an anchor without a gap or a repeat', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let page = 0; page < 10; page += 1) {
      const answer: ContextResult = await find({
        anchors: [OVERLAP_A, OVERLAP_B],
        types: ['research'],
        limit: 2,
        cursor,
      })
      seen.push(...answer.items.map((item) => item.title))
      cursor = answer.cursor
      if (!cursor) break
    }

    // The same four the retirement helper sees, in the same order, arrived two
    // at a time. A cursor that moved only past matches would have repeated the
    // rows it filtered out.
    expect(seen).toEqual(['both-new', 'a-only', 'b-only', 'both-old'])
  })

  it('stops offering a cursor once the anchors have been read to the end', async () => {
    const answer = await find({ anchors: [OVERLAP_A, OVERLAP_B], types: ['research'], limit: 50 })
    expect(answer.cursor).toBeUndefined()
  })

  it('takes the same anchor twice as the one anchor it is', async () => {
    // Nothing says an array's elements are distinct, so this is a real input.
    // It used to die inside the merge: two passes of the loop, one buffer, and
    // the second pass reading a head the first had already taken.
    const twice = await find({ anchors: [OVERLAP_A, OVERLAP_A], types: ['research'], limit: 50 })
    const once = await find({ anchors: [OVERLAP_A], types: ['research'], limit: 50 })

    expect(twice.items.map((item) => item.title)).toEqual(once.items.map((item) => item.title))
  })

  it('counts the anchors it was given after uniquing them', async () => {
    // Five distinct anchors written six times is still five streams to merge,
    // and refusing it would be refusing a question that has an answer.
    await expect(find({ anchors: [...WIDE, WIDE[0]!], limit: 5 })).resolves.toBeTruthy()
  })

  it('refuses rather than answering across an index that is behind', async () => {
    const first = await find({ anchors: [SKEW_A, SKEW_B], types: ['research'], limit: 1 })
    expect(first.items.map((item) => item.title)).toEqual(['skew-shared'])
    expect(first.cursor).toBeTruthy()

    // The second anchor's row for `skew-shared` is still at the older key, so
    // it is below the cursor and offered again. Answering with it would hand
    // the caller the same object twice; passing it by would leave the cursor
    // below a key that is about to move above it. Neither, then — the caller
    // still holds the cursor it asked with.
    await expect(
      find({ anchors: [SKEW_A, SKEW_B], types: ['research'], limit: 10, cursor: first.cursor }),
    ).rejects.toThrow(/still catching up/)
  })

  it('refuses when the only row it can see is the one that is behind', async () => {
    // Nothing here is a duplicate: there is one anchor and one row. What makes
    // it dangerous is the cursor it would otherwise hand back, pointing below a
    // key the index is about to write above.
    await expect(find({ anchors: [LAG], types: ['research'], limit: 10 })).rejects.toThrow(
      /still catching up/,
    )
  })

  it('fetches the facets of a page of tasks in one request', async () => {
    const batches: number[] = []
    proxy.onRequest = (event) => {
      if (event.operation === 'BatchGetItem') batches.push(1)
    }
    await find({ anchors: [TASKS], kinds: ['task'], limit: 50 })
    proxy.onRequest = undefined

    // One hydrate and one facet read for the page — not one `GetItem` per task,
    // which is what the tag-driven task listing still does.
    expect(batches.length).toBeLessThanOrEqual(2)
  })

  it('reads the objects it compares against the index consistently', async () => {
    const reads: (boolean | undefined)[] = []
    proxy.onRequest = (event) => {
      if (event.operation === 'BatchGetItem' && event.tables?.includes(tableName('Object', suffix))) {
        reads.push(event.consistentRead)
      }
    }
    await find({ anchors: [TASKS], limit: 50 })
    proxy.onRequest = undefined

    // Asserted on the wire because that is where it shows. DynamoDB Local
    // answers the same either way, so the answer cannot tell these apart — and
    // the check this hydrate feeds is a comparison against a *different* read,
    // which means nothing if this one may be the stale half of it.
    expect(reads.length).toBeGreaterThan(0)
    expect(reads.every((consistent) => consistent === true)).toBe(true)
  })

  it('leaves the retirement helper reading as cheaply as it did', async () => {
    const reads: (boolean | undefined)[] = []
    proxy.onRequest = (event) => {
      if (event.operation === 'BatchGetItem' && event.tables?.includes(tableName('Object', suffix))) {
        reads.push(event.consistentRead)
      }
    }
    await findingCandidates({ anchors: [OVERLAP_A], types: ['research'], limit: 50 })
    proxy.onRequest = undefined

    // It compares nothing against the index, so it pays for nothing. This is
    // the same read it made before the split, which is the whole contract.
    expect(reads).toEqual([false])
  })
})


/**
 * The half of the lagging-projection contract that this path was missing.
 *
 * `find_context` refuses a tag row the index has not caught up with. It read
 * the facet beside it eventually consistently and, when that read came back
 * with nothing, called the task `inbox` — so a task waiting on somebody was
 * offered as one to triage, and a read that landed on `done` dropped the row
 * and moved the cursor past it, out of that continuation's reach for good.
 */
describe.skipIf(!available)('the status row a task answer depends on', () => {
  it('is read strongly, on the wire', () => {
    // The assertion has to be about the request. DynamoDB Local answers a
    // consistent read and an eventually consistent one identically, so reading
    // the rows back would pass just as happily against code that had stopped
    // asking — which is the mistake this file's neighbour already documents for
    // the object hydrate.
    return (async () => {
      const reads: (boolean | undefined)[] = []
      proxy.onRequest = (event) => {
        if (
          event.operation === 'BatchGetItem' &&
          event.tables?.includes(tableName('TaskFacet', suffix))
        ) {
          reads.push(event.consistentRead)
        }
      }
      await find({ anchors: [TASKS], kinds: ['task'], limit: 50 })
      proxy.onRequest = undefined

      expect(reads.length).toBeGreaterThan(0)
      expect(reads.every((consistent) => consistent === true)).toBe(true)
    })()
  })

  it('refuses the whole answer when a task has none, rather than calling it inbox', async () => {
    await expect(find({ anchors: [FACETLESS], kinds: ['task'], limit: 50 })).rejects.toThrow(
      /fl-task has no status row/,
    )
  })

  it('refuses a mixed answer too, rather than returning the findings without it', async () => {
    // Half an answer is the same fault one step smaller: the caller cannot tell
    // that a task was left out of it. Kinds named, because a caller that names
    // none is still being answered about notes alone.
    await expect(find({ anchors: [FACETLESS], kinds: ['note', 'task'], limit: 50 })).rejects.toThrow(
      /has no status row/,
    )
  })

  it('answers about the findings on that anchor when no task was asked for', async () => {
    // The refusal is scoped to what it is actually about. A notes-only caller
    // never reads a facet, so nothing here is its problem.
    const found = await find({ anchors: [FACETLESS], kinds: ['note'], limit: 50 })
    expect(found.items.map((item) => item.title)).toEqual(['a finding beside it'])
  })
})

/**
 * Which types an anchor is answered about, and what naming none of them means.
 *
 * The rule every instruction to call this first rests on: an empty answer has
 * to mean the anchor is empty. It did not. A caller naming no `types` had the
 * four durable ones substituted for it, and a note carrying no `type:` tag
 * matched none of those — so it was recorded, and then nothing could ask for
 * it. "Not finding it" and "there is nothing there" were the same answer.
 */
describe.skipIf(!available)('what find_context filters by type', () => {
  const byId = (result: ContextResult) => result.items.map((item) => item.objectId).sort()

  it('answers with every note under the anchor when no type was named', async () => {
    const found = await find({ anchors: [UNTYPED], limit: 50 })

    // Including the one with no type, which is what makes an empty answer
    // readable as an empty anchor.
    expect(byId(found)).toEqual(['un-none', 'un-plan', 'un-runbook'])
  })

  it('narrows to the type a caller did name, and leaves the untyped note out', async () => {
    const found = await find({ anchors: [UNTYPED], types: ['plan'], limit: 50 })

    // Naming a type is still a filter, and a note with no type is outside every
    // one of them: a caller asking for plans is asking for plans.
    expect(byId(found)).toEqual(['un-plan'])
  })

  it('filters on a type suggest_tags recommends and this could not ask for', async () => {
    const found = await find({ anchors: [UNTYPED], types: ['runbook'], limit: 50 })

    // The mismatch the widening closes. Before, this came back empty while the
    // runbook sat under the anchor, because `runbook` was not among the four.
    expect(byId(found)).toEqual(['un-runbook'])
  })

  it('refuses a type it cannot filter on rather than answering with nothing', async () => {
    // An unrecognised type silently matching nothing is an empty page that
    // reads exactly like an empty anchor — the same fault one argument over.
    await expect(find({ anchors: [UNTYPED], types: ['postmortem'], limit: 50 })).rejects.toThrow(
      /types must be drawn from/,
    )
  })
})

/**
 * The work log, from the other side: what `record_progress` wrote, read back
 * through the call an agent makes when it picks the work up again.
 *
 * Every log is written to one object per project, under the `project:` tag that
 * names it — so it was always under an anchor and never in an answer, because
 * it carried no type among the four. Asking a person "where did we get to?" was
 * the only route to it, which is what `type:progress` and the empty filter end.
 */
describe.skipIf(!available)('find_context answers with the work log', () => {
  const PROJECT = 'context-log'
  const ANCHOR = workLogTag(PROJECT)
  const logId = `log-${normalizeName(PROJECT)}`

  const append = (summary: string) =>
    handler({
      typeName: 'Mutation',
      fieldName: 'recordProgress',
      arguments: { project: PROJECT, summary, agent: 'an-agent' },
      identity,
    })

  it('types the log, so a caller can both reach it and narrow to it', async () => {
    await append('got this far')

    const { Item } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: logId },
        ConsistentRead: true,
      }),
    )
    const tags = (Item?.tags ?? []) as string[]
    expect(tags).toContain('type:progress')
    // And not this, which is what keeps a log an event: `findingKeysOf` gates
    // on the status before it looks at the type, so the log claims no
    // `FindingCurrent` row and no later entry retires the one before it.
    expect(tags).not.toContain('status:current')

    const found = await find({ anchors: [ANCHOR], limit: 50 })
    expect(found.items.map((item) => item.objectId)).toContain(logId)

    const narrowed = await find({ anchors: [ANCHOR], types: ['progress'], limit: 50 })
    expect(narrowed.items.map((item) => item.objectId)).toEqual([logId])
  })

  it('types a log that was written before it was typed, on its next entry', async () => {
    // What every existing log looks like, produced by taking the tag off one
    // rather than by hand-building an object: the migration is the next write,
    // and this is the state it has to work from.
    const { Item } = await db.send(
      new GetCommand({
        TableName: tableName('Object', suffix),
        Key: { workspaceId: WORKSPACE_ID, objectId: logId },
        ConsistentRead: true,
      }),
    )
    const before = ((Item?.tags ?? []) as string[]).filter((tag) => tag !== 'type:progress')
    await db.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: tableName('Object', suffix),
              Key: { workspaceId: WORKSPACE_ID, objectId: logId },
              UpdateExpression: 'SET tags = :tags',
              ExpressionAttributeValues: { ':tags': before },
            },
          },
          {
            Delete: {
              TableName: tableName('ObjectTag', suffix),
              Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, logId), tag: 'type:progress' },
            },
          },
        ],
      }),
    )
    expect(
      (await find({ anchors: [ANCHOR], types: ['progress'], limit: 50 })).items,
    ).toHaveLength(0)
    // Reachable all the same, which is why no migration job is needed: the
    // anchor alone finds it, and the type arrives with the next entry.
    expect((await find({ anchors: [ANCHOR], limit: 50 })).items.map((item) => item.objectId)).toContain(logId)

    await append('and further')

    const narrowed = await find({ anchors: [ANCHOR], types: ['progress'], limit: 50 })
    expect(narrowed.items.map((item) => item.objectId)).toEqual([logId])
  })
})
