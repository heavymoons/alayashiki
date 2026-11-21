import { Sha256 } from '@aws-crypto/sha256-js'
import { defaultProvider } from '@aws-sdk/credential-provider-node'
import { HttpRequest } from '@smithy/protocol-http'
import { SignatureV4 } from '@smithy/signature-v4'

import { loggableError } from './refusals'

/**
 * Calls the data API with SigV4 under this function's own role.
 *
 * No Cognito identity, no shared key: AppSync verifies the request came from
 * the role the schema granted, and the actor a write is attributed to travels
 * as an argument the handler only trusts from this caller.
 */
export const callAppSync = async <T>(
  query: string,
  variables: Record<string, unknown>,
  /**
   * Ends the call — the request in flight and any retry still to come — when
   * it aborts (#188 review). For a read that must never hold up what it rides
   * on: without it, a hung connection or a run of 5xx answers keeps the
   * caller waiting through every backoff.
   */
  options: { signal?: AbortSignal } = {},
): Promise<T> => {
  const { signal } = options
  const endpoint = process.env.APPSYNC_ENDPOINT
  const region = process.env.AWS_REGION
  if (!endpoint || !region) throw new Error('APPSYNC_ENDPOINT or AWS_REGION is not set')

  const url = new URL(endpoint)
  const body = JSON.stringify({ query, variables })
  const signer = new SignatureV4({
    service: 'appsync',
    region,
    credentials: defaultProvider(),
    sha256: Sha256,
  })

  const signed = await signer.sign(
    new HttpRequest({
      method: 'POST',
      protocol: url.protocol,
      hostname: url.hostname,
      path: url.pathname,
      // `host` is required for SigV4 canonicalisation.
      headers: { host: url.hostname, 'content-type': 'application/json' },
      body,
    }),
  )

  // A throttle is a request to wait, not a failure. Retrying without a pause is
  // what turns one busy moment into a queue that never drains, so each attempt
  // waits longer than the last.
  let response: Response | undefined
  for (let attempt = 0; attempt < 4; attempt += 1) {
    signal?.throwIfAborted()
    response = await fetch(endpoint, {
      method: 'POST',
      headers: signed.headers as Record<string, string>,
      body,
      ...(signal ? { signal } : {}),
    })
    if (response.status !== 429 && response.status < 500) break
    const wait = 100 * 2 ** attempt
    console.log(
      JSON.stringify({ event: 'appsync.backoff', status: response.status, attempt, waitMs: wait }),
    )
    // The pause ends when the call is abandoned, not after it.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, wait)
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          reject(signal.reason)
        },
        { once: true },
      )
    })
  }

  if (!response || !response.ok) {
    const text = (await response?.text().catch(() => '')) ?? ''
    console.error(
      JSON.stringify({ event: 'appsync.http_error', status: response?.status, body: text.slice(0, 500) }),
    )
    throw new Error(`AppSync ${response?.status ?? 'no response'}`)
  }

  const payload = (await response.json()) as {
    data?: T
    errors?: Array<{ message: string; errorType?: string }>
  }

  // AppSync answers 200 with an `errors` array rather than throwing, so a
  // missed check here would turn a failure into a silent empty result.
  if (payload.errors?.length) {
    console.error(JSON.stringify({ event: 'appsync.errors', errors: payload.errors.map(loggableError) }))
    throw new Error(payload.errors[0]?.message ?? 'AppSync error')
  }
  if (!payload.data) throw new Error('AppSync returned no data')
  return payload.data
}
