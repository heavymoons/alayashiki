import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

import { WRITE_REQUEST_TIMEOUT_SECONDS } from '../../shared/constants'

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
  // Named rather than written out, because an import waits this long after
  // taking the hold before it looks at the deployment: see `IMPORT_SETTLE_MS`.
  timeoutSeconds: WRITE_REQUEST_TIMEOUT_SECONDS,
  resourceGroupName: 'data',
  logging: { retention: LOG_RETENTION },
})
