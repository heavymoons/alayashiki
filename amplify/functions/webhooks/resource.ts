import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

/**
 * Registering, listing, disabling and removing webhook destinations (#323).
 *
 * An administrator's, from `/admin/settings`, and nobody else's: the caller is
 * a signed-in person whose `Member` row says active administrator. No agent
 * reaches it — the MCP role is denied every field it does not send
 * (`backend.ts`), and the handler refuses a caller with no Cognito subject.
 */
export const webhooks = defineFunction({
  name: 'webhooks',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 15,
  resourceGroupName: 'data',
  logging: { retention: LOG_RETENTION },
})
