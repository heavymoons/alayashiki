import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

/**
 * Takes an archive back into a deployment that has nothing in it.
 *
 * No schedule, for the reason `export-workspace` and `backfill-blobs` have none:
 * it is run by hand, by the owner, after they have copied an archive to
 * `imports/{importId}/` — `aws lambda invoke` until it answers `complete: true`,
 * at which point the archive is out of the bucket and the workspace is no longer
 * held. While it is held no purge can run, which is what keeps a copy of the
 * content from surviving one.
 *
 * The longest timeout Lambda offers, and a budget under it, because a run writes
 * every page the archive carries, row by row. It keeps its place beside the
 * archive in `import-progress.json`, and its correctness in the deployment it
 * is writing into — so running out of time costs another invocation rather than
 * the work, and so does losing the place.
 */
export const importWorkspace = defineFunction({
  name: 'import-workspace',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 900,
  memoryMB: 1024,
  resourceGroupName: 'data',
  logging: { retention: LOG_RETENTION },
})
