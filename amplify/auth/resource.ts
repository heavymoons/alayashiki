import { defineAuth } from '@aws-amplify/backend'

import { postConfirmation } from './post-confirmation/resource'
import { preSignUp } from './pre-sign-up/resource'

/**
 * Cognito's confirmation state is the outer gate and the cheapest possible
 * defence: an unapproved person never receives a token. It is not the
 * authority — the `Member` row is, read strongly-consistently on every request.
 *
 * Self-service email verification is switched off in `backend.ts`. If Cognito
 * mailed a confirmation code, anyone who signed up could confirm themselves and
 * walk straight past the admin's approval, which is the whole gate. The cost is
 * that an approved member's address starts out unverified, so the UI has to
 * offer verification after approval — without it, a forgotten password locks
 * the member out permanently.
 */
export const auth = defineAuth({
  loginWith: {
    email: true,
  },
  triggers: {
    preSignUp,
    postConfirmation,
  },
})
