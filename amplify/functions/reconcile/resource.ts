import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

/**
 * Sweeps artifact versions nothing points at, and the ones whose time is up.
 *
 * Runs on a schedule rather than in a request: a copy that succeeded and a
 * transaction that then failed leaves bytes in `committed/`, where the
 * lifecycle rule for abandoned uploads deliberately cannot reach — and a retry
 * leaves another.
 *
 * Hourly rather than daily, since it took on the ephemeral deadlines. What it
 * can delete in a day is what it can delete in an hour times the hours, so the
 * frequency is throughput as much as latency: it is what makes a backlog
 * unlikely rather than merely recoverable. A run with nothing to do costs two
 * queries and exits, which is what the ordinary hour looks like.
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
