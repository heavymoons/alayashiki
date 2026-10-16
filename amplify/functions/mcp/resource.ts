import { defineFunction } from '@aws-amplify/backend'

import { LOG_RETENTION } from '../../shared/logging'

import { WRITE_REQUEST_TIMEOUT_SECONDS } from '../../shared/constants'

/**
 * The MCP endpoint an agent connects to.
 *
 * It is a client of the data API, not a second implementation of it: every tool
 * here becomes the same custom operation the web UI calls, signed with this
 * function's own IAM role. Two write paths would eventually disagree, and the
 * one an agent uses is the one nobody watches.
 */
export const mcp = defineFunction({
  name: 'mcp-handler',
  entry: './handler.ts',
  runtime: 22,
  memoryMB: 512,
  // Named rather than written out, for the reason `objects` names it: an
  // import's settling window is a multiple of it. See `IMPORT_SETTLE_MS`.
  timeoutSeconds: WRITE_REQUEST_TIMEOUT_SECONDS,
  resourceGroupName: 'data',
  logging: { retention: LOG_RETENTION },
})
