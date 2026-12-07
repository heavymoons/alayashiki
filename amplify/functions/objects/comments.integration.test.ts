import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * `readComments` (#334), through the objects handler, against a real
 * DynamoDB: one comment by the `commentId` a comment event carries, and a
 * page's comments alone, paged — what is listed, what is left out, and how a
 * hidden, redacted or deleted page's comment reads.
 */
const suffix = `cmt${Date.now()}`
const available = await localAvailable()
const db = DynamoDBDocumentClient.from(localClient())
const env = tableEnvironment(suffix)

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler
let proxy: DdbProxy

const MEMBER = 'member-comments'
const ADMIN = 'admin-comments'
const AGENT = { userArn: 'arn:aws:sts::111122223333:assumed-role/alayashiki-mcp/session' }

const call = (typeName: 'Query' | 'Mutation', fieldName: string, args: Record<string, unknown>) =>
  handler({
    typeName,
    fieldName,
    arguments: { ...args, actorId: MEMBER, agent: 'test-agent' },
    identity: AGENT,
    source: null,
    request: { headers: {} },
    prev: null,
  })

const mutate = (field: string, args: Record<string, unknown>) => call('Mutation', field, args)

type Entry = {
  commentId: string
  commentSk: string
  body: string
  status: string
  postedWithRevisionId?: string | null
  hiddenAt?: string | null
  redactedAt?: string | null
}
type Listed = { pageId: string; comments: Entry[]; cursor?: string | null; deletedAt?: string | null }
const comments = (args: Record<string, unknown>) => call('Query', 'readComments', args) as unknown as Promise<Listed>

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

type Written = { pageId: string; revisionId: string; commentId?: string; commentSk?: string }
const create = async (title: string) => (await mutate('writePage', { title, content: 'body' })) as unknown as Written
type Posted = { commentId: string; commentSk: string }
const post = async (pageId: string, body: string, status?: string) =>
  (await mutate('commentOnPage', { pageId, body, ...(status ? { status } : {}) })) as unknown as Posted

/** Every comment a listing gives, following its cursor to the end. */
const all = async (args: Record<string, unknown>): Promise<{ bodies: string[]; calls: number }> => {
  const bodies: string[] = []
  let cursor: string | undefined
  let calls = 0
  do {
    const page = await comments({ ...args, ...(cursor ? { cursor } : {}) })
    bodies.push(...page.comments.map((entry) => entry.body))
    cursor = page.cursor ?? undefined
    calls += 1
  } while (cursor && calls < 50)
  return { bodies, calls }
}

beforeAll(async () => {
  if (!available) return
  await createTables(localClient(), suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(env)
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  ;({ handler } = (await import('./handler')) as never)
  for (const [memberId, role] of [
    [MEMBER, 'member'],
    [ADMIN, 'admin'],
  ]) {
    await db.send(
      new PutCommand({
        TableName: tableName('Member', suffix),
        Item: { workspaceId: WORKSPACE_ID, memberId, role, status: 'active', createdAt: 'now', updatedAt: 'now' },
      }),
    )
  }
  await db.send(
    new PutCommand({
      TableName: tableName('Workspace', suffix),
      Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now' },
    }),
  )
}, 120_000)

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await dropTables(localClient(), suffix)
})

describe.skipIf(!available)('one comment, by the id a comment event carries', () => {
  it('is that comment, read the moment it was posted, and nothing of the page around it', async () => {
    const page = await create(unique('one'))
    await post(page.pageId, 'first')
    const asked = await post(page.pageId, 'the one asked for')
    await post(page.pageId, 'third')

    const read = await comments({ pageId: page.pageId, commentId: asked.commentId })
    expect(read.pageId).toBe(page.pageId)
    expect(read.comments).toHaveLength(1)
    expect(read.comments[0]).toMatchObject({
      commentId: asked.commentId,
      commentSk: asked.commentSk,
      body: 'the one asked for',
      status: 'active',
    })
    expect(read.cursor ?? undefined).toBeUndefined()
    expect(read).not.toHaveProperty('content')
  })

  it('is the comment a write posted, with the revision it came with', async () => {
    const page = await create(unique('posted with'))
    const edited = (await mutate('writePage', {
      pageId: page.pageId,
      expectedRevisionId: page.revisionId,
      content: 'second',
      comment: 'why it changed',
    })) as unknown as Written
    const read = await comments({ pageId: page.pageId, commentId: edited.commentId })
    expect(read.comments[0]).toMatchObject({ body: 'why it changed', postedWithRevisionId: edited.revisionId })
  })

  it('is a hidden comment too, with its status, and shows again as active', async () => {
    const page = await create(unique('hidden one'))
    const said = await post(page.pageId, 'settled')
    await mutate('setCommentStatus', { pageId: page.pageId, commentSks: [said.commentSk], status: 'inactive' })
    const hidden = await comments({ pageId: page.pageId, commentId: said.commentId })
    expect(hidden.comments[0]).toMatchObject({ body: 'settled', status: 'inactive' })
    expect(hidden.comments[0]!.hiddenAt).toEqual(expect.any(String))

    await mutate('setCommentStatus', { pageId: page.pageId, commentSks: [said.commentSk], status: 'active' })
    expect((await comments({ pageId: page.pageId, commentId: said.commentId })).comments[0]!.status).toBe('active')
  })

  it("refuses an id that is not this page's comment, an event's id, and a cursor beside an id", async () => {
    const page = await create(unique('refusals'))
    const other = await create(unique('elsewhere'))
    const said = await post(other.pageId, 'on the other page')
    expect(await refusedWith(comments({ pageId: page.pageId, commentId: said.commentId }))).toBe('notFound')
    expect(await refusedWith(comments({ pageId: page.pageId, commentId: ' ' }))).toBe('invalid')

    await post(page.pageId, 'closing', 'inactive')
    const history = (await call('Query', 'pageHistory', { pageId: page.pageId })) as unknown as {
      entries: { entry: string; commentId?: string }[]
    }
    const event = history.entries.find((entry) => entry.entry === 'event')!
    expect(await refusedWith(comments({ pageId: page.pageId, commentId: event.commentId }))).toBe('invalid')

    const listed = await comments({ pageId: page.pageId, limit: 1 })
    expect(await refusedWith(comments({ pageId: page.pageId, commentId: said.commentId, cursor: listed.cursor ?? 'x' }))).toBe(
      'invalid',
    )
    expect(await refusedWith(comments({ pageId: '00000000-0000-4000-8000-000000000000' }))).toBe('notFound')
  })
})

describe.skipIf(!available)("a page's comments, paged", () => {
  it('are the active ones in order, a few at a time, with no status change among them', async () => {
    const page = await create(unique('paged'))
    const said: Posted[] = []
    for (let n = 1; n <= 5; n += 1) said.push(await post(page.pageId, `note ${n}`))
    // A status change is an event in the same partition, not a comment.
    await mutate('setPageStatus', { pageId: page.pageId, status: 'inactive' })
    await mutate('setCommentStatus', { pageId: page.pageId, commentSks: [said[1]!.commentSk], status: 'inactive' })

    const listed = await all({ pageId: page.pageId, limit: 2 })
    expect(listed.bodies).toEqual(['note 1', 'note 3', 'note 4', 'note 5'])
    expect(listed.calls).toBeGreaterThan(1)

    const newest = await all({ pageId: page.pageId, limit: 3, newestFirst: true })
    expect(newest.bodies).toEqual(['note 5', 'note 4', 'note 3', 'note 1'])
  })

  it('include the hidden ones when asked, with their status, and still no status change', async () => {
    const page = await create(unique('with hidden'))
    const said: Posted[] = []
    for (let n = 1; n <= 4; n += 1) said.push(await post(page.pageId, `note ${n}`, n === 2 ? 'inactive' : undefined))
    await mutate('setCommentStatus', { pageId: page.pageId, commentSks: [said[2]!.commentSk], status: 'inactive' })

    const listed = await all({ pageId: page.pageId, includeHidden: true, limit: 1 })
    expect(listed.bodies).toEqual(['note 1', 'note 2', 'note 3', 'note 4'])
    const once = await comments({ pageId: page.pageId, includeHidden: true })
    expect(once.comments.map((entry) => entry.status)).toEqual(['active', 'active', 'inactive', 'active'])
    expect(once.cursor ?? undefined).toBeUndefined()
  })

  it('refuse a cursor given for another page, another order or another includeHidden', async () => {
    const page = await create(unique('cursor'))
    const other = await create(unique('cursor other'))
    for (let n = 1; n <= 3; n += 1) await post(page.pageId, `note ${n}`)
    const first = await comments({ pageId: page.pageId, limit: 1 })
    expect(first.cursor).toEqual(expect.any(String))
    expect(await refusedWith(comments({ pageId: other.pageId, cursor: first.cursor }))).toBe('invalid')
    expect(await refusedWith(comments({ pageId: page.pageId, cursor: first.cursor, newestFirst: true }))).toBe('invalid')
    expect(await refusedWith(comments({ pageId: page.pageId, cursor: first.cursor, includeHidden: true }))).toBe('invalid')
    expect(await refusedWith(comments({ pageId: page.pageId, cursor: 'not a cursor' }))).toBe('invalid')
  })

  it('name the page by title or issue number as every page field does', async () => {
    const title = unique('by title')
    const page = await create(title)
    await post(page.pageId, 'hello')
    expect((await comments({ title })).comments.map((entry) => entry.body)).toEqual(['hello'])
  })
})

describe.skipIf(!available)('a redacted comment, and a deleted page', () => {
  it('reads as redacted — no body — by id and with the hidden ones, and is not among the active', async () => {
    const page = await create(unique('redacted'))
    const kept = await post(page.pageId, 'kept')
    const removed = await post(page.pageId, 'the words to take out')
    const { redactPageHistory } = await import('../shared/pages')
    await redactPageHistory(db, {
      pageId: page.pageId,
      commentSks: [removed.commentSk],
      actorId: ADMIN,
      caller: { via: 'session' },
    })

    const one = await comments({ pageId: page.pageId, commentId: removed.commentId })
    expect(one.comments[0]).toMatchObject({ body: '', status: 'inactive' })
    expect(one.comments[0]!.redactedAt).toEqual(expect.any(String))

    const withHidden = await comments({ pageId: page.pageId, includeHidden: true })
    expect(withHidden.comments.map((entry) => entry.body)).toEqual(['kept', ''])
    expect(JSON.stringify(withHidden)).not.toContain('the words to take out')

    const active = await comments({ pageId: page.pageId })
    expect(active.comments.map((entry) => entry.commentId)).toEqual([kept.commentId])
  })

  it("are a deleted page's comments, read by pageId, saying when it was deleted", async () => {
    const page = await create(unique('deleted'))
    const said = await post(page.pageId, 'before it went')
    await mutate('deletePage', { pageId: page.pageId, expectedRevisionId: page.revisionId })
    const read = await comments({ pageId: page.pageId, commentId: said.commentId })
    expect(read.comments[0]!.body).toBe('before it went')
    expect(read.deletedAt).toEqual(expect.any(String))
  })
})
