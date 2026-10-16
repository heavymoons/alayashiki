import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

/**
 * Membership administration: approving, promoting, demoting, banning.
 *
 * Membership is the only boundary this system has, so every operation here is
 * one that changes who can reach the workspace at all. It lives in the data
 * stack with the rows it writes, and reaches Cognito through the SDK.
 */
export const members = defineFunction({
  name: 'members',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 30,
  resourceGroupName: 'data',
  logging: { retention: LOG_RETENTION },
})
