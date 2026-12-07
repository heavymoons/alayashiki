/**
 * Handing a committed transition to the webhook delivery function (#323).
 *
 * **Accepted, then enqueued.** Called only after the write it describes has
 * committed, and it never undoes or fails that write: the event goes to Lambda
 * as an asynchronous invocation (`X-Amz-Invocation-Type: Event`), Lambda
 * answers 202 once it has queued it, and delivery happens in the delivery
 * function, apart from this request. A publish that fails — throttled, timed
 * out, a grant missing after a deploy — is logged as `webhook.publish_failed`
 * and the event is not sent. Receivers can reconcile page changes with
 * `get_updates` and file readiness with `read_page`.
 *
 * The invocation is signed with SigV4 under this function's role, as the MCP
 * function signs its calls to AppSync (`mcp/appsync.ts`), so no Lambda client
 * is added for one request. The role may invoke the delivery function and no
 * other (`backend.ts`).
 */
import { Sha256 } from '@aws-crypto/sha256-js'
import { defaultProvider } from '@aws-sdk/credential-provider-node'
import { HttpRequest } from '@smithy/protocol-http'
import { SignatureV4 } from '@smithy/signature-v4'

import { newId } from '../../shared/ids'
import type { WebhookEvent, WebhookEventType } from '../../shared/webhooks'

/** How long the enqueue may take before the write's answer goes without it. */
export const PUBLISH_TIMEOUT_MS = 2_000

/** What a transition says about itself; the event id and the ref are added here. */
export type TransitionEvent = {
  type: WebhookEventType
  pageId: string
  revisionId?: string
  fileId?: string
  commentId?: string
}

export type Publish = (transition: TransitionEvent) => Promise<void>

let credentials: ReturnType<typeof defaultProvider> | undefined

/** One asynchronous invocation of the delivery function, signed. Throws on anything but 202. */
const invokeAsync = async (functionName: string, payload: string, signal: AbortSignal): Promise<void> => {
  const region = process.env.AWS_REGION
  if (!region) throw new Error('AWS_REGION is not set')
  const hostname = `lambda.${region}.amazonaws.com`
  const path = `/2015-03-31/functions/${encodeURIComponent(functionName)}/invocations`
  credentials ??= defaultProvider()
  const signer = new SignatureV4({ service: 'lambda', region, credentials, sha256: Sha256 })
  const signed = await signer.sign(
    new HttpRequest({
      method: 'POST',
      protocol: 'https:',
      hostname,
      path,
      headers: { host: hostname, 'content-type': 'application/json', 'x-amz-invocation-type': 'Event' },
      body: payload,
    }),
  )
  const response = await fetch(`https://${hostname}${path}`, {
    method: 'POST',
    headers: signed.headers as Record<string, string>,
    body: payload,
    signal,
  })
  if (response.status !== 202) {
    const text = await response.text().catch(() => '')
    throw new Error(`Lambda answered ${response.status}: ${text.slice(0, 300)}`)
  }
}

/**
 * The publisher the page fields are given.
 *
 * With no delivery function configured — a test, a local run — it does
 * nothing. Otherwise it draws the event's id, invokes, and swallows any
 * failure after logging it. The id is drawn here, once: every attempt the
 * delivery function and Lambda make after this carries it.
 */
export const webhookPublisher = (args: {
  workspaceRef: () => Promise<string>
  invoke?: (functionName: string, payload: string, signal: AbortSignal) => Promise<void>
  functionName?: string | undefined
}): Publish => {
  const invoke = args.invoke ?? invokeAsync
  return async (transition) => {
    const functionName = args.functionName ?? process.env.WEBHOOK_DELIVERY_FUNCTION
    if (!functionName) return
    const id = newId()
    try {
      const event: WebhookEvent = {
        id,
        type: transition.type,
        workspaceRef: await args.workspaceRef(),
        pageId: transition.pageId,
        ...(transition.revisionId !== undefined ? { revisionId: transition.revisionId } : {}),
        ...(transition.fileId !== undefined ? { fileId: transition.fileId } : {}),
        ...(transition.commentId !== undefined ? { commentId: transition.commentId } : {}),
      }
      await invoke(functionName, JSON.stringify(event), AbortSignal.timeout(PUBLISH_TIMEOUT_MS))
      console.log(JSON.stringify({ event: 'webhook.published', eventId: id, type: transition.type, pageId: transition.pageId }))
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'webhook.publish_failed',
          eventId: id,
          type: transition.type,
          pageId: transition.pageId,
          error: error instanceof Error ? error.name : 'Error',
          message: error instanceof Error ? error.message : String(error),
        }),
      )
    }
  }
}
