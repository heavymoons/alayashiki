import { defineAuth } from '@aws-amplify/backend'

/**
 * Cognito proves who someone is; it does not let anyone in (#114).
 *
 * Signing up mails a confirmation code, and confirming it proves the applicant
 * receives mail at that address — which is all Cognito decides. A confirmed
 * user holds a token, and that token reaches nothing: the `Member` row is the
 * authority, read strongly-consistently on every request, and only an
 * administrator's `approveMember` (or `claimWorkspace`, for the very first
 * person) writes one. No Cognito trigger writes membership.
 *
 * Email verification settings are in `backend.ts`.
 */
export const auth = defineAuth({
  loginWith: {
    email: true,
  },
})
