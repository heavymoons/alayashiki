import { describe, expect, it } from 'vitest'

import { BATCH_GET_MAX_KEYS, batchGetAll } from './batches'

/**
 * The two things about `BatchGetItem` that only show up under load.
 *
 * A caller that never asks for more than a handful of keys never discovers the
 * hundred-key ceiling, and one that never meets a throttled table never
 * discovers `UnprocessedKeys`. Both would then arrive in production, on the day
 * the data got big enough, as rows that are silently absent.
 */
const keys = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ workspaceId: 'ws', objectId: `o${i}` }))

const row = (key: Record<string, unknown>) => ({ objectId: key.objectId })

describe('batchGetAll', () => {
  it('never asks for more keys than BatchGetItem accepts', async () => {
    const asked: number[] = []
    const found = await batchGetAll(
      keys(250),
      async (chunk) => {
        asked.push(chunk.length)
        return { found: chunk.map(row), unprocessed: [] }
      },
      'objects',
    )

    // Two full requests and a remainder, not one request of 250 — which the
    // service refuses outright rather than truncating.
    expect(asked).toEqual([BATCH_GET_MAX_KEYS, BATCH_GET_MAX_KEYS, 50])
    expect(found).toHaveLength(250)
  })

  it('asks again for what DynamoDB would not do, and keeps those rows', async () => {
    let attempt = 0
    const found = await batchGetAll(
      keys(3),
      async (chunk) => {
        attempt += 1
        // The first answer holds one row back, as a throttled table does.
        if (attempt === 1) return { found: [row(chunk[0]!)], unprocessed: chunk.slice(1) }
        return { found: chunk.map(row), unprocessed: [] }
      },
      'objects',
    )

    expect(attempt).toBe(2)
    // The held-back rows are in the answer. Dropping them would have looked
    // exactly like two objects that do not exist.
    expect(found.map((item) => item.objectId).sort()).toEqual(['o0', 'o1', 'o2'])
  })

  it('fails rather than handing back part of what was asked for', async () => {
    // A short answer reads as rows that do not exist: a filter decides against
    // them, and a paged caller moves its cursor past them and never comes back.
    // Failing leaves the caller able to ask again from the same place.
    await expect(
      batchGetAll(keys(2), async (chunk) => ({ found: [], unprocessed: chunk }), 'task facets'),
    ).rejects.toThrow(/2 of the task facets/)
  })

  it('does not call DynamoDB at all for no keys', async () => {
    let calls = 0
    await batchGetAll(
      [],
      async () => {
        calls += 1
        return { found: [], unprocessed: [] }
      },
      'objects',
    )
    expect(calls).toBe(0)
  })
})
