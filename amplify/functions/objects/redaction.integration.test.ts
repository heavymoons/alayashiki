import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { MAX_REDACTION_TARGETS, WORKSPACE_ID } from '../../shared/constants'
import { activeCommentPk, workspacePageId } from '../../shared/keys'
import { hashApiKey } from '../../shared/token'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * Redacting past revisions and comments (#231), through the objects handler,
 * against a real DynamoDB.
 *
 * What the redaction promises is in its one transaction — an active
 * administrator, a key still valid, no transfer holding the workspace, and
 * every target as it was read — so these drive it the way a caller does and
 * read the tables afterwards: who is refused and with which word, what a
 * redacted revision and comment then say, what the page's counts and feed
 * position do, and what the audit row holds and does not.
 */
const suffix = `red${Date.now()}`
const available = await localAvailable()
const db = DynamoDBDocumentClient.from(localClient())
const env = tableEnvironment(suffix)

type Answer = Record<string, unknown>
type Handler = (event: unknown) => Promise<Answer>
let handler: Handler
let proxy: DdbProxy

const ADMIN = 'admin-redact'
const OTHER_ADMIN = 'admin-other'
const MEMBER = 'member-redact'
const BANNED = 'banned-redact'
const AGENT = { userArn: 'arn:aws:sts::111122223333:assumed-role/alayashiki-mcp/session' }

/** A signed-in person, or the MCP handler acting for a member with the key it authenticated. */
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

const query = (field: string, args: Record<string, unknown>, as?: As) => call('Query', field, args, as)
const mutate = (field: string, args: Record<string, unknown>, as?: As) => call('Mutation', field, args, as)

type Redacted = { pageId: string; redactedRevisionIds: string[]; redactedCommentSks: string[]; alreadyRedacted: number }
const redact = (args: Record<string, unknown>, as?: As) =>
  mutate('redactPageHistory', args, as) as unknown as Promise<Redacted>

/** The code a refusal reads as: the word before the colon. */
const refusedWith = async (pending: Promise<unknown>): Promise<string> => {
  try {
    await pending
  } catch (error) {
    return String((error as Error).message).split(':')[0]!
  }
  throw new Error('it was not refused')
}

const unique = (label: string) => `${label} ${Math.random().toString(36).slice(2, 8)}`

type Written = { pageId: string; revisionId: string }
const create = async (title: string, content = 'body', type = 'document') =>
  (await mutate('writePage', { title, content, type })) as unknown as Written
const edit = async (pageId: string, expectedRevisionId: string, content: string) =>
  (await mutate('writePage', { pageId, expectedRevisionId, content })) as unknown as Written
const comment = async (pageId: string, body: string) =>
  (await mutate('commentOnPage', { pageId, body })) as unknown as { commentSk: string }

/** A page with a past revision and a current one, written over it. */
const twoRevisions = async (label: string, before = 'a secret said once', after = 'what is true now') => {
  const created = await create(unique(label), before)
  const edited = await edit(created.pageId, created.revisionId, after)
  return { pageId: created.pageId, past: created.revisionId, current: edited.revisionId }
}

const pageRow = async (pageId: string) =>
  (await db.send(new GetCommand({ TableName: tableName('Page', suffix), Key: { workspaceId: WORKSPACE_ID, pageId }, ConsistentRead: true })))
    .Item as Record<string, unknown>

const revisionRow = async (pageId: string, revisionId: string) =>
  (
    await db.send(
      new GetCommand({
        TableName: tableName('PageRevision', suffix),
        Key: { workspacePageId: `${WORKSPACE_ID}#${pageId}`, revisionId },
        ConsistentRead: true,
      }),
    )
  ).Item as Record<string, unknown>

const commentRow = async (pageId: string, commentSk: string) =>
  (
    await db.send(
      new GetCommand({
        TableName: tableName('Comment', suffix),
        Key: { workspacePageId: `${WORKSPACE_ID}#${pageId}`, commentSk },
        ConsistentRead: true,
      }),
    )
  ).Item as Record<string, unknown>

const auditRows = async (pageId: string) =>
  ((await db.send(
    new QueryCommand({
      TableName: tableName('AuditEvent', suffix),
      KeyConditionExpression: 'workspaceId = :ws',
      ExpressionAttributeValues: { ':ws': WORKSPACE_ID },
      ConsistentRead: true,
    }),
  )).Items ?? []).filter((row) => row.objectId === pageId)

const putMember = (memberId: string, role: string, status = 'active') =>
  db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: { workspaceId: WORKSPACE_ID, memberId, cognitoSub: memberId, role, status, createdAt: 'now', updatedAt: 'now' },
    }),
  )

/** An API key row, as `createApiKey` writes one; the token's hash is what the MCP handler sends. */
const putKey = async (token: string, memberId: string, extra: Record<string, unknown> = {}) => {
  await db.send(
    new PutCommand({
      TableName: tableName('ApiKey', suffix),
      Item: {
        tokenHash: hashApiKey(token),
        keyId: `key-${token}`,
        workspaceId: WORKSPACE_ID,
        memberId,
        createdAt: '2026-01-01T00:00:00.000Z',
        ...extra,
      },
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

beforeAll(async () => {
  if (!available) return
  await createTables(localClient(), suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(env)
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  ;({ handler } = (await import('./handler')) as never)
  await putMember(ADMIN, 'admin')
  await putMember(OTHER_ADMIN, 'admin')
  await putMember(MEMBER, 'member')
  await putMember(BANNED, 'admin', 'banned')
  await db.send(
    new PutCommand({
      TableName: tableName('Workspace', suffix),
      Item: { workspaceId: WORKSPACE_ID, adminCount: 3, treeVersion: 0, createdAt: 'now' },
    }),
  )
}, 120_000)

afterEach(() => {
  if (proxy) proxy.onRequest = undefined
})

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await dropTables(localClient(), suffix)
})

describe.skipIf(!available)('an administrator redacts a past revision and comments', () => {
  it('empties the revision, keeps who and when, and leaves the current body and its keywords alone', async () => {
    const created = await create(unique('redact revision'), 'first body [[alpha-redact]]')
    const edited = await edit(created.pageId, created.revisionId, 'second body [[beta-redact]]')
    const before = await pageRow(created.pageId)

    const done = await redact({ pageId: created.pageId, revisionIds: [created.revisionId] })
    expect(done).toEqual({
      pageId: created.pageId,
      redactedRevisionIds: [created.revisionId],
      redactedCommentSks: [],
      alreadyRedacted: 0,
    })

    const row = await revisionRow(created.pageId, created.revisionId)
    expect(row).toMatchObject({ content: '', title: '', contentBytes: 0, redactedByActorId: ADMIN, createdByActorId: ADMIN })
    expect(typeof row.redactedAt).toBe('string')
    // Its place in the history stays.
    expect(row.createdAt).toBeTruthy()
    expect(row.type).toBe('document')

    // Opened, it says it was redacted and has nothing in it.
    const opened = await query('readPage', { pageId: created.pageId, revisionId: created.revisionId })
    expect(opened).toMatchObject({ content: '', contentBytes: 0, redactedAt: row.redactedAt })
    // The current body is untouched, and is not marked.
    const current = await query('readPage', { pageId: created.pageId })
    expect(current).toMatchObject({ content: 'second body [[beta-redact]]', currentRevisionId: edited.revisionId })
    expect(current.redactedAt ?? null).toBeNull()

    // The history says who and when, and no longer what.
    const history = (await query('pageHistory', { pageId: created.pageId })) as unknown as {
      entries: { entry: string; revisionId?: string; title?: string; contentBytes?: number; redactedAt?: string; redactedByActorId?: string }[]
    }
    const entry = history.entries.find((item) => item.revisionId === created.revisionId)
    expect(entry).toMatchObject({ entry: 'revision', title: '', contentBytes: 0, redactedByActorId: ADMIN, redactedAt: row.redactedAt })
    expect(history.entries.find((item) => item.revisionId === edited.revisionId)?.redactedAt ?? null).toBeNull()

    // The keyword rows are the current revision's, and stay as they were.
    const after = await pageRow(created.pageId)
    expect(after.keywords).toEqual(before.keywords)
    expect(after.currentRevisionId).toBe(edited.revisionId)
    const linking = (await query('pagesLinking', { keyword: 'beta-redact' })) as unknown as { pages: { pageId: string }[] }
    expect(linking.pages.map((page) => page.pageId)).toContain(created.pageId)
  })

  it('redacts an active and a hidden comment, takes the active one out of the count, and refuses to show either again', async () => {
    const page = await twoRevisions('redact comments')
    const active = await comment(page.pageId, 'an active secret')
    const hidden = await comment(page.pageId, 'a hidden secret')
    await mutate('setCommentStatus', { pageId: page.pageId, commentSks: [hidden.commentSk], status: 'inactive' })
    const before = await pageRow(page.pageId)

    const done = await redact({ pageId: page.pageId, commentSks: [active.commentSk, hidden.commentSk] })
    expect(done.redactedCommentSks.sort()).toEqual([active.commentSk, hidden.commentSk].sort())

    for (const sk of [active.commentSk, hidden.commentSk]) {
      const row = await commentRow(page.pageId, sk)
      expect(row).toMatchObject({ body: '', status: 'inactive', redactedByActorId: ADMIN })
      expect(row).not.toHaveProperty('activeCommentPk')
    }
    const after = await pageRow(page.pageId)
    expect(Number(after.activeCommentCount)).toBe(Number(before.activeCommentCount) - 1)
    expect(after.commentCount).toBe(before.commentCount)

    // Not on the page, and not to be brought back onto it.
    const opened = (await query('readPage', { pageId: page.pageId })) as unknown as { activeComments: { commentSk: string }[] }
    expect(opened.activeComments.map((item) => item.commentSk)).not.toContain(active.commentSk)
    expect(
      await refusedWith(mutate('setCommentStatus', { pageId: page.pageId, commentSks: [active.commentSk], status: 'active' })),
    ).toBe('invalid')
    const history = (await query('pageHistory', { pageId: page.pageId })) as unknown as {
      entries: { commentSk?: string; body?: string; redactedAt?: string; redactedByActorId?: string }[]
    }
    const entry = history.entries.find((item) => item.commentSk === active.commentSk)
    expect(entry).toMatchObject({ body: '', redactedByActorId: ADMIN })
    expect(entry?.redactedAt).toBeTruthy()
  })

  it('counts a target named twice once', async () => {
    const page = await twoRevisions('redact duplicates')
    const done = await redact({ pageId: page.pageId, revisionIds: [page.past, page.past] })
    expect(done.redactedRevisionIds).toEqual([page.past])
  })

  it('is safe to send again: what is already redacted is counted, and nothing is written', async () => {
    const page = await twoRevisions('redact again')
    const said = await comment(page.pageId, 'once')
    await redact({ pageId: page.pageId, revisionIds: [page.past], commentSks: [said.commentSk] })
    const before = await pageRow(page.pageId)
    const audits = (await auditRows(page.pageId)).length

    const again = await redact({ pageId: page.pageId, revisionIds: [page.past], commentSks: [said.commentSk] })
    expect(again).toEqual({ pageId: page.pageId, redactedRevisionIds: [], redactedCommentSks: [], alreadyRedacted: 2 })
    const after = await pageRow(page.pageId)
    expect(after.writeCount).toBe(before.writeCount)
    expect(after.updatedAt).toBe(before.updatedAt)
    expect(await auditRows(page.pageId)).toHaveLength(audits)
  })

  it('moves the page up the feed, so a reader keeping up hears that its history changed', async () => {
    const page = await twoRevisions('redact feed')
    const recent = (await query('listDerivedPages', { list: 'recent', limit: 1 })) as unknown as { since: string }
    const before = await pageRow(page.pageId)

    await redact({ pageId: page.pageId, revisionIds: [page.past] })

    const after = await pageRow(page.pageId)
    expect(String(after.wsUpdatedSk) > String(before.wsUpdatedSk)).toBe(true)
    expect(Number(after.writeCount)).toBe(Number(before.writeCount) + 1)
    const changes = (await query('listPageChanges', { since: recent.since })) as unknown as { items: { pageId: string }[] }
    expect(changes.items.map((item) => item.pageId)).toContain(page.pageId)
  })

  /**
   * Straight after a redaction, with the indexes and the eventually consistent
   * reads a moment behind. DynamoDB Local's are not, so the lag is made: every
   * read that is not strong is sent to a shadow partition holding the rows as
   * they were before, and only a strong read sees the table as it is.
   */
  it('shows nothing it removed while an index is still behind', async () => {
    const page = await twoRevisions('redact lag')
    const said = await comment(page.pageId, 'the secret comment')
    const shadowId = `shadow-${page.pageId}`
    const real = { partition: workspacePageId(WORKSPACE_ID, page.pageId), active: activeCommentPk(WORKSPACE_ID, page.pageId) }
    const shadow = { partition: workspacePageId(WORKSPACE_ID, shadowId), active: activeCommentPk(WORKSPACE_ID, shadowId) }
    const oldRevision = await revisionRow(page.pageId, page.past)
    const oldComment = await commentRow(page.pageId, said.commentSk)
    await db.send(new PutCommand({ TableName: tableName('PageRevision', suffix), Item: { ...oldRevision, workspacePageId: shadow.partition } }))
    await db.send(
      new PutCommand({
        TableName: tableName('Comment', suffix),
        Item: { ...oldComment, workspacePageId: shadow.partition, activeCommentPk: shadow.active },
      }),
    )

    await redact({ pageId: page.pageId, revisionIds: [page.past], commentSks: [said.commentSk] })

    let behind = 0
    proxy.rewriteRequest = (event, body) => {
      if (event.operation !== 'Query' || event.consistentRead === true) return undefined
      const values = body.ExpressionAttributeValues as Record<string, { S?: string }> | undefined
      if (!values) return undefined
      const swapped = Object.fromEntries(
        Object.entries(values).map(([name, value]) => [
          name,
          value.S === real.partition ? { S: shadow.partition } : value.S === real.active ? { S: shadow.active } : value,
        ]),
      )
      if (JSON.stringify(swapped) === JSON.stringify(values)) return undefined
      behind += 1
      return { ...body, ExpressionAttributeValues: swapped }
    }
    try {
      const history = (await query('pageHistory', { pageId: page.pageId })) as unknown as {
        entries: { entry: string; revisionId?: string; commentSk?: string; title?: string; body?: string; redactedAt?: string }[]
      }
      const opened = await query('readPage', { pageId: page.pageId })
      // The lag was there to be shown: the index was read, and answered from before.
      expect(behind).toBeGreaterThan(0)

      const past = history.entries.find((entry) => entry.revisionId === page.past)!
      expect(past).toMatchObject({ title: '', contentBytes: 0 })
      expect(past.redactedAt).toBeDefined()
      const thread = history.entries.find((entry) => entry.commentSk === said.commentSk)!
      expect(thread).toMatchObject({ body: '', status: 'inactive' })
      for (const answer of [history, opened]) expect(JSON.stringify(answer)).not.toContain('the secret comment')
    } finally {
      proxy.rewriteRequest = undefined
    }
  })

  // `get_updates` reads `wsUpdatedSk > since`. A redaction in the page's own
  // millisecond, or with the clock stepped back, would keep its key if it kept
  // the page's time, and a reader whose cursor is that row would miss it.
  it.each([
    ['in the same millisecond as the last write', (updatedAt: string) => updatedAt],
    ['with the clock stepped back', (updatedAt: string) => new Date(Date.parse(updatedAt) - 60_000).toISOString()],
  ])('is heard by a reader at the page itself, %s', async (_name, clockOf) => {
    const page = await twoRevisions('redact clock')
    // The page is the newest row, so `since` is its own key.
    const recent = (await query('listDerivedPages', { list: 'recent', limit: 1 })) as unknown as {
      since: string
      pages: { pageId: string }[]
    }
    expect(recent.pages[0]!.pageId).toBe(page.pageId)
    const before = await pageRow(page.pageId)

    const { redactPageHistory } = await import('../shared/pages')
    await redactPageHistory(db, {
      pageId: page.pageId,
      revisionIds: [page.past],
      actorId: ADMIN,
      caller: { via: 'session' },
      now: clockOf(String(before.updatedAt)),
    })

    const after = await pageRow(page.pageId)
    expect(after.updatedAt).toBe(new Date(Date.parse(String(before.updatedAt)) + 1).toISOString())
    expect(String(after.wsUpdatedSk) > String(before.wsUpdatedSk)).toBe(true)
    const changes = (await query('listPageChanges', { since: recent.since })) as unknown as { items: { pageId: string }[] }
    expect(changes.items.map((item) => item.pageId)).toContain(page.pageId)
  })

  it('leaves an audit row of who, which page and how many — and no body, title or key', async () => {
    const page = await twoRevisions('redact audit', 'the words to take out', 'kept')
    const said = await comment(page.pageId, 'the comment to take out')
    const hash = await putKey('alk_audit', ADMIN)

    await redact({ pageId: page.pageId, revisionIds: [page.past], commentSks: [said.commentSk] }, { agent: ADMIN, key: hash })

    const rows = await auditRows(page.pageId)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ action: 'redact', actorId: ADMIN, objectId: page.pageId, note: 'redacted 1 past revision and 1 comment' })
    const written = JSON.stringify(rows[0])
    for (const secret of ['the words to take out', 'the comment to take out', 'redact audit', hash]) {
      expect(written).not.toContain(secret)
    }
  })

  it('redacts a past revision of a deleted page, and moves no listing key of it', async () => {
    const page = await twoRevisions('redact deleted')
    const deleted = (await mutate('deletePage', { pageId: page.pageId, expectedRevisionId: page.current })) as unknown as {
      revisionId: string
    }
    const done = await redact({ pageId: page.pageId, revisionIds: [page.past, page.current] })
    expect(done.redactedRevisionIds.sort()).toEqual([page.past, page.current].sort())
    const row = await pageRow(page.pageId)
    expect(row).not.toHaveProperty('typeStatusSk')
    // The tombstone is current, and is refused like any current revision.
    expect(await refusedWith(redact({ pageId: page.pageId, revisionIds: [deleted.revisionId] }))).toBe('invalid')
  })
})

describe.skipIf(!available)('what a redaction refuses', () => {
  it('refuses the current revision, and writes nothing', async () => {
    const page = await twoRevisions('refuse current')
    const before = await pageRow(page.pageId)
    expect(await refusedWith(redact({ pageId: page.pageId, revisionIds: [page.past, page.current] }))).toBe('invalid')
    await expect(redact({ pageId: page.pageId, revisionIds: [page.current] })).rejects.toThrow(/edit the page first/)
    expect((await revisionRow(page.pageId, page.past)).content).toBe('a secret said once')
    expect((await pageRow(page.pageId)).writeCount).toBe(before.writeCount)
  })

  it('refuses an event, a revision or comment the page does not have, and another page\'s revision', async () => {
    const page = await twoRevisions('refuse unknown', 'x', 'y')
    const other = await twoRevisions('refuse other', 'x', 'y')
    await mutate('setPageStatus', { pageId: page.pageId, status: 'inactive' })
    const history = (await query('pageHistory', { pageId: page.pageId })) as unknown as {
      entries: { entry: string; commentSk?: string }[]
    }
    const event = history.entries.find((entry) => entry.entry === 'event')!
    expect(await refusedWith(redact({ pageId: page.pageId, commentSks: [event.commentSk] }))).toBe('invalid')
    expect(await refusedWith(redact({ pageId: page.pageId, revisionIds: ['no-such-revision'] }))).toBe('notFound')
    expect(await refusedWith(redact({ pageId: page.pageId, commentSks: ['2026-01-01T00:00:00.000Z#none'] }))).toBe('notFound')
    expect(await refusedWith(redact({ pageId: page.pageId, revisionIds: [other.past] }))).toBe('notFound')
    expect(await refusedWith(redact({ pageId: 'no-such-page', revisionIds: [page.past] }))).toBe('notFound')
    expect((await revisionRow(other.pageId, other.past)).content).toBe('x')
  })

  it(`refuses naming more than ${MAX_REDACTION_TARGETS} together, and naming none`, async () => {
    const page = await twoRevisions('refuse many')
    const many = Array.from({ length: MAX_REDACTION_TARGETS + 1 }, (_, index) => `r-${index}`)
    expect(await refusedWith(redact({ pageId: page.pageId, revisionIds: many }))).toBe('invalid')
    expect(await refusedWith(redact({ pageId: page.pageId }))).toBe('invalid')
  })

  it('refuses a member who is not an administrator, signed in or through their own key', async () => {
    const page = await twoRevisions('refuse member')
    expect(await refusedWith(redact({ pageId: page.pageId, revisionIds: [page.past] }, { person: MEMBER }))).toBe('forbidden')
    const hash = await putKey('alk_member', MEMBER)
    expect(await refusedWith(redact({ pageId: page.pageId, revisionIds: [page.past] }, { agent: MEMBER, key: hash }))).toBe(
      'forbidden',
    )
    expect((await revisionRow(page.pageId, page.past)).redactedAt).toBeUndefined()
  })

  it('refuses a banned administrator', async () => {
    const page = await twoRevisions('refuse banned')
    await expect(redact({ pageId: page.pageId, revisionIds: [page.past] }, { person: BANNED })).rejects.toThrow(
      /not an active member/,
    )
    expect((await revisionRow(page.pageId, page.past)).redactedAt).toBeUndefined()
  })

  it('refuses an administrator demoted between the look and the write, in the transaction', async () => {
    const page = await twoRevisions('refuse demoted')
    await putMember('admin-demoted', 'admin')
    proxy.onRequest = async (event) => {
      if (event.operation !== 'TransactWriteItems') return
      if (!event.transactTables?.includes(tableName('Member', suffix))) return
      proxy.onRequest = undefined
      await putMember('admin-demoted', 'member')
    }
    expect(await refusedWith(redact({ pageId: page.pageId, revisionIds: [page.past] }, { person: 'admin-demoted' }))).toBe(
      'forbidden',
    )
    expect((await revisionRow(page.pageId, page.past)).redactedAt).toBeUndefined()
  })

  it('takes an administrator\'s valid key, and refuses one revoked, expired, another member\'s or unknown — alike', async () => {
    const page = await twoRevisions('keys')
    const valid = await putKey('alk_valid', ADMIN, { expiresAt: '2999-01-01T00:00:00.000Z' })
    const revoked = await putKey('alk_revoked', ADMIN, { revokedAt: '2026-01-02T00:00:00.000Z' })
    const expired = await putKey('alk_expired', ADMIN, { expiresAt: '2026-01-02T00:00:00.000Z' })
    const foreign = await putKey('alk_foreign', OTHER_ADMIN)
    const unknown = hashApiKey('alk_never_issued')

    for (const key of [revoked, expired, foreign, unknown]) {
      const refusal = redact({ pageId: page.pageId, revisionIds: [page.past] }, { agent: ADMIN, key })
      await expect(refusal).rejects.toThrow(/^forbidden: the API key is no longer valid$/)
    }
    // An agent that names no key is not trusted either.
    expect(await refusedWith(redact({ pageId: page.pageId, revisionIds: [page.past] }, { agent: ADMIN }))).toBe('forbidden')
    expect((await revisionRow(page.pageId, page.past)).redactedAt).toBeUndefined()

    const done = await redact({ pageId: page.pageId, revisionIds: [page.past] }, { agent: ADMIN, key: valid })
    expect(done.redactedRevisionIds).toEqual([page.past])
  })

  it('refuses a key revoked between the look and the write, in the transaction', async () => {
    const page = await twoRevisions('key revoked racing')
    const hash = await putKey('alk_racing', ADMIN)
    proxy.onRequest = async (event) => {
      if (event.operation !== 'TransactWriteItems') return
      if (!event.transactTables?.includes(tableName('ApiKey', suffix))) return
      proxy.onRequest = undefined
      await putKey('alk_racing', ADMIN, { revokedAt: new Date().toISOString() })
    }
    expect(await refusedWith(redact({ pageId: page.pageId, revisionIds: [page.past] }, { agent: ADMIN, key: hash }))).toBe(
      'forbidden',
    )
    expect((await revisionRow(page.pageId, page.past)).redactedAt).toBeUndefined()
  })

  it('refuses while an export or an import holds the workspace', async () => {
    const page = await twoRevisions('refuse transfer')
    try {
      await setWorkspace('SET transferId = :id, transferKind = :kind, transferPhase = :phase, transferSince = :at', {
        ':id': 'export-1',
        ':kind': 'export',
        ':phase': 'exported',
        ':at': '2026-01-01T00:00:00.000Z',
      })
      await expect(redact({ pageId: page.pageId, revisionIds: [page.past] })).rejects.toThrow(/^conflict: export export-1 holds/)
      await setWorkspace('SET transferId = :id, transferKind = :kind, transferPhase = :phase', {
        ':id': 'import-1',
        ':kind': 'import',
        ':phase': 'restoring',
      })
      expect(await refusedWith(redact({ pageId: page.pageId, revisionIds: [page.past] }))).toBe('importing')
    } finally {
      await setWorkspace('REMOVE transferId, transferKind, transferPhase, transferSince')
    }
    expect((await revisionRow(page.pageId, page.past)).redactedAt).toBeUndefined()
    // Released, it goes through.
    expect((await redact({ pageId: page.pageId, revisionIds: [page.past] })).redactedRevisionIds).toEqual([page.past])
  })
})

describe.skipIf(!available)('a redaction beside other writes', () => {
  it('lands beside an edit made while it was on its way, and leaves the edit current', async () => {
    const page = await twoRevisions('racing edit')
    const raced: { edit?: Written } = {}
    proxy.onRequest = async (event) => {
      if (event.operation !== 'TransactWriteItems') return
      if (!event.transactTables?.includes(tableName('AuditEvent', suffix))) return
      proxy.onRequest = undefined
      raced.edit = await edit(page.pageId, page.current, 'written while the redaction was on its way')
    }
    const done = await redact({ pageId: page.pageId, revisionIds: [page.past] })
    expect(raced.edit).toBeDefined()
    expect(done.redactedRevisionIds).toEqual([page.past])
    const row = await pageRow(page.pageId)
    expect(row.currentRevisionId).toBe(raced.edit?.revisionId)
    expect((await revisionRow(page.pageId, page.current)).content).toBe('what is true now')
  })

  it('counts a comment hidden while it was on its way once', async () => {
    const page = await twoRevisions('racing hide')
    const said = await comment(page.pageId, 'hidden while racing')
    const before = await pageRow(page.pageId)
    proxy.onRequest = async (event) => {
      if (event.operation !== 'TransactWriteItems') return
      if (!event.transactTables?.includes(tableName('AuditEvent', suffix))) return
      proxy.onRequest = undefined
      await mutate('setCommentStatus', { pageId: page.pageId, commentSks: [said.commentSk], status: 'inactive' })
    }
    const done = await redact({ pageId: page.pageId, commentSks: [said.commentSk] })
    expect(done.redactedCommentSks).toEqual([said.commentSk])
    const after = await pageRow(page.pageId)
    // Down by one for the hide, and not again for the redaction that followed it.
    expect(Number(after.activeCommentCount)).toBe(Number(before.activeCommentCount) - 1)
    expect((await commentRow(page.pageId, said.commentSk)).body).toBe('')
  })
})
