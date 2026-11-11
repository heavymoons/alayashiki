/**
 * The pending-approval list on /admin/members: what a row shows, and the
 * two-step approval.
 *
 * The address of a waiting person was typed by whoever signed up and is not
 * verified (Cognito has no auto-verified attributes, on purpose), so the screen
 * never presents it as a confirmed identity and asks for a second click, with
 * the reminder to confirm out of band, before approving (#114, interim).
 */

export type PendingPerson = { username: string; email?: string | null }

/** What a row shows: the address typed at sign-up, else the username, and always unverified. */
export const pendingDisplay = (person: PendingPerson): { address: string; unverified: true } => ({
  address: person.email || person.username,
  unverified: true,
})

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
