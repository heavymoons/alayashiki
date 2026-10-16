/**
 * The two ways a transaction says a write lost a race.
 *
 * `ConditionalCheckFailed` is the condition this write named being false — the
 * revision it expected, the tree version it read. `TransactionConflict` is
 * DynamoDB refusing the transaction because another one was operating on the
 * same item at the same time, which is not about any condition at all: nothing
 * was wrong with the write, and the same write sent again is likely to succeed.
 *
 * Both mean read again and retry, which is why both belong here. The second was
 * missing, and the import fence is what made that matter: it appends a
 * `ConditionCheck` on the `Workspace` row to every transaction that does not
 * already name it, while every tree write `Update`s that same row for
 * `treeVersion` — so contention on one item stopped being an edge case and
 * became the shape of the system. An unrecognised `TransactionConflict` reaches
 * the caller as an internal error rather than as "try again".
 *
 * **This is not based on a local reproduction, and cannot be.** DynamoDB Local
 * serialises transactions: 320 of them sent 16 at a time against one row all
 * succeeded, with no conflict of any kind, so the suites here cannot produce
 * this response and a test asserting the frequency would be asserting a
 * property of the emulator. What it is based on is what the response means
 * where it does occur.
 */
const RACE = /"(ConditionalCheckFailed|TransactionConflict)"/

export const isConflict = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === 'ConditionalCheckFailedException' ||
    (error.name === 'TransactionCanceledException' &&
      RACE.test(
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
