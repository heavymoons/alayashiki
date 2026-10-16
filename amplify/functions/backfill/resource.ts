import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

/**
 * Gives every key laid down before `ObjectBlob` existed a row that names it.
 *
 * No schedule, deliberately. It is run by hand, once, at a known point in a
 * rollout whose order matters — after the old writers have drained and the
 * reservation windows they handed out have closed, and before anything is
 * allowed to delete on the strength of what these rows say. A daily trigger
 * would make that point impossible to name.
 *
 * It gets the longest timeout Lambda offers because every pass is a `Scan`, and
 * it keeps its place so that running out of time costs another invocation
 * rather than the work.
 */
export const backfill = defineFunction({
  name: 'backfill-blobs',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 900,
  memoryMB: 512,
  resourceGroupName: 'data',
  logging: { retention: LOG_RETENTION },
})
