import { defineFunction } from '@aws-amplify/backend'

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
})
