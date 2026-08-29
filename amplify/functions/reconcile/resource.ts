import { defineFunction } from '@aws-amplify/backend'

/**
 * Sweeps artifact versions nothing points at.
 *
 * Runs on a schedule rather than in a request: a copy that succeeded and a
 * transaction that then failed leaves bytes in `committed/`, where the
 * lifecycle rule for abandoned uploads deliberately cannot reach — and a retry
 * leaves another.
 */
export const reconcile = defineFunction({
  name: 'reconcile-artifacts',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 300,
  memoryMB: 512,
  resourceGroupName: 'data',
  schedule: 'every day',
})
