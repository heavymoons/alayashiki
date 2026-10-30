import { describe, expect, it } from 'vitest'

import { matchRow, rowStep } from './replay'
import type { Expected } from './replay'

/**
 * The replay rule, asserted rather than described.
 *
 * The cases that matter most are the ones where an existing row is *nearly*
 * right: those are what a weaker comparison would wave through, and waving one
 * through means the import carries on writing around somebody else's data.
 */

const comment: Expected = {
  workspacePageId: 'ws-default#p1',
  commentSk: '2026-10-30T00:00:00.000Z#c1',
  commentId: 'c1',
  workspaceId: 'ws-default',
  pageId: 'p1',
  kind: 'comment',
  body: 'a thought',
  status: 'inactive',
  resolvedRevisionId: 'r2',
  hiddenAt: '2026-10-30T01:00:00.000Z',
  hiddenByActorId: 'owner',
  activeCommentPk: undefined,
  createdByActorId: 'owner',
  createdAt: '2026-10-30T00:00:00.000Z',
  __typename: 'Comment',
}

const rowOf = (expected: Expected, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...Object.fromEntries(Object.entries(expected).filter(([, value]) => value !== undefined)),
  ...extra,
})

describe('comparing a row with the one an import would write', () => {
  it('says absent when there is nothing there', () => {
    expect(matchRow(comment, undefined)).toEqual({ match: 'absent' })
  })

  it('reads a field the expectation leaves undefined as one that must not be there', () => {
    expect(matchRow(comment, rowOf(comment))).toEqual({ match: 'same' })
    // A hidden comment still in `byPageActive` is the near miss that matters.
    expect(matchRow(comment, rowOf(comment, { activeCommentPk: 'WS#ws-default#PAGE#p1' }))).toEqual({
      match: 'different',
      differences: ['activeCommentPk: expected absent, is "WS#ws-default#PAGE#p1"'],
    })
  })

  it('notices a field the row has lost', () => {
    const rest = rowOf(comment)
    delete rest.resolvedRevisionId
    expect(matchRow(comment, rest)).toEqual({
      match: 'different',
      differences: ['resolvedRevisionId: expected "r2", is absent'],
    })
  })

  it('notices a field the row carries that the expectation never mentioned', () => {
    expect(matchRow(comment, rowOf(comment, { writeCount: 1 })).match).toBe('different')
  })

  it('compares lists and nested values by their contents, and never by coercion', () => {
    const page: Expected = { pageId: 'p1', keywords: ['a', 'b'], commentCount: 1 }
    expect(matchRow(page, { pageId: 'p1', keywords: ['a', 'b'], commentCount: 1 }).match).toBe('same')
    expect(matchRow(page, { pageId: 'p1', keywords: ['b', 'a'], commentCount: 1 }).match).toBe('different')
    expect(matchRow(page, { pageId: 'p1', keywords: ['a', 'b'], commentCount: '1' }).match).toBe('different')
  })
})

describe('a row written once and never changed', () => {
  it('is written when absent, skipped when identical, and a conflict otherwise', () => {
    expect(rowStep('comment c1', comment, undefined)).toEqual({ do: 'write' })
    expect(rowStep('comment c1', comment, rowOf(comment))).toEqual({ do: 'done' })
    const other = rowStep('comment c1', comment, rowOf(comment, { body: 'somebody else' }))
    expect(other.do).toBe('conflict')
    expect(other.do === 'conflict' && other.reason).toMatch(
      /^comment c1 is already there and is not what this import would write: body: expected "a thought", is "somebody else"$/,
    )
  })
})
