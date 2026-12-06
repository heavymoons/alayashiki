import { describe, expect, it, vi } from 'vitest'

import { pageStamp, startPageWatch, WATCH_INTERVAL_MS, type WatchEnvironment } from './page-watch'

describe('whether a read shows anything new (#329)', () => {
  const page = {
    pageId: 'p1',
    currentRevisionId: 'r7',
    updatedAt: '2026-12-06T00:00:00.000Z',
    title: 'Plan',
    type: 'issue',
    status: 'active',
    hiddenCommentCount: 0,
    activeComments: [{ commentSk: 'c1' }],
    files: [{ fileId: 'f1', status: 'ready' }],
    content: 'body',
  }

  it('is the same for the same page read twice', () => {
    expect(pageStamp({ ...page })).toBe(pageStamp(page))
  })

  it('differs for a new revision, a new comment, a status, a rename or a file', () => {
    const stamp = pageStamp(page)
    expect(pageStamp({ ...page, currentRevisionId: 'r8' })).not.toBe(stamp)
    expect(pageStamp({ ...page, activeComments: [{ commentSk: 'c2' }, { commentSk: 'c1' }] })).not.toBe(stamp)
    expect(pageStamp({ ...page, status: 'inactive' })).not.toBe(stamp)
    expect(pageStamp({ ...page, title: 'The plan' })).not.toBe(stamp)
    expect(pageStamp({ ...page, files: [{ fileId: 'f1', status: 'ready' }, { fileId: 'f2', status: 'pending' }] })).not.toBe(stamp)
    expect(pageStamp({ ...page, updatedAt: '2026-12-06T00:00:01.000Z' })).not.toBe(stamp)
  })
})

/** A clock, a tab and a timer the test moves by hand. */
const world = () => {
  const state = { now: 0, hidden: false, paused: false, tick: (() => {}) as () => void, back: (() => {}) as () => void }
  const cleared: unknown[] = []
  let listening = false
  const environment: WatchEnvironment = {
    setInterval: (run, ms) => {
      expect(ms).toBe(WATCH_INTERVAL_MS)
      state.tick = run
      return 'timer'
    },
    clearInterval: (handle) => cleared.push(handle),
    now: () => state.now,
    hidden: () => state.hidden,
    onReturn: (run) => {
      listening = true
      state.back = run
      return () => {
        listening = false
      }
    },
  }
  return { state, environment, cleared, listening: () => listening }
}

/** Lets a check that has answered be taken as answered. */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/** A check that stays out until the test answers it. */
const pending = () => {
  const answers: (() => void)[] = []
  const check = vi.fn(() => new Promise<void>((resolve) => answers.push(resolve)))
  return {
    check,
    answer: async () => {
      answers.shift()?.()
      await settled()
    },
  }
}

describe('looking at a page again while it is on screen (#329)', () => {
  it('asks on each tick, one check at a time', async () => {
    const { state, environment } = world()
    const { check, answer } = pending()
    startPageWatch({ check, paused: () => state.paused, environment })
    expect(check).not.toHaveBeenCalled()

    state.tick()
    expect(check).toHaveBeenCalledTimes(1)
    // Still out: another tick, or coming back to the tab, does not ask twice.
    state.tick()
    state.now += 60_000
    state.back()
    expect(check).toHaveBeenCalledTimes(1)

    await answer()
    state.tick()
    expect(check).toHaveBeenCalledTimes(2)
  })

  it('does not ask while the tab is hidden or the screen is writing', async () => {
    const { state, environment } = world()
    const { check } = pending()
    startPageWatch({ check, paused: () => state.paused, environment })

    state.hidden = true
    state.tick()
    state.back()
    state.hidden = false
    state.paused = true
    state.tick()
    state.back()
    expect(check).not.toHaveBeenCalled()

    state.paused = false
    state.tick()
    expect(check).toHaveBeenCalledTimes(1)
  })

  it('asks at once on coming back, but not again within the gap', async () => {
    const { state, environment } = world()
    const { check, answer } = pending()
    startPageWatch({ check, paused: () => false, environment, minGapMs: 5_000 })

    state.now = 100_000
    state.back()
    expect(check).toHaveBeenCalledTimes(1)
    await answer()
    // Focus and visibility arrive together: the second is the same return.
    state.now += 10
    state.back()
    expect(check).toHaveBeenCalledTimes(1)
    state.now += 5_000
    state.back()
    expect(check).toHaveBeenCalledTimes(2)
    await answer()
    // A tick is not held to the gap: it is already half a minute apart.
    state.tick()
    expect(check).toHaveBeenCalledTimes(3)
  })

  it('goes on after a check that throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { state, environment } = world()
    const check = vi.fn().mockRejectedValueOnce(new Error('Network error')).mockResolvedValue(undefined)
    startPageWatch({ check, paused: () => false, environment })
    state.tick()
    await settled()
    state.tick()
    expect(check).toHaveBeenCalledTimes(2)
    expect(error).toHaveBeenCalledTimes(1)
    error.mockRestore()
  })

  it('stops: no timer, no listeners, and nothing asked afterwards', () => {
    const { state, environment, cleared, listening } = world()
    const { check } = pending()
    const stop = startPageWatch({ check, paused: () => false, environment })
    expect(listening()).toBe(true)
    stop()
    expect(cleared).toEqual(['timer'])
    expect(listening()).toBe(false)
    state.tick()
    state.back()
    expect(check).not.toHaveBeenCalled()
  })
})
