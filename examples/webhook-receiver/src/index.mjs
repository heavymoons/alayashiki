// A minimal receiver for alayashiki webhooks, behind a Lambda Function URL.
//
// It checks the signature and the timestamp, then logs the event's id and type
// and nothing else. Nothing to install: node:crypto does the HMAC, and the AWS
// SDK it reads the signing secret with ships in the nodejs22.x runtime.
import { createHmac, timingSafeEqual } from 'node:crypto'

/** How old a signed timestamp may be, either way, before the request is refused. */
export const TOLERANCE_SECONDS = 300

const isRecent = (timestamp, nowSeconds) =>
  typeof timestamp === 'string' && /^\d{1,12}$/.test(timestamp)
  && Math.abs(nowSeconds - Number(timestamp)) <= TOLERANCE_SECONDS

/**
 * Whether `signature` is `v1=` followed by the hex HMAC-SHA256, keyed with the
 * signing secret, of `<timestamp>.<raw body>` — and the timestamp is recent.
 */
export const verifySignature = ({ secret, body, timestamp, signature, nowSeconds }) => {
  if (typeof signature !== 'string') return false
  if (!isRecent(timestamp, nowSeconds)) return false
  const expected = Buffer.from(`v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`)
  const given = Buffer.from(signature)
  return expected.length === given.length && timingSafeEqual(expected, given)
}

let cached

/** The signing secret from Secrets Manager, kept for five minutes so a replaced one takes effect. */
const signingSecret = async () => {
  if (cached && cached.until > Date.now()) return cached.value
  const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager')
  const { SecretString } = await new SecretsManagerClient({}).send(
    new GetSecretValueCommand({ SecretId: process.env.SIGNING_SECRET_ARN }),
  )
  if (!SecretString) throw new Error('the signing secret is empty')
  cached = { value: SecretString, until: Date.now() + 5 * 60 * 1000 }
  return cached.value
}

export const handler = async (event) => {
  if (event.requestContext?.http?.method !== 'POST') return { statusCode: 405 }
  // The signature covers the raw body, so verify it before parsing anything.
  const body = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : (event.body ?? '')
  // Function URLs hand header names over in lower case.
  const headers = event.headers ?? {}
  const timestamp = headers['x-alayashiki-timestamp']
  const signature = headers['x-alayashiki-signature']
  const nowSeconds = Math.floor(Date.now() / 1000)
  if (!isRecent(timestamp, nowSeconds) || !/^v1=[0-9a-f]{64}$/.test(signature ?? '')) return { statusCode: 401 }
  const valid = verifySignature({
    secret: await signingSecret(),
    body,
    timestamp,
    signature,
    nowSeconds,
  })
  if (!valid) {
    console.warn(JSON.stringify({ event: 'webhook.rejected' }))
    return { statusCode: 401 }
  }
  let payload
  try {
    payload = JSON.parse(body)
  } catch {
    return { statusCode: 400 }
  }
  if (typeof payload?.id !== 'string' || typeof payload?.type !== 'string') return { statusCode: 400 }
  // Retries can deliver the same id again. Dedupe on it
  // before acting, and read anything more through the HTTP API.
  console.log(JSON.stringify({ event: 'webhook.received', id: String(payload.id), type: String(payload.type) }))
  return { statusCode: 204 }
}
