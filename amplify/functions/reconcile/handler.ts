import {
  DeleteObjectCommand,
  ListObjectVersionsCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb'

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const s3 = new S3Client({})

/** How long after an upload lapses before its leftovers are collected. */
const GRACE_MS = 24 * 60 * 60 * 1000

const table = (variable: string): string => {
  const name = process.env[variable]
  if (!name) throw new Error(`${variable} is not set`)
  return name
}

/**
 * Reconciles `committed/` against the `Artifact` rows.
 *
 * The check runs from the artifact row, not from the revisions. Committing an
 * artifact and writing its revision are one transaction, so a row in
 * `committed` state means the revision exists — and there is no index from an
 * artifact to the revisions naming it, so asking the other way would be a
 * `Scan` whose "no rows" answer would not prove absence anyway.
 *
 * Working from `Artifact.state` alone would delete precisely the wrong thing: a
 * row still `pending` after a successful copy is the case where the bytes may
 * yet be needed. Expiry is what makes deletion safe — `completeUpload` requires
 * an unexpired row, so past `expiresAt` plus a grace period, no pending row can
 * still become committed.
 */
export const handler = async () => {
  const bucket = table('ARTIFACT_BUCKET')
  const cutoff = new Date(Date.now() - GRACE_MS).toISOString()

  let keyMarker: string | undefined
  let versionMarker: string | undefined
  let examined = 0
  let deleted = 0

  do {
    const page = await s3.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: 'committed/',
        KeyMarker: keyMarker,
        VersionIdMarker: versionMarker,
        MaxKeys: 500,
      }),
    )

    for (const version of page.Versions ?? []) {
      if (!version.Key || !version.VersionId) continue
      examined += 1
      const artifactId = version.Key.slice('committed/'.length)

      // Strongly consistent, and read again immediately before the delete: a
      // commit finishing between the two would otherwise lose its bytes.
      const { Item } = await db.send(
        new GetCommand({
          TableName: table('ARTIFACT_TABLE'),
          Key: { artifactId },
          ConsistentRead: true,
        }),
      )

      const isNamed =
        Item?.state === 'committed' &&
        String(Item.versionId) === version.VersionId &&
        String(Item.s3Key) === version.Key
      if (isNamed) continue

      // Not named by the row, but perhaps mid-commit. Only past expiry plus the
      // grace period can no pending row become committed.
      const expiresAt = Item?.expiresAt ? String(Item.expiresAt) : undefined
      if (!expiresAt || expiresAt > cutoff) continue

      const { Item: confirm } = await db.send(
        new GetCommand({
          TableName: table('ARTIFACT_TABLE'),
          Key: { artifactId },
          ConsistentRead: true,
        }),
      )
      if (confirm?.state === 'committed' && String(confirm.versionId) === version.VersionId) continue

      await s3.send(
        new DeleteObjectCommand({ Bucket: bucket, Key: version.Key, VersionId: version.VersionId }),
      )
      deleted += 1
      console.log(
        JSON.stringify({ event: 'reconcile.deleted', artifactId, versionId: version.VersionId }),
      )
    }

    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined
    versionMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined
  } while (keyMarker)

  console.log(JSON.stringify({ event: 'reconcile.finished', examined, deleted }))
  return { examined, deleted }
}
