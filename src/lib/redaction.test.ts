import { describe, expect, it } from 'vitest'

import { canRedact, comparable, newestRevisionId, redactionArgs, redactionKey } from './redaction'

const history = [
  { entry: 'comment', commentSk: 'c#2026-11-21T00:00:02.000Z#a' },
  { entry: 'revision', revisionId: 'r3' },
  { entry: 'event' },
  { entry: 'revision', revisionId: 'r2', redactedAt: '2026-11-21T00:00:05.000Z' },
  { entry: 'comment', commentSk: 'c#2026-11-21T00:00:01.000Z#b', redactedAt: '2026-11-21T00:00:05.000Z' },
  { entry: 'revision', revisionId: 'r1' },
]

/** What the history screen offers to redact (#231). */
describe('redaction on the history screen', () => {
  it('takes the first revision listed, newest first, as the current one', () => {
    expect(newestRevisionId(history)).toBe('r3')
    expect(newestRevisionId([{ entry: 'comment', commentSk: 'c' }])).toBeNull()
  })

  it('offers past revisions and comments, never the current revision, an event or what is redacted', () => {
    const current = newestRevisionId(history)
    expect(history.filter((entry) => canRedact(entry, current)).map(redactionKey)).toEqual([
      'comment:c#2026-11-21T00:00:02.000Z#a',
      'revision:r1',
    ])
  })

  it('offers no revision until the current one is known', () => {
    expect(canRedact({ entry: 'revision', revisionId: 'r1' }, null)).toBe(false)
    expect(canRedact({ entry: 'comment', commentSk: 'c' }, null)).toBe(true)
  })

  it('sends revisions and comments apart, keeping colons in a comment’s key', () => {
    expect(redactionArgs('p', ['revision:r1', 'comment:c:with:colons'])).toEqual({
      pageId: 'p',
      revisionIds: ['r1'],
      commentSks: ['c:with:colons'],
    })
  })

  it('never compares against a redacted version', () => {
    expect(comparable({}, { redactedAt: null })).toBe(true)
    expect(comparable({ redactedAt: 'x' }, {})).toBe(false)
    expect(comparable({}, { redactedAt: 'x' })).toBe(false)
  })
})
