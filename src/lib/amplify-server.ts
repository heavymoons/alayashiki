import { createServerRunner } from '@aws-amplify/adapter-nextjs'

import outputs from '../../amplify_outputs.json'

/**
 * The server half of the configuration.
 *
 * `runWithAmplifyServerContext` is how a server component, a route handler or
 * the middleware borrows the caller's own credentials for the length of one
 * call. It never has credentials of its own: everything it does, it does as
 * whoever is holding the cookie.
 *
 * **That is the whole of what the server is for here.** It reads who the caller
 * is; it does not decide what they may do. Authorization lives in the data API,
 * where the MCP tools meet it too, and a second implementation on this side is
 * exactly what would make the two disagree. The test is that deleting this file
 * would change nothing about what the API allows.
 */
export const { runWithAmplifyServerContext } = createServerRunner({ config: outputs })
