import { describe, expect, it } from 'vitest'

import { MEMBER_COUNT_MAX_PAGES } from '../../shared/constants'
import { countedOver } from './members'

/**
 * Adding up a filtered count, which is the part that has an opinion.
 *
 * The queries are exercised against DynamoDB Local in
 * `members-count.integration.test.ts`; what is here is the decision those
 * queries feed, asked directly. It is worth asking directly because both of
 * the ways this can be wrong are silent: a walk that stops on an empty page
 * reports a number that looks finished, and a walk that gives up reports a
 * floor that looks like a total. Neither shows up as an error anywhere.
 */
const page = (count: number, more: boolean) => ({ count, more })

describe('what a run of pages adds up to', () => {
  it('is complete when the first page had no continuation', () => {
    expect(countedOver([page(3, false)])).toEqual({ count: 3, complete: true })
  })

  it('adds the pages up rather than reporting the last one', () => {
    expect(countedOver([page(2, true), page(3, true), page(1, false)])).toEqual({
      count: 6,
      complete: true,
    })
  })

  it('does not stop on a page that matched nothing, because a filter empties pages', () => {
    // A first page of nothing but banned rows: `Select: 'COUNT'` counts the
    // matches on the page, so this is `Count = 0` with the active members still
    // to come. Stopping here reports a workspace with nobody in it.
    const counted = countedOver([page(0, true), page(2, false)])
    expect(counted).toEqual({ count: 2, complete: true })
    expect(counted.count).not.toBe(0)
  })

  it('reports a floor rather than a total when it runs out of pages', () => {
    const pages = Array.from({ length: MEMBER_COUNT_MAX_PAGES + 4 }, () => page(1, true))
    expect(countedOver(pages)).toEqual({ count: MEMBER_COUNT_MAX_PAGES, complete: false })
  })

  it('reads no further than the ceiling, whatever it is handed', () => {
    // The ceiling is the number of pages read, not the number of pages offered:
    // a caller that kept walking would spend the requests this exists to bound.
    expect(countedOver([page(5, true), page(5, true), page(5, false)], 2)).toEqual({
      count: 10,
      complete: false,
    })
  })

  it('never calls an empty walk a workspace with nobody in it', () => {
    expect(countedOver([])).toEqual({ count: 0, complete: false })
  })
})
