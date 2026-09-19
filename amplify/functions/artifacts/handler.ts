import {
  CopyObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactGetCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb'
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

import { MAX_ARTIFACT_BYTES, RESERVATION_MS, WORKSPACE_ID } from '../../shared/constants'
import { uploadMatchesDeclaration } from '../../shared/decisions'
import {
  artifactKey,
  asRetention,
  epochSeconds,
  readWindow,
  retentionExpiry,
} from '../../shared/retention'
import { newId } from '../../shared/ids'
import { fenceForImport, importInProgressMessage, refusedByImport } from '../shared/transfer'
import {
  actorPk,
  actorSk,
  kindTitlePk,
  kindUpdatedPk,
  kindUpdatedSk,
  parentNamePk,
  parentNameSk,
  tagSk,
  workspaceObjectId,
  wsUpdatedPk,
  wsUpdatedSk,
} from '../../shared/keys'
import { blobLive, reserveBlob } from '../shared/blobs'
import { artifactSnapshotOf, recoverSnapshot } from '../shared/snapshots'
import type { ArtifactSnapshot } from '../shared/snapshots'
import { isConflict } from '../shared/conflict'

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const s3 = new S3Client({})

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

const bucket = (): string => {
  const name = process.env.ARTIFACT_BUCKET
  if (!name) throw new Error('ARTIFACT_BUCKET is not set')
  return name
}

/**
 * Sends a write transaction with the import fence on it.
 *
 * The same wrapper `objects/handler.ts` has, over the same rule in
 * `shared/transfer.ts`: an upload is a write like any other, and one that
 * committed while an import was restoring the deployment would leave a file in
 * a workspace the import is about to declare restored from an archive that
 * never carried it.
 */
const sendFenced = async (
  items: NonNullable<TransactWriteCommandInput['TransactItems']>,
): Promise<void> => {
  const fenced = fenceForImport(items)
  try {
    await db.send(new TransactWriteCommand({ TransactItems: fenced.items }))
  } catch (error) {
    const held = refusedByImport(error, fenced.at)
    if (held) {
      console.log(JSON.stringify({ event: 'artifact.import_held', importId: held.transferId }))
      throw new Error(importInProgressMessage(held))
    }
    throw error
  }
}

type ResolverEvent<Args> = {
  fieldName: string
  arguments: Args
  identity?: { sub?: string; userArn?: string } | null
}

/** How long a download link lives. Long enough to follow, short enough not to be a credential. */
const DOWNLOAD_TTL_SECONDS = 300

const actorOf = (event: ResolverEvent<unknown>): string => {
  const fromToken = event.identity?.sub
  if (fromToken) return fromToken
  const declared = (event.arguments as { actorId?: string } | undefined)?.actorId
  if (event.identity?.userArn && declared) return declared
  throw new Error('unauthenticated')
}

const requireMember = async (event: ResolverEvent<unknown>): Promise<string> => {
  const memberId = actorOf(event)
  const { Item } = await db.send(
    new GetCommand({
      TableName: table('MEMBER_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, memberId },
      ConsistentRead: true,
    }),
  )
  if (!Item || Item.status !== 'active') throw new Error('not an active member of this workspace')
  return memberId
}

type InitiateArgs = {
  objectId: string
  size: number
  checksumSha256: string
  declaredMimeType?: string | null
  retention?: string | null
  actorId?: string | null
}

/**
 * Reserve an upload, and hand back a URL that only accepts the bytes claimed.
 *
 * The checksum is part of what the URL signs, so S3 itself rejects a body that
 * does not match — a checksum the client merely states and nobody reads back
 * proves nothing. It is checked twice: here by S3 at PUT time, and again at
 * commit against what was declared now.
 *
 * Two keys are reserved before the URL exists, because two keys will hold bytes
 * before anything names them: the one this URL writes to, and the one the
 * commit copies to.
 */
const initiateUpload = async (event: ResolverEvent<InitiateArgs>) => {
  const memberId = await requireMember(event)
  const { objectId, size, checksumSha256 } = event.arguments

  if (size <= 0 || size > MAX_ARTIFACT_BYTES) {
    // Single PUT only in the first slice. The cap is what makes deferring
    // multipart safe rather than merely postponed.
    throw new Error(`size must be between 1 and ${MAX_ARTIFACT_BYTES} bytes`)
  }

  const { Item: object } = await db.send(
    new GetCommand({
      TableName: table('OBJECT_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  if (!object || object.deletedAt) throw new Error('no such file')
  if (object.kind !== 'file') throw new Error('only a file can carry an artifact')

  const artifactId = newId()
  const now = new Date()
  const s3Key = `pending/${artifactId}`
  /*
   * Permanent unless the caller says otherwise.
   *
   * This path uploads against a node somebody already placed in the tree, and
   * placing it was the decision to keep it. `put_file`, which asks for no
   * placement at all, defaults the other way.
   */
  const retention = asRetention(event.arguments.retention, 'permanent')
  const destinationKey = artifactKey(retention, artifactId)

  // One transaction, because checking the file and writing the rows have to be
  // a single event. Read and then write, which is how this ran until now, leaves
  // a window in which the file goes away between the two and the upload outlives
  // it. The read above stays for its error messages — it can say whether the
  // file is missing or merely not a file — and the condition here is what makes
  // that answer still true when the rows are written.
  //
  // Both keys are reserved, not only the one being uploaded to. The destination
  // is already decided here — the retention settles which prefix it is — and
  // `completeUpload` copies to it *before* its own transaction, so reserving
  // `pending/` alone would leave the copy's bytes named by nothing every time
  // that transaction failed.
  try {
    await sendFenced([
            {
              ConditionCheck: {
                TableName: table('OBJECT_TABLE'),
                Key: { workspaceId: WORKSPACE_ID, objectId },
                // The purge fence rides on the same check, and this is why the
                // read above could never have carried it: "the object was not
                // being purged when I looked" is not a fact about the moment
                // these rows are written. A reservation made after a purge is a
                // promise about bytes nothing will ever collect on this
                // object's behalf again.
                ConditionExpression:
                  'attribute_exists(objectId) AND kind = :file AND attribute_not_exists(deletedAt)' +
                  ' AND attribute_not_exists(purgeState)',
                ExpressionAttributeValues: { ':file': 'file' },
              },
            },
            {
              Put: {
                TableName: table('ARTIFACT_TABLE'),
                Item: {
                  artifactId,
                  workspaceId: WORKSPACE_ID,
                  objectId,
                  memberId,
                  s3Key,
                  size,
                  checksumSha256,
                  // Read back from S3 later, but never verified: S3 returns what
                  // the uploader set. It is a hint for display and no basis for a
                  // decision.
                  declaredMimeType: event.arguments.declaredMimeType ?? undefined,
                  state: 'pending',
                  expiresAt: new Date(now.getTime() + RESERVATION_MS).toISOString(),
                  // Recorded now because it decides where the commit copies to,
                  // but the clock only starts when it gets there.
                  retention,
                  createdAt: now.toISOString(),
                  __typename: 'Artifact',
                },
                ConditionExpression: 'attribute_not_exists(artifactId)',
              },
            },
            reserveBlob({ objectId, s3Key, artifactId, now }),
            reserveBlob({ objectId, s3Key: destinationKey, artifactId, now }),
    ])
    } catch (error) {
      if (isConflict(error)) {
        throw new Error('this file changed while the upload was being reserved; re-read and retry')
      }
      throw error
    }

    const url = await getSignedUrl(
      s3,
      new PutObjectCommand({
        Bucket: bucket(),
        Key: s3Key,
        ChecksumSHA256: checksumSha256,
        ContentLength: size,
        ContentType: event.arguments.declaredMimeType ?? undefined,
      }),
      {
        expiresIn: 900,
        // Two settings, for two different reasons. `signableHeaders` puts them in
        // the signature; `unhoistableHeaders` keeps the checksum out of the query
        // string, where the presigner would otherwise move it. Left hoisted, S3
        // rejects an upload that sends the header — and sending it is the
        // contract, because the checksum is what makes the reservation mean
        // anything: bytes that do not match fail at PUT rather than at commit.
        signableHeaders: new Set([
          'content-length',
          'x-amz-checksum-sha256',
          ...(event.arguments.declaredMimeType ? ['content-type'] : []),
        ]),
        unhoistableHeaders: new Set(['x-amz-checksum-sha256']),
      },
    )

    console.log(
      JSON.stringify({ event: 'artifact.initiated', artifactId, objectId, size, retention }),
    )
    return {
      artifactId,
      url,
      // The uploader has to send these, or the signature will not match.
      requiredHeaders: JSON.stringify({
        'x-amz-checksum-sha256': checksumSha256,
        'content-length': String(size),
        ...(event.arguments.declaredMimeType
          ? { 'content-type': event.arguments.declaredMimeType }
          : {}),
      }),
    }
  }

  type CompleteArgs = {
    artifactId: string
    objectId: string
    expectedRevisionId: string
    actorId?: string | null
    agent?: string | null
  }

  /**
   * Commit an upload, in four steps that cannot be reordered.
   *
   * 1. `HeadObject` with checksums on, to learn the pending object's `VersionId`,
   *    size and checksum, and compare them with what was declared.
   * 2. Copy to `committed/{artifactId}` naming **that** source version. A copy
   *    without a version takes whatever is current, so a presigned PUT reused
   *    between steps 1 and 2 would leave the revision pointing at bytes nobody
   *    checked.
   * 3. Read the destination version out of the copy response.
   * 4. One transaction: the revision, the object, the facet and the artifact row.
   *
   * The destination version is written as a value, not asserted as a condition:
   * it did not exist until step 3, so there was nothing to compare it against.
   */
  const completeUpload = async (event: ResolverEvent<CompleteArgs>) => {
    const memberId = await requireMember(event)
    const { artifactId, objectId, expectedRevisionId } = event.arguments

    const { Item: artifact } = await db.send(
      new GetCommand({
        TableName: table('ARTIFACT_TABLE'),
        Key: { artifactId },
        ConsistentRead: true,
      }),
    )
    if (!artifact) throw new Error('no such upload')
    if (artifact.state !== 'pending') throw new Error('this upload was already committed')
    if (String(artifact.objectId) !== objectId || String(artifact.workspaceId) !== WORKSPACE_ID) {
      throw new Error('this upload belongs to something else')
    }

    // 1. What is actually there, and which version of it.
    let head
    try {
      head = await s3.send(
        new HeadObjectCommand({
          Bucket: bucket(),
          Key: String(artifact.s3Key),
          ChecksumMode: 'ENABLED',
        }),
      )
    } catch (error) {
      // The most common reason to be here is that the PUT never happened, and
      // saying so beats passing an SDK error name to the caller.
      console.error(
        JSON.stringify({
          event: 'artifact.head_failed',
          artifactId,
          message: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        }),
      )
      throw new Error('the bytes for this upload are not there; PUT them before completing')
    }
    const verdict = uploadMatchesDeclaration(head, {
      size: Number(artifact.size),
      checksumSha256: String(artifact.checksumSha256),
    })
    if (!verdict.ok) throw new Error(`${verdict.reason}; refusing to commit`)
    const sourceVersionId = head.VersionId!

    // 2. Copy that exact version, to whichever prefix the reservation chose. It
    // is read from the row rather than recomputed, because the row is what the
    // `ObjectBlob` reservation was written against.
    const retention = asRetention(artifact.retention ? String(artifact.retention) : null, 'permanent')
    const committedKey = artifactKey(retention, artifactId)
    const copy = await s3.send(
      new CopyObjectCommand({
        Bucket: bucket(),
        Key: committedKey,
        CopySource: `${bucket()}/${encodeURIComponent(String(artifact.s3Key))}?versionId=${sourceVersionId}`,
      }),
    )

    // 3. The version the revision will name.
    const versionId = copy.VersionId
    if (!versionId) throw new Error('the copy produced no version; refusing to commit')

    const at = new Date()
    const now = at.toISOString()
    // The clock starts at the commit and not at the reservation. Until now there
    // was nothing anybody could read, and an upload that took its full hour to
    // arrive should not arrive with an hour of its life already spent.
    const artifactExpiresAt = retentionExpiry(retention, at)
    const revisionId = newId()
    const { Item: object } = await db.send(
      new GetCommand({
        TableName: table('OBJECT_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        ConsistentRead: true,
      }),
    )
    if (!object) throw new Error('no such file')

    /*
     * Whether this file has ever been shown.
     *
     * A node created for an upload is deliberately kept out of its parent's
     * listing until the bytes are here: it has to exist before an upload can be
     * reserved against it, and one that is listed in between is a file that can
     * be seen and cannot be opened. Whoever was uploading may never come back —
     * the tab closes, the machine sleeps — so the publishing cannot be theirs to
     * do. It is this transaction's, which is the one that makes the file mean
     * something.
     */
    const { Item: facet } = await db.send(
      new GetCommand({
        TableName: table('FILE_FACET_TABLE'),
        Key: { workspaceId: WORKSPACE_ID, objectId },
        ConsistentRead: true,
      }),
    )
    const publishing = Boolean(facet) && !facet!.parentNamePk
    const parentObjectId = facet?.parentObjectId ? String(facet.parentObjectId) : undefined

    // Every tag row's sort key carries the object's update time, so a write that
    // leaves them behind puts this file in the wrong place in every tag listing.
    const { Items: tagRows } = await db.send(
      new QueryCommand({
        TableName: table('OBJECT_TAG_TABLE'),
        KeyConditionExpression: 'workspaceObjectId = :k',
        ExpressionAttributeValues: { ':k': workspaceObjectId(WORKSPACE_ID, objectId) },
        ConsistentRead: true,
      }),
    )

    // 4. Everything else, at once.
    try {
      await sendFenced([
          {
            Put: {
              TableName: table('REVISION_TABLE'),
              Item: {
                workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId),
                revisionId,
                workspaceId: WORKSPACE_ID,
                objectId,
                parentRevisionId: String(object.currentRevisionId),
                content: '',
                createdByActorId: memberId,
                // A signed-in caller is the web UI whatever it claims; only the
                // MCP handler names an agent, from the key it verified.
                createdByAgent: event.identity?.sub ? 'web' : (event.arguments.agent ?? undefined),
                createdAt: now,
                actorPk: actorPk(WORKSPACE_ID, memberId),
                actorSk: actorSk(now, revisionId),
                // The revision carries a snapshot, not a pointer to the current
                // artifact: `currentArtifactId` alone could not restore this one.
                artifactId,
                artifactVersionId: versionId,
                artifactChecksumSha256: String(artifact.checksumSha256),
                artifactSize: Number(artifact.size),
                artifactDeclaredMimeType: artifact.declaredMimeType
                  ? String(artifact.declaredMimeType)
                  : undefined,
                // Both belong to the revision rather than to a lookup. The
                // artifact row expires and the prefix is no longer derivable from
                // the id, so a revision that did not record them would stop being
                // able to say what it names.
                artifactS3Key: committedKey,
                artifactExpiresAt,
                __typename: 'ObjectRevision',
              },
              ConditionExpression: 'attribute_not_exists(revisionId)',
            },
          },
          {
            Update: {
              TableName: table('OBJECT_TABLE'),
              Key: { workspaceId: WORKSPACE_ID, objectId },
              UpdateExpression:
                'SET currentRevisionId = :rev, updatedAt = :now, lastEditedByActorId = :actor,' +
                ' wsUpdatedSk = :wsSk, kindUpdatedSk = :kindSk' +
                // Everything a pending file was kept out of, restored in the one
                // write that makes it a file: the kind listing, the title index,
                // and the deadline it was being waited on by.
                (publishing
                  ? ', wsUpdatedPk = :wsPk, kindUpdatedPk = :kindPk, kindTitlePk = :titlePk' +
                    ' REMOVE pendingUntil, pendingPk'
                  : ''),
              // The copy to `committed/` has already happened by the time this
              // runs, so this condition is what decides whether those bytes
              // become a revision or an orphan the collector takes. A purge
              // landing in that gap must make it the second: its worker read
              // the revision pages before this one would have existed.
              ConditionExpression:
                'currentRevisionId = :expected AND attribute_not_exists(deletedAt)' +
                ' AND attribute_not_exists(purgeState)',
              ExpressionAttributeValues: {
                ':rev': revisionId,
                ':now': now,
                ':actor': memberId,
                ':wsSk': wsUpdatedSk(now, objectId),
                ...(publishing
                  ? {
                      // The feed key too. A pending file was never announced,
                      // so this is where it enters the feed at all, and it
                      // enters as what it now is rather than as an empty record
                      // somebody would have had to ask about.
                      ':wsPk': wsUpdatedPk(WORKSPACE_ID),
                      ':kindPk': kindUpdatedPk(WORKSPACE_ID, 'file'),
                      ':titlePk': kindTitlePk(WORKSPACE_ID, 'file'),
                    }
                  : {}),
                // The kind listing orders by this. Updating only the feed key
                // would leave a file that was just replaced sitting where it was
                // a week ago in `/files`.
                ':kindSk': kindUpdatedSk(now, objectId),
                ':expected': expectedRevisionId,
              },
            },
          },
          {
            Update: {
              TableName: table('FILE_FACET_TABLE'),
              Key: { workspaceId: WORKSPACE_ID, objectId },
              UpdateExpression:
                'SET currentArtifactId = :artifact, size = :size, declaredMimeType = :mime' +
                (publishing ? ', parentNamePk = :parentPk, parentNameSk = :parentSk' : ''),
              ExpressionAttributeValues: {
                ':artifact': artifactId,
                ':size': Number(artifact.size),
                ':mime': artifact.declaredMimeType ? String(artifact.declaredMimeType) : null,
                ...(publishing
                  ? {
                      ':parentPk': parentNamePk(WORKSPACE_ID, String(parentObjectId)),
                      ':parentSk': parentNameSk(String(facet!.normalizedName ?? ''), objectId),
                    }
                  : {}),
              },
            },
          },
          // A file appearing in a directory is a child of it, and the counter is
          // what decides whether that directory may be deleted. It was not
          // incremented while the file was unlisted, for the same reason.
          ...(publishing && parentObjectId
            ? [
                {
                  ConditionCheck: {
                    TableName: table('OBJECT_TABLE'),
                    Key: { workspaceId: WORKSPACE_ID, objectId: parentObjectId },
                    ConditionExpression:
                      'attribute_exists(objectId) AND kind = :directory AND' +
                      ' attribute_not_exists(deletedAt)',
                    ExpressionAttributeValues: { ':directory': 'directory' },
                  },
                },
                {
                  Update: {
                    TableName: table('FILE_FACET_TABLE'),
                    Key: { workspaceId: WORKSPACE_ID, objectId: parentObjectId },
                    UpdateExpression: 'ADD childCount :one',
                    ConditionExpression: 'attribute_exists(objectId)',
                    ExpressionAttributeValues: { ':one': 1 },
                  },
                },
              ]
            : []),
          ...(tagRows ?? []).map((row) => ({
            Update: {
              TableName: table('OBJECT_TAG_TABLE'),
              Key: { workspaceObjectId: String(row.workspaceObjectId), tag: String(row.tag) },
              UpdateExpression: 'SET tagSk = :sk, updatedAt = :now',
              ExpressionAttributeValues: { ':sk': tagSk(now, objectId), ':now': now },
            },
          })),
          {
            Update: {
              TableName: table('ARTIFACT_TABLE'),
              Key: { artifactId },
              UpdateExpression:
                'SET #state = :committed, s3Key = :key, versionId = :version' +
                (artifactExpiresAt ? ', expiresAtEpoch = :ttl' : ''),
              // `versionId` must still be unset: the destination version is a
              // value produced in step 3, not something to compare against.
              ConditionExpression:
                '#state = :pending AND attribute_not_exists(versionId) AND expiresAt >= :now',
              ExpressionAttributeNames: { '#state': 'state' },
              ExpressionAttributeValues: {
                ':committed': 'committed',
                ':pending': 'pending',
                ':version': versionId,
                ':key': committedKey,
                ':now': now,
                // Epoch seconds, and only on an artifact that expires. DynamoDB
                // deletes the row some time after this — within a couple of days,
                // not at the instant — which is why nothing reads it to decide
                // whether the bytes may still be handed out.
                ...(artifactExpiresAt ? { ':ttl': epochSeconds(artifactExpiresAt) } : {}),
              },
            },
          },
          /*
           * The destination stops being collectable here, and only here.
           *
           * Its `pending/` row is deliberately left `reserved`. The PUT URL handed
           * out at initiate is good for its whole window and can put those bytes
           * back after this commit, so the row has to outlive the upload it
           * belongs to; collection takes both the row and every version of the key
           * once the window has closed.
           *
           * An upload initiated before this reservation existed has no row, and
           * this condition refuses it. That is what the rollout order is for: no
           * writer commits against a reservation nobody made, and the windows
           * already handed out are waited out rather than worked around.
           */
          blobLive(objectId, committedKey, now, artifactExpiresAt),
      ])
  } catch (error) {
    // Every other write here turns a cancelled transaction into a sentence.
    // This one let the raw exception out, so a caller could not tell "somebody
    // changed this while you were uploading" from a fault — and a screen
    // deciding whether to re-read had nothing to decide on.
    if (isConflict(error)) {
      throw new Error('conflict: this file changed since you loaded it')
    }
    throw error
  }

  console.log(
    JSON.stringify({
      event: 'artifact.committed',
      artifactId,
      objectId,
      versionId,
      retention,
      actorId: memberId,
    }),
  )
  // Enough of the revision to be shown without asking again. The listings it
  // now belongs to are secondary indexes, and those are not readable the
  // instant a write returns — a caller that rendered by re-reading them would
  // sometimes fail to find what it had just been told had succeeded.
  return {
    objectId,
    revisionId,
    updatedAt: now,
    artifactId,
    artifactSize: Number(artifact.size),
    artifactExpiresAt,
  }
}

type DownloadArgs = { objectId: string; revisionId?: string | null; actorId?: string | null }

/**
 * The bytes a file still names, when its current revision has stopped saying so.
 *
 * Only reached on the way to refusing, so a file whose revision carries its own
 * snapshot — every file written since — pays nothing for this.
 *
 * **The object and the facet are read as one transaction, and that is the whole
 * point of this function.** Two strongly consistent reads are each current when
 * they happen and say nothing about each other: `completeUpload` moves
 * `currentRevisionId` and `currentArtifactId` together, so a commit landing
 * between two separate reads yields the old revision beside the new artifact.
 * Recovering from that pair would answer with the revision the caller asked
 * about and the bytes of a different one — precisely the thing this endpoint
 * promises never to do, and the reason `ConsistentRead` on each read was not
 * enough.
 *
 * Being current is then checked against *that* pair rather than against the
 * earlier read, because the facet speaks only for what the file is now. A
 * revision that stopped being current in between is one this cannot speak for
 * at all, so it says so instead of guessing across the interval. Answering
 * about whatever became current instead would be answering a question nobody
 * asked, one read later, with the same problem one level down.
 */
const recoverFromFacet = async (
  objectId: string,
  revisionId: string,
): Promise<ArtifactSnapshot | undefined> => {
  const { Responses } = await db.send(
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
  const object = Responses?.[0]?.Item
  const facet = Responses?.[1]?.Item

  if (String(object?.currentRevisionId) !== revisionId) {
    throw new Error('this file changed while the link was being made; ask again')
  }
  if (!facet?.currentArtifactId) return undefined
  return recoverSnapshot(db, table('REVISION_TABLE'), objectId, String(facet.currentArtifactId))
}

/**
 * A short-lived link to the bytes a revision names, while they still exist.
 *
 * Always the version that revision recorded, never "whatever is current": a
 * presigned PUT can replace a key while its window is open, so a key alone does
 * not identify bytes.
 *
 * The expiry check is `readWindow` and lives nowhere else. Neither the TTL on
 * the artifact row nor the lifecycle rule on the bucket makes anything
 * unreadable when it should become unreadable — they reclaim space on their own
 * schedules — so refusing is this function's job, and it must stay one
 * function as more read paths arrive.
 */
const getDownloadUrl = async (event: ResolverEvent<DownloadArgs>) => {
  await requireMember(event)
  const { objectId } = event.arguments

  const { Item: object } = await db.send(
    new GetCommand({
      TableName: table('OBJECT_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  if (!object) throw new Error('no such file')
  /*
   * A purged file hands out no new link, and the check is on the object even
   * though the bytes are named by a revision.
   *
   * `revisionId` is the caller's argument, so naming the revision from just
   * before the purge asks for the one artifact version the worker has not
   * reached yet — and would go on asking, successfully, for as long as it takes
   * to get there. That window is the whole of what this closes. The request is
   * what destroyed the object's answerability; the revision it named still
   * carries a perfectly good snapshot, which is why nothing on the revision
   * could refuse this and why the object is what is asked.
   *
   * **`purgeState` only.** An ordinary deletion is a tombstone, and a
   * tombstone's history is meant to stay reachable — its revisions still say
   * what they said and still name their bytes. Purge is the one act that takes
   * the content away, so it is the one that closes the link.
   *
   * Refused in its own words rather than by falling into `readWindow` below: a
   * caller told "these bytes have expired" would wait, and there is nothing to
   * wait for.
   */
  if (object.purgeState) {
    console.log(JSON.stringify({ event: 'download.refused', reason: 'purged', objectId }))
    throw new Error('this file has been purged; its content is being destroyed and is not handed out')
  }

  const revisionId = event.arguments.revisionId ?? String(object.currentRevisionId)
  const { Item: revision } = await db.send(
    new GetCommand({
      TableName: table('REVISION_TABLE'),
      Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId), revisionId },
      // Strong, like the object above it. The screen asks for this link within
      // a moment of the commit that wrote the revision, and an eventual read
      // that has not caught up says the revision carries no bytes — which is
      // the same answer as a file nobody has uploaded to yet.
      ConsistentRead: true,
    }),
  )
  /*
   * What this revision names — or, for the current one, what it should have
   * named.
   *
   * `renameNode` and `moveNode` used to write a revision with no snapshot at
   * all, so a file renamed before that was fixed reads as one whose bytes have
   * vanished, while its facet still names them and the bucket still holds them.
   * Recovery is confined to the current revision because the facet speaks only
   * for what the file is now; an older revision that recorded nothing is left
   * recording nothing rather than being handed today's bytes under its date.
   *
   * The test here only decides whether it is worth going and looking — an
   * explicitly named old revision needs no transactional read to be refused.
   * Whether the revision is *really* current is settled inside, against the
   * same read that produces the artifact id.
   */
  const snapshot =
    artifactSnapshotOf(revision) ??
    (revisionId === String(object.currentRevisionId)
      ? await recoverFromFacet(objectId, revisionId)
      : undefined)
  if (!snapshot) throw new Error('this revision has no uploaded body')

  const artifactExpiresAt = snapshot.artifactExpiresAt
  const window = readWindow(artifactExpiresAt, new Date(), DOWNLOAD_TTL_SECONDS)
  if (!window.ok) throw new Error(window.reason)

  const url = await getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: bucket(),
      // What the revision recorded. There are two prefixes now, so the id no
      // longer says which one — and revisions written before there were two
      // carry no key, which is exactly the set that is all under `committed/`.
      Key: snapshot.artifactS3Key ?? `committed/${snapshot.artifactId}`,
      VersionId: String(snapshot.artifactVersionId),
    }),
    // Capped by the deadline rather than merely checked against it. A
    // five-minute link issued a second before expiry would otherwise outlive
    // the bytes by five minutes.
    { expiresIn: window.expiresInSeconds },
  )

  return {
    url,
    // Both resolved rather than echoed. A caller that named no revision still
    // has to be able to say afterwards which one it read and which bytes it
    // saw — `describeFile` is refused without both, and asking it to guess
    // would be asking it to describe whatever is current instead.
    revisionId,
    artifactId: snapshot.artifactId,
    expiresInSeconds: window.expiresInSeconds,
    expiresAt: artifactExpiresAt,
    size: snapshot.artifactSize ?? 0,
    checksumSha256: snapshot.artifactChecksumSha256,
    declaredMimeType: snapshot.artifactDeclaredMimeType,
  }
}

export const handler = async (event: ResolverEvent<never>) => {
  switch (event.fieldName) {
    case 'initiateUpload':
      return initiateUpload(event as unknown as ResolverEvent<InitiateArgs>)
    case 'completeUpload':
      return completeUpload(event as unknown as ResolverEvent<CompleteArgs>)
    case 'getDownloadUrl':
      return getDownloadUrl(event as unknown as ResolverEvent<DownloadArgs>)
    default:
      throw new Error(`unsupported field ${event.fieldName}`)
  }
}
