import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

/**
 * Writes the caller's own preferences onto their `Member` row. Lives in the
 * data stack with the table it writes, like every other function that touches
 * DynamoDB directly.
 */
export const preferences = defineFunction({
  name: 'preferences',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 10,
  resourceGroupName: 'data',
  logging: { retention: LOG_RETENTION },
})
