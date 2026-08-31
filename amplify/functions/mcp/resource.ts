import { defineFunction } from '@aws-amplify/backend'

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
  timeoutSeconds: 30,
  resourceGroupName: 'data',
})
