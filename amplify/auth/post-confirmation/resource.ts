import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

export const postConfirmation = defineFunction({
  name: 'post-confirmation',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 15,
  /**
   * An auth trigger belongs to the auth stack — and can only stay there because
   * it holds no reference to the data stack. It reaches data through the API,
   * with the endpoint resolved from SSM at runtime.
   */
  resourceGroupName: 'auth',
  logging: { retention: LOG_RETENTION },
})
