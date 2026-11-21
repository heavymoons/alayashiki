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
import { createHash, randomUUID } from 'node:crypto'

type Version = {
  versionId: string
  /** A delete marker is a version with no bytes. */
  deleteMarker: boolean
  body: Buffer
  /** When these bytes appeared. A sweep that deletes reads it, so it is not decoration. */
  lastModified: string
  contentType?: string
  checksumSha256?: string
  /** The `x-amz-meta-*` headers it was written with, by the name after the prefix — as S3 keeps them. */
  metadata?: Record<string, string>
  /**
   * What a conditional write compares against. The MD5 of the body, quoted, as
   * S3 gives it for a single PUT — so two identical bodies share one, exactly as
   * they do against the real thing.
   */
  etag: string
}

export type S3Event = {
  /** `list` is `ListObjectVersions`; `listObjects` is `ListObjectsV2`. */
  operation: 'put' | 'copy' | 'head' | 'get' | 'delete' | 'list' | 'listObjects'
  key: string
  /** Set on a listing, where there is no one key. */
  prefix?: string
  /** A `ListObjectsV2` asked to carry on from this token. */
  continuationToken?: string
  /** The keys a `ListObjectsV2` answered with, filled in once it has answered. */
  listed?: string[]
  /**
   * The version a `DeleteObject`, `HeadObject` or `GetObject` named, when it
   * named one. A delete without it is a delete marker, which is what a test of
   * "never deletes without a version" has to be able to see was not asked for.
   */
  versionId?: string
  /** The conditions a `PUT` carried, as sent. */
  ifNoneMatch?: string
  ifMatch?: string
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

  const put = (
    key: string,
    version: Omit<Version, 'versionId' | 'lastModified' | 'etag'>,
  ): string => {
    const versionId = randomUUID()
    const versions = store.get(key) ?? []
    const etag = `"${createHash('md5').update(version.body).digest('hex')}"`
    versions.push({ ...version, versionId, etag, lastModified: new Date().toISOString() })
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

  /**
   * One page of `ListObjectsV2`: the current version of every key under the
   * prefix that has one, in key order, and a token to carry on from.
   *
   * The token is opaque to the caller, as S3's is; here it is the last key
   * answered, so carrying on from it is "after that key" — which is also what
   * makes a token saved across invocations good for as long as the caller
   * keeps it. A token this fake did not mint is refused.
   */
  const listObjects = (
    prefix: string,
    token: string | null,
    startAfter: string | null,
    maxKeys: number,
  ): { body: string; keys: string[] } => {
    let after: string | null = startAfter
    if (token !== null) {
      const decoded = Buffer.from(token, 'base64url').toString('utf8')
      if (!decoded.startsWith('after:')) throw new Error(`InvalidArgument: not a continuation token: ${token}`)
      after = decoded.slice('after:'.length)
    }
    const live = [...store.entries()]
      .filter(([key, versions]) => key.startsWith(prefix) && versions.at(-1) && !versions.at(-1)!.deleteMarker)
      .map(([key, versions]) => ({ key, version: versions.at(-1)! }))
      .filter(({ key }) => after === null || Buffer.compare(Buffer.from(key), Buffer.from(after)) > 0)
      .sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)))
    const page = live.slice(0, maxKeys)
    const truncated = live.length > page.length
    const next = truncated ? Buffer.from(`after:${page.at(-1)!.key}`).toString('base64url') : undefined
    const rows = page.map(
      ({ key, version }) =>
        `<Contents><Key>${escapeXml(key)}</Key><LastModified>${version.lastModified}</LastModified>` +
        `<ETag>${escapeXml(version.etag).replace(/"/g, '&quot;')}</ETag><Size>${version.body.length}</Size>` +
        '<StorageClass>STANDARD</StorageClass></Contents>',
    )
    const body =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
      `<Name>${escapeXml(bucket)}</Name><Prefix>${escapeXml(prefix)}</Prefix>` +
      `<KeyCount>${page.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated}</IsTruncated>` +
      (token !== null ? `<ContinuationToken>${escapeXml(token)}</ContinuationToken>` : '') +
      (next ? `<NextContinuationToken>${next}</NextContinuationToken>` : '') +
      rows.join('') +
      '</ListBucketResult>'
    return { body, keys: page.map(({ key }) => key) }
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
              : url.searchParams.get('list-type') === '2'
                ? 'listObjects'
                : 'get'
            : request.headers['x-amz-copy-source']
              ? 'copy'
              : 'put'

    const event: S3Event = { operation, key }
    if (operation === 'list' || operation === 'listObjects') event.prefix = url.searchParams.get('prefix') ?? ''
    const namedVersion = url.searchParams.get('versionId')
    if (namedVersion !== null && (operation === 'delete' || operation === 'head' || operation === 'get')) {
      event.versionId = namedVersion
    }
    if (operation === 'put') {
      if (typeof request.headers['if-none-match'] === 'string') event.ifNoneMatch = request.headers['if-none-match']
      if (typeof request.headers['if-match'] === 'string') event.ifMatch = request.headers['if-match']
    }
    const token = url.searchParams.get('continuation-token')
    if (operation === 'listObjects' && token !== null) event.continuationToken = token
    events.push(event)
    await fake.onRequest?.(event)

    if (operation === 'listObjects') {
      const requested = Number(url.searchParams.get('max-keys') ?? 1000)
      const { body, keys } = listObjects(
        url.searchParams.get('prefix') ?? '',
        token,
        url.searchParams.get('start-after'),
        Math.min(requested, fake.pageSize ?? requested),
      )
      event.listed = keys
      response.writeHead(200, { 'content-type': 'application/xml' })
      response.end(body)
      return
    }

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
      /*
       * Conditional writes, as S3 has answered them since 2024: `If-None-Match:
       * *` refuses when the key already has a current version, and `If-Match`
       * refuses unless the current version carries that ETag — or, when there is
       * no current version at all, answers that there is no such key. Both are
       * what lets two invocations of one Lambda find out that the other one
       * wrote first, which is the property a test of that has to be able to see.
       */
      const current = (store.get(key) ?? []).at(-1)
      const live = current && !current.deleteMarker ? current : undefined
      const ifNoneMatch = request.headers['if-none-match']
      const ifMatch = request.headers['if-match']
      if (ifNoneMatch === '*' && live) {
        response.writeHead(412, { 'content-type': 'application/xml' })
        response.end('<?xml version="1.0"?><Error><Code>PreconditionFailed</Code></Error>')
        return
      }
      if (ifMatch !== undefined) {
        if (!live) {
          response.writeHead(404, { 'content-type': 'application/xml' })
          response.end('<?xml version="1.0"?><Error><Code>NoSuchKey</Code></Error>')
          return
        }
        if (ifMatch !== live.etag) {
          response.writeHead(412, { 'content-type': 'application/xml' })
          response.end('<?xml version="1.0"?><Error><Code>PreconditionFailed</Code></Error>')
          return
        }
      }
      const metadata = Object.fromEntries(
        Object.entries(request.headers)
          .filter(([name, value]) => name.startsWith('x-amz-meta-') && typeof value === 'string')
          .map(([name, value]) => [name.slice('x-amz-meta-'.length), value as string]),
      )
      const versionId = put(key, {
        deleteMarker: false,
        body,
        contentType: request.headers['content-type'],
        checksumSha256: request.headers['x-amz-checksum-sha256'] as string | undefined,
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      })
      response.writeHead(200, {
        'x-amz-version-id': versionId,
        etag: store.get(key)!.at(-1)!.etag,
      })
      response.end()
      return
    }

    if (operation === 'copy') {
      // `{bucket}/{key}?versionId=...`, as `completeUpload` builds it. The
      // version is honoured when it is named, because the whole point of naming
      // one is that a later version of the same key is not what gets copied.
      const source = String(request.headers['x-amz-copy-source'])
      const [rawPath, rawQuery] = source.split('?')
      const sourceKey = decodeURIComponent(rawPath!.replace(/^\/+/, '')).slice(bucket.length + 1)
      const sourceVersionId = new URLSearchParams(rawQuery ?? '').get('versionId')
      const candidates = (store.get(sourceKey) ?? []).filter((version) => !version.deleteMarker)
      const chosen = sourceVersionId
        ? candidates.find((version) => version.versionId === sourceVersionId)
        : candidates.at(-1)
      if (!chosen) {
        response.writeHead(404, { 'content-type': 'application/xml' })
        response.end(
          `<?xml version="1.0"?><Error><Code>${sourceVersionId ? 'NoSuchVersion' : 'NoSuchKey'}</Code></Error>`,
        )
        return
      }
      // Asked for a SHA-256, S3 computes one over the bytes it copied and
      // hands it back; asked for nothing, the copy keeps what the source had.
      const algorithm = request.headers['x-amz-checksum-algorithm']
      const checksumSha256 =
        String(algorithm ?? '').toUpperCase() === 'SHA256'
          ? createHash('sha256').update(chosen.body).digest('base64')
          : chosen.checksumSha256
      const versionId = put(key, {
        deleteMarker: false,
        body: chosen.body,
        contentType: chosen.contentType,
        checksumSha256,
      })
      const etag = store.get(key)!.at(-1)!.etag
      response.writeHead(200, { 'content-type': 'application/xml', 'x-amz-version-id': versionId })
      response.end(
        '<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult>' +
          `<LastModified>2026-01-01T00:00:00.000Z</LastModified><ETag>${escapeXml(etag).replace(/"/g, '&quot;')}</ETag>` +
          (checksumSha256 ? `<ChecksumSHA256>${checksumSha256}</ChecksumSHA256>` : '') +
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

    // A read that names a version gets that version or nothing; one that does
    // not gets the current version, and a key whose current version is a delete
    // marker has none.
    const readVersionId = url.searchParams.get('versionId')
    const all = store.get(key) ?? []
    const current = all.at(-1)
    const latest = readVersionId
      ? all.find((version) => version.versionId === readVersionId && !version.deleteMarker)
      : current && !current.deleteMarker
        ? current
        : undefined
    if (!latest) {
      // As S3 says it: a key whose current version is a delete marker answers
      // 404 with the header that tells it from a key never written.
      response.writeHead(404, {
        'content-type': 'application/xml',
        ...(!readVersionId && current?.deleteMarker ? { 'x-amz-delete-marker': 'true' } : {}),
      })
      response.end(
        `<?xml version="1.0"?><Error><Code>${readVersionId ? 'NoSuchVersion' : 'NoSuchKey'}</Code></Error>`,
      )
      return
    }
    response.writeHead(200, {
      'content-length': String(latest.body.length),
      'x-amz-version-id': latest.versionId,
      etag: latest.etag,
      ...(latest.contentType ? { 'content-type': latest.contentType } : {}),
      ...(latest.checksumSha256 ? { 'x-amz-checksum-sha256': latest.checksumSha256 } : {}),
      ...Object.fromEntries(Object.entries(latest.metadata ?? {}).map(([name, value]) => [`x-amz-meta-${name}`, value])),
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
