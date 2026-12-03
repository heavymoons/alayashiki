import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

/**
 * Keeps each member's own bookmarks (#307). Lives in the data stack with the
 * tables it reads and writes, like every other function that touches DynamoDB
 * directly.
 */
export const bookmarks = defineFunction({
  name: 'bookmarks',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 10,
  resourceGroupName: 'data',
  logging: { retention: LOG_RETENTION },
})
