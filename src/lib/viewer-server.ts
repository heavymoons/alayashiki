import { cookies } from 'next/headers'

import { generateServerClientUsingCookies } from '@aws-amplify/adapter-nextjs/data'
import { getCurrentUser } from 'aws-amplify/auth/server'

import outputs from '../../amplify_outputs.json'
import type { Schema } from '../../amplify/data/schema'
import { runWithAmplifyServerContext } from './amplify-server'
import type { Viewer } from './client'

/**
 * The data client the server borrows, for the length of one request.
 *
 * It signs with the caller's own cookies. There is no service identity here and
 * there must not be one: the moment the server can read something the caller
 * could not, it has become a second place where access is decided.
 */
const serverClient = generateServerClientUsingCookies<Schema>({ config: outputs, cookies })

const lookupFailed = async (stage: 'graphql' | 'thrown') => {
  try {
    // Anonymous visitors normally reach the front door; do not log them as a
    // service failure. Check only after a failed lookup, not on every request.
    await runWithAmplifyServerContext({ nextServerContext: { cookies }, operation: getCurrentUser })
  } catch (cause) {
    if (cause instanceof Error && cause.name === 'UserUnAuthenticatedException') {
      return { viewer: null, unavailable: false }
    }
  }
  // Neither the exception nor GraphQL errors are safe to put in logs.
  console.error(JSON.stringify({ event: 'viewer.server_unavailable', stage }))
  return { viewer: null, unavailable: true }
}

/**
 * Who is asking, resolved once per request.
 *
 * The root layout does this and passes it down, so a page does not begin by
 * finding out who it is talking to. Every page repeating that was a rule every
 * new page had to remember.
 *
 * A successful null means no membership. A failed lookup is kept separate so
 * protected pages can offer a retry instead of claiming the caller is not a member.
 */
export const viewerOnServer = async (): Promise<{ viewer: Viewer | null; unavailable: boolean }> => {
  try {
    const { data, errors } = await serverClient.queries.getViewer()
    if (errors?.length || data === undefined) {
      return lookupFailed('graphql')
    }
    return { viewer: data ?? null, unavailable: false }
  } catch {
    return lookupFailed('thrown')
  }
}
