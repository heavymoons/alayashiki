/**
 * Whether a write lost a race, as opposed to failing.
 *
 * A single conditional write says so directly; a transaction says it inside
 * `CancellationReasons`, one entry per action, and the SDK does not lift it
 * out. Both have to be recognised in the same place, or a caller would report a
 * conflict as an internal error depending on which shape its write happened to
 * take.
 */
export const isConflict = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === 'ConditionalCheckFailedException' ||
    (error.name === 'TransactionCanceledException' &&
      /ConditionalCheckFailed/.test(
        JSON.stringify((error as { CancellationReasons?: unknown }).CancellationReasons ?? []),
      )))
