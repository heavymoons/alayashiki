import { describe, expect, it } from 'vitest'

import { PRESENT, blobStep, commitStep, matchRow, orderObjects, rowStep } from './replay'
import type { Expected } from './replay'

/**
 * The replay table, asserted rather than described.
 *
 * Every row of the plan's table is a case here, and the cases that matter most
 * are the ones where an existing row is *nearly* right: those are what a weaker
 * comparison would wave through, and waving one through means the import carries
 * on writing around somebody else's data.
 */

const reserved: Expected = {
  workspaceObjectId: 'ws-default#o1',
  s3Key: 'committed/a1',
  workspaceId: 'ws-default',
  objectId: 'o1',
  artifactId: 'a1',
  revisionId: undefined,
  state: 'reserved',
  reservedUntil: PRESENT,
  blobStatePk: 'WS#ws-default#BLOB#reserved',
  expiresAt: undefined,
  blobExpiryPk: undefined,
  createdAt: PRESENT,
  __typename: 'ObjectBlob',
}

const live: Expected = {
  ...reserved,
  state: 'live',
  reservedUntil: undefined,
  blobStatePk: undefined,
}

const reservedRow = (until: string) => ({
  workspaceObjectId: 'ws-default#o1',
  s3Key: 'committed/a1',
  workspaceId: 'ws-default',
  objectId: 'o1',
  artifactId: 'a1',
  state: 'reserved',
  reservedUntil: until,
  blobStatePk: 'WS#ws-default#BLOB#reserved',
  createdAt: '2026-09-18T00:00:00.000Z',
  __typename: 'ObjectBlob',
})

const liveRow = (extra: Record<string, unknown> = {}) => ({
  workspaceObjectId: 'ws-default#o1',
  s3Key: 'committed/a1',
  workspaceId: 'ws-default',
  objectId: 'o1',
  artifactId: 'a1',
  state: 'live',
  createdAt: '2026-09-18T00:00:00.000Z',
  __typename: 'ObjectBlob',
  ...extra,
})

const now = '2026-09-19T00:00:00.000Z'

describe('comparing a row with the one an import would write', () => {
  it('says absent when there is nothing there', () => {
    expect(matchRow({ a: 1 }, undefined)).toEqual({ match: 'absent' })
  })

  it('reads a field the expectation leaves undefined as one that must not be there', () => {
    expect(matchRow({ a: 1, b: undefined }, { a: 1 })).toEqual({ match: 'same' })
    expect(matchRow({ a: 1, b: undefined }, { a: 1, b: 'x' })).toEqual({
      match: 'different',
      differences: ['b: expected absent, is "x"'],
    })
  })

  it('reads PRESENT as a field whose value it cannot know but whose absence it can', () => {
    expect(matchRow({ a: PRESENT }, { a: 'anything' })).toEqual({ match: 'same' })
    expect(matchRow({ a: PRESENT }, {})).toEqual({
      match: 'different',
      differences: ['a: expected present, is absent'],
    })
  })

  it('notices a field the row carries that the expectation never mentioned', () => {
    expect(matchRow({ a: 1 }, { a: 1, sneaked: true })).toMatchObject({ match: 'different' })
  })

  it('compares lists and nested values by their contents, and never by coercion', () => {
    expect(matchRow({ tags: ['a', 'b'] }, { tags: ['a', 'b'] })).toEqual({ match: 'same' })
    expect(matchRow({ tags: ['a', 'b'] }, { tags: ['b', 'a'] })).toMatchObject({ match: 'different' })
    expect(matchRow({ n: 1 }, { n: '1' })).toMatchObject({ match: 'different' })
    expect(matchRow({ m: { x: [1] } }, { m: { x: [1] } })).toEqual({ match: 'same' })
  })
})

describe('a row written once and never changed', () => {
  it('is written when absent, skipped when identical, and a conflict otherwise', () => {
    expect(rowStep('revision r1', { revisionId: 'r1' }, undefined)).toEqual({ do: 'write' })
    expect(rowStep('revision r1', { revisionId: 'r1' }, { revisionId: 'r1' })).toEqual({ do: 'done' })
    const stopped = rowStep('revision r1', { revisionId: 'r1', content: 'a' }, { revisionId: 'r1', content: 'b' })
    expect(stopped.do).toBe('conflict')
    expect(stopped.do === 'conflict' && stopped.reason).toContain('content: expected "a", is "b"')
  })
})

describe('where a blob row has got to', () => {
  it('reserves when nothing is there', () => {
    expect(blobStep({ reserved, live, actual: undefined, now })).toEqual({ do: 'reserve' })
  })

  it('is done when the row is exactly the live one', () => {
    expect(blobStep({ reserved, live, actual: liveRow(), now })).toEqual({ do: 'done' })
  })

  it('commits when the reservation is this import’s and still open', () => {
    expect(blobStep({ reserved, live, actual: reservedRow('2026-09-19T01:00:00.000Z'), now })).toEqual({
      do: 'commit',
    })
  })

  it('extends against the value it read when the window has closed', () => {
    expect(blobStep({ reserved, live, actual: reservedRow('2026-09-18T01:00:00.000Z'), now })).toEqual({
      do: 'extend',
      reservedUntil: '2026-09-18T01:00:00.000Z',
    })
  })

  it('waits, by name, for a collector that claimed the lapsed reservation', () => {
    const stopped = blobStep({
      reserved,
      live,
      actual: { ...reservedRow('2026-09-18T01:00:00.000Z'), state: 'reaping' },
      now,
    })
    expect(stopped.do).toBe('conflict')
    expect(stopped.do === 'conflict' && stopped.reason).toMatch(/being collected \(state reaping\)/)
  })

  it('stops on a live row naming a different artifact', () => {
    const stopped = blobStep({ reserved, live, actual: liveRow({ artifactId: 'someone-else' }), now })
    expect(stopped.do).toBe('conflict')
    expect(stopped.do === 'conflict' && stopped.reason).toContain('artifactId')
  })

  it('stops on a live row carrying both an artifactId and a revisionId', () => {
    const stopped = blobStep({ reserved, live, actual: liveRow({ revisionId: 'r9' }), now })
    expect(stopped.do).toBe('conflict')
    expect(stopped.do === 'conflict' && stopped.reason).toContain('revisionId')
  })

  it('stops on permanent bytes whose row carries a deadline', () => {
    const stopped = blobStep({
      reserved,
      live,
      actual: liveRow({ expiresAt: '2027-01-01T00:00:00.000Z', blobExpiryPk: 'WS#ws-default#BLOB#EXPIRING' }),
      now,
    })
    expect(stopped.do).toBe('conflict')
    expect(stopped.do === 'conflict' && stopped.reason).toContain('expiresAt')
  })

  it('stops on ephemeral bytes whose deadline is not the one being restored', () => {
    const deadline = '2026-12-01T00:00:00.000Z'
    const ephemeralLive: Expected = {
      ...live,
      s3Key: 'ephemeral/a1',
      expiresAt: deadline,
      blobExpiryPk: 'WS#ws-default#BLOB#EXPIRING',
    }
    const ephemeralReserved: Expected = { ...reserved, s3Key: 'ephemeral/a1' }
    const actual = liveRow({
      s3Key: 'ephemeral/a1',
      expiresAt: '2026-11-01T00:00:00.000Z',
      blobExpiryPk: 'WS#ws-default#BLOB#EXPIRING',
    })
    const stopped = blobStep({ reserved: ephemeralReserved, live: ephemeralLive, actual, now })
    expect(stopped.do).toBe('conflict')
    expect(stopped.do === 'conflict' && stopped.reason).toContain('expiresAt')
    // And the same key with the right deadline is simply done.
    expect(
      blobStep({
        reserved: ephemeralReserved,
        live: ephemeralLive,
        actual: { ...actual, expiresAt: deadline },
        now,
      }),
    ).toEqual({ do: 'done' })
  })

  it('stops on a spilled body whose row names an artifact instead', () => {
    const bodyLive: Expected = { ...live, s3Key: 'content/o1/r1', artifactId: undefined, revisionId: 'r1' }
    const bodyReserved: Expected = { ...reserved, s3Key: 'content/o1/r1', artifactId: undefined, revisionId: 'r1' }
    const stopped = blobStep({
      reserved: bodyReserved,
      live: bodyLive,
      actual: liveRow({ s3Key: 'content/o1/r1' }),
      now,
    })
    expect(stopped.do).toBe('conflict')
  })
})

describe('whether an object’s commit already landed', () => {
  it('writes when the object is not there', () => {
    expect(commitStep({ objectId: 'o1', createdAt: 'then' }, undefined)).toEqual({ do: 'write' })
  })

  it('is done on the same createdAt, however much else has changed since', () => {
    expect(
      commitStep(
        { objectId: 'o1', createdAt: 'then' },
        { objectId: 'o1', createdAt: 'then', title: 'edited since', currentRevisionId: 'newer' },
      ),
    ).toEqual({ do: 'done' })
  })

  it('stops on an object of the same id that this import did not create', () => {
    const stopped = commitStep({ objectId: 'o1', createdAt: 'then' }, { objectId: 'o1', createdAt: 'other' })
    expect(stopped.do).toBe('conflict')
    expect(stopped.do === 'conflict' && stopped.reason).toContain('createdAt')
  })
})

describe('the order objects are written in', () => {
  it('puts a parent before its children, however the ids sort', () => {
    // `zzz` is a directory at the root, `aaa` is inside it: depth beats the id.
    const order = orderObjects({ zzz: 'root', aaa: 'zzz', mmm: 'root' })
    expect(order).toEqual(['mmm', 'zzz', 'aaa'])
  })

  it('goes deeper before it goes wider, and is stable within a depth', () => {
    expect(orderObjects({ b: 'root', a: 'root', ab: 'a', aba: 'ab', bb: 'b' })).toEqual([
      'a',
      'b',
      'ab',
      'bb',
      'aba',
    ])
  })

  it('gives the same answer whichever order the parents were learned in', () => {
    const parents = { d: 'c', c: 'b', b: 'a', a: 'root' }
    const shuffled = Object.fromEntries(Object.entries(parents).reverse())
    expect(orderObjects(shuffled)).toEqual(orderObjects(parents))
    expect(orderObjects(parents)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('treats an object whose parent is not in the archive as a child of the root', () => {
    // The verifier refuses such an archive; this only has to terminate.
    expect(orderObjects({ orphan: 'gone', kept: 'root' })).toEqual(['kept', 'orphan'])
  })

  it('terminates on a cycle rather than walking it', () => {
    expect(orderObjects({ a: 'b', b: 'a' }).sort()).toEqual(['a', 'b'])
  })
})
