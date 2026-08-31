import { defineStorage } from '@aws-amplify/backend'

/**
 * Where file bodies live once they outgrow a DynamoDB item.
 *
 * No access rules are declared, and that is the point: nothing reaches this
 * bucket on its own. Every read and write happens through a short-lived
 * presigned URL issued by a function that has already resolved a `Member`, so
 * bytes stay behind the same single authenticated surface the rows are behind.
 */
export const storage = defineStorage({
  name: 'alayashikiArtifacts',
})
