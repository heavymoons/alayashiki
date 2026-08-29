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
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

import { MAX_ARTIFACT_BYTES, WORKSPACE_ID } from '../../shared/constants'
import { newId } from '../../shared/ids'
import {
  actorPk,
  actorSk,
  kindUpdatedSk,
  tagSk,
  workspaceObjectId,
  wsUpdatedSk,
} from '../../shared/keys'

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

type ResolverEvent<Args> = {
  fieldName: string
  arguments: Args
  identity?: { sub?: string; userArn?: string } | null
}

/** An upload reservation lapses after an hour; nothing legitimate takes longer. */
const RESERVATION_MS = 60 * 60 * 1000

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
  actorId?: string | null
}

/**
 * Reserve an upload, and hand back a URL that only accepts the bytes claimed.
 *
 * The checksum is part of what the URL signs, so S3 itself rejects a body that
 * does not match — a checksum the client merely states and nobody reads back
 * proves nothing. It is checked twice: here by S3 at PUT time, and again at
 * commit against what was declared now.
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

  await db.send(
    new PutCommand({
      TableName: table('ARTIFACT_TABLE'),
      Item: {
        artifactId,
        workspaceId: WORKSPACE_ID,
        objectId,
        memberId,
        s3Key,
        size,
        checksumSha256,
        // Read back from S3 later, but never verified: S3 returns what the
        // uploader set. It is a hint for display and no basis for a decision.
        declaredMimeType: event.arguments.declaredMimeType ?? undefined,
        state: 'pending',
        expiresAt: new Date(now.getTime() + RESERVATION_MS).toISOString(),
        createdAt: now.toISOString(),
        __typename: 'Artifact',
      },
      ConditionExpression: 'attribute_not_exists(artifactId)',
    }),
  )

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

  console.log(JSON.stringify({ event: 'artifact.initiated', artifactId, objectId, size }))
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
  const sourceVersionId = head.VersionId
  if (!sourceVersionId) throw new Error('the bucket is not versioned; refusing to commit')
  if (Number(head.ContentLength) !== Number(artifact.size)) {
    throw new Error('the uploaded size does not match what was declared')
  }
  // Fail closed on a missing checksum. Treating "absent" as "fine" would let an
  // upload that S3 never checksummed through, which is exactly the case the
  // declared checksum exists to catch.
  if (!head.ChecksumSHA256) {
    throw new Error('S3 returned no checksum for these bytes; refusing to commit')
  }
  if (head.ChecksumSHA256 !== String(artifact.checksumSha256)) {
    throw new Error('the uploaded checksum does not match what was declared')
  }

  // 2. Copy that exact version.
  const committedKey = `committed/${artifactId}`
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

  const now = new Date().toISOString()
  const revisionId = newId()
  const { Item: object } = await db.send(
    new GetCommand({
      TableName: table('OBJECT_TABLE'),
      Key: { workspaceId: WORKSPACE_ID, objectId },
      ConsistentRead: true,
    }),
  )
  if (!object) throw new Error('no such file')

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
  await db.send(
    new TransactWriteCommand({
      TransactItems: [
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
              ' wsUpdatedSk = :wsSk, kindUpdatedSk = :kindSk',
            ConditionExpression: 'currentRevisionId = :expected AND attribute_not_exists(deletedAt)',
            ExpressionAttributeValues: {
              ':rev': revisionId,
              ':now': now,
              ':actor': memberId,
              ':wsSk': wsUpdatedSk(now, objectId),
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
              'SET currentArtifactId = :artifact, size = :size, declaredMimeType = :mime',
            ExpressionAttributeValues: {
              ':artifact': artifactId,
              ':size': Number(artifact.size),
              ':mime': artifact.declaredMimeType ? String(artifact.declaredMimeType) : null,
            },
          },
        },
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
            UpdateExpression: 'SET #state = :committed, s3Key = :key, versionId = :version',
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
            },
          },
        },
      ],
    }),
  )

  console.log(
    JSON.stringify({ event: 'artifact.committed', artifactId, objectId, versionId, actorId: memberId }),
  )
  return { objectId, revisionId, updatedAt: now, artifactId }
}

type DownloadArgs = { objectId: string; revisionId?: string | null; actorId?: string | null }

/**
 * A short-lived link to the bytes a revision names.
 *
 * Always the version that revision recorded, never "whatever is current": a
 * presigned PUT can replace a key while its window is open, so a key alone does
 * not identify bytes.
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

  const revisionId = event.arguments.revisionId ?? String(object.currentRevisionId)
  const { Item: revision } = await db.send(
    new GetCommand({
      TableName: table('REVISION_TABLE'),
      Key: { workspaceObjectId: workspaceObjectId(WORKSPACE_ID, objectId), revisionId },
    }),
  )
  if (!revision?.artifactId) throw new Error('this revision has no uploaded body')

  const url = await getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: bucket(),
      Key: `committed/${String(revision.artifactId)}`,
      VersionId: String(revision.artifactVersionId),
    }),
    { expiresIn: DOWNLOAD_TTL_SECONDS },
  )

  return {
    url,
    expiresInSeconds: DOWNLOAD_TTL_SECONDS,
    size: Number(revision.artifactSize ?? 0),
    checksumSha256: revision.artifactChecksumSha256 ? String(revision.artifactChecksumSha256) : undefined,
    declaredMimeType: revision.artifactDeclaredMimeType
      ? String(revision.artifactDeclaredMimeType)
      : undefined,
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
