import { defineFunction } from '@aws-amplify/backend'

/**
 * Resolves the caller's `Member` row. Lives in the data stack with the table it
 * reads, like every other function that touches DynamoDB directly.
 */
export const viewer = defineFunction({
  name: 'viewer',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 10,
  resourceGroupName: 'data',
})
