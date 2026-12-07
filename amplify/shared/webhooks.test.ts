import { describe, expect, it } from 'vitest'

import { verifySignature as receiverVerifies } from '../../examples/webhook-receiver/src/index.mjs'
import {
  isPublicIPv4,
  newSigningSecret,
  parseDestinationUrl,
  parseWebhookEvent,
  signedHeaders,
  verifyWebhookSignature,
  webhookBody,
  webhookSignature,
} from './webhooks'
import type { WebhookEvent } from './webhooks'

/**
 * Signed outbound webhooks (#323): what an event may carry, how it is
 * signed, and where a request may go — the decisions, asked directly.
 */
const EVENT: WebhookEvent = {
  id: '6f1c2c4e-0d6a-4b8e-9d0f-2b1d6f0e7a11',
  type: 'page.updated',
  workspaceRef: '3b8f0e2a-5c1d-4e7f-8a9b-0c1d2e3f4a5b',
  pageId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  revisionId: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
}

describe('an event', () => {
  it('carries ids and its type, and nothing else', () => {
    expect(JSON.parse(webhookBody(EVENT))).toEqual({
      id: EVENT.id,
      type: 'page.updated',
      workspaceRef: EVENT.workspaceRef,
      pageId: EVENT.pageId,
      revisionId: EVENT.revisionId,
    })
  })

  it('is the same bytes every time it is built, so a retry sends what the first attempt sent', () => {
    expect(webhookBody({ ...EVENT })).toBe(webhookBody(EVENT))
  })

  it('refuses a title, a body or any field beyond the ids', () => {
    expect(parseWebhookEvent({ ...EVENT, title: 'Secret plans' })).toMatch(/unexpected fields: title/)
    expect(parseWebhookEvent({ ...EVENT, content: 'x' })).toMatch(/unexpected fields/)
  })

  it('refuses something that is not an id in an id field', () => {
    expect(parseWebhookEvent({ ...EVENT, pageId: 'Secret plans' })).toMatch(/pageId is not an id/)
    expect(parseWebhookEvent({ ...EVENT, type: 'page.read' })).toBe('unknown type')
  })

  it('takes a fileId on file.ready only, and requires it there', () => {
    expect(parseWebhookEvent({ ...EVENT, type: 'file.ready', revisionId: undefined })).toMatch(/needs a fileId/)
    expect(parseWebhookEvent({ ...EVENT, fileId: EVENT.id })).toMatch(/only file.ready/)
    expect(parseWebhookEvent({ id: EVENT.id, type: 'file.ready', workspaceRef: EVENT.workspaceRef, pageId: EVENT.pageId, fileId: EVENT.id })).toEqual({
      id: EVENT.id,
      type: 'file.ready',
      workspaceRef: EVENT.workspaceRef,
      pageId: EVENT.pageId,
      fileId: EVENT.id,
    })
  })

  /** A comment event names its page and its comment, and nothing about what it says (#334). */
  it.each(['comment.created', 'comment.status_changed'])('takes a commentId on %s, requires it, and nothing more', (type) => {
    const COMMENT = 'c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f'
    const event = { id: EVENT.id, type, workspaceRef: EVENT.workspaceRef, pageId: EVENT.pageId, commentId: COMMENT }
    expect(parseWebhookEvent(event)).toEqual(event)
    expect(JSON.parse(webhookBody(event as WebhookEvent))).toEqual(event)
    expect(parseWebhookEvent({ ...event, commentId: undefined })).toMatch(/needs a commentId/)
    expect(parseWebhookEvent({ ...event, revisionId: EVENT.revisionId })).toMatch(/no revisionId/)
    expect(parseWebhookEvent({ ...event, body: 'what was said' })).toMatch(/unexpected fields: body/)
    expect(parseWebhookEvent({ ...event, commentId: 'what was said' })).toMatch(/commentId is not an id/)
  })

  it('refuses a commentId on an event that is not about a comment', () => {
    expect(parseWebhookEvent({ ...EVENT, commentId: EVENT.id })).toMatch(/only a comment event/)
  })
})

describe('the signature', () => {
  const secret = newSigningSecret()
  const body = webhookBody(EVENT)
  const now = 1_780_000_000

  it('is a fresh 32-byte secret each time', () => {
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/)
    expect(newSigningSecret()).not.toBe(secret)
  })

  it('is v1= and the HMAC-SHA256 of the timestamp and the raw body, carried with the event id', () => {
    const headers = signedHeaders(EVENT, secret, body, now)
    expect(headers['x-alayashiki-event-id']).toBe(EVENT.id)
    expect(headers['x-alayashiki-timestamp']).toBe(String(now))
    expect(headers['x-alayashiki-signature']).toMatch(/^v1=[0-9a-f]{64}$/)
    expect(headers['x-alayashiki-signature']).toBe(webhookSignature(secret, now, body))
    expect(Object.values(headers).join('\n')).not.toContain(secret)
  })

  it('verifies, and fails for another secret, another body, an old timestamp or a missing header', () => {
    const signature = webhookSignature(secret, now, body)
    const check = (over: Partial<Parameters<typeof verifyWebhookSignature>[0]>) =>
      verifyWebhookSignature({ secret, body, timestamp: String(now), signature, nowSeconds: now, ...over })
    expect(check({})).toBe(true)
    expect(check({ secret: newSigningSecret() })).toBe(false)
    expect(check({ body: body.replace('page.updated', 'page.deleted') })).toBe(false)
    expect(check({ nowSeconds: now + 301 })).toBe(false)
    expect(check({ timestamp: undefined })).toBe(false)
    expect(check({ signature: undefined })).toBe(false)
  })

  it('is what the receiver example accepts, and refuses when anything differs', () => {
    const headers = signedHeaders(EVENT, secret, body, now)
    const asReceived = {
      secret,
      body,
      timestamp: headers['x-alayashiki-timestamp'],
      signature: headers['x-alayashiki-signature'],
      nowSeconds: now + 10,
    }
    expect(receiverVerifies(asReceived)).toBe(true)
    expect(receiverVerifies({ ...asReceived, body: `${body} ` })).toBe(false)
    expect(receiverVerifies({ ...asReceived, nowSeconds: now + 3600 })).toBe(false)
    expect(receiverVerifies({ ...asReceived, secret: 'whsec_other' })).toBe(false)
  })
})

describe('a destination URL', () => {
  it.each([
    ['https://hooks.example.com/alayashiki', 'https://hooks.example.com/alayashiki'],
    ['  https://Hooks.Example.com/a?b=c  ', 'https://hooks.example.com/a?b=c'],
    ['https://abc.lambda-url.ap-northeast-1.on.aws/', 'https://abc.lambda-url.ap-northeast-1.on.aws/'],
  ])('accepts %s', (raw, href) => {
    const parsed = parseDestinationUrl(raw)
    expect(typeof parsed).toBe('object')
    expect((parsed as { href: string }).href).toBe(href)
  })

  it.each([
    ['http://hooks.example.com/', /https/],
    ['ftp://hooks.example.com/', /https/],
    ['https://user:pass@hooks.example.com/', /user name or password/],
    ['https://hooks.example.com:8443/', /443/],
    ['https://hooks.example.com/#x', /fragment/],
    ['https://127.0.0.1/', /not an IP address/],
    ['https://169.254.169.254/latest/meta-data/', /not an IP address/],
    // The URL parser normalises these spellings of loopback, and the check sees the result.
    ['https://0x7f000001/', /not an IP address/],
    ['https://2130706433/', /not an IP address/],
    ['https://[::1]/', /not an IP address/],
    ['https://localhost/', /public host name/],
    ['https://printer.local/', /public host name/],
    ['https://db.internal/', /public host name/],
    ['https://intranet/', /public host name/],
    ['not a url', /not a URL/],
    ['', /needs a URL/],
    [`https://hooks.example.com/${'a'.repeat(2100)}`, /at most/],
  ])('refuses %s', (raw, reason) => {
    expect(parseDestinationUrl(raw)).toMatch(reason)
  })
})

describe('an address a webhook may connect to', () => {
  it.each(['93.184.215.14', '8.8.8.8', '1.1.1.1', '52.95.110.1'])('allows public %s', (address) => {
    expect(isPublicIPv4(address)).toBe(true)
  })

  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.8',
    '192.0.2.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.7',
    '203.0.113.9',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    // IPv6 is refused rather than classified, mapped addresses included.
    '::1',
    '::ffff:127.0.0.1',
    '2001:db8::1',
    '2606:4700:4700::1111',
    'not an address',
  ])('refuses %s', (address) => {
    expect(isPublicIPv4(address)).toBe(false)
  })
})
