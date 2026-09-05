import { afterAll, describe, expect, it } from 'vitest'

import { dueAtFromInput, dueAtInputValue } from './tasks'

/**
 * A due date has to survive a round trip through the screen unchanged.
 *
 * It is stored as an instant at midnight UTC, and the field it is edited in
 * holds a calendar day. Reading that instant in the browser's own zone gives
 * the previous day anywhere west of UTC — and unlike the display bug in
 * `formatDay`, an input filled with the wrong day is written back, so every
 * save of an untouched task would walk the date one day earlier.
 *
 * `TZ` is set rather than described, so the test stands where the bug stands.
 */
const stand = (zone: string) => {
  process.env.TZ = zone
}
const original = process.env.TZ

afterAll(() => {
  process.env.TZ = original
})

/** Midnight UTC on the 2nd — the previous evening in Los Angeles. */
const dueDate = '2026-09-02T00:00:00.000Z'

describe('the day a date field shows for a stored due date', () => {
  it('is the day that was picked, west of UTC', () => {
    stand('America/Los_Angeles')
    expect(dueAtInputValue(dueDate)).toBe('2026-09-02')
  })

  it('is the same day east of UTC', () => {
    stand('Asia/Tokyo')
    expect(dueAtInputValue(dueDate)).toBe('2026-09-02')
  })

  it('survives being read and written back without moving', () => {
    stand('America/Los_Angeles')
    expect(dueAtFromInput(dueAtInputValue(dueDate))).toBe(dueDate)
  })

  it('is empty for a task with no date, rather than today', () => {
    expect(dueAtInputValue(null)).toBe('')
    expect(dueAtInputValue(undefined)).toBe('')
    expect(dueAtInputValue('')).toBe('')
  })

  it('is empty for a stored value nothing can read as a date', () => {
    // Nothing validates what is stored yet, so this is a value that exists.
    expect(dueAtInputValue('sometime soon')).toBe('')
  })
})

describe('what an emptied date field means', () => {
  it('is nothing to send, which the server reads as unchanged', () => {
    // Not an empty string: that would be written as a due date sorting before
    // every real one. Removing a date is #16's to give a value for.
    expect(dueAtFromInput('')).toBeUndefined()
    expect(dueAtFromInput('   ')).toBeUndefined()
  })

  it('is nothing to send for a value that is not a day', () => {
    expect(dueAtFromInput('not a day')).toBeUndefined()
  })

  it('is the picked day at midnight UTC for a real one', () => {
    stand('America/Los_Angeles')
    expect(dueAtFromInput('2026-09-02')).toBe(dueDate)
  })
})
