import type { LookupAddress } from 'node:dns'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { verifyWebhookSignature } from '../../shared/webhooks'
import type { WebhookEvent } from '../../shared/webhooks'
import { deliver, deliverToDestination, pinnedLookup, postOnce } from './handler'
import type { AttemptOutcome, DeliveryDeps, Destination } from './handler'

/**
 * Delivering one webhook event (#323): signed requests to the destinations,
 * bounded retries with one event id, and requests that never reach an address
 * that is not public IPv4.
 *
 * The HTTP transport is replaced where what is asserted is the delivery's
 * decisions. Where it is the address policy, the real `https.request` runs
 * with only the name's resolution stubbed, so the refusal is the one the
 * socket itself would see.
 */
const EVENT: WebhookEvent = {
  id: '6f1c2c4e-0d6a-4b8e-9d0f-2b1d6f0e7a11',
  type: 'page.created',
  workspaceRef: '3b8f0e2a-5c1d-4e7f-8a9b-0c1d2e3f4a5b',
  pageId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  revisionId: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
}
const SECRET = 'whsec_test-secret-value-that-must-never-be-logged'
const DESTINATION: Destination = { destinationId: 'dest-1', url: 'https://hooks.example.com/in?token=abc', signingSecret: SECRET }

type Sent = { url: URL; headers: Record<string, string>; body: string }

const logged: string[] = []
beforeEach(() => {
  logged.length = 0
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => void logged.push(String(line)))
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => void logged.push(String(line)))
})
afterEach(() => {
  vi.restoreAllMocks()
})

/** A transport that answers each attempt from `outcomes` in turn, and records what was sent. */
const transport = (outcomes: AttemptOutcome[]) => {
  const sent: Sent[] = []
  const post: DeliveryDeps['post'] = async (url, headers, body) => {
    sent.push({ url, headers, body })
    return outcomes[Math.min(sent.length - 1, outcomes.length - 1)]!
  }
  return { sent, post }
}

const clock = () => {
  let now = 1_780_000_000
  return () => (now += 7)
}

describe('one destination', () => {
  it('is sent one signed POST with the event ids, and nothing past a 2xx', async () => {
    const { sent, post } = transport([{ ok: true, status: 204 }])
    const sleep = vi.fn(async () => {})
    expect(await deliverToDestination(DESTINATION, EVENT, { post, sleep, nowSeconds: clock() })).toBe(true)
    expect(sent).toHaveLength(1)
    const [request] = sent
    expect(request!.url.href).toBe(DESTINATION.url)
    expect(JSON.parse(request!.body)).toEqual({
      id: EVENT.id,
      type: 'page.created',
      workspaceRef: EVENT.workspaceRef,
      pageId: EVENT.pageId,
      revisionId: EVENT.revisionId,
    })
    expect(
      verifyWebhookSignature({
        secret: SECRET,
        body: request!.body,
        timestamp: request!.headers['x-alayashiki-timestamp'],
        signature: request!.headers['x-alayashiki-signature'],
        nowSeconds: Number(request!.headers['x-alayashiki-timestamp']),
      }),
    ).toBe(true)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('is tried again after a failure with the same event id and body, signed afresh, and at most three times', async () => {
    const { sent, post } = transport([{ ok: false, status: 503, reason: 'answered 503', retry: true }])
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined)
    expect(await deliverToDestination(DESTINATION, EVENT, { post, sleep, nowSeconds: clock() })).toBe(false)
    expect(sent).toHaveLength(3)
    expect(new Set(sent.map((request) => request.headers['x-alayashiki-event-id']))).toEqual(new Set([EVENT.id]))
    expect(new Set(sent.map((request) => request.body)).size).toBe(1)
    expect(new Set(sent.map((request) => request.headers['x-alayashiki-timestamp'])).size).toBe(3)
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1_000, 3_000])
    expect(logged.some((line) => line.includes('"webhook.delivery_failed"'))).toBe(true)
  })

  it('stops retrying after an administrator disables the destination', async () => {
    const { sent, post } = transport([{ ok: false, status: 503, reason: 'answered 503', retry: true }])
    const isEnabled = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false)
    expect(await deliverToDestination(DESTINATION, EVENT, {
      post, isEnabled, sleep: async () => {}, nowSeconds: clock(),
    })).toBe(false)
    expect(sent).toHaveLength(1)
  })

  it('stops at the first success after a failure', async () => {
    const { sent, post } = transport([
      { ok: false, reason: 'ECONNRESET', retry: true },
      { ok: true, status: 200 },
    ])
    expect(await deliverToDestination(DESTINATION, EVENT, { post, sleep: async () => {}, nowSeconds: clock() })).toBe(true)
    expect(sent).toHaveLength(2)
  })

  it('is not tried again when the address was refused', async () => {
    const { sent, post } = transport([{ ok: false, reason: 'not public IPv4', retry: false }])
    expect(await deliverToDestination(DESTINATION, EVENT, { post, sleep: async () => {}, nowSeconds: clock() })).toBe(false)
    expect(sent).toHaveLength(1)
  })

  it('is not sent at all when its stored URL no longer passes the check', async () => {
    const { sent, post } = transport([{ ok: true, status: 200 }])
    for (const url of ['http://hooks.example.com/', 'https://127.0.0.1/', 'https://localhost/']) {
      expect(await deliverToDestination({ ...DESTINATION, url }, EVENT, { post, sleep: async () => {}, nowSeconds: clock() })).toBe(false)
    }
    expect(sent).toHaveLength(0)
  })

  it('never logs the signing secret, nor the path or query of the URL', async () => {
    const { post } = transport([
      { ok: false, status: 500, reason: 'answered 500', retry: true },
      { ok: true, status: 200 },
    ])
    await deliverToDestination(DESTINATION, EVENT, { post, sleep: async () => {}, nowSeconds: clock() })
    const all = logged.join('\n')
    expect(all).not.toContain(SECRET)
    expect(all).not.toContain('token=abc')
    expect(all).toContain('hooks.example.com')
  })
})

describe('one event', () => {
  const deps = (over: Partial<DeliveryDeps>): DeliveryDeps => ({
    destinations: async () => [DESTINATION],
    post: transport([{ ok: true, status: 200 }]).post,
    sleep: async () => {},
    nowSeconds: clock(),
    ...over,
  })

  it('goes to every destination, at most three at a time', async () => {
    let inFlight = 0
    let most = 0
    const post: DeliveryDeps['post'] = async () => {
      inFlight += 1
      most = Math.max(most, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight -= 1
      return { ok: true, status: 200 }
    }
    const destinations = Array.from({ length: 10 }, (_, i) => ({ ...DESTINATION, destinationId: `dest-${i}` }))
    expect(await deliver(EVENT, deps({ destinations: async () => destinations, post }))).toEqual({ delivered: 10, failed: 0 })
    expect(most).toBeLessThanOrEqual(3)
  })

  it('is refused, without reading a destination, when it is not an event of ids', async () => {
    const destinations = vi.fn(async () => [DESTINATION])
    expect(await deliver({ ...EVENT, title: 'Secret plans' }, deps({ destinations }))).toEqual({ delivered: 0, failed: 0 })
    expect(destinations).not.toHaveBeenCalled()
    expect(logged.some((line) => line.includes('"webhook.event_invalid"'))).toBe(true)
  })

  it('throws when the destinations cannot be read, so Lambda retries it with the same id', async () => {
    await expect(deliver(EVENT, deps({ destinations: async () => Promise.reject(new Error('throttled')) }))).rejects.toThrow('throttled')
  })

  it('counts a destination that failed without failing the others', async () => {
    const post: DeliveryDeps['post'] = async (url) =>
      url.hostname === 'down.example.com' ? { ok: false, status: 500, reason: 'answered 500', retry: true } : { ok: true, status: 200 }
    const destinations = [DESTINATION, { ...DESTINATION, destinationId: 'dest-2', url: 'https://down.example.com/' }]
    expect(await deliver(EVENT, deps({ destinations: async () => destinations, post }))).toEqual({ delivered: 1, failed: 1 })
  })
})

describe('the lookup a request connects through', () => {
  const lookup = (addresses: string[]) => {
    const resolve = vi.fn(async () => addresses)
    const run = (all: boolean) =>
      new Promise<{ error: Error | null; address: string | LookupAddress[]; family?: number }>((done) =>
        pinnedLookup(resolve)('hooks.example.com', { all }, (error, address, family) =>
          done({ error, address, ...(family !== undefined ? { family } : {}) }),
        ),
      )
    return { run, resolve }
  }

  it('connects to the public address it checked, in either form net asks for', async () => {
    const { run } = lookup(['93.184.215.14', '93.184.215.15'])
    expect(await run(false)).toEqual({ error: null, address: '93.184.215.14', family: 4 })
    expect(await run(true)).toEqual({ error: null, address: [{ address: '93.184.215.14', family: 4 }] })
  })

  it.each([
    [['127.0.0.1']],
    [['10.0.0.5']],
    [['169.254.169.254']],
    [['100.64.1.1']],
    // One private answer among public ones is enough to refuse the name.
    [['93.184.215.14', '192.168.0.10']],
    [[]],
  ])('refuses a name that resolves to %j', async (addresses) => {
    const { error } = await lookup(addresses).run(false)
    expect(error?.name).toBe('BlockedAddressError')
  })
})

describe('a request through the real HTTPS client', () => {
  it.each([['127.0.0.1'], ['169.254.169.254'], ['10.0.0.1']])(
    'fails closed, without retry, for a host that resolves to %s',
    async (address) => {
      const outcome = await postOnce(new URL('https://hooks.example.com/'), { 'content-type': 'application/json' }, '{}', {
        resolve: async () => [address],
        timeoutMs: 2_000,
      })
      expect(outcome).toEqual({ ok: false, reason: 'the destination resolves to an address that is not public IPv4', retry: false })
    },
  )

  it('fails, and may retry, when the name does not resolve', async () => {
    const outcome = await postOnce(new URL('https://hooks.example.com/'), {}, '{}', {
      resolve: async () => Promise.reject(Object.assign(new Error('not found'), { code: 'ENOTFOUND' })),
      timeoutMs: 2_000,
    })
    expect(outcome).toEqual({ ok: false, reason: 'ENOTFOUND', retry: true })
  })
})
