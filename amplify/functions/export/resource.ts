import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

/**
 * Writes a personal workspace out into its own bucket, and takes the copy away again.
 *
 * No schedule, for the reason `backfill-blobs` has none: it is run by hand, by
 * the owner, at a moment they chose — `aws lambda invoke` until it answers
 * `complete: true`, then `aws s3 sync` to take the archive home, then the
 * `delete` mode to take it out of the bucket. While an archive is in the bucket
 * the workspace's transfer hold keeps every purge out, so leaving one there is
 * a decision with a cost, and nothing here makes it on the owner's behalf.
 *
 * The longest timeout Lambda offers, and a budget under it, because every run
 * is a `Scan` of `Object` and a copy of every stretch of bytes history names.
 * It keeps its place in the archive's own `progress.json`, so running out of
 * time costs another invocation rather than the work.
 */
export const exportWorkspace = defineFunction({
  name: 'export-workspace',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 900,
  memoryMB: 1024,
  resourceGroupName: 'data',
  logging: { retention: LOG_RETENTION },
})
