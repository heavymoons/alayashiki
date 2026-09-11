import { afterAll, describe, expect, it } from 'vitest'

import { dueAtFromInput, dueAtInputValue } from './tasks'

/**
 * A due date has to survive a round trip through the screen unchanged.
 *
 * It is a calendar day now, and the field it is edited in holds one — so the
 * round trip is the identity, and what these tests hold down is that the screen
 * has stopped turning it back into an instant on the way out. The instants
 * written before that are still in the table while the migration runs, and are
 * read as the day they were picked rather than the day before.
 *
 * `TZ` is set rather than described, so the test stands where the bug stood:
 * west of UTC, where midnight UTC is the previous evening.
 */
const stand = (zone: string) => {
  process.env.TZ = zone
}
const original = process.env.TZ

afterAll(() => {
  process.env.TZ = original
})

/** The day itself, which is what is stored and what the field holds. */
const dueDate = '2026-09-02'

/** The same date as it was stored before this was a day: the previous evening in Los Angeles. */
const asInstant = '2026-09-02T00:00:00.000Z'

/**
 * The stored value that names two days and says which nobody knows.
 *
 * Normalised it is the 3rd; read as the wall clock somebody typed it on it is
 * the 2nd. The description said "ISO 8601", so this was storable, and the
 * migration counts one rather than guessing.
 */
const namesTwoDays = '2026-09-02T23:00:00-08:00'

describe('the day a date field shows for a stored due date', () => {
  it('is the day that was picked, west of UTC', () => {
    stand('America/Los_Angeles')
    expect(dueAtInputValue(dueDate)).toBe('2026-09-02')
  })

  it('is the same day east of UTC', () => {
    stand('Asia/Tokyo')
    expect(dueAtInputValue(dueDate)).toBe('2026-09-02')
  })

  it('is the day it was picked on for one stored before this was a day', () => {
    // Both forms are in the table until the migration has run, and a screen
    // that showed one of them a day early would write that day back.
    stand('America/Los_Angeles')
    expect(dueAtInputValue(asInstant)).toBe('2026-09-02')
    stand('Asia/Tokyo')
    expect(dueAtInputValue(asInstant)).toBe('2026-09-02')
  })

  it('survives being read and written back without moving', () => {
    stand('America/Los_Angeles')
    expect(dueAtFromInput(dueAtInputValue(dueDate))).toBe(dueDate)
  })

  it('carries a legacy instant back as the day, not as the instant', () => {
    // The edit path reads a task, fills the field and saves the whole form, so
    // this round trip is what silently rewrites an untouched date. It has to
    // land on the day, which is the only thing the server now accepts.
    stand('America/Los_Angeles')
    expect(dueAtFromInput(dueAtInputValue(asInstant))).toBe('2026-09-02')
  })

  it('is empty for a task with no date, rather than today', () => {
    expect(dueAtInputValue(null)).toBe('')
    expect(dueAtInputValue(undefined)).toBe('')
    expect(dueAtInputValue('')).toBe('')
  })

  it('is empty for a stored value nothing can read as a date', () => {
    // Nothing validated what was stored until now, so this is a value that is
    // in the table: the migration counts it rather than guessing, which means
    // the screen still has to survive meeting one.
    expect(dueAtInputValue('sometime soon')).toBe('')
  })

  it('is empty for a stored instant that names two days, rather than picking one', () => {
    // The migration will not say whether this is the 2nd or the 3rd, because
    // nothing recorded which was meant. Neither may the screen.
    stand('America/Los_Angeles')
    expect(dueAtInputValue(namesTwoDays)).toBe('')
    stand('Asia/Tokyo')
    expect(dueAtInputValue(namesTwoDays)).toBe('')
  })

  it('is empty for a stored instant at some other time of day', () => {
    // Midnight UTC is the form the web UI wrote and the only one whose day is
    // not in question; nine in the morning is somebody else's writer.
    expect(dueAtInputValue('2026-09-02T09:00:00.000Z')).toBe('')
  })
})

describe('a save that did not touch the date', () => {
  /*
   * The whole of the fix, in one round trip.
   *
   * Somebody opens a task to change its title or its state and saves. The date
   * field was filled from what is stored and sent back untouched — and for a
   * value the migration refuses to decide, "untouched" has to mean the stored
   * bytes are still there afterwards. Before this, the field showed a day the
   * screen had picked by normalising in UTC, and the save wrote it.
   */
  it('sends nothing for a stored value the migration will not decide', () => {
    stand('America/Los_Angeles')
    expect(dueAtFromInput(dueAtInputValue(namesTwoDays))).toBeUndefined()
    expect(dueAtFromInput(dueAtInputValue('2026-09-02T09:00:00.000Z'))).toBeUndefined()
    expect(dueAtFromInput(dueAtInputValue('sometime soon'))).toBeUndefined()
    // The right shape and no such day: the server refuses it and the screen
    // does not offer it back either.
    expect(dueAtFromInput(dueAtInputValue('2026-02-30'))).toBeUndefined()
  })

  it('still sends back the values there is only one reading of', () => {
    // The blanking is for what cannot be decided, not for everything old. A day
    // and the midnight instant the web UI wrote both survive the round trip.
    stand('America/Los_Angeles')
    expect(dueAtFromInput(dueAtInputValue(dueDate))).toBe('2026-09-02')
    expect(dueAtFromInput(dueAtInputValue(asInstant))).toBe('2026-09-02')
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

  it('is nothing to send for a day that does not exist', () => {
    // The right shape and not a day. The server refuses it; the screen does not
    // make the round trip to be told so.
    expect(dueAtFromInput('2026-02-30')).toBeUndefined()
  })

  it('is the picked day itself, in the zone that used to lose one', () => {
    stand('America/Los_Angeles')
    expect(dueAtFromInput('2026-09-02')).toBe('2026-09-02')
  })
})
