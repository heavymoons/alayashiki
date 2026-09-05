import { describe, expect, it } from 'vitest'

import { cancelledGuard, isConflict } from './conflict'

/**
 * Telling a refusal from a lost race, when both arrive as the same exception.
 *
 * `TransactionCanceledException` says only that some action failed its
 * condition. A compare-and-swap failing means somebody wrote first and the
 * write should be re-applied; a `ConditionCheck` on a row the write merely
 * refers to failing means the row is not there, and retrying four times is four
 * ways of finding that out again. The only thing separating them is position,
 * which is why the guards lead the transaction.
 */
const cancelled = (codes: (string | undefined)[]): Error => {
  const error = new Error('Transaction cancelled')
  error.name = 'TransactionCanceledException'
  Object.assign(error, { CancellationReasons: codes.map((Code) => ({ Code })) })
  return error
}

describe('reading a cancelled transaction', () => {
  it('names the guard that refused it', () => {
    expect(cancelledGuard(cancelled(['ConditionalCheckFailed', 'None']), 1)).toBe(0)
  })

  it('says nothing when the failure was past the guards', () => {
    // The compare-and-swap on the object itself. This one is a conflict, and
    // reporting it as bad evidence would send a caller looking for a row that
    // is perfectly well there.
    const error = cancelled(['None', 'ConditionalCheckFailed'])
    expect(cancelledGuard(error, 1)).toBeUndefined()
    expect(isConflict(error)).toBe(true)
  })

  it('names the first of several guards, since one refusal cancels the rest', () => {
    expect(cancelledGuard(cancelled(['None', 'ConditionalCheckFailed', 'None']), 2)).toBe(1)
  })

  it('says nothing about a write that carried no guards', () => {
    expect(cancelledGuard(cancelled(['ConditionalCheckFailed']), 0)).toBeUndefined()
  })

  it('says nothing about an exception of another kind', () => {
    // A throughput error, a validation error, a network failure. None of them
    // is evidence about a row, and treating one as such would report a
    // misspelled table name as a missing object.
    const other = new Error('boom')
    other.name = 'ProvisionedThroughputExceededException'
    expect(cancelledGuard(other, 1)).toBeUndefined()
  })

  it('survives a cancellation that came back without reasons', () => {
    const error = new Error('Transaction cancelled')
    error.name = 'TransactionCanceledException'
    expect(cancelledGuard(error, 1)).toBeUndefined()
  })
})
