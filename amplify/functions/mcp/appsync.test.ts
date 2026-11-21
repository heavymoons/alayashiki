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

describe('what callAppSync logs of the errors AppSync answers with (#231)', () => {
  const answering = (errors: { message: string; errorType?: string }[]) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ data: null, errors }), { status: 200 })),
    )

  it('logs a refusal by its code and type alone, and still throws its whole message', async () => {
    answering([{ message: 'nameTaken: a document titled "the secret title" already exists', errorType: 'Lambda:Unhandled' }])
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(callAppSync('mutation X { x }', {})).rejects.toThrow('the secret title')
      const lines = error.mock.calls.map((args) => args.map(String).join(' ')).join('\n')
      expect(lines).toContain('"event":"appsync.errors"')
      expect(lines).toContain('"code":"nameTaken"')
      expect(lines).toContain('"errorType":"Lambda:Unhandled"')
      expect(lines).not.toContain('the secret title')
    } finally {
      error.mockRestore()
    }
  })

  it('logs every other error whole', async () => {
    answering([{ message: 'Task timed out after 30.00 seconds', errorType: 'Lambda:Unhandled' }])
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(callAppSync('mutation X { x }', {})).rejects.toThrow('Task timed out')
      const lines = error.mock.calls.map((args) => args.map(String).join(' ')).join('\n')
      expect(lines).toContain('Task timed out after 30.00 seconds')
    } finally {
      error.mockRestore()
    }
  })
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
