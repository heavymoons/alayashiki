/**
 * The small decisions of the front page's sign-up and sign-in (#114).
 *
 * Registering mails a confirmation code; until it is entered Cognito refuses
 * to sign the person in. Once signed in, a person with no `Member` row asks
 * `claimWorkspace`: the first verified person to ask becomes the
 * administrator, everyone after waits for one to approve them.
 *
 * No React and no network here, so a test can walk every branch.
 */

/** What follows a `signUp`: entering the mailed code, or signing in straight away. */
export const afterSignUp = (signUpStep: string | undefined): 'confirm' | 'signIn' =>
  signUpStep === 'CONFIRM_SIGN_UP' ? 'confirm' : 'signIn'

/**
 * What follows a failed `signIn`: an unconfirmed account is sent to the code
 * step — including one registered before codes were mailed, which has to ask
 * for a code again there — and anything else is shown as an error.
 */
export const afterSignInFailure = (cause: unknown): 'confirm' | 'error' =>
  cause instanceof Error && cause.name === 'UserNotConfirmedException' ? 'confirm' : 'error'

/**
 * What follows a confirmed code: signing in with the password still held from
 * the form, or — when there is none, as after a passkey attempt or a reload —
 * back to the sign-in form.
 */
export const afterConfirm = (password: string): 'signIn' | 'backToSignIn' =>
  password ? 'signIn' : 'backToSignIn'

export type ClaimOutcome = 'admin' | 'member' | 'waiting'

/**
 * The outcome `claimWorkspace` answered with, or null for anything it does not
 * name. Read from a bare string or from an `outcome` field, so the page does
 * not depend on which of the two the schema returns.
 */
export const claimOutcome = (data: unknown): ClaimOutcome | null => {
  const value =
    typeof data === 'string'
      ? data
      : data && typeof data === 'object' && 'outcome' in data
        ? (data as { outcome: unknown }).outcome
        : null
  return value === 'admin' || value === 'member' || value === 'waiting' ? value : null
}

/**
 * What a claim outcome means for the page: `admin` and `member` both mean a
 * `Member` row now exists, so the viewer is read again; `waiting` means an
 * administrator has to approve this person.
 */
export const afterClaim = (outcome: ClaimOutcome | null): 'reloadViewer' | 'waiting' | 'unknown' =>
  outcome === 'admin' || outcome === 'member'
    ? 'reloadViewer'
    : outcome === 'waiting'
      ? 'waiting'
      : 'unknown'

/**
 * Which message a signed-in person with no membership reads. An unverified
 * address comes first, because nobody can approve it until it is verified.
 */
export const noMembershipMessage = (
  emailVerified: boolean | null,
  waiting: boolean,
): 'auth.waitingUnverified' | 'auth.waiting' | 'common.notMember' =>
  emailVerified === false ? 'auth.waitingUnverified' : waiting ? 'auth.waiting' : 'common.notMember'

/** A message with the address put in, by a function so `$` patterns in it stay as typed. */
export const withAddress = (template: string, address: string): string =>
  template.replace('{address}', () => address)
