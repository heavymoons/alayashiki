import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

/**
 * What this deployment says it is.
 *
 * Separate from `members` because this is the workspace's own identity rather
 * than anything about who belongs to it, and separate from `objects` because
 * nothing here touches content.
 */
export const workspace = defineFunction({
  name: 'workspace-handler',
  entry: './handler.ts',
  runtime: 22,
  memoryMB: 256,
  timeoutSeconds: 15,
  resourceGroupName: 'data',
  logging: { retention: LOG_RETENTION },
})
