import { describe, expect, it } from 'vitest'

import { keywordStatIndexKeys, rebuildKeywordStats } from './keyword-stats'

describe('the index keys a keyword tally carries', () => {
  it('lists a linked keyword with no document as vocabulary and as wanted', () => {
    expect(keywordStatIndexKeys('ws', { keyword: 'k', count: 2, lastLinkedAt: 't1', hasDocument: false })).toEqual({
      set: { vocabularyPk: 'WS#ws#VOCAB', vocabularySk: 't1#k', wantedPk: 'WS#ws#WANTED', wantedSk: 't1#k' },
      remove: [],
    })
  })

  it('takes a keyword with a document out of wanted, and one nothing links out of both', () => {
    expect(keywordStatIndexKeys('ws', { keyword: 'k', count: 1, lastLinkedAt: 't1', hasDocument: true })).toEqual({
      set: { vocabularyPk: 'WS#ws#VOCAB', vocabularySk: 't1#k' },
      remove: ['wantedPk', 'wantedSk'],
    })
    expect(keywordStatIndexKeys('ws', { keyword: 'k', count: 0, lastLinkedAt: 't1', hasDocument: false })).toEqual({
      set: {},
      remove: ['vocabularyPk', 'vocabularySk', 'wantedPk', 'wantedSk'],
    })
  })
})

describe('counting the tallies again from the posting lists and the titles', () => {
  const rows = rebuildKeywordStats(
    [
      [
        { keyword: 'design', linkedAt: '2026-10-01' },
        { keyword: '#12', linkedAt: '2026-10-01' },
      ],
      [
        { keyword: 'design', linkedAt: '2026-10-03' },
        { keyword: 'later', linkedAt: '2026-10-02' },
      ],
      [],
    ],
    ['design', 'home'],
  )

  it('counts the rows for each keyword and keeps the latest time it was linked', () => {
    expect(rows.find((row) => row.keyword === 'design')).toEqual({
      keyword: 'design',
      count: 2,
      lastLinkedAt: '2026-10-03',
      hasDocument: true,
    })
    expect(rows.find((row) => row.keyword === 'later')).toEqual({
      keyword: 'later',
      count: 1,
      lastLinkedAt: '2026-10-02',
      hasDocument: false,
    })
  })

  it('leaves an issue reference out entirely', () => {
    expect(rows.map((row) => row.keyword)).not.toContain('#12')
  })

  it('writes a row for every document title, at zero when nothing links it', () => {
    expect(rows.find((row) => row.keyword === 'home')).toEqual({ keyword: 'home', count: 0, hasDocument: true })
  })

  it('answers sorted by keyword, so the list a resumed import walks is the same list', () => {
    expect(rows.map((row) => row.keyword)).toEqual(['design', 'home', 'later'])
  })
})
