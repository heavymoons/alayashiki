import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

/**
 * The only function that touches the model tables directly.
 *
 * It lives in the data stack, alongside the tables it writes, so its grants and
 * table names are same-stack references. The Cognito triggers reach it through
 * the data API instead of holding references of their own — see the note in
 * [DEVELOPMENT.md] about why a trigger that references data closes a
 * CloudFormation cycle.
 */
export const bootstrap = defineFunction({
  name: 'bootstrap',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 20,
  resourceGroupName: 'data',
  logging: { retention: LOG_RETENTION },
})
