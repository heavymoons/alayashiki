/**
 * Signed outbound webhooks (#323): what an event is, how it is signed, and
 * which destinations a request may be sent to.
 *
 * Pure decisions, kept apart from the three functions that use them — the page
 * fields that publish an event, the admin fields that register a destination,
 * and the delivery function that sends it — so a test can ask each one
 * directly, and so the sender and the receiver example agree on one signature.
 *
 * **What an event says.** Its id, its type and the ids it is about, and
 * nothing else: no title, no body, no file name or key. A receiver that wants
 * more reads it through the HTTP API with a key of its own — a comment event's
 * one comment with `read_comments` and its `commentId` (#334) — and one that
 * missed a page event can reconcile via `get_updates`. Retries can deliver the
 * same id more than once; receivers dedupe on it.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { BlockList, isIP, isIPv4 } from 'node:net'

/** The transitions that publish an event, one canonical type each. */
export const WEBHOOK_EVENT_TYPES = [
  'page.created',
  'page.updated',
  'page.status_changed',
  'page.deleted',
  'file.ready',
  'comment.created',
  'comment.status_changed',
] as const
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number]

/**
 * One event, as it is handed to the delivery function and as it is sent.
 *
 * `id` is drawn once, when the transition has committed, and every attempt
 * at every destination — the delivery function's own retries and Lambda's
 * retries of the whole invocation alike — carries the same one.
 */
export type WebhookEvent = {
  id: string
  type: WebhookEventType
  /** The deployment's `workspaceRef`, so one receiver can tell several alayashiki apart. */
  workspaceRef: string
  pageId: string
  /** The revision a page event wrote; absent for a status change, which writes none. */
  revisionId?: string
  /** The file a `file.ready` is about. */
  fileId?: string
  /** The comment a `comment.created` or `comment.status_changed` is about (#334). */
  commentId?: string
}

/** The most destinations one workspace may register, and the most one event is sent to. */
export const MAX_WEBHOOK_DESTINATIONS = 10
/** An internal count row that sorts after all generated destination IDs. */
export const WEBHOOK_COUNTER_ID = '~count'

/** How many destinations one delivery sends to at the same time. */
export const WEBHOOK_DELIVERY_CONCURRENCY = 3

/** Attempts per destination per invocation, and the waits between them. */
export const WEBHOOK_ATTEMPTS = 3
export const WEBHOOK_BACKOFF_MS = [1_000, 3_000] as const

/** One attempt, connection and response headers together. */
export const WEBHOOK_ATTEMPT_TIMEOUT_MS = 5_000

/** How old a signed timestamp a receiver should still accept, as the docs and the example say. */
export const WEBHOOK_TOLERANCE_SECONDS = 300

export const WEBHOOK_SIGNATURE_HEADER = 'x-alayashiki-signature'
export const WEBHOOK_TIMESTAMP_HEADER = 'x-alayashiki-timestamp'
export const WEBHOOK_EVENT_ID_HEADER = 'x-alayashiki-event-id'

/** At most this long a URL, which is far past any real one. */
export const MAX_WEBHOOK_URL_LENGTH = 2048
export const MAX_WEBHOOK_DESCRIPTION_LENGTH = 100

/**
 * The attributes the admin fields read of a destination — every one but
 * `signingSecret`. Their role is held to these (`backend.ts`), so a listing
 * cannot carry the secret even by mistake.
 */
export const WEBHOOK_LISTED_ATTRIBUTES = [
  'workspaceId',
  'destinationId',
  'url',
  'description',
  'enabled',
  'createdAt',
  'createdBy',
  'updatedAt',
] as const

/** The attributes enabling or disabling a destination may name. The role is held to these. */
export const WEBHOOK_TOGGLED_ATTRIBUTES = ['workspaceId', 'destinationId', 'enabled', 'updatedAt'] as const

const ID = /^[A-Za-z0-9-]{1,64}$/

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/**
 * The event a delivery was handed, or why it is not one.
 *
 * Only the objects function may invoke the delivery function, so this is not
 * a guard against a stranger; it is what keeps a bug in the publisher from
 * sending something other than ids — a title in an id's place would be caught
 * here, by shape, before anything is signed.
 */
export const parseWebhookEvent = (value: unknown): WebhookEvent | string => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'not an object'
  const record = value as Record<string, unknown>
  const allowed = new Set(['id', 'type', 'workspaceRef', 'pageId', 'revisionId', 'fileId', 'commentId'])
  const extra = Object.keys(record).filter((key) => !allowed.has(key))
  if (extra.length > 0) return `unexpected fields: ${extra.join(', ')}`
  const { id, type, workspaceRef, pageId, revisionId, fileId, commentId } = record
  if (typeof type !== 'string' || !(WEBHOOK_EVENT_TYPES as readonly string[]).includes(type)) return 'unknown type'
  for (const [name, field] of Object.entries({ id, workspaceRef, pageId })) {
    if (typeof field !== 'string' || !ID.test(field)) return `${name} is not an id`
  }
  for (const [name, field] of Object.entries({ revisionId, fileId, commentId })) {
    if (field !== undefined && (typeof field !== 'string' || !ID.test(field))) return `${name} is not an id`
  }
  if (type === 'file.ready' && fileId === undefined) return 'file.ready needs a fileId'
  if (type !== 'file.ready' && fileId !== undefined) return 'only file.ready carries a fileId'
  const aboutComment = type === 'comment.created' || type === 'comment.status_changed'
  if (aboutComment && commentId === undefined) return `${type} needs a commentId`
  if (!aboutComment && commentId !== undefined) return 'only a comment event carries a commentId'
  if (aboutComment && revisionId !== undefined) return 'a comment event carries no revisionId'
  return {
    id: id as string,
    type: type as WebhookEventType,
    workspaceRef: workspaceRef as string,
    pageId: pageId as string,
    ...(typeof revisionId === 'string' ? { revisionId } : {}),
    ...(typeof fileId === 'string' ? { fileId } : {}),
    ...(typeof commentId === 'string' ? { commentId } : {}),
  }
}

/** The body sent: the event's fields in a fixed order, so a retry sends the same bytes. */
export const webhookBody = (event: WebhookEvent): string =>
  JSON.stringify({
    id: event.id,
    type: event.type,
    workspaceRef: event.workspaceRef,
    pageId: event.pageId,
    ...(event.revisionId !== undefined ? { revisionId: event.revisionId } : {}),
    ...(event.fileId !== undefined ? { fileId: event.fileId } : {}),
    ...(event.commentId !== undefined ? { commentId: event.commentId } : {}),
  })

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

/** A fresh signing secret: 32 random bytes, shown once when a destination is registered. */
export const newSigningSecret = (): string => `whsec_${randomBytes(32).toString('base64url')}`

/**
 * `v1=` and the hex HMAC-SHA256, keyed with the secret's UTF-8 bytes, of
 * `<timestamp>.<raw body>`. The timestamp is Unix seconds, sent beside it,
 * so a receiver can refuse an old request as well as a forged one.
 */
export const webhookSignature = (secret: string, timestamp: number, body: string): string =>
  `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`

/** The headers of one attempt. A new timestamp each attempt; the same event id always. */
export const signedHeaders = (
  event: WebhookEvent,
  secret: string,
  body: string,
  timestamp: number,
): Record<string, string> => ({
  'content-type': 'application/json',
  'user-agent': 'alayashiki-webhooks/1',
  [WEBHOOK_EVENT_ID_HEADER]: event.id,
  [WEBHOOK_TIMESTAMP_HEADER]: String(timestamp),
  [WEBHOOK_SIGNATURE_HEADER]: webhookSignature(secret, timestamp, body),
})

/**
 * Whether a request carries a valid signature, as a receiver checks it.
 *
 * Here so the tests can hold the sender to what the docs tell receivers; the
 * example under `examples/webhook-receiver` does the same without importing
 * anything.
 */
export const verifyWebhookSignature = (args: {
  secret: string
  body: string
  timestamp: string | undefined
  signature: string | undefined
  nowSeconds: number
  toleranceSeconds?: number
}): boolean => {
  if (!args.timestamp || !/^\d{1,12}$/.test(args.timestamp) || !args.signature) return false
  const timestamp = Number(args.timestamp)
  if (Math.abs(args.nowSeconds - timestamp) > (args.toleranceSeconds ?? WEBHOOK_TOLERANCE_SECONDS)) return false
  const expected = Buffer.from(webhookSignature(args.secret, timestamp, args.body))
  const given = Buffer.from(args.signature)
  return expected.length === given.length && timingSafeEqual(expected, given)
}

// ---------------------------------------------------------------------------
// Where a request may go
// ---------------------------------------------------------------------------

/**
 * Every IPv4 range that is not the public internet, from the IANA
 * special-purpose registry: this network, private, shared (CGNAT), loopback,
 * link-local (the instance metadata service among it), protocol assignments,
 * documentation, the 6to4 relay, benchmarking, multicast, and reserved up to
 * broadcast.
 *
 * Node's own `BlockList` does the matching, rather than a parser written here.
 */
const NON_GLOBAL_IPV4 = (() => {
  const list = new BlockList()
  for (const [network, prefix] of [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ] as const) {
    list.addSubnet(network, prefix, 'ipv4')
  }
  return list
})()

/**
 * Whether an address is a public IPv4 address a webhook may connect to.
 *
 * **IPv4 only, deliberately.** An IPv6 address — including an IPv4-mapped one
 * — is refused rather than classified, so there is one family to get right.
 * A destination whose name has no A record cannot be delivered to; the docs
 * say so.
 */
export const isPublicIPv4 = (address: string): boolean => isIPv4(address) && !NON_GLOBAL_IPV4.check(address, 'ipv4')

/** Names that never resolve to the public internet, refused before anything is looked up. */
const LOCAL_SUFFIXES = ['localhost', 'local', 'internal', 'localdomain', 'home.arpa', 'arpa', 'test', 'invalid']

/**
 * A destination URL as it may be registered and sent to, or why it may not.
 *
 * Parsed by the WHATWG `URL` parser, which is also what normalises the
 * spellings of an address (`0x7f.1`, `017700000001`) into the dotted form a
 * check can see. Refused: anything but `https:`, a user name or password in
 * the URL (a credential that would be sent on), a port other than 443, an IP
 * address in place of a name, a name with no dot or under a local-only
 * suffix, and a fragment. What the name resolves to is checked again, at the
 * socket, on every delivery — a name that is public today can point elsewhere
 * tomorrow.
 */
export const parseDestinationUrl = (raw: string): { url: URL; href: string } | string => {
  const text = raw.trim()
  if (text === '') return 'a destination needs a URL'
  if (text.length > MAX_WEBHOOK_URL_LENGTH) return `a destination URL is at most ${MAX_WEBHOOK_URL_LENGTH} characters`
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return 'this is not a URL'
  }
  if (url.protocol !== 'https:') return 'a destination must be https://'
  if (url.username !== '' || url.password !== '') return 'a destination URL may not carry a user name or password'
  if (url.port !== '') return 'a destination must use the default HTTPS port (443)'
  if (url.hash !== '') return 'a destination URL may not have a #fragment'
  const host = url.hostname.toLowerCase()
  if (host.startsWith('[') || isIP(host) !== 0) return 'a destination must be named by a host name, not an IP address'
  const bare = host.endsWith('.') ? host.slice(0, -1) : host
  if (!bare.includes('.')) return 'a destination must be a public host name'
  if (LOCAL_SUFFIXES.some((suffix) => bare === suffix || bare.endsWith(`.${suffix}`))) {
    return 'a destination must be a public host name'
  }
  return { url, href: url.href }
}

/** A one-line description of at most `MAX_WEBHOOK_DESCRIPTION_LENGTH` characters, or why not. */
export const parseDescription = (raw: string | null | undefined): string | undefined | { refused: string } => {
  const text = (raw ?? '').replace(/\s+/g, ' ').trim()
  if (text === '') return undefined
  if ([...text].length > MAX_WEBHOOK_DESCRIPTION_LENGTH) {
    return { refused: `a description is at most ${MAX_WEBHOOK_DESCRIPTION_LENGTH} characters` }
  }
  return text
}
