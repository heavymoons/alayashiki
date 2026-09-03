import { describe, expect, it } from 'vitest'

import { RESERVATION_MS, WORKSPACE_ID } from '../../shared/constants'
import { blobStatePk, workspaceObjectId } from '../../shared/keys'
import { blobLive, blobReservation, reserveBlob, reservedUntil } from './blobs'

process.env.OBJECT_BLOB_TABLE = 'ObjectBlob-test'

const now = new Date('2026-09-03T00:00:00.000Z')

describe('reserving a key', () => {
  it('addresses the row by the object and the exact key', () => {
    const { Item } = blobReservation({
      objectId: 'obj-1',
      s3Key: 'committed/art-1',
      artifactId: 'art-1',
      now,
    })

    // The sort key is the key itself, which is what makes `pending/art-1` and
    // `committed/art-1` two rows rather than one row with two meanings.
    expect(Item.workspaceObjectId).toBe(workspaceObjectId(WORKSPACE_ID, 'obj-1'))
    expect(Item.s3Key).toBe('committed/art-1')
    expect(Item.state).toBe('reserved')
  })

  it('puts the row in the collector work list, with a deadline', () => {
    const { Item } = blobReservation({ objectId: 'obj-1', s3Key: 'content/obj-1/rev-1', now })

    expect(Item.blobStatePk).toBe(blobStatePk(WORKSPACE_ID, 'reserved'))
    expect(Item.reservedUntil).toBe(reservedUntil(now))
    expect(reservedUntil(now)).toBe(new Date(now.getTime() + RESERVATION_MS).toISOString())
  })

  it('refuses to overwrite a key somebody else reserved', () => {
    // Every writer reserves a key carrying a fresh id, so a collision is a bug
    // rather than a retry — and overwriting would reset a window in use.
    expect(blobReservation({ objectId: 'obj-1', s3Key: 'committed/art-1', now }).ConditionExpression)
      .toBe('attribute_not_exists(s3Key)')
    expect(reserveBlob({ objectId: 'obj-1', s3Key: 'committed/art-1', now }).Put).toEqual(
      blobReservation({ objectId: 'obj-1', s3Key: 'committed/art-1', now }),
    )
  })
})

describe('going live', () => {
  const action = blobLive('obj-1', 'committed/art-1', '2026-09-03T00:10:00.000Z').Update!

  it('requires the reservation to be unclaimed and unexpired', () => {
    // Both halves matter. Unclaimed is what a collector's `reaping` breaks;
    // unexpired is what stops a writer arriving after the key was given away.
    expect(action.ConditionExpression).toBe('#state = :reserved AND reservedUntil > :now')
    expect(action.ExpressionAttributeValues).toMatchObject({
      ':reserved': 'reserved',
      ':now': '2026-09-03T00:10:00.000Z',
    })
  })

  it('takes the row out of the work list rather than leaving it settled in place', () => {
    // The index is sparse on these two attributes, so removing them is what
    // stops every later sweep from reading a row it can do nothing with.
    expect(action.UpdateExpression).toBe('SET #state = :live REMOVE blobStatePk, reservedUntil')
  })
})
