import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

import { WRITE_REQUEST_TIMEOUT_SECONDS } from '../../shared/constants'

/**
 * The page fields: every write to a page, and the reads that page over them.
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
  // The sweep's catch-up waits out this long before taking over a page's
  // keyword rows from the request that wrote it, so the two have to be the
  // same number, and there is one of it.
  timeoutSeconds: WRITE_REQUEST_TIMEOUT_SECONDS,
  resourceGroupName: 'data',
  logging: { retention: LOG_RETENTION },
})
