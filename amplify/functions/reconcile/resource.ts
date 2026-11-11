import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

/**
 * Catches up the keyword rows a page's writer left behind, and checks the
 * keyword tallies against their rows.
 *
 * Runs on a schedule rather than in a request, because what it finishes is
 * what a request that died could not. A run with nothing to do costs two
 * queries and exits, which is what the ordinary hour looks like.
 *
 * The name is the one it was deployed under when it swept artifact bytes,
 * before the wiki (#159): renaming a function replaces it, and nothing is
 * gained by that.
 */
export const reconcile = defineFunction({
  name: 'reconcile-artifacts',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 300,
  memoryMB: 512,
  resourceGroupName: 'data',
  schedule: 'every 1h',
  logging: { retention: LOG_RETENTION },
})
