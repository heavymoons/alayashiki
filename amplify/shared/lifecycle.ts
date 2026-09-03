/**
 * What the bucket collects on its own, and what it must never touch.
 *
 * Separated from `backend.ts` so a test can read it. Everything here is a
 * statement about deleting bytes that a rule applies without asking anybody,
 * and the only way to check a rule of that kind before it runs is to look at
 * the value being deployed.
 */
import { EPHEMERAL_RETENTION_DAYS } from './constants'
import { ARTIFACT_PREFIX } from './retention'

export type LifecycleRule = {
  id: string
  status: 'Enabled'
  prefix: string
  expirationInDays: number
  /**
   * Not optional in practice, though S3 lets it be.
   *
   * The bucket has versioning on, so expiring the current version writes a
   * delete marker and leaves every earlier version in place — and a revision
   * names a version id, which reads straight past a delete marker. Without
   * this, the rule would hide the bytes from anyone browsing and keep serving
   * them to everyone who knows what to ask for.
   */
  noncurrentVersionExpiration: { noncurrentDays: number }
  abortIncompleteMultipartUpload?: { daysAfterInitiation: number }
}

/**
 * Two prefixes are collected, and one is deliberately not.
 *
 * `pending/` holds bytes that were uploaded and never committed, and a day is
 * far longer than any reservation. `ephemeral/` holds bytes somebody asked to
 * be temporary. `committed/` appears nowhere here, and its absence is the
 * promise: a rule that could reach it would eventually take away what a
 * revision points at, and history would start lying about what it names.
 */
export const lifecycleRules = (): LifecycleRule[] => [
  {
    id: 'expire-abandoned-uploads',
    status: 'Enabled',
    prefix: 'pending/',
    expirationInDays: 1,
    noncurrentVersionExpiration: { noncurrentDays: 1 },
    abortIncompleteMultipartUpload: { daysAfterInitiation: 1 },
  },
  {
    id: 'expire-ephemeral-bytes',
    status: 'Enabled',
    prefix: ARTIFACT_PREFIX.ephemeral,
    expirationInDays: EPHEMERAL_RETENTION_DAYS,
    noncurrentVersionExpiration: { noncurrentDays: EPHEMERAL_RETENTION_DAYS },
  },
]
