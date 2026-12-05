import { createHash, randomBytes } from 'node:crypto'

/** Every key carries this prefix, so one is recognisable wherever it turns up. */
export const API_KEY_PREFIX = 'alk_'

/**
 * A key is 32 random bytes. Nothing is derived from the member, the workspace or
 * the time — the row behind the hash holds all of that, and a token that
 * encodes them would leak them to whoever holds it.
 */
export const newApiKey = (): string =>
  `${API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`

/**
 * Only the hash is stored. A leaked table gives an attacker nothing to present:
 * SHA-256 over 32 random bytes has no shortcut, and no stretching is needed
 * because the input was never a password.
 */
export const hashApiKey = (token: string): string =>
  createHash('sha256').update(token, 'utf8').digest('hex')

/**
 * Whether a stored key may only read (#322). A row written before the flag
 * existed has no such attribute, and reads as false: it keeps what it had.
 */
export const isReadOnlyKey = (item: Record<string, unknown> | undefined): boolean => item?.readOnly === true
