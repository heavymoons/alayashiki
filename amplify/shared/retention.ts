/**
 * Where bytes of each retention live, and whether they may still be read.
 *
 * The prefix is the whole mechanism. An S3 key carries no position in the tree
 * and no reference to the row that names it, so a lifecycle rule cannot be told
 * "expire the temporary ones" — it can only be told a prefix. Declaring the
 * retention at upload time puts the two kinds under different prefixes, and one
 * rule then does the collecting that would otherwise need a Lambda.
 *
 * Collecting is not the same as expiring, and this is where the second half of
 * the file comes in. A lifecycle rule reclaims space on its own schedule, and a
 * DynamoDB TTL deletes a row within a couple of days of the time it names.
 * Neither of them makes anything unreadable at the moment it should become
 * unreadable — so every read path asks `readWindow` first, and that is what the
 * deadline actually means.
 */
import { EPHEMERAL_RETENTION_DAYS, RETENTIONS } from './constants'
import type { Retention } from './constants'

/**
 * Which prefix holds which.
 *
 * `committed/` keeps its name. It is what every existing key and every existing
 * revision already says, and renaming it would mean rewriting history to match
 * a word.
 */
export const ARTIFACT_PREFIX: Record<Retention, string> = {
  ephemeral: 'ephemeral/',
  permanent: 'committed/',
}

export const artifactKey = (retention: Retention, artifactId: string): string =>
  `${ARTIFACT_PREFIX[retention]}${artifactId}`

/**
 * What the caller asked for, or what this path assumes when they said nothing.
 *
 * An unrecognised value is refused rather than quietly treated as the default.
 * The two answers differ in whether the bytes still exist next week, and a
 * typo that silently picks one of them is the kind of mistake nobody finds
 * until the bytes are gone.
 */
export const asRetention = (
  declared: string | null | undefined,
  fallback: Retention,
): Retention => {
  if (declared === null || declared === undefined || declared === '') return fallback
  const found = RETENTIONS.find((retention) => retention === declared)
  if (!found) throw new Error(`retention must be one of: ${RETENTIONS.join(', ')}`)
  return found
}

/**
 * When bytes committed at this moment stop being readable.
 *
 * The clock starts at the commit rather than at the reservation, because a
 * reservation is not yet anything anybody can read, and an upload that took an
 * hour to arrive should not arrive with an hour already spent.
 *
 * Permanent bytes have no such moment, and say so by having no value rather
 * than by carrying a date far in the future. A sentinel would be a deadline
 * that every reader has to know to disbelieve.
 */
export const retentionExpiry = (retention: Retention, at: Date): string | undefined =>
  retention === 'permanent'
    ? undefined
    : new Date(at.getTime() + EPHEMERAL_RETENTION_DAYS * 86_400_000).toISOString()

/**
 * The same moment as DynamoDB's TTL wants it.
 *
 * Unix epoch **seconds**, as a Number. A TTL configured against a string
 * attribute, or against milliseconds, is silently ignored — the row simply
 * never expires, and nothing anywhere reports that it did not.
 */
export const epochSeconds = (iso: string): number => Math.floor(Date.parse(iso) / 1000)

export type ReadWindow =
  | { ok: true; expiresInSeconds: number }
  | { ok: false; reason: string }

/**
 * Whether these bytes may still be handed out, and for how long a link may live.
 *
 * Every read path goes through here, and that is the point of it being a
 * function at all. There is one such path today and there will be more; a
 * deadline checked in each of them separately is a deadline that gets fixed in
 * one of them and not the others.
 *
 * The link's own life is capped by the deadline, not merely compared against
 * it. A five-minute URL issued one second before expiry would otherwise read
 * the bytes for five minutes after they were supposed to be gone, which makes
 * the deadline approximate in exactly the way a deadline must not be.
 *
 * What this cannot do is recall a URL already handed out: it is signed, and S3
 * honours it without asking anybody. The contract is therefore precise and
 * limited — **a new link is refused the moment the deadline passes, one already
 * issued outlives it by at most its own remaining seconds, and the lifecycle
 * rule ends it for good.** Closing that last gap would mean serving the bytes
 * through a Lambda on every read, which is a different system.
 */
export const readWindow = (
  expiresAt: string | null | undefined,
  at: Date,
  maxSeconds: number,
): ReadWindow => {
  if (!expiresAt) return { ok: true, expiresInSeconds: maxSeconds }

  const deadline = Date.parse(expiresAt)
  if (Number.isNaN(deadline)) {
    // A deadline nobody can read is not a reason to hand the bytes over.
    return { ok: false, reason: 'this revision records an unreadable expiry' }
  }

  const remaining = Math.floor((deadline - at.getTime()) / 1000)
  if (remaining <= 0) {
    return { ok: false, reason: 'these bytes have expired; the record of them remains' }
  }
  return { ok: true, expiresInSeconds: Math.min(maxSeconds, remaining) }
}
