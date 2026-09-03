/**
 * A versioned bucket, small enough to run inside a test.
 *
 * The handlers reach S3 through a client they build at import time, so the only
 * way to exercise the real code is to give that client somewhere else to go —
 * the same trick `local.ts` plays on DynamoDB, and for the same reason: what is
 * worth testing here is the order the writers do things in, and a stub standing
 * in for the writer would test nothing.
 *
 * It listens on `127.0.0.1` deliberately. The S3 endpoint rules address a
 * bucket as a subdomain unless the host is an IP address, and there is no
 * subdomain of localhost to answer on.
 *
 * `onRequest` is what makes ordering testable: it runs before a request is
 * answered, so a test can look at the database at the exact moment the bytes
 * arrive and see whether the row that must name them was already there.
 */
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'

type Version = {
  versionId: string
  /** A delete marker is a version with no bytes. */
  deleteMarker: boolean
  body: Buffer
  /** When these bytes appeared. A sweep that deletes reads it, so it is not decoration. */
  lastModified: string
  contentType?: string
  checksumSha256?: string
}

export type S3Event = {
  operation: 'put' | 'copy' | 'head' | 'get' | 'delete' | 'list'
  key: string
  /** Set on a listing, where there is no one key. */
  prefix?: string
}

export type FakeS3 = {
  endpoint: string
  /** Every version of one key, oldest first. */
  versions: (key: string) => Version[]
  keys: () => string[]
  events: S3Event[]
  /** Runs before the request is answered. Throwing from it fails the request. */
  onRequest: ((event: S3Event) => Promise<void> | void) | undefined
  /** Forces the listing to truncate, so paging and resuming can be seen at all. */
  pageSize: number | undefined
  /** Ages a key's versions, for the sweeps that will only act on old ones. */
  backdate: (key: string, at: string) => void
  /**
   * Every listing asked to start from a version that is not there.
   *
   * S3 documents no answer for one, so a caller that asks has a bug whether or
   * not it survives the reply. Recording them is what lets a test say "this
   * never asks", which is the claim — outcomes cannot say it, because a caller
   * that recovers from the refusal looks exactly like one that never asked.
   */
  invalidMarkers: { key: string; versionId: string }[]
  reset: () => void
  close: () => Promise<void>
}

const escapeXml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const readBody = async (request: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

export const startFakeS3 = async (bucket: string): Promise<FakeS3> => {
  const store = new Map<string, Version[]>()
  const events: S3Event[] = []
  const invalidMarkers: { key: string; versionId: string }[] = []
  const fake = { onRequest: undefined, pageSize: undefined } as {
    onRequest: FakeS3['onRequest']
    pageSize: number | undefined
  }

  const put = (key: string, version: Omit<Version, 'versionId' | 'lastModified'>): string => {
    const versionId = randomUUID()
    const versions = store.get(key) ?? []
    versions.push({ ...version, versionId, lastModified: new Date().toISOString() })
    store.set(key, versions)
    return versionId
  }

  /**
   * One page of the listing, and the markers to ask for the next.
   *
   * Deliberately no more generous than S3's published contract, because a fake
   * that is more generous is a fake that passes the tests and lets production
   * break. Two rules, and the difference between them is the whole point:
   *
   * - **`key-marker` alone is defined for any string.** Listing begins after
   *   that key in lexicographic order, whether or not such a key exists. That
   *   is what makes it usable as a saved place: nothing has to survive.
   * - **`version-id-marker` has to name an entry that is actually there.** It
   *   is an opaque id and its position is a fact about the listing, not
   *   something that can be computed from its characters. This fake used to
   *   compare version ids lexicographically, which invented an ordering S3 does
   *   not promise and quietly excused a caller that resumed from a version it
   *   had just deleted. It now refuses, which is the loudest thing it can
   *   honestly do about behaviour AWS leaves unspecified.
   */
  const listVersions = (
    prefix: string,
    keyMarker: string | null,
    versionIdMarker: string | null,
    maxKeys: number,
  ): string => {
    const all: { key: string; version: Version }[] = []
    for (const [key, versions] of store) {
      if (!key.startsWith(prefix)) continue
      for (const version of versions) all.push({ key, version })
    }
    // Keys sort; versions within a key keep the order they were written, as
    // S3's own order within a key is by recency and not by the id's characters.
    all.sort((a, b) => (a.key === b.key ? 0 : a.key < b.key ? -1 : 1))

    let after = all
    if (keyMarker && versionIdMarker) {
      const at = all.findIndex(
        ({ key, version }) => key === keyMarker && version.versionId === versionIdMarker,
      )
      if (at < 0) {
        invalidMarkers.push({ key: keyMarker, versionId: versionIdMarker })
        throw new Error(`InvalidArgument: no such version to start from: ${keyMarker}`)
      }
      after = all.slice(at + 1)
    } else if (keyMarker) {
      after = all.filter(({ key }) => key > keyMarker)
    }
    const page = after.slice(0, maxKeys)
    const truncated = after.length > page.length
    const last = page.at(-1)

    const rows = page.map(({ key, version }) => {
      const tag = version.deleteMarker ? 'DeleteMarker' : 'Version'
      return (
        `<${tag}><Key>${escapeXml(key)}</Key><VersionId>${version.versionId}</VersionId>` +
        `<IsLatest>false</IsLatest><LastModified>${version.lastModified}</LastModified>` +
        (version.deleteMarker ? '' : `<ETag>&quot;x&quot;</ETag><Size>${version.body.length}</Size>`) +
        `</${tag}>`
      )
    })

    return (
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
      `<Name>${escapeXml(bucket)}</Name><Prefix>${escapeXml(prefix)}</Prefix>` +
      `<MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated}</IsTruncated>` +
      (truncated && last
        ? `<NextKeyMarker>${escapeXml(last.key)}</NextKeyMarker>` +
          `<NextVersionIdMarker>${last.version.versionId}</NextVersionIdMarker>`
        : '') +
      rows.join('') +
      '</ListVersionsResult>'
    )
  }

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    // Path style: `/{bucket}/{key}`, which is what an IP-address endpoint gets.
    const path = decodeURIComponent(url.pathname).replace(/^\/+/, '')
    const key = path.startsWith(`${bucket}/`) ? path.slice(bucket.length + 1) : ''

    const operation: S3Event['operation'] =
      request.method === 'DELETE'
        ? 'delete'
        : request.method === 'HEAD'
          ? 'head'
          : request.method === 'GET'
            ? url.searchParams.has('versions')
              ? 'list'
              : 'get'
            : request.headers['x-amz-copy-source']
              ? 'copy'
              : 'put'

    const event: S3Event = { operation, key }
    if (operation === 'list') event.prefix = url.searchParams.get('prefix') ?? ''
    events.push(event)
    await fake.onRequest?.(event)

    if (operation === 'list') {
      const requested = Number(url.searchParams.get('max-keys') ?? 1000)
      const body = listVersions(
        url.searchParams.get('prefix') ?? '',
        url.searchParams.get('key-marker'),
        url.searchParams.get('version-id-marker'),
        // A test that wants to see paging says so; otherwise the caller's own
        // `MaxKeys` decides, as it would against the real thing.
        Math.min(requested, fake.pageSize ?? requested),
      )
      response.writeHead(200, { 'content-type': 'application/xml' })
      response.end(body)
      return
    }

    if (operation === 'put') {
      const body = await readBody(request)
      const versionId = put(key, {
        deleteMarker: false,
        body,
        contentType: request.headers['content-type'],
        checksumSha256: request.headers['x-amz-checksum-sha256'] as string | undefined,
      })
      response.writeHead(200, { 'x-amz-version-id': versionId, etag: '"x"' })
      response.end()
      return
    }

    if (operation === 'copy') {
      // `{bucket}/{key}?versionId=...`, as `completeUpload` builds it.
      const source = decodeURIComponent(String(request.headers['x-amz-copy-source']))
      const [sourcePath] = source.split('?')
      const sourceKey = sourcePath!.slice(bucket.length + 1)
      const latest = (store.get(sourceKey) ?? []).at(-1)
      if (!latest) {
        response.writeHead(404)
        response.end()
        return
      }
      const versionId = put(key, { ...latest, deleteMarker: false })
      response.writeHead(200, { 'content-type': 'application/xml', 'x-amz-version-id': versionId })
      response.end(
        '<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult>' +
          '<LastModified>2026-01-01T00:00:00.000Z</LastModified><ETag>&quot;x&quot;</ETag>' +
          '</CopyObjectResult>',
      )
      return
    }

    if (operation === 'delete') {
      const versionId = url.searchParams.get('versionId')
      const versions = store.get(key) ?? []
      if (versionId) {
        const remaining = versions.filter((version) => version.versionId !== versionId)
        if (remaining.length === 0) store.delete(key)
        else store.set(key, remaining)
      } else {
        put(key, { deleteMarker: true, body: Buffer.alloc(0) })
      }
      response.writeHead(204)
      response.end()
      return
    }

    const latest = (store.get(key) ?? []).filter((version) => !version.deleteMarker).at(-1)
    if (!latest) {
      response.writeHead(404, { 'content-type': 'application/xml' })
      response.end('<?xml version="1.0"?><Error><Code>NoSuchKey</Code></Error>')
      return
    }
    response.writeHead(200, {
      'content-length': String(latest.body.length),
      'x-amz-version-id': latest.versionId,
      etag: '"x"',
      ...(latest.contentType ? { 'content-type': latest.contentType } : {}),
      ...(latest.checksumSha256 ? { 'x-amz-checksum-sha256': latest.checksumSha256 } : {}),
    })
    response.end(operation === 'head' ? undefined : latest.body)
  }

  const server: Server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      response.writeHead(500, { 'content-type': 'application/xml' })
      response.end(
        `<?xml version="1.0"?><Error><Code>InternalError</Code><Message>${escapeXml(
          error instanceof Error ? error.message : String(error),
        )}</Message></Error>`,
      )
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('the fake bucket did not bind')

  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    versions: (key) => [...(store.get(key) ?? [])],
    keys: () => [...store.keys()],
    events,
    invalidMarkers,
    get onRequest() {
      return fake.onRequest
    },
    set onRequest(handler: FakeS3['onRequest']) {
      fake.onRequest = handler
    },
    get pageSize() {
      return fake.pageSize
    },
    set pageSize(size: number | undefined) {
      fake.pageSize = size
    },
    backdate: (key, at) => {
      for (const version of store.get(key) ?? []) version.lastModified = at
    },
    reset: () => {
      store.clear()
      events.length = 0
      invalidMarkers.length = 0
      fake.onRequest = undefined
      fake.pageSize = undefined
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
