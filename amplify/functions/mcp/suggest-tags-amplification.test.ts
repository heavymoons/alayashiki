import { describe, expect, it, vi } from 'vitest'

import {
  MAX_ANCHOR_SOURCE_CHARS,
  MAX_SUGGEST_CANDIDATES,
  MAX_SUGGEST_LOOKUPS_IN_FLIGHT,
} from '../../shared/constants'

/**
 * What one `suggest_tags` costs downstream, which is not what one request costs.
 *
 * The rate limit counts requests per key and the batch limit counts requests
 * per body; neither counts the queries one request turns into. This tool looks
 * up a namespace per candidate, so the arithmetic that matters is the one
 * between the argument and the fan-out, and it is asserted on the mock rather
 * than on the answer.
 */
const { callAppSync } = vi.hoisted(() => ({ callAppSync: vi.fn() }))
vi.mock('./appsync', () => ({ callAppSync }))

const { toolByName } = await import('./tools')

const ctx = { actorId: 'member-1', agent: 'test' }

const suggest = async (args: Record<string, unknown>) => {
  callAppSync.mockReset()
  callAppSync.mockResolvedValue({ listTags: { items: [] } })
  const tool = toolByName.get('suggest_tags')
  expect(tool).toBeDefined()
  return await tool!.handler(args, ctx, Number.MAX_SAFE_INTEGER, false)
}

describe('one suggest_tags is one bounded amount of work', () => {
  it('refuses more candidates than a caller could write to an object', async () => {
    const extra = Array.from({ length: MAX_SUGGEST_CANDIDATES + 1 }, (_, i) => `n${i}:x`)
    await expect(suggest({ extra })).rejects.toThrow(/at most/)
    // Refused before anything was looked up, not after.
    expect(callAppSync).not.toHaveBeenCalled()
  })

  it('answers at the cap, and looks up each namespace once', async () => {
    const extra = Array.from({ length: MAX_SUGGEST_CANDIDATES }, (_, i) => `n${i}:x`)
    const answer = (await suggest({ extra })) as { tags: string[] }
    expect(answer.tags).toHaveLength(MAX_SUGGEST_CANDIDATES)
    expect(callAppSync.mock.calls.length).toBeLessThanOrEqual(MAX_SUGGEST_CANDIDATES)
  })

  it('drops a candidate too long to derive a tag from, and says why', async () => {
    // Comparing one candidate against its namespace builds the bigrams of both
    // strings per established tag, so the length of a single argument is a cost
    // of its own: a million characters took fourteen seconds of a thirty-second
    // invocation. Dropped rather than refused, since one unusable candidate
    // beside good ones is what `dropped` is for.
    const long = `client:${'x'.repeat(MAX_ANCHOR_SOURCE_CHARS)}`
    const answer = (await suggest({ extra: [long], project: 'alayashiki' })) as {
      tags: string[]
      dropped: { reason: string }[]
    }
    expect(answer.tags).toEqual(['project:alayashiki'])
    expect(answer.dropped).toHaveLength(1)
    expect(answer.dropped[0]?.reason).toMatch(/longer than 4096 characters/)
    // Nothing of the refused candidate reached the looked-up namespaces.
    expect(callAppSync).toHaveBeenCalledTimes(1)
  })

  it('admits a candidate at the length boundary', async () => {
    const at = `client:${'x'.repeat(MAX_ANCHOR_SOURCE_CHARS - 'client:'.length)}`
    expect(at).toHaveLength(MAX_ANCHOR_SOURCE_CHARS)
    const answer = (await suggest({ extra: [at] })) as { tags: string[]; dropped: unknown[] }
    expect(answer.dropped).toEqual([])
    expect(answer.tags).toHaveLength(1)
  })

  it('counts every argument towards the cap, not each array on its own', async () => {
    // Splitting the same number of candidates across two fields was the way
    // past a per-array limit, which is why the limit is on the total.
    const half = MAX_SUGGEST_CANDIDATES / 2
    const urls = Array.from({ length: half }, (_, i) => `https://example.com/${i}`)
    const extra = Array.from({ length: half + 1 }, (_, i) => `n${i}:x`)
    await expect(suggest({ urls, extra })).rejects.toThrow(/at most/)
    expect(callAppSync).not.toHaveBeenCalled()
  })

  it('keeps the lookups it does make to a few at a time', async () => {
    // The count above bounds the total; this is the burst. The resolver these
    // land on is shared and has twenty reserved invocations, so one call firing
    // its whole budget at once is one member taking the whole of it.
    let inFlight = 0
    let highest = 0
    callAppSync.mockReset()
    callAppSync.mockImplementation(async () => {
      inFlight += 1
      highest = Math.max(highest, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 1))
      inFlight -= 1
      return { listTags: { items: [] } }
    })
    const extra = Array.from({ length: MAX_SUGGEST_CANDIDATES }, (_, i) => `n${i}:x`)
    await toolByName.get('suggest_tags')!.handler(
      { extra },
      ctx,
      Number.MAX_SAFE_INTEGER,
      false,
    )
    expect(callAppSync.mock.calls.length).toBe(MAX_SUGGEST_CANDIDATES)
    expect(highest).toBe(MAX_SUGGEST_LOOKUPS_IN_FLIGHT)
  })

  it('still answers the ordinary call', async () => {
    const answer = (await suggest({
      gitRemote: 'git@github.com:heavymoons/alayashiki.git',
      urls: ['https://github.com/heavymoons/alayashiki/issues/87'],
      project: 'alayashiki',
      type: 'review',
      extra: ['topic:security'],
    })) as { tags: string[] }
    expect(answer.tags).toContain('repo:github.com/heavymoons/alayashiki')
    expect(answer.tags).toContain('topic:security')
  })
})
