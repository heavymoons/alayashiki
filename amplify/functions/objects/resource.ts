import { defineFunction } from '@aws-amplify/backend'

/**
 * Every write to an Object, and the reads that page over them.
 *
 * It lives in the data stack with the tables, where grants and table names are
 * same-stack references. Its authorization is not "is this caller signed in" —
 * it resolves the caller's `Member` row on every request and requires it to be
 * active, because a ban has to take effect without waiting for a token.
 */
export const objects = defineFunction({
  name: 'objects',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 30,
  resourceGroupName: 'data',
})
