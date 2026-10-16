import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

import { WRITE_REQUEST_TIMEOUT_SECONDS } from '../../shared/constants'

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
  // The sweep that removes dead vocabulary rows waits out a multiple of this,
  // because a create's tally lands after its transaction and may still be on
  // its way when the object is already deleted. The two have to be the same
  // number, so there is one of it.
  timeoutSeconds: WRITE_REQUEST_TIMEOUT_SECONDS,
  resourceGroupName: 'data',
  logging: { retention: LOG_RETENTION },
})
