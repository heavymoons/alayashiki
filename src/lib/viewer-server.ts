import { cookies } from 'next/headers'

import { generateServerClientUsingCookies } from '@aws-amplify/adapter-nextjs/data'

import outputs from '../../amplify_outputs.json'
import type { Schema } from '../../amplify/data/resource'
import type { Viewer } from './client'

/**
 * The data client the server borrows, for the length of one request.
 *
 * It signs with the caller's own cookies. There is no service identity here and
 * there must not be one: the moment the server can read something the caller
 * could not, it has become a second place where access is decided.
 */
const serverClient = generateServerClientUsingCookies<Schema>({ config: outputs, cookies })

/**
 * Who is asking, resolved once per request.
 *
 * The root layout does this and passes it down, so a page does not begin by
 * finding out who it is talking to. Every page repeating that was a rule every
 * new page had to remember.
 *
 * `null` means signed in but not a member — an account that exists and has not
 * been approved, which is a different thing from not being signed in and is
 * kept different.
 */
export const viewerOnServer = async (): Promise<Viewer | null> => {
  try {
    const { data, errors } = await serverClient.queries.getViewer()
    if (errors?.length) {
      console.error('getViewer failed on the server', errors)
      return null
    }
    return data ?? null
  } catch (cause) {
    // An anonymous request reaches here on `/`, which is not an error: that page
    // is the one place a caller may have no session at all.
    console.warn('getViewer skipped', cause instanceof Error ? cause.message : cause)
    return null
  }
}
