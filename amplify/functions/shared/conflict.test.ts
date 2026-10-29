import { afterEach, describe, expect, it, vi } from 'vitest'

import { COLLISION_ATTEMPTS, COLLISION_MAX_DELAY_MS } from '../../shared/constants'
import {
  cancelledGuard,
  collisionWait,
  isCollision,
  isConflict,
  isItemCollision,
  retryingCollisions,
} from './conflict'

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

/**
 * The other way a transaction says to try again.
 *
 * `TransactionConflict` is not a condition being false — it is DynamoDB
 * refusing a transaction that collided with another one on the same item.
 * Nothing was wrong with the write and the same write is likely to succeed, so
 * it belongs with the conflicts rather than with the errors. The import fence
 * is what made this matter: it puts a `ConditionCheck` on the `Workspace` row
 * into every transaction that does not already name it, while every tree write
 * updates that same row, so contention on one item is now the shape of the
 * system rather than an edge of it.
 *
 * Asserted here and nowhere else, because it cannot be produced: DynamoDB Local
 * serialises transactions and answers 320 concurrent ones on a single row
 * without a conflict of any kind. A hand-made reason object is the only
 * evidence available, and a test that waited for the real thing would pass by
 * never running.
 */
describe('a transaction refused for colliding rather than for a condition', () => {
  it('is a conflict', () => {
    expect(isConflict(cancelled(['None', 'TransactionConflict']))).toBe(true)
  })

  it('is a conflict wherever in the transaction it happened', () => {
    expect(isConflict(cancelled(['TransactionConflict', 'None', 'None']))).toBe(true)
  })

  it('is a conflict beside a condition that also failed', () => {
    expect(isConflict(cancelled(['TransactionConflict', 'ConditionalCheckFailed']))).toBe(true)
  })

  it('is not read out of a guard, which answers about conditions alone', () => {
    // `cancelledGuard` says which *condition* refused the write, and a
    // collision is not one: a caller told its guard refused it would go looking
    // for a row that is perfectly well there.
    expect(cancelledGuard(cancelled(['TransactionConflict', 'None']), 1)).toBeUndefined()
  })

  it('leaves an exception of another kind alone', () => {
    const other = new Error('the table is throttled')
    other.name = 'ProvisionedThroughputExceededException'
    expect(isConflict(other)).toBe(false)
  })

  it('is not found in the body of a row the refusal carried back', () => {
    // `ReturnValuesOnConditionCheckFailure: 'ALL_OLD'` puts the item into the
    // reason, so the codes are matched as quoted strings rather than anywhere
    // in the serialised reasons — a note whose text happens to discuss
    // TransactionConflict is not a note that lost a race.
    const error = new Error('Transaction cancelled')
    error.name = 'TransactionCanceledException'
    Object.assign(error, {
      CancellationReasons: [
        { Code: 'None', Item: { content: 'why TransactionConflict happens, ConditionalCheckFailed' } },
      ],
    })
    expect(isConflict(error)).toBe(false)
  })
})

describe('a collision, told apart from a condition', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('is a TransactionConflict with no failed condition beside it', () => {
    expect(isCollision(cancelled(['None', 'TransactionConflict']))).toBe(true)
    expect(isCollision(cancelled(['ConditionalCheckFailed', 'TransactionConflict']))).toBe(false)
    expect(isCollision(cancelled(['None', 'ConditionalCheckFailed']))).toBe(false)
    expect(isCollision(cancelled(['None', 'None']))).toBe(false)
    expect(isCollision(new Error('other'))).toBe(false)
  })

  it('is TransactionConflictException for a single-item write', () => {
    const error = Object.assign(new Error('ongoing'), { name: 'TransactionConflictException' })
    expect(isItemCollision(error)).toBe(true)
    expect(isItemCollision(cancelled(['TransactionConflict']))).toBe(false)
  })

  it('waits at random below a ceiling that doubles and stops at the most', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999999)
    expect(collisionWait(1)).toBe(24)
    expect(collisionWait(2)).toBe(49)
    expect(collisionWait(20)).toBe(COLLISION_MAX_DELAY_MS - 1)
  })

  it('sends again only what collided, and at most COLLISION_ATTEMPTS times', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    let calls = 0
    await expect(
      retryingCollisions('x', isCollision, async () => {
        calls += 1
        throw cancelled(['TransactionConflict'])
      }),
    ).rejects.toThrow('Transaction cancelled')
    expect(calls).toBe(COLLISION_ATTEMPTS)

    calls = 0
    await expect(
      retryingCollisions('x', isCollision, async () => {
        calls += 1
        throw cancelled(['ConditionalCheckFailed'])
      }),
    ).rejects.toThrow('Transaction cancelled')
    expect(calls).toBe(1)
  })
})
