/**
 * The webhook delivery function (#323): one event in, one signed POST to
 * every enabled destination out.
 *
 * **Where it is invoked from.** The objects function, asynchronously, once a
 * transition has committed (`objects/webhook-publish.ts`). Lambda queues the
 * invocation and retries it if this function throws; it throws only when it
 * could not read the destinations, so a destination that is down is retried
 * here, a bounded number of times, and then logged — not handed back to Lambda
 * to send every other destination the event again.
 *
 * **Where a request may go.** Each destination's URL is checked again before
 * every delivery (`parseDestinationUrl`), its name is resolved here, every
 * address it resolves to must be public IPv4, and the connection is made to
 * the address that was checked — the lookup is the socket's own, so nothing
 * resolves the name a second time between the check and the connect. The
 * socket's remote address is checked once more when it connects. Redirects are
 * not followed, the response body is never read, and the request carries no
 * credential but the signature.
 */
import { lookup as dnsLookup } from 'node:dns'
import type { LookupAddress, LookupOptions } from 'node:dns'
import { request as httpsRequest } from 'node:https'
import type { Socket } from 'node:net'

import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb'

import { WORKSPACE_ID } from '../../shared/constants'
import {
  MAX_WEBHOOK_DESTINATIONS,
  WEBHOOK_ATTEMPTS,
  WEBHOOK_ATTEMPT_TIMEOUT_MS,
  WEBHOOK_BACKOFF_MS,
  WEBHOOK_COUNTER_ID,
  WEBHOOK_DELIVERY_CONCURRENCY,
  isPublicIPv4,
  parseDestinationUrl,
  parseWebhookEvent,
  signedHeaders,
  webhookBody,
} from '../../shared/webhooks'
import type { WebhookEvent } from '../../shared/webhooks'

/** A destination as delivery reads it: where, and the key to sign with. */
export type Destination = { destinationId: string; url: string; signingSecret: string }

/** What one attempt came to. `retry` is false when trying again cannot help. */
export type AttemptOutcome = { ok: true; status: number } | { ok: false; status?: number; reason: string; retry: boolean }

/** A destination that resolved, or connected, somewhere it may not. Never retried. */
export class BlockedAddressError extends Error {
  readonly code = 'EWEBHOOKBLOCKED'
  constructor(message: string) {
    super(message)
    this.name = 'BlockedAddressError'
  }
}

/** Every IPv4 address a name resolves to. Injected by the tests. */
export type Resolve = (hostname: string) => Promise<string[]>

const resolveIPv4: Resolve = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { family: 4, all: true }, (error, addresses) => {
      if (error) reject(error)
      else resolve(addresses.map((entry) => entry.address))
    })
  })

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void

/**
 * The socket's lookup: resolve, refuse unless every address is public IPv4,
 * and connect to the first.
 *
 * Every address and not just the one used, so a name that answers with one
 * public and one private address is refused rather than left to chance. It
 * answers in both of the shapes `net` asks for — one address, or all of them
 * when `options.all` is set.
 */
export const pinnedLookup =
  (resolve: Resolve = resolveIPv4) =>
  (hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    resolve(hostname).then(
      (addresses) => {
        if (addresses.length === 0) {
          callback(new BlockedAddressError('the destination has no IPv4 address'), '')
          return
        }
        if (!addresses.every(isPublicIPv4)) {
          callback(new BlockedAddressError('the destination resolves to an address that is not public IPv4'), '')
          return
        }
        const address = addresses[0]!
        if (options.all) callback(null, [{ address, family: 4 }])
        else callback(null, address, 4)
      },
      (error: NodeJS.ErrnoException) => callback(error, ''),
    )
  }

/**
 * One POST, bounded in time, with the response's body left unread.
 *
 * A 2xx is delivered. Anything else, a timeout or a network error is worth
 * another attempt; an address refused by the lookup or at the socket is not.
 * A 3xx counts as a failure: a redirect is not followed, since following it
 * would send the signed request somewhere that was never checked.
 */
export const postOnce = (
  target: URL,
  headers: Record<string, string>,
  body: string,
  options: { resolve?: Resolve; timeoutMs?: number } = {},
): Promise<AttemptOutcome> =>
  new Promise((settle) => {
    let settled = false
    const finish = (outcome: AttemptOutcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      settle(outcome)
    }
    const request = httpsRequest(
      {
        protocol: 'https:',
        hostname: target.hostname,
        port: 443,
        path: `${target.pathname}${target.search}`,
        method: 'POST',
        headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
        // A connection of its own, so nothing is reused from another host.
        agent: false,
        family: 4,
        // Answers both the single-address and the `all` form, whichever `net` asks for.
        lookup: pinnedLookup(options.resolve),
      },
      (response) => {
        const status = response.statusCode ?? 0
        // The status is all that is wanted; the body is never read.
        response.destroy()
        finish(
          status >= 200 && status < 300
            ? { ok: true, status }
            : { ok: false, status, reason: `answered ${status}`, retry: true },
        )
      },
    )
    const timer = setTimeout(() => request.destroy(new Error('timed out')), options.timeoutMs ?? WEBHOOK_ATTEMPT_TIMEOUT_MS)
    // At the socket itself, as well as in the lookup: the address actually connected to.
    request.on('socket', (socket: Socket) => {
      socket.once('connect', () => {
        if (!isPublicIPv4(socket.remoteAddress ?? '')) {
          request.destroy(new BlockedAddressError('connected to an address that is not public IPv4'))
        }
      })
    })
    request.on('error', (error: Error & { code?: string }) =>
      finish({
        ok: false,
        reason: error instanceof BlockedAddressError ? error.message : (error.code ?? error.message),
        retry: !(error instanceof BlockedAddressError),
      }),
    )
    request.end(body)
  })

export type DeliveryDeps = {
  destinations: () => Promise<Destination[]>
  isEnabled?: (destinationId: string) => Promise<boolean>
  post: typeof postOnce
  sleep: (ms: number) => Promise<void>
  nowSeconds: () => number
}

/** The host a log line may name. Never the path or the query, which can carry a token of the receiver's. */
const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname
  } catch {
    return 'unparseable'
  }
}

/**
 * One destination, attempt by attempt, until it answers 2xx, refuses in a way
 * that trying again cannot change, or the attempts run out. Every attempt is
 * the same event id and body, signed with a fresh timestamp.
 */
export const deliverToDestination = async (
  destination: Destination,
  event: WebhookEvent,
  deps: Pick<DeliveryDeps, 'post' | 'sleep' | 'nowSeconds' | 'isEnabled'>,
): Promise<boolean> => {
  const base = { eventId: event.id, type: event.type, destinationId: destination.destinationId, host: hostOf(destination.url) }
  const parsed = parseDestinationUrl(destination.url)
  if (typeof parsed === 'string') {
    console.error(JSON.stringify({ event: 'webhook.delivery_failed', ...base, attempts: 0, reason: parsed }))
    return false
  }
  const body = webhookBody(event)
  let last: AttemptOutcome | undefined
  for (let attempt = 1; attempt <= WEBHOOK_ATTEMPTS; attempt += 1) {
    if (attempt > 1) await deps.sleep(WEBHOOK_BACKOFF_MS[Math.min(attempt - 2, WEBHOOK_BACKOFF_MS.length - 1)] ?? 0)
    if (deps.isEnabled && !(await deps.isEnabled(destination.destinationId))) return false
    last = await deps.post(parsed.url, signedHeaders(event, destination.signingSecret, body, deps.nowSeconds()), body)
    if (last.ok) {
      console.log(JSON.stringify({ event: 'webhook.delivered', ...base, status: last.status, attempt }))
      return true
    }
    console.error(
      JSON.stringify({ event: 'webhook.attempt_failed', ...base, attempt, status: last.status, reason: last.reason }),
    )
    if (!last.retry) break
  }
  console.error(
    JSON.stringify({
      event: 'webhook.delivery_failed',
      ...base,
      status: last && !last.ok ? last.status : undefined,
      reason: last && !last.ok ? last.reason : undefined,
    }),
  )
  return false
}

/** Runs `work` over `items`, at most `limit` at a time. */
const pool = async <T>(items: readonly T[], limit: number, work: (item: T) => Promise<boolean>): Promise<boolean[]> => {
  const results: boolean[] = new Array(items.length)
  let next = 0
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await work(items[index]!)
    }
  })
  await Promise.all(lanes)
  return results
}

/** Sends one event to every destination, `WEBHOOK_DELIVERY_CONCURRENCY` at a time. */
export const deliver = async (input: unknown, deps: DeliveryDeps): Promise<{ delivered: number; failed: number }> => {
  const event = parseWebhookEvent(input)
  if (typeof event === 'string') {
    // Not thrown: Lambda would retry an event that can never be sent.
    console.error(JSON.stringify({ event: 'webhook.event_invalid', reason: event }))
    return { delivered: 0, failed: 0 }
  }
  // Thrown on failure, so Lambda retries the invocation — the same event id.
  const destinations = await deps.destinations()
  const results = await pool(destinations, WEBHOOK_DELIVERY_CONCURRENCY, (destination) =>
    deliverToDestination(destination, event, deps),
  )
  const delivered = results.filter(Boolean).length
  const summary = { eventId: event.id, type: event.type, destinations: destinations.length, delivered, failed: results.length - delivered }
  console.log(JSON.stringify({ event: 'webhook.event_done', ...summary }))
  return { delivered, failed: summary.failed }
}

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}))

const destinationTable = () => {
  const tableName = process.env.WEBHOOK_DESTINATION_TABLE
  if (!tableName) throw new Error('WEBHOOK_DESTINATION_TABLE is not set')
  return tableName
}

const destinationIsEnabled = async (destinationId: string): Promise<boolean> => {
  const { Items } = await db.send(new QueryCommand({
    TableName: destinationTable(),
    KeyConditionExpression: 'workspaceId = :ws AND destinationId = :id',
    ProjectionExpression: '#enabled',
    ExpressionAttributeNames: { '#enabled': 'enabled' },
    ExpressionAttributeValues: { ':ws': WORKSPACE_ID, ':id': destinationId },
    ConsistentRead: true,
  }))
  return Items?.[0]?.enabled === true
}

/**
 * The enabled destinations, at most `MAX_WEBHOOK_DESTINATIONS`.
 *
 * One query of the workspace's partition, which the admin fields keep to that
 * many rows; one more is read so that a row past the bound is logged rather
 * than silently left out.
 */
export const enabledDestinations = async (): Promise<Destination[]> => {
  const { Items } = await db.send(
    new QueryCommand({
      TableName: destinationTable(),
      KeyConditionExpression: 'workspaceId = :ws AND destinationId < :counterId',
      ExpressionAttributeValues: { ':ws': WORKSPACE_ID, ':counterId': WEBHOOK_COUNTER_ID },
      ConsistentRead: true,
      Limit: MAX_WEBHOOK_DESTINATIONS + 1,
    }),
  )
  const rows = Items ?? []
  if (rows.length > MAX_WEBHOOK_DESTINATIONS) {
    console.error(JSON.stringify({ event: 'webhook.too_many_destinations', sendingTo: MAX_WEBHOOK_DESTINATIONS }))
  }
  return rows
    .slice(0, MAX_WEBHOOK_DESTINATIONS)
    .filter((row) => row.enabled === true && typeof row.url === 'string' && typeof row.signingSecret === 'string')
    .map((row) => ({ destinationId: String(row.destinationId), url: String(row.url), signingSecret: String(row.signingSecret) }))
}

export const handler = async (input: unknown) =>
  deliver(input, {
    destinations: enabledDestinations,
    isEnabled: destinationIsEnabled,
    post: postOnce,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    nowSeconds: () => Math.floor(Date.now() / 1000),
  })
