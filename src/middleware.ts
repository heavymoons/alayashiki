import { getCurrentUser } from 'aws-amplify/auth/server'
import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'

import { runWithAmplifyServerContext } from '@/lib/amplify-server'
import { nextParam } from '@/lib/return-to'
import { sessionFailureKind } from '@/lib/session-failure'

/**
 * Everything but the front door needs a session.
 *
 * This is a workspace for people who have been admitted to it, so there is no
 * page worth showing to somebody who has not signed in. `/` is the exception
 * because that is where signing in and registering happen.
 *
 * Doing it here rather than in each page is not only convenience: a rule each
 * page repeats is a rule the next page forgets, and the page somebody forgets
 * is the one nobody notices is open.
 *
 * The response Amplify is given is the one returned when the caller is let
 * through, because refreshed tokens are written to it (#200). A session check
 * that throws is logged and treated as signed out, so the gate stays closed
 * without hiding why.
 */
export async function middleware(request: NextRequest) {
  // One response, handed to Amplify and returned if the caller is let through.
  // When the access token has expired the adapter refreshes it and writes the
  // new tokens to this response's cookies; returning a fresh `NextResponse.next()`
  // drops them, and every later request asks Cognito to refresh again (#200).
  const response = NextResponse.next()
  const signedIn = await runWithAmplifyServerContext({
    nextServerContext: { request, response },
    operation: async (contextSpec) => {
      try {
        // The gate needs the verified user-pool token, not identity-pool AWS
        // credentials. An identity-pool failure must not hide a valid session.
        await getCurrentUser(contextSpec)
        return true
      } catch (cause) {
        // No usable token is an anonymous caller, not an error.
        if (cause instanceof Error && cause.name === 'UserUnAuthenticatedException') return false
        // A failure is not the same as being signed out, and nothing else
        // would say it happened. A fixed word for what kind, and nothing of
        // the error or the request: either can carry a token, a cookie or a
        // URL (`session-failure.ts`). The gate stays closed.
        console.error(JSON.stringify({ event: 'middleware.session_failed', kind: sessionFailureKind(cause) }))
        return false
      }
    },
  })

  if (signedIn) return response

  const home = new URL('/', request.url)
  // Where they were going, so signing in can finish the journey — the query
  // too, because a page is named in it (`return-to.ts`).
  home.searchParams.set('next', nextParam(request.nextUrl.pathname, request.nextUrl.search))
  return NextResponse.redirect(home)
}

export const config = {
  matcher: [
    // Page titles may end in an image extension; those URLs are private too.
    '/page/:path*',
    /*
     * Everything except the front door, Next's own assets, the files a
     * browser asks for on its own, and the diagram frame (#253): static files
     * holding no data, asked for from an opaque origin that carries no
     * session cookie, so a gate in front of them would only turn them away.
     */
    '/((?!$|_next/static|_next/image|diagram/|favicon.ico|.*\\.(?:png|jpg|jpeg|gif|svg|ico|webmanifest)$).*)',
  ],
}
