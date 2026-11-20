import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

/**
 * `claimWorkspace`: the first administrator, and the workspace itself (#114).
 *
 * It lives in the data stack, alongside the tables it writes, so its grants and
 * table names are same-stack references; its one reference to the user pool
 * points from data to auth, the direction the data stack already depends in.
 * No Cognito trigger calls it — a signed-in person does.
 */
export const bootstrap = defineFunction({
  name: 'bootstrap',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 20,
  resourceGroupName: 'data',
  logging: { retention: LOG_RETENTION },
})
