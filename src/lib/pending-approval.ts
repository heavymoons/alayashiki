/**
 * The pending-approval list on /admin/members: what a row shows, whether it
 * can be approved, and the two-step approval.
 *
 * Everyone listed has confirmed their sign-up with the code mailed to them.
 * A row also says whether the address is verified now: someone confirmed
 * before codes were mailed may not be, and cannot be approved until they
 * verify it while signed in. Even verified, an address shows only that its
 * holder receives mail there — not who they are, and a look-alike address
 * verifies as easily — so approving still takes a second click, with the
 * reminder to confirm out of band (#114). The server checks again at approval
 * time, against the address passed here.
 */

export type PendingPerson = { username: string; email?: string | null; emailVerified?: boolean | null }

/** What a row shows: the address, else the username, and whether that address is verified. */
export const pendingDisplay = (person: PendingPerson): { address: string; verified: boolean } => ({
  address: person.email || person.username,
  verified: person.emailVerified === true && Boolean(person.email),
})

/**
 * What `approveMember` is called with: the address the administrator saw, so
 * the server can refuse if it has changed since. Null for a row that cannot
 * be approved — no address, or not verified.
 */
export const approveArgs = (person: PendingPerson): { username: string; email: string } | null =>
  pendingDisplay(person).verified && person.email ? { username: person.username, email: person.email } : null

/**
 * What an empty pending list says.
 *
 * The server reads one page of Cognito users and drops those who already have
 * a `Member` row, so a page can come back empty while users are still behind
 * the cursor. Only a list with no cursor left is known to be empty.
 */
export const emptyPendingNote = (
  itemCount: number,
  cursor: string | null | undefined,
): 'members.noneWaiting' | 'members.noneYet' | null =>
  itemCount > 0 ? null : cursor ? 'members.noneYet' : 'members.noneWaiting'

/** The username of the one row asking for confirmation, or null when none is. */
export type Confirming = string | null

export const noConfirming: Confirming = null

/** Starting on a row replaces whichever other row was confirming. */
export const startConfirm = (username: string): Confirming => username

export const cancelConfirm = (): Confirming => null

/** A reload or a failed action leaves nothing confirming. */
export const resetConfirm = (): Confirming => null

/** Approving is only allowed for the row that is being confirmed. */
export const canApprove = (current: Confirming, username: string): boolean =>
  current !== null && current === username

/**
 * The confirmation line with the address put in.
 *
 * By a function, not a replacement string: `String.replace` reads `$&`, `` $` ``
 * and `$'` in a replacement string as patterns, and the address is whatever
 * the person signing up typed — `$` is allowed in an address — so a string
 * would let them rewrite the very warning about them.
 */
export const confirmText = (template: string, address: string): string =>
  template.replace('{address}', () => address)
