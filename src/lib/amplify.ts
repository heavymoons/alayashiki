'use client'

import { Amplify } from 'aws-amplify'
import { cognitoUserPoolsTokenProvider } from 'aws-amplify/auth/cognito'
import { sessionStorage } from 'aws-amplify/utils'

import outputs from '../../amplify_outputs.json'

/**
 * Tokens live in the tab, and end with it.
 *
 * `localStorage` is what the design rules out: it survives the tab and the
 * browser, so an XSS flaw that lands later still finds a token waiting. That
 * reason does not carry over to `sessionStorage`, which is cleared when the tab
 * closes — and against a script already running on this origin it is no weaker
 * than holding the token in a variable, which that script could read too.
 *
 * What it buys is that a reload no longer signs the member out. See
 * [[Architecture]] → "Token storage is the one real cost of not using SSR".
 */
Amplify.configure(outputs)
cognitoUserPoolsTokenProvider.setKeyValueStorage(sessionStorage)
