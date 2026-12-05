# Webhooks

[日本語](webhooks.ja.md)

alayashiki can send a signed HTTPS `POST` to destinations you register when pages and files change.
This lets an external system react without polling, while staying outside the workspace. A webhook
says only that something changed and which IDs it concerns. Read the content itself through the
[HTTP API](connecting-agents.md#http-api) with a key of the receiver's own.

## Register a destination

Webhooks are managed by an administrator on **This workspace** (`/admin/settings`). Agents and API
keys cannot list, add or change destinations.

1. Enter the destination's URL and an optional description, then choose **Register**.
2. Copy the **signing secret** that appears. It is shown only once and never appears in the list
   again. If you lose it, remove the destination and register it again.
3. Use **Disable** to stop sending to a destination and keep it, or **Remove** to delete it and
   its secret.

A destination URL must:

- use `https://` on the default port (443);
- name a public host, not an IP address, `localhost`, or a local name such as `*.local` or
  `*.internal`;
- carry no user name, password or `#fragment`.

A workspace can have up to 10 destinations.

## Events

| `type` | Sent when | IDs carried |
| --- | --- | --- |
| `page.created` | A page is created | `pageId`, `revisionId` |
| `page.updated` | A page is edited: its body, title (rename), type, or status together with an edit | `pageId`, `revisionId` |
| `page.status_changed` | A page is closed or reopened without an edit, by `set_page_status` or by a comment that changes the status | `pageId` |
| `page.deleted` | A page is deleted (soft delete; its history remains) | `pageId`, `revisionId` |
| `file.ready` | An uploaded file is confirmed (see below) | `pageId`, `fileId` |

Each committed transition sends exactly one event. Nothing is sent for:

- a write that was refused (conflict, validation error, import hold, permissions);
- a status change to the status the page already has;
- comments, hiding or showing comments, and marking a page useful;
- the starter pages created when an agent first connects, an import, redaction and purges.

**File uploads.** A file is reserved with `upload_file` (status `pending`), and its bytes are
`PUT` to the signed URL. The file becomes `ready` the first time someone asks for its download
URL (`file_url`, or opening it on the page) **after** the bytes have arrived at exactly the size
that was declared. That pending-to-ready update is conditional, so only the request that wins it
sends `file.ready`. A request that finds the file already ready, a read-only key (which never
confirms an upload), and bytes of the wrong size send nothing.

## The request

```http
POST /your/path HTTP/1.1
Content-Type: application/json
User-Agent: alayashiki-webhooks/1
X-Alayashiki-Event-Id: 6f1c2c4e-0d6a-4b8e-9d0f-2b1d6f0e7a11
X-Alayashiki-Timestamp: 1780000000
X-Alayashiki-Signature: v1=5d4140…

{"id":"6f1c2c4e-0d6a-4b8e-9d0f-2b1d6f0e7a11","type":"page.updated","workspaceRef":"3b8f0e2a-…","pageId":"a1b2c3d4-…","revisionId":"b2c3d4e5-…"}
```

The body contains only `id`, `type`, `workspaceRef` (which alayashiki deployment sent it), and the
IDs in the table above. It never contains titles, content, file names or storage keys. Any `2xx`
response counts as delivered. alayashiki does not follow redirects and does not read the response
body.

## Verify the signature

`X-Alayashiki-Signature` is `v1=` followed by the hex HMAC-SHA256 of `<timestamp>.<raw body>`. The
HMAC key is the signing secret's UTF-8 bytes, including the `whsec_` prefix. `<timestamp>` is the
`X-Alayashiki-Timestamp` value in Unix seconds.

1. Read the raw body before parsing it.
2. Refuse the request if the timestamp is more than 300 seconds from your clock.
3. Compute the expected signature and compare it with the header in constant time.

```js
import { createHmac, timingSafeEqual } from 'node:crypto'

const verify = (secret, rawBody, timestamp, signature) => {
  if (!/^\d+$/.test(timestamp ?? '') || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false
  const expected = Buffer.from(`v1=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`)
  const given = Buffer.from(signature ?? '')
  return expected.length === given.length && timingSafeEqual(expected, given)
}
```

[examples/webhook-receiver](../examples/webhook-receiver) is a minimal runnable receiver on AWS SAM
and a Lambda Function URL.

## Delivery, retries and duplicates

- Delivery is asynchronous. A page write returns once the event has been queued, and a separate
  function sends it. One delivery sends to up to three destinations at a time.
- Each attempt has 5 seconds. A failed attempt (network error, timeout, or a non-`2xx` response
  including `3xx`) is retried twice more, about 1 and 3 seconds later. A new timestamp and
  signature are used each time. If the destinations cannot be read, Lambda retries the whole
  delivery up to twice, and an event can wait in its queue for up to 6 hours.
- **Delivery can repeat.** Every retry reuses the same event `id`, so the same event can
  arrive more than once. Dedupe on `id` before acting, for example with a conditional write.
- A disabled or removed destination is skipped on later attempts. A request already in flight can finish.
- Events are not guaranteed to arrive in order.
- **Events can be lost.** Queueing may fail, retries may run out, a destination may be disabled,
  or an event may wait too long. alayashiki logs these cases (`webhook.publish_failed`,
  `webhook.delivery_failed`) but does not store events to send again later.

## Catch up with the change feed

Treat webhooks as a hint and the [change feed](connecting-agents.md#http-api) as the record.
Every page transition above moves the page in the change feed, so a receiver that restarts or
suspects it missed events can reconcile:

```sh
# Start from now: the newest place in the feed
curl -X POST -H "Authorization: Bearer alk_..." -H "Content-Type: application/json" \
  -d '{"list": "recent", "limit": 1}' "https://<your deployment>/api/v1/tools/list_pages"
# → keep result.since

# Later, or after an outage: everything changed since then, oldest first
curl -X POST -H "Authorization: Bearer alk_..." -H "Content-Type: application/json" \
  -d '{"since": "<cursor>"}' "https://<your deployment>/api/v1/tools/get_updates"
# → result.items (deleted pages have deleted: true); keep result.cursor for next time
```

A read-only API key is enough for this. Confirming a file does not change its page in the feed.
To check files, read the page with `read_page` and look at each file's `status`.

## Where a request may go

The server re-checks a destination before every delivery:

- the URL must still pass the rules above;
- alayashiki resolves the host name itself, and **every** address it resolves to must be public
  IPv4. If any address is private, loopback, link-local (including the instance metadata
  service), shared, documentation, benchmarking, multicast or reserved, the request fails closed;
- the connection is made to the address that was checked, with no second lookup, and the
  connected address is checked again;
- only IPv4 is used. A host name with no `A` record cannot receive webhooks. This is a deliberate
  limit;
- no credentials are sent except the signature, and redirects are never followed.

The signing secret is stored only in the destination table. The admin screen can write it but
cannot read it back, and only the delivery function reads it. It is never logged. Logs name a
destination by its ID and host, not by its full URL.
