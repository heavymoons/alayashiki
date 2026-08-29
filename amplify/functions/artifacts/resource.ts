import { defineFunction } from '@aws-amplify/backend'

/**
 * File bodies: reserving an upload, committing it, and handing out reads.
 *
 * It lives in the data stack, because committing an upload and writing the
 * revision that names it are one transaction.
 */
export const artifacts = defineFunction({
  name: 'artifacts',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 30,
  resourceGroupName: 'data',
})
