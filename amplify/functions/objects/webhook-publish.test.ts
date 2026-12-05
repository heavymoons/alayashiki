import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { parseWebhookEvent } from '../../shared/webhooks'
import { webhookPublisher } from './webhook-publish'

/**
 * Handing a committed transition to delivery (#323): one asynchronous
 * invocation carrying ids, and a failure that is logged and never thrown back
 * into the write that already happened.
 */
const logged: string[] = []
beforeEach(() => {
  logged.length = 0
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => void logged.push(String(line)))
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => void logged.push(String(line)))
})
afterEach(() => {
  vi.restoreAllMocks()
})

const REF = '3b8f0e2a-5c1d-4e7f-8a9b-0c1d2e3f4a5b'
const PAGE = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
const REVISION = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e'

describe('publishing', () => {
  it('invokes the delivery function once with an event of ids and a fresh event id', async () => {
    const invoke = vi.fn(async () => {})
    const publish = webhookPublisher({ workspaceRef: async () => REF, invoke, functionName: 'delivery' })
    await publish({ type: 'page.updated', pageId: PAGE, revisionId: REVISION })
    await publish({ type: 'page.updated', pageId: PAGE, revisionId: REVISION })
    expect(invoke).toHaveBeenCalledTimes(2)
    const payloads = invoke.mock.calls.map((call) => JSON.parse((call as unknown as [string, string])[1]))
    for (const payload of payloads) {
      expect(parseWebhookEvent(payload)).toEqual(payload)
      expect(payload).toMatchObject({ type: 'page.updated', workspaceRef: REF, pageId: PAGE, revisionId: REVISION })
    }
    // Two transitions, two events: each is its own id.
    expect(payloads[0].id).not.toBe(payloads[1].id)
    expect((invoke.mock.calls[0] as unknown as [string])[0]).toBe('delivery')
  })

  it('does nothing when no delivery function is configured', async () => {
    const invoke = vi.fn(async () => {})
    const previous = process.env.WEBHOOK_DELIVERY_FUNCTION
    delete process.env.WEBHOOK_DELIVERY_FUNCTION
    try {
      await webhookPublisher({ workspaceRef: async () => REF, invoke })({ type: 'page.deleted', pageId: PAGE })
    } finally {
      if (previous !== undefined) process.env.WEBHOOK_DELIVERY_FUNCTION = previous
    }
    expect(invoke).not.toHaveBeenCalled()
  })

  it('logs a failed enqueue as webhook.publish_failed and does not throw', async () => {
    const invoke = vi.fn(async () => Promise.reject(new Error('Lambda answered 429: TooManyRequestsException')))
    const publish = webhookPublisher({ workspaceRef: async () => REF, invoke, functionName: 'delivery' })
    await expect(publish({ type: 'file.ready', pageId: PAGE, fileId: REVISION })).resolves.toBeUndefined()
    const line = logged.find((entry) => entry.includes('"webhook.publish_failed"'))
    expect(line).toBeDefined()
    expect(JSON.parse(line!)).toMatchObject({ type: 'file.ready', pageId: PAGE })
  })

  it('logs and does not throw when the workspace ref cannot be read', async () => {
    const invoke = vi.fn(async () => {})
    const publish = webhookPublisher({ workspaceRef: async () => Promise.reject(new Error('throttled')), invoke, functionName: 'delivery' })
    await expect(publish({ type: 'page.created', pageId: PAGE, revisionId: REVISION })).resolves.toBeUndefined()
    expect(invoke).not.toHaveBeenCalled()
    expect(logged.some((entry) => entry.includes('"webhook.publish_failed"'))).toBe(true)
  })
})
