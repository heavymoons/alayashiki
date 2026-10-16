import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

/**
 * Issuing, listing and revoking a member's own API keys.
 *
 * Keys belong to the member, not to an admin: they are how that person's agents
 * act as them, and the revisions those agents write carry their actor id.
 */
export const apiKeys = defineFunction({
  name: 'api-keys',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 15,
  resourceGroupName: 'data',
  logging: { retention: LOG_RETENTION },
})
