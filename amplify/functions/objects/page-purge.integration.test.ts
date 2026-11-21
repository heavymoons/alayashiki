import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { keywordPk, linkedSk, workspacePageId } from '../../shared/keys'
import { hashApiKey } from '../../shared/token'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbEvent, DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { startFakeS3 } from '../../testing/s3'
import type { FakeS3 } from '../../testing/s3'
import { DEFINITIONS, createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Purging a deleted page (#231), through the objects handler, against
 * DynamoDB Local and the fake bucket.
 *
 * What a purge promises is checked the only way it can be: a page is planted
 * with a marker in its title, in every revision's body, in a link only it
 * makes, in a comment, in a file's name and in the file's bytes — and a link
 * it shares with another page that stays. After the purge every row of every
 * table and every version in the bucket is read, and the marker is nowhere;
 * the shared link is only where the other page's own words put it. Then the
 * same, for a purge that stopped part-way — a failure just after a batch of
 * revisions committed, a tally not settled yet, a file's bytes refusing to go
 * — and was sent again.
 */
const suffix = `ppurge${Date.now()}`
const bucket = 'alayashiki-page-purge-test'
const available = await localAvailable()
const db = DynamoDBDocumentClient.from(localClient())
const env = { ...tableEnvironment(suffix), FILES_BUCKET: bucket }

type Answer = Record<string, unknown>
let handler: (event: unknown) => Promise<Answer>
let fake: FakeS3
let proxy: DdbProxy

const ADMIN = 'admin-ppurge'
const OTHER_ADMIN = 'admin-ppurge-other'
const MEMBER = 'member-ppurge'
const AGENT = { userArn: 'arn:aws:sts::111122223333:assumed-role/alayashiki-mcp/session' }

type As = { person: string } | { agent: string; key?: string | null }

const call = (typeName: 'Query' | 'Mutation', fieldName: string, args: Record<string, unknown>, as: As = { person: ADMIN }) =>
  handler({
    typeName,
    fieldName,
    arguments:
      'person' in as
        ? args
        : { ...args, actorId: as.agent, agent: 'test-agent', ...(as.key !== undefined ? { credential: as.key } : {}) },
    identity: 'person' in as ? { sub: as.person } : AGENT,
    source: null,
    request: { headers: {} },
    prev: null,
  })

type Purged = {
  pageId: string
  revisionsPurged: number
  commentsPurged: number
  filesPurged: number
  keywordsDeleted: number
  keywordsKept: number
  linkedFrom: string[]
}
const purge = (pageId: string, as?: As) => call('Mutation', 'purgePage', { pageId }, as) as unknown as Promise<Purged>

const refusedWith = async (pending: Promise<unknown>): Promise<string> => {
  try {
    await pending
  } catch (error) {
    return String((error as Error).message).split(':')[0]!
  }
  throw new Error('it was not refused')
}

/** Quiet while a failure is injected: the handler logs what it did not expect, as it should. */
const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    return await run()
  } finally {
    error.mockRestore()
  }
}

type Written = { pageId: string; revisionId: string }
const create = async (title: string, content: string) =>
  (await call('Mutation', 'writePage', { title, content })) as unknown as Written

/** A file on a page, uploaded and confirmed the way an agent does it. */
const upload = async (pageId: string, name: string, body: string): Promise<string> => {
  const bytes = new TextEncoder().encode(body)
  const asked = (await call('Mutation', 'requestFileUpload', { pageId, name, sizeBytes: bytes.length })) as {
    fileId: string
    uploadUrl: string
    uploadHeaders: { name: string; value: string }[]
  }
  const sent = await fetch(asked.uploadUrl, {
    method: 'PUT',
    headers: Object.fromEntries(asked.uploadHeaders.filter((h) => h.name !== 'Content-Length').map((h) => [h.name, h.value])),
    body: bytes,
  })
  expect(sent.status).toBe(200)
  await call('Query', 'fileUrl', { fileId: asked.fileId })
  return asked.fileId
}

type Planted = {
  marker: string
  shared: string
  unique: string
  otherPageId: string
  pageId: string
  fileId: string
  pastRevisionId: string
}

/**
 * A page with the marker everywhere a page can carry text, linking one
 * keyword nobody else links and one another page links too — then deleted.
 */
const plant = async (): Promise<Planted> => {
  const tag = Math.random().toString(36).slice(2, 8)
  const marker = `zqmark${tag}`
  const shared = `shared-link-${tag}`
  const unique = `${marker}-unique-link`
  const other = await create(`other page ${tag}`, `links [[${shared}]] too`)
  const page = await create(`${marker} title`, `${marker} first body [[${unique}]] [[${shared}]]`)
  const edited = (await call('Mutation', 'writePage', {
    pageId: page.pageId,
    expectedRevisionId: page.revisionId,
    content: `${marker} second body [[${shared}]]`,
  })) as unknown as Written
  await call('Mutation', 'commentOnPage', { pageId: page.pageId, body: `${marker} a comment` })
  const hidden = (await call('Mutation', 'commentOnPage', { pageId: page.pageId, body: `${marker} hidden one` })) as {
    commentSk: string
  }
  await call('Mutation', 'setCommentStatus', { pageId: page.pageId, commentSks: [hidden.commentSk], status: 'inactive' })
  const fileId = await upload(page.pageId, `${marker}-file.txt`, `${marker} the bytes`)
  await call('Mutation', 'deletePage', { pageId: page.pageId, expectedRevisionId: edited.revisionId })
  return { marker, shared, unique, otherPageId: other.pageId, pageId: page.pageId, fileId, pastRevisionId: page.revisionId }
}

/** Sets read back as lists, so a scan of a row says what is in them. */
const text = (row: unknown): string =>
  JSON.stringify(row, (_key, value: unknown) => (value instanceof Set ? [...value] : value)).toLowerCase()

const scanAll = async (model: string): Promise<Record<string, unknown>[]> => {
  const rows: Record<string, unknown>[] = []
  let start: Record<string, unknown> | undefined
  do {
    const page = await db.send(new ScanCommand({ TableName: tableName(model, suffix), ExclusiveStartKey: start, ConsistentRead: true }))
    rows.push(...((page.Items ?? []) as Record<string, unknown>[]))
    start = page.LastEvaluatedKey as Record<string, unknown> | undefined
  } while (start)
  return rows
}

/**
 * Everywhere the marker, or the shared link outside the other page's own
 * rows and the shared keyword's tally, is still found: every row of every
 * table, and every version of every key in the bucket, metadata and all.
 */
const leftovers = async (planted: Planted): Promise<string[]> => {
  const found: string[] = []
  for (const { model } of DEFINITIONS) {
    for (const row of await scanAll(model)) {
      const said = text(row)
      if (said.includes(planted.marker)) found.push(`${model} holds the marker: ${said.slice(0, 200)}`)
      if (said.includes(planted.shared)) {
        const theirs =
          (model === 'KeywordStat' && row.keyword === planted.shared) ||
          ((model === 'PageKeyword' || model === 'Page' || model === 'PageRevision') && row.pageId === planted.otherPageId)
        if (!theirs) found.push(`${model} holds the shared link outside the other page: ${said.slice(0, 200)}`)
      }
    }
  }
  for (const key of fake.keys()) {
    for (const version of fake.versions(key)) {
      const said = `${key} ${version.body.toString('latin1')} ${JSON.stringify(version.metadata ?? {})}`.toLowerCase()
      if (said.includes(planted.marker)) found.push(`the bucket holds the marker at ${key}`)
    }
  }
  return found
}

const pageRow = async (pageId: string) =>
  (
    await db.send(
      new GetCommand({ TableName: tableName('Page', suffix), Key: { workspaceId: WORKSPACE_ID, pageId }, ConsistentRead: true }),
    )
  ).Item as Record<string, unknown> | undefined

const statRow = async (keyword: string) =>
  (
    await db.send(
      new GetCommand({ TableName: tableName('KeywordStat', suffix), Key: { workspaceId: WORKSPACE_ID, keyword }, ConsistentRead: true }),
    )
  ).Item as Record<string, unknown> | undefined

const setCount = (keyword: string, count: number) =>
  db.send(
    new UpdateCommand({
      TableName: tableName('KeywordStat', suffix),
      Key: { workspaceId: WORKSPACE_ID, keyword },
      UpdateExpression: 'SET #count = :count',
      ExpressionAttributeNames: { '#count': 'count' },
      ExpressionAttributeValues: { ':count': count },
    }),
  )

/** The keyword a round's delete transaction is about: its second action deletes that name's `KeywordStat` row. */
const deletedKeyword = (event: DdbEvent): string | undefined => {
  const items = (event.body?.TransactItems ?? []) as { Delete?: { Key?: { keyword?: { S?: string } } } }[]
  return items.find((item) => item.Delete)?.Delete?.Key?.keyword?.S
}

/** A string set on a row, as a list: empty when it is not there. */
const namesIn = (value: unknown): string[] => (value instanceof Set ? [...value].map(String) : [])

const auditRows = async (objectId: string) =>
  ((await db.send(
    new QueryCommand({
      TableName: tableName('AuditEvent', suffix),
      KeyConditionExpression: 'workspaceId = :ws',
      ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
      ConsistentRead: true,
    }),
  )).Items ?? []).filter((row) => row.objectId === objectId)

/** The page's entry in the change feed, read to its end. */
const feedEntry = async (pageId: string): Promise<Record<string, unknown> | undefined> => {
  let since: string | undefined
  let found: Record<string, unknown> | undefined
  for (let page = 0; page < 50; page += 1) {
    const answer = (await call('Query', 'listPageChanges', { limit: 100, ...(since ? { since } : {}) })) as {
      items: Record<string, unknown>[]
      cursor?: string
    }
    for (const item of answer.items) if (item.pageId === pageId) found = item
    if (answer.items.length === 0 || !answer.cursor || answer.cursor === since) break
    since = answer.cursor
  }
  return found
}

const putMember = (memberId: string, role: string, status = 'active') =>
  db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: { workspaceId: WORKSPACE_ID, memberId, cognitoSub: memberId, role, status, createdAt: 'now', updatedAt: 'now' },
    }),
  )

const putKey = async (token: string, memberId: string, extra: Record<string, unknown> = {}) => {
  await db.send(
    new PutCommand({
      TableName: tableName('ApiKey', suffix),
      Item: { tokenHash: hashApiKey(token), keyId: `key-${token}`, workspaceId: WORKSPACE_ID, memberId, createdAt: '2026-01-01T00:00:00.000Z', ...extra },
    }),
  )
  return hashApiKey(token)
}

const setWorkspace = (update: string, values?: Record<string, unknown>) =>
  db.send(
    new UpdateCommand({
      TableName: tableName('Workspace', suffix),
      Key: { workspaceId: WORKSPACE_ID },
      UpdateExpression: update,
      ...(values ? { ExpressionAttributeValues: values } : {}),
    }),
  )

const holdFor = (kind: 'export' | 'import', id: string) =>
  setWorkspace('SET transferId = :id, transferKind = :kind, transferPhase = :phase', {
    ':id': id,
    ':kind': kind,
    ':phase': kind === 'export' ? 'exported' : 'restoring',
  })
const release = () => setWorkspace('REMOVE transferId, transferKind, transferPhase')

beforeAll(async () => {
  if (!available) return
  await createTables(localClient(), suffix)
  fake = await startFakeS3(bucket)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(env)
  process.env.AWS_ENDPOINT_URL_S3 = fake.endpoint
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  ;({ handler } = (await import('./handler')) as never)
  await putMember(ADMIN, 'admin')
  await putMember(OTHER_ADMIN, 'admin')
  await putMember(MEMBER, 'member')
  await db.send(
    new PutCommand({
      TableName: tableName('Workspace', suffix),
      Item: { workspaceId: WORKSPACE_ID, adminCount: 2, treeVersion: 0, createdAt: 'now' },
    }),
  )
}, 120_000)

afterEach(() => {
  if (fake) fake.onRequest = undefined
  if (proxy) {
    proxy.onRequest = undefined
    proxy.rewriteRequest = undefined
  }
})

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await fake.close()
  await dropTables(localClient(), suffix)
})

describe.skipIf(!available)('an administrator purges a deleted page', () => {
  it('leaves the marker nowhere, and the shared link only in the other page and its tally', async () => {
    const planted = await plant()
    expect(await leftovers(planted)).not.toEqual([])

    const done = await purge(planted.pageId)
    expect(done).toMatchObject({
      pageId: planted.pageId,
      revisionsPurged: 3,
      commentsPurged: 2,
      filesPurged: 1,
      keywordsKept: 1,
      linkedFrom: [planted.otherPageId],
    })
    // The title's tally and the unique link's — the page's own, and nothing else.
    expect(done.keywordsDeleted).toBe(2)

    expect(await leftovers(planted)).toEqual([])
    const row = (await pageRow(planted.pageId))!
    expect(row).toMatchObject({ purgeState: 'purged', title: '', purgedByActorId: ADMIN, purgeKeywordsKept: 1 })
    expect(row.normalizedTitle).toBeUndefined()
    expect(row.purgeKeywords).toBeUndefined()
    // Nothing of a round of settling is left on the row: not its names, nor the scan's cursor, which holds another page's keyword.
    for (const attribute of ['purgeSettling', 'purgeRound', 'purgeDeletesDone', 'purgeScanCursor', 'purgeScanDone']) {
      expect(row[attribute], attribute).toBeUndefined()
    }
    expect(row.activeCommentCount).toBe(0)
    expect(await statRow(planted.unique)).toBeUndefined()
    expect(await statRow(`${planted.marker} title`)).toBeUndefined()
    expect(await statRow(planted.shared)).toMatchObject({ count: 1 })
    // The other page is as it was.
    expect(((await call('Query', 'readPage', { pageId: planted.otherPageId })) as { content: string }).content).toContain(
      planted.shared,
    )
  })

  it('refuses every read of it as gone:, and the change feed shows it deleted with no title', async () => {
    const planted = await plant()
    await purge(planted.pageId)
    await expect(call('Query', 'readPage', { pageId: planted.pageId })).rejects.toThrow(/^gone: this page was purged by an administrator/)
    await expect(call('Query', 'readPage', { pageId: planted.pageId, revisionId: planted.pastRevisionId })).rejects.toThrow(
      /^gone: this page was purged by an administrator/,
    )
    await expect(call('Query', 'pageHistory', { pageId: planted.pageId })).rejects.toThrow(/^gone: this page was purged/)
    expect(await refusedWith(call('Query', 'fileUrl', { fileId: planted.fileId }))).toBe('gone')
    const entry = await feedEntry(planted.pageId)
    expect(entry).toMatchObject({ title: '', deleted: true, keywords: [] })
    expect(text(entry)).not.toContain(planted.marker)
    // Nothing writes to it any more.
    expect(
      await refusedWith(call('Mutation', 'commentOnPage', { pageId: planted.pageId, body: 'after' })),
    ).not.toBe('it was not refused')
  })

  it('is safe to send again: a purged page answers with nothing done, what it kept, and no second audit row', async () => {
    const planted = await plant()
    await purge(planted.pageId)
    const again = await purge(planted.pageId)
    expect(again).toEqual({
      pageId: planted.pageId,
      revisionsPurged: 0,
      commentsPurged: 0,
      filesPurged: 0,
      keywordsDeleted: 0,
      keywordsKept: 1,
      linkedFrom: [planted.otherPageId],
    })
    const audit = await auditRows(planted.pageId)
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ action: 'purge', actorId: ADMIN, objectId: planted.pageId })
    expect(text(audit[0])).not.toContain(planted.marker)
  })
})

describe.skipIf(!available)('what a page purge refuses', () => {
  it('refuses a page that is not deleted as invalid:, and marks nothing', async () => {
    const live = await create(`live ${Math.random().toString(36).slice(2, 8)}`, 'still here')
    await expect(purge(live.pageId)).rejects.toThrow(/^invalid: delete the page first/)
    expect((await pageRow(live.pageId))?.purgeState).toBeUndefined()
  })

  it('refuses an unknown page as notFound:', async () => {
    expect(await refusedWith(purge('11111111-2222-4333-8444-555555555555'))).toBe('notFound')
  })

  it('refuses a member who is not an administrator, signed in or through their own key', async () => {
    const planted = await plant()
    expect(await refusedWith(purge(planted.pageId, { person: MEMBER }))).toBe('forbidden')
    const hash = await putKey(`alk_pp_member_${planted.marker}`, MEMBER)
    expect(await refusedWith(purge(planted.pageId, { agent: MEMBER, key: hash }))).toBe('forbidden')
    expect((await pageRow(planted.pageId))?.purgeState).toBeUndefined()
  })

  it("refuses an administrator's revoked, expired, another member's or unknown key — and no key at all", async () => {
    const planted = await plant()
    const revoked = await putKey(`alk_pp_revoked_${planted.marker}`, ADMIN, { revokedAt: '2026-01-02T00:00:00.000Z' })
    const expired = await putKey(`alk_pp_expired_${planted.marker}`, ADMIN, { expiresAt: '2026-01-02T00:00:00.000Z' })
    const foreign = await putKey(`alk_pp_foreign_${planted.marker}`, OTHER_ADMIN)
    for (const key of [revoked, expired, foreign, hashApiKey('alk_pp_never_issued')]) {
      await expect(purge(planted.pageId, { agent: ADMIN, key })).rejects.toThrow(/^forbidden: the API key is no longer valid$/)
    }
    expect(await refusedWith(purge(planted.pageId, { agent: ADMIN }))).toBe('forbidden')
    expect((await pageRow(planted.pageId))?.purgeState).toBeUndefined()
    expect(await auditRows(planted.pageId)).toHaveLength(0)
    // Through a valid key it goes.
    const valid = await putKey(`alk_pp_valid_${planted.marker}`, ADMIN)
    expect((await purge(planted.pageId, { agent: ADMIN, key: valid })).revisionsPurged).toBe(3)
  })

  it('refuses the mark while an export or an import holds the workspace, and goes through once released', async () => {
    const planted = await plant()
    try {
      await holdFor('export', 'export-pp')
      await expect(purge(planted.pageId)).rejects.toThrow(/^conflict: export export-pp holds this workspace/)
      await holdFor('import', 'import-pp')
      expect(await refusedWith(purge(planted.pageId))).toBe('importing')
    } finally {
      await release()
    }
    expect((await pageRow(planted.pageId))?.purgeState).toBeUndefined()
    expect((await purge(planted.pageId)).revisionsPurged).toBe(3)
    expect(await leftovers(planted)).toEqual([])
  })
})

describe.skipIf(!available)('what a page purge finds without its text or its indexes', () => {
  it("purges a file the page's byPage index does not list yet", async () => {
    const planted = await plant()
    // The index a moment behind: every byPage query answers as if the page had no files.
    proxy.rewriteRequest = (event, body) => {
      if (event.operation !== 'Query' || body.IndexName !== 'byPage') return undefined
      return { ...body, ExpressionAttributeValues: { ...(body.ExpressionAttributeValues as object), ':pageId': { S: 'no-such-page' } } }
    }
    try {
      const done = await purge(planted.pageId)
      expect(done.filesPurged).toBe(1)
    } finally {
      proxy.rewriteRequest = undefined
    }
    expect((await pageRow(planted.pageId))?.purgeState).toBe('purged')
    expect(await leftovers(planted)).toEqual([])
  })

  /** A page that once linked `[[old]]`, edited so it no longer does: the link's row stays, counting nothing. */
  const linkedOnce = async (label: string) => {
    const tag = Math.random().toString(36).slice(2, 8)
    const old = `zq${label}${tag}-link`
    const first = await create(`${label} ${tag}`, `once linked [[${old}]]`)
    const second = (await call('Mutation', 'writePage', {
      pageId: first.pageId,
      expectedRevisionId: first.revisionId,
      content: 'says nothing now',
    })) as unknown as Written
    expect(await statRow(old)).toMatchObject({ count: 0 })
    return { old, pageId: first.pageId, past: first.revisionId, current: second.revisionId }
  }

  it('cannot find a name only a revision redacted before the purge linked: its row stays, counting no link, and the purge completes', async () => {
    const page = await linkedOnce('redacted')
    await call('Mutation', 'redactPageHistory', { pageId: page.pageId, revisionIds: [page.past] })
    // The redaction keeps no record of what it removed: nothing of the page names the link any more.
    for (const model of ['Page', 'PageRevision', 'PageKeyword']) {
      for (const row of await scanAll(model)) {
        if (row.pageId === page.pageId) expect(text(row), model).not.toContain(page.old)
      }
    }
    await call('Mutation', 'deletePage', { pageId: page.pageId, expectedRevisionId: page.current })

    await purge(page.pageId)

    expect((await pageRow(page.pageId))?.purgeState).toBe('purged')
    // The documented limit: the name is still in the table, counting no link, listed nowhere.
    expect(await statRow(page.old)).toMatchObject({ count: 0 })
  })

  it('keeps a name another page links though its tally reads zero and byKeyword does not list the link yet', async () => {
    const tag = Math.random().toString(36).slice(2, 8)
    const shared = `zqkeep${tag}-link`
    const other = await create(`keeper ${tag}`, `links [[${shared}]]`)
    const page = await create(`purged keeper ${tag}`, `links [[${shared}]] too`)
    await call('Mutation', 'deletePage', { pageId: page.pageId, expectedRevisionId: page.revisionId })
    // A tally behind its links — a bump that failed — and an index a moment behind: the other page's row is in the table only.
    await setCount(shared, 0)
    proxy.rewriteRequest = (event, body) => {
      if (event.operation !== 'Query' || body.IndexName !== 'byKeyword') return undefined
      const values = (body.ExpressionAttributeValues ?? {}) as Record<string, unknown>
      return {
        ...body,
        ExpressionAttributeValues: Object.fromEntries(Object.keys(values).map((name) => [name, { S: 'no-such-keyword' }])),
      }
    }
    const done = await purge(page.pageId).finally(() => {
      proxy.rewriteRequest = undefined
    })

    expect((await pageRow(page.pageId))?.purgeState).toBe('purged')
    expect(done).toMatchObject({ keywordsKept: 1, linkedFrom: [other.pageId] })
    // The delete took the row, counting nothing; the scan found the link and made it again, for the recount to correct.
    expect(await statRow(shared)).toMatchObject({ count: 1 })
    const linking = await db.send(
      new GetCommand({
        TableName: tableName('PageKeyword', suffix),
        Key: { workspacePageId: workspacePageId(WORKSPACE_ID, other.pageId), keyword: shared },
        ConsistentRead: true,
      }),
    )
    expect(linking.Item).toBeDefined()
  })

  it('gives a name its row back when a link lands just before the delete, its tally lost', async () => {
    const tag = Math.random().toString(36).slice(2, 8)
    const late = `zqlate${tag}-link`
    const linker = await create(`late linker ${tag}`, 'links nothing yet')
    const page = await create(`purged late ${tag}`, `links [[${late}]]`)
    await call('Mutation', 'deletePage', { pageId: page.pageId, expectedRevisionId: page.revisionId })
    expect(await statRow(late)).toMatchObject({ count: 0 })

    const stats = tableName('KeywordStat', suffix)
    let landed = false
    proxy.onRequest = async (event) => {
      if (event.operation !== 'TransactWriteItems' || !event.transactTables?.includes(stats)) return
      if (deletedKeyword(event) !== late) return
      proxy.onRequest = undefined
      // Another page's link, committed just before the round's delete of the name, whose tally never landed.
      const linkedAt = new Date().toISOString()
      await db.send(
        new PutCommand({
          TableName: tableName('PageKeyword', suffix),
          Item: {
            workspacePageId: workspacePageId(WORKSPACE_ID, linker.pageId),
            keyword: late,
            workspaceId: WORKSPACE_ID,
            pageId: linker.pageId,
            keywordPk: keywordPk(WORKSPACE_ID, late),
            linkedSk: linkedSk(linkedAt, linker.pageId),
            linkedAt,
            __typename: 'PageKeyword',
          },
        }),
      )
      landed = true
    }
    const done = await purge(page.pageId)
    expect(landed).toBe(true)

    expect((await pageRow(page.pageId))?.purgeState).toBe('purged')
    expect(done).toMatchObject({ keywordsKept: 1, linkedFrom: [linker.pageId] })
    expect(Number((await statRow(late))?.count)).toBeGreaterThanOrEqual(1)
  })
})

describe.skipIf(!available)('two calls of one purge, one holding an old read', () => {
  /*
   * Call A reads, in its scan, that the other page links the shared name — and
   * stalls before it puts that name's row back. Meanwhile the link is removed
   * and call B scans on and ends the round (made here directly on the page
   * row, as B's own update would leave it). When A wakes, its re-creation must
   * be refused by the fence, or the purge would end with a name it took out put
   * back.
   */
  it('makes nothing from a read another call has scanned past, and the name stays out', async () => {
    const planted = await plant()
    // A tally behind its link, so the round's delete takes the row and the scan is what keeps it.
    await setCount(planted.shared, 0)
    const pages = tableName('Page', suffix)
    const keywordRows = tableName('PageKeyword', suffix)
    const stats = tableName('KeywordStat', suffix)
    let scanned = false
    let fenced = false
    proxy.onRequest = async (event) => {
      if (event.operation === 'Scan' && event.table === keywordRows) scanned = true
      if (!scanned || event.operation !== 'TransactWriteItems' || !event.transactTables?.includes(stats)) return
      proxy.onRequest = undefined
      fenced = true
      // The link removed (its tally lost, so nothing makes the row again) ...
      await db.send(
        new DeleteCommand({
          TableName: keywordRows,
          Key: { workspacePageId: workspacePageId(WORKSPACE_ID, planted.otherPageId), keyword: planted.shared },
        }),
      )
      // ... and B's scan past it: the scan ended, the name decided out of the round.
      await db.send(
        new UpdateCommand({
          TableName: pages,
          Key: { workspaceId: WORKSPACE_ID, pageId: planted.pageId },
          UpdateExpression: 'SET purgeScanDone = :true REMOVE purgeScanCursor DELETE purgeSettling :name',
          ExpressionAttributeValues: { ':true': true, ':name': new Set([planted.shared]) },
        }),
      )
    }

    await purge(planted.pageId)
    proxy.onRequest = undefined

    expect(fenced).toBe(true)
    expect((await pageRow(planted.pageId))?.purgeState).toBe('purged')
    // A's old read made nothing: no row for the name, after the purge said it was done.
    expect(await statRow(planted.shared)).toBeUndefined()
  })
})

describe.skipIf(!available)('a page purge that stops part-way', () => {
  it('fails just after a batch of revisions committed, keeps the names it recorded, and the same call finishes it', async () => {
    const planted = await plant()
    const revisions = tableName('PageRevision', suffix)
    const stats = tableName('KeywordStat', suffix)
    let committed = false
    proxy.onRequest = (event) => {
      if (event.operation !== 'TransactWriteItems') return
      if (event.transactTables?.includes(revisions)) committed = true
      // A round's delete of a name's tally row.
      else if (committed && event.transactTables?.includes(stats)) throw new Error('injected')
    }
    await quietly(() => expect(purge(planted.pageId)).rejects.toThrow())
    proxy.onRequest = undefined
    expect(committed).toBe(true)

    const stopped = (await pageRow(planted.pageId))!
    expect(stopped.purgeState).toBe('purging')
    // The text is gone and its names are where the next call finds them: waiting, or in the round it stopped in.
    expect([...namesIn(stopped.purgeKeywords), ...namesIn(stopped.purgeSettling)]).toEqual(
      expect.arrayContaining([planted.unique, planted.shared]),
    )
    await expect(call('Query', 'pageHistory', { pageId: planted.pageId })).rejects.toThrow(/^gone: /)

    const done = await purge(planted.pageId)
    expect(done).toMatchObject({ keywordsKept: 1, linkedFrom: [planted.otherPageId] })
    expect((await pageRow(planted.pageId))?.purgeState).toBe('purged')
    expect(await leftovers(planted)).toEqual([])
    expect(await auditRows(planted.pageId)).toHaveLength(1)
  })

  it('ends conflict: on a tally that counts a link no page has, keeps the name, and finishes once it settles', async () => {
    const planted = await plant()
    await setCount(planted.unique, 1)
    await expect(purge(planted.pageId)).rejects.toThrow(/^conflict: a keyword's tally has not settled yet/)
    const stopped = (await pageRow(planted.pageId))!
    expect(stopped.purgeState).toBe('purging')
    // Put back for a later round, and the round over.
    expect(namesIn(stopped.purgeKeywords)).toEqual([planted.unique])
    expect(stopped.purgeSettling).toBeUndefined()
    expect(stopped.purgeRound).toBeUndefined()
    expect(await statRow(planted.unique)).toMatchObject({ count: 1 })

    // As the hourly recount would leave it.
    await setCount(planted.unique, 0)
    await purge(planted.pageId)
    expect((await pageRow(planted.pageId))?.purgeState).toBe('purged')
    expect(await statRow(planted.unique)).toBeUndefined()
    expect(await leftovers(planted)).toEqual([])
  })

  it('stops between the deletes and the scan, and the same call goes on with the scan', async () => {
    const planted = await plant()
    const links = tableName('PageKeyword', suffix)
    proxy.onRequest = (event) => {
      if (event.operation === 'Scan' && event.table === links) throw new Error('injected')
    }
    await quietly(() => expect(purge(planted.pageId)).rejects.toThrow())
    proxy.onRequest = undefined

    const stopped = (await pageRow(planted.pageId))!
    expect(stopped.purgeState).toBe('purging')
    // The first round's deletes are made and marked; its scan has not begun.
    expect(typeof stopped.purgeRound).toBe('string')
    expect(stopped.purgeDeletesDone).toBe(true)
    expect(stopped.purgeScanCursor).toBeUndefined()
    expect(stopped.purgeScanDone).toBeUndefined()
    expect(await statRow(`${planted.marker} title`)).toBeUndefined()

    const done = await purge(planted.pageId)
    expect(done).toMatchObject({ keywordsKept: 1, linkedFrom: [planted.otherPageId] })
    expect((await pageRow(planted.pageId))?.purgeState).toBe('purged')
    expect(await statRow(planted.shared)).toMatchObject({ count: 1 })
    expect(await leftovers(planted)).toEqual([])
  })

  it("finishes on the next call when a file's bytes refused to go, and checks the caller again", async () => {
    const planted = await plant()
    fake.onRequest = (event) => {
      if (event.operation === 'delete') throw new Error('injected')
    }
    await quietly(() => expect(purge(planted.pageId)).rejects.toThrow())
    fake.onRequest = undefined
    expect((await pageRow(planted.pageId))?.purgeState).toBe('purging')

    // A member is refused the resume too.
    expect(await refusedWith(purge(planted.pageId, { person: MEMBER }))).toBe('forbidden')
    try {
      // A resume is not held back by an export begun after the mark: that export writes the page emptied.
      await holdFor('export', 'export-pp-resume')
      const done = await purge(planted.pageId)
      expect(done.filesPurged).toBe(1)
    } finally {
      await release()
    }
    expect((await pageRow(planted.pageId))?.purgeState).toBe('purged')
    expect(await leftovers(planted)).toEqual([])
  })
})

describe.skipIf(!available)('a page purge on a link table too large for one call', () => {
  it('goes on with the scan from where the last call stopped it, never from the beginning, and completes', async () => {
    const tag = Math.random().toString(36).slice(2, 8)
    // More rows in PageKeyword than one call reads, a row a page.
    await create(`many links ${tag}`, Array.from({ length: 12 }, (_, i) => `[[zqmany${tag}-${i}]]`).join(' '))
    const own = `zqlarge${tag}-link`
    const page = await create(`zqlarge${tag} title`, `links [[${own}]]`)
    await call('Mutation', 'deletePage', { pageId: page.pageId, expectedRevisionId: page.revisionId })

    const links = tableName('PageKeyword', suffix)
    proxy.rewriteRequest = (event, body) =>
      event.operation === 'Scan' && body.TableName === links ? { ...body, Limit: 1 } : undefined
    // Each call's clock runs out once it has read two pages of the scan: its budget, spent.
    const realNow = Date.now.bind(Date)
    let offset = 0
    let scans = 0
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
    proxy.onRequest = (event) => {
      if (event.operation === 'Scan' && event.table === links && (scans += 1) >= 2) offset = 3_600_000
    }
    const seen: { round: unknown; cursor: unknown }[] = []
    let finished: Purged | undefined
    try {
      for (let calls = 0; calls < 300 && !finished; calls += 1) {
        offset = 0
        scans = 0
        try {
          finished = await purge(page.pageId)
        } catch (error) {
          expect(String((error as Error).message)).toMatch(/^conflict: /)
          const row = (await pageRow(page.pageId))!
          expect(row.purgeState).toBe('purging')
          seen.push({ round: row.purgeRound, cursor: row.purgeScanCursor })
        }
      }
    } finally {
      clock.mockRestore()
      proxy.onRequest = undefined
      proxy.rewriteRequest = undefined
    }

    expect(finished).toBeDefined()
    const row = (await pageRow(page.pageId))!
    expect(row.purgeState).toBe('purged')
    expect(row.purgeScanCursor).toBeUndefined()
    expect(await statRow(own)).toBeUndefined()

    // Many calls, each with the cursor further on than the last left it: the round's scan was never begun again.
    const scanning = seen.filter((entry) => entry.round !== undefined && entry.cursor !== undefined)
    expect(scanning.length).toBeGreaterThan(2)
    for (let i = 1; i < seen.length; i += 1) {
      const [before, after] = [seen[i - 1]!, seen[i]!]
      if (after.round !== undefined && after.round === before.round && after.cursor !== undefined) {
        expect(after.cursor).not.toEqual(before.cursor)
      }
    }
    for (const round of new Set(scanning.map((entry) => entry.round))) {
      const cursors = scanning.filter((entry) => entry.round === round).map((entry) => entry.cursor)
      expect(new Set(cursors).size).toBe(cursors.length)
    }
  }, 120_000)
})
