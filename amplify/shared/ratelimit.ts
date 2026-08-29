/**
 * A fixed window per credential.
 *
 * The design asks for limits per key and per workspace, and says why: member
 * count bounds nothing here, because an agent writes far faster than a person
 * and a loop reorganising a tree is not human-paced. Reserved concurrency
 * bounds how many requests run at once; this bounds how many one key may make.
 *
 * A fixed window rather than a token bucket: it costs one conditional write,
 * and the failure it must prevent is a runaway loop, not a burst two seconds
 * long.
 */
export const RATE_LIMIT_PER_MINUTE = 120

/** The window a moment belongs to, as a minute stamp. */
export const rateWindowOf = (at: Date): string => at.toISOString().slice(0, 16)

export type RateVerdict = { allowed: true } | { allowed: false; retryAfterSeconds: number }

/** How long until the current window ends, so a caller is told what to wait. */
export const secondsUntilNextWindow = (at: Date): number => 60 - at.getUTCSeconds()
