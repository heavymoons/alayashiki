import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { callAppSync } from './appsync'

/**
 * Abandoning a call (#188 review): the request in flight, and every retry
 * still to come, end when its signal aborts — so a read that must not hold up
 * a connection cannot be kept waiting by a hung endpoint or a run of 5xx.
 */
beforeEach(() => {
  process.env.APPSYNC_ENDPOINT = 'https://example.appsync-api.ap-northeast-1.amazonaws.com/graphql'
  process.env.AWS_REGION = 'ap-northeast-1'
  process.env.AWS_ACCESS_KEY_ID = 'test'
  process.env.AWS_SECRET_ACCESS_KEY = 'test'
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('callAppSync with a signal', () => {
  it('stops retrying a run of 5xx once the signal aborts, rather than waiting out every backoff', async () => {
    const fetch = vi.fn(async () => new Response('busy', { status: 503 }))
    vi.stubGlobal('fetch', fetch)
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const abort = new AbortController()
    setTimeout(() => abort.abort(new Error('abandoned')), 150)
    const began = Date.now()
    try {
      await expect(callAppSync('query X { x }', {}, { signal: abort.signal })).rejects.toThrow('abandoned')
    } finally {
      spy.mockRestore()
    }
    // Backoffs of 100, 200 and 400 ms would take 700; it ended at the abort.
    expect(Date.now() - began).toBeLessThan(500)
    expect(fetch.mock.calls.length).toBeLessThan(4)
  })

  it('ends a request still in flight when the signal aborts', async () => {
    const fetch = vi.fn(
      (_url: string, init: { signal?: AbortSignal }) =>
        new Promise<Response>((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
        }),
    )
    vi.stubGlobal('fetch', fetch)
    const abort = new AbortController()
    setTimeout(() => abort.abort(new Error('abandoned')), 50)
    await expect(callAppSync('query X { x }', {}, { signal: abort.signal })).rejects.toThrow('abandoned')
    expect(fetch.mock.calls[0]![1]).toMatchObject({ signal: abort.signal })
  })

  it('does not start a call whose signal has already aborted', async () => {
    const fetch = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    const abort = new AbortController()
    abort.abort(new Error('already'))
    await expect(callAppSync('query X { x }', {}, { signal: abort.signal })).rejects.toThrow('already')
    expect(fetch).not.toHaveBeenCalled()
  })
})
