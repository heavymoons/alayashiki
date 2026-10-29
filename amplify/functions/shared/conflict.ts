import { COLLISION_ATTEMPTS, COLLISION_BASE_DELAY_MS, COLLISION_MAX_DELAY_MS } from '../../shared/constants'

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

/**
 * A cancellation that was only a collision: some action met another
 * transaction on the same item, and no condition this write named was false.
 *
 * Different from `isConflict`, which counts both as a lost race. A failed
 * condition is an answer — the revision moved, the name is taken — and sending
 * the same write again cannot change it, so it goes back to whoever reads again
 * and decides again. A collision on its own is no answer at all, which is what
 * makes it safe to send unchanged: a cancelled transaction wrote nothing.
 */
export const isCollision = (error: unknown): boolean => {
  if (!(error instanceof Error) || error.name !== 'TransactionCanceledException') return false
  const codes = ((error as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? []).map(
    (reason) => reason.Code,
  )
  return codes.includes('TransactionConflict') && !codes.includes('ConditionalCheckFailed')
}

/**
 * What a single-item write says when the item was inside somebody's
 * transaction at that moment — the `UpdateItem` counterpart of `isCollision`.
 */
export const isItemCollision = (error: unknown): boolean =>
  error instanceof Error && error.name === 'TransactionConflictException'

/** One wait, drawn at random below a ceiling that doubles with each attempt (full jitter). */
export const collisionWait = (attempt: number): number =>
  Math.floor(
    Math.random() * Math.min(COLLISION_MAX_DELAY_MS, COLLISION_BASE_DELAY_MS * 2 ** (attempt - 1)),
  )

/**
 * Sends one write until it does not collide, or `COLLISION_ATTEMPTS` are spent.
 *
 * `send` is called again from the start each time, so whatever it asks before
 * writing — the import check among it — is asked before every attempt rather
 * than once for all of them. Anything that is not a collision is thrown at
 * once, and so is the last collision: the caller decides what to call a write
 * that met others every time.
 */
export const retryingCollisions = async <T>(
  doing: string,
  collided: (error: unknown) => boolean,
  send: () => Promise<T>,
): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send()
    } catch (error) {
      if (!collided(error) || attempt >= COLLISION_ATTEMPTS) throw error
      const waitMs = collisionWait(attempt)
      console.log(JSON.stringify({ event: 'write.collided', doing, attempt, waitMs }))
      await new Promise((resolve) => setTimeout(resolve, waitMs))
    }
  }
}
