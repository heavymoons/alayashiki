'use client'

import { Amplify } from 'aws-amplify'

import outputs from '../../amplify_outputs.json'

/**
 * The browser half of the configuration.
 *
 * `ssr: true` moves the tokens out of Web Storage and into cookies, which is
 * what lets the server read a session — a page rendered on the server knows who
 * is asking, where a static export could not. That is what it is for.
 *
 * **It is not a protection against a script on this origin, and this comment
 * used to say that it was.** It claimed that nothing here holds a token any
 * more and so a script would have nothing to exfiltrate. The second half does
 * not follow from the first: the tokens are in cookies rather than in
 * `localStorage`, and a cookie written by the page is a cookie the page can
 * read. `aws-amplify` selects `new CookieStorage({ sameSite: 'lax' })` for the
 * `ssr` case and `CookieStorage` writes through `js-cookie`, which has no
 * `httpOnly` option and could not have one — `document.cookie` cannot set a
 * flag whose whole purpose is to hide the cookie from `document.cookie`. They
 * are `Secure`, `SameSite=Lax`, and persistent for a year by default.
 *
 * Readable from JavaScript is also the right answer for how this application is
 * built: the browser signs in to Cognito and calls AppSync itself, so the token
 * has to be where the browser can reach it. Nothing is wrong here. What was
 * wrong was promising a protection that no setting in this file provides, which
 * is worse than not having it — it is the kind of sentence a later reader
 * weighs a real decision against.
 *
 * Making a compromised script unable to reuse a token means moving sign-in,
 * refresh and the API calls to the server so the browser never holds one. That
 * is an architecture, not a cookie flag, and it is not what this line does.
 */
Amplify.configure(outputs, { ssr: true })
