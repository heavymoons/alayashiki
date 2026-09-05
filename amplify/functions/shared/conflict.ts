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

/**
 * Which of a transaction's leading guard actions refused it, if one did.
 *
 * A `ConditionCheck` on a row a write must not proceed without says nothing
 * about a race — it says the row is not there, or is a tombstone — and
 * `isConflict` cannot tell the two apart: it looks for `ConditionalCheckFailed`
 * anywhere in the reasons, so a caller that retries conflicts would retry this
 * four times and then report a timing problem for a permanent one.
 *
 * `CancellationReasons` is positional, one entry per action in the order they
 * were sent, so the guards have to lead the transaction for this to be able to
 * name one. That is where `writeRevision` puts them.
 */
export const cancelledGuard = (error: unknown, count: number): number | undefined => {
  if (count <= 0) return undefined
  if (!(error instanceof Error) || error.name !== 'TransactionCanceledException') return undefined
  const reasons =
    (error as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? []
  for (let i = 0; i < count; i += 1) {
    if (reasons[i]?.Code === 'ConditionalCheckFailed') return i
  }
  return undefined
}
