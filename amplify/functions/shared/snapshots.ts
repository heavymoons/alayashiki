/**
 * Which bytes a revision is about, and how to find them when a revision does
 * not say.
 *
 * The snapshot is carried on the revision rather than looked up, because
 * `FileFacet.currentArtifactId` says what a file is *now* and a revision has to
 * keep saying what it was. The artifact row expires on a TTL of its own, so a
 * lookup would also stop answering while the revision still means something.
 *
 * The recovery below exists because `renameNode` and `moveNode` used to write a
 * revision without one. Every file renamed or moved before that was fixed has a
 * current revision that names no bytes while its facet still names an artifact,
 * and to a reader that is a file whose bytes have vanished: `getDownloadUrl`
 * refuses it, and so does `describeFile`.
 *
 * **This is a read-side fallback rather than a migration.** A backfill would
 * need a job, a schedule and a completion flag to repair a condition that is
 * detectable exactly where it hurts and repaired for free by the next write —
 * every path that recovers a snapshot writes it onto the revision it produces,
 * so the second rename of a given file needs no recovery at all. A migration
 * would also have to be run, and be known to have been run, before anyone could
 * trust the read paths; this needs nothing to have happened first.
 *
 * It lives in one module because there are two callers in two functions, and a
 * rule about what a revision means that is implemented twice is a rule that
 * gets fixed in one of them.
 */
import { QueryCommand } from '@aws-sdk/lib-dynamodb'
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'

import { WORKSPACE_ID } from '../../shared/constants'
import { workspaceObjectId } from '../../shared/keys'

export type ArtifactSnapshot = {
  artifactId: string
  artifactVersionId?: string
  artifactChecksumSha256?: string
  artifactSize?: number
  artifactDeclaredMimeType?: string
  artifactS3Key?: string
  artifactExpiresAt?: string
}

/**
 * The snapshot a revision carries, if it carries one.
 *
 * A revision with no `artifactId` names no bytes — a file before its first
 * upload, a tombstone, or one of the renames this module exists to repair — and
 * that is not the same as a snapshot with empty fields. Callers have to be able
 * to tell the two apart, so this answers with nothing rather than with a hollow
 * one.
 */
export const artifactSnapshotOf = (
  revision: Record<string, unknown> | undefined,
): ArtifactSnapshot | undefined => {
  if (!revision?.artifactId) return undefined
  return {
    artifactId: String(revision.artifactId),
    artifactVersionId: revision.artifactVersionId ? String(revision.artifactVersionId) : undefined,
    artifactChecksumSha256: revision.artifactChecksumSha256
      ? String(revision.artifactChecksumSha256)
      : undefined,
    artifactSize: revision.artifactSize === undefined ? undefined : Number(revision.artifactSize),
    artifactDeclaredMimeType: revision.artifactDeclaredMimeType
      ? String(revision.artifactDeclaredMimeType)
      : undefined,
    artifactS3Key: revision.artifactS3Key ? String(revision.artifactS3Key) : undefined,
    artifactExpiresAt: revision.artifactExpiresAt ? String(revision.artifactExpiresAt) : undefined,
  }
}

/**
 * How much of a file's history one recovery may read before giving up.
 *
 * Bounded like every other walk here, and it fails closed: past this, the file
 * reads as one that names no bytes, which is what it already did. An unbounded
 * read inside a Lambda is the worse of the two outcomes.
 */
const MAX_RECOVERY_PAGES = 4

/**
 * The snapshot for bytes a file still names, taken from whichever revision
 * recorded them.
 *
 * Driven off the base table with `ConsistentRead`, not off `byObjectTime`. The
 * index is a GSI and cannot be read consistently, and this runs directly after
 * writes that may not have propagated to it — but more than that, the index
 * would only buy an ordering this does not need. It is not looking for the
 * newest revision; it is looking for one that named this exact artifact, and
 * every revision naming it carries the same values, because the paths that
 * carry a snapshot forward copy it verbatim.
 *
 * Matching the artifact id is what keeps this from guessing. A file whose facet
 * names bytes no revision ever recorded gets nothing back rather than the last
 * snapshot lying around, which would be a different file's bytes offered under
 * this file's name.
 */
export const recoverSnapshot = async (
  client: DynamoDBDocumentClient,
  revisionTable: string,
  objectId: string,
  currentArtifactId: string,
): Promise<ArtifactSnapshot | undefined> => {
  let startKey: Record<string, unknown> | undefined

  for (let page = 0; page < MAX_RECOVERY_PAGES; page += 1) {
    const { Items, LastEvaluatedKey } = await client.send(
      new QueryCommand({
        TableName: revisionTable,
        KeyConditionExpression: 'workspaceObjectId = :k',
        FilterExpression: 'artifactId = :a',
        ExpressionAttributeValues: {
          ':k': workspaceObjectId(WORKSPACE_ID, objectId),
          ':a': currentArtifactId,
        },
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }),
    )

    const found = (Items ?? []).map(artifactSnapshotOf).find(Boolean)
    if (found) return found
    if (!LastEvaluatedKey) return undefined
    startKey = LastEvaluatedKey
  }

  return undefined
}
