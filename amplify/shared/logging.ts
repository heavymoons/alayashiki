/**
 * How long a function's logs are kept, decided once for all of them.
 *
 * A Lambda log group created without a retention keeps everything for ever, and
 * the cost of that is not in the writing but in the storage, which grows for as
 * long as the deployment exists and is never anybody's problem on the day it
 * starts. A month is well past the point at which a question about an
 * invocation is still being asked: the sweep runs hourly, an export takes
 * minutes, and the oldest incident anybody has investigated here was yesterday.
 *
 * **One constant rather than one setting per function**, because the decision is
 * the same for every one of them, and the way a per-function setting goes wrong
 * is that the function added next year quietly does not have it. Retention is
 * not a property of what a function does.
 *
 * `as const` so this is the literal and not `string`: `defineFunction` takes a
 * union of these phrases, and a widened type would be rejected at the call
 * rather than here.
 */
export const LOG_RETENTION = '1 month' as const
