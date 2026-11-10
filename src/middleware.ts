import { fetchAuthSession } from 'aws-amplify/auth/server'
import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'

import { runWithAmplifyServerContext } from '@/lib/amplify-server'
import { nextParam } from '@/lib/return-to'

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
 */
export async function middleware(request: NextRequest) {
  const signedIn = await runWithAmplifyServerContext({
    nextServerContext: { request, response: NextResponse.next() },
    operation: async (contextSpec) => {
      try {
        const session = await fetchAuthSession(contextSpec)
        // A session with no tokens is an anonymous caller, not an error.
        return session.tokens !== undefined
      } catch {
        return false
      }
    },
  })

  if (signedIn) return NextResponse.next()

  const home = new URL('/', request.url)
  // Where they were going, so signing in can finish the journey — the query
  // too, because a page is named in it (`return-to.ts`).
  home.searchParams.set('next', nextParam(request.nextUrl.pathname, request.nextUrl.search))
  return NextResponse.redirect(home)
}

export const config = {
  matcher: [
    /*
     * Everything except the front door, Next's own assets, and the files a
     * browser asks for on its own.
     */
    '/((?!$|_next/static|_next/image|favicon.ico|.*\\.(?:png|jpg|jpeg|gif|svg|ico|webmanifest)$).*)',
  ],
}
