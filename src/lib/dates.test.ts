import { afterAll, describe, expect, it } from 'vitest'

import { formatDay, formatMoment } from './dates'

/**
 * The zone these run in is the whole point.
 *
 * A due date is written as midnight UTC, so anywhere west of UTC that instant
 * is still the previous evening. Node reads `TZ` afresh, so the test can stand
 * where the bug stands rather than describing it.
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

describe('a calendar day keeps its date wherever it is read', () => {
  it('shows the day that was picked, west of UTC', () => {
    stand('America/Los_Angeles')
    // Without `timeZone: 'UTC'` this is the 1st, which is the bug.
    expect(formatDay(dueDate, 'en')).toBe('9/2/2026')
  })

  it('shows the same day east of UTC', () => {
    stand('Asia/Tokyo')
    expect(formatDay(dueDate, 'en')).toBe('9/2/2026')
  })

  it('shows the same day at UTC itself', () => {
    stand('UTC')
    expect(formatDay(dueDate, 'en')).toBe('9/2/2026')
  })

  it('still speaks the language it was given', () => {
    stand('America/Los_Angeles')
    expect(formatDay(dueDate, 'ja')).toBe('2026/9/2')
  })
})

describe('a moment is read where the reader is', () => {
  it('moves with the zone, which is what a timestamp should do', () => {
    stand('Asia/Tokyo')
    const tokyo = formatMoment(dueDate, 'en')
    stand('America/Los_Angeles')
    const losAngeles = formatMoment(dueDate, 'en')

    // The same instant, two wall clocks. Pinning it to UTC here would be the
    // opposite mistake to the one above.
    expect(tokyo).not.toBe(losAngeles)
  })

  it('speaks the language it was given', () => {
    stand('UTC')
    expect(formatMoment(dueDate, 'ja')).toContain('2026/9/2')
  })
})
