import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import type { QueryCommandInput } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  COMMENTS_SINCE_BODY_DEADLINE_MS,
  DRIVE_PAGE_SIZE,
  INVOKE_PAYLOAD_LIMIT_BYTES,
  MAX_COMMENT_BYTES,
  PAGE_READ_BUDGET_BYTES,
  WORKSPACE_ID,
} from '../../shared/constants'
import { PAGE_FIELDS_CARRYING_LATELY } from '../../shared/decisions'
import { activeCommentPk, workspacePageId } from '../../shared/keys'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The page fields, through the objects handler, against a real DynamoDB.
 *
 * These are what #123 §8-2 asks to be shown working end to end: that every
 * revision of a body edited with no comment on the way can be found and
 * opened, that a hidden comment is still readable and comes back with its
 * counts, and — in `seeds.integration.test.ts` — that seeding finishes from
 * where it stopped. Around them, each field's ordinary answer and the
 * refusals a caller is most likely to meet, read as a caller reads them: the
 * word before the colon.
 */
const suffix = `pgf${Date.now()}`
const available = await localAvailable()
const db = DynamoDBDocumentClient.from(localClient())
const env = tableEnvironment(suffix)

type Answer = Record<string, unknown> & { lately?: { readWith: string; recent: { pageId: string }[] } }
type Handler = (event: unknown) => Promise<Answer>
let handler: Handler
let proxy: DdbProxy

const member = 'member-pages'
const AGENT = { userArn: 'arn:aws:sts::111122223333:assumed-role/alayashiki-mcp/session' }
const PERSON = { sub: member }

const call = (
  typeName: 'Query' | 'Mutation',
  fieldName: string,
  args: Record<string, unknown>,
  how: { as?: 'agent' | 'person'; actor?: string } = {},
) =>
  handler({
    typeName,
    fieldName,
    arguments: how.as === 'person' ? args : { ...args, actorId: how.actor ?? member, agent: 'test-agent' },
    identity: how.as === 'person' ? PERSON : AGENT,
    source: null,
    request: { headers: {} },
    prev: null,
  })

const query = (field: string, args: Record<string, unknown>) => call('Query', field, args)
const mutate = (field: string, args: Record<string, unknown>) => call('Mutation', field, args)

/** The code a refusal reads as: the word before the colon. */
const refusedWith = async (pending: Promise<unknown>): Promise<string> => {
  try {
    await pending
  } catch (error) {
    return String((error as Error).message).split(':')[0]!
  }
  throw new Error('it was not refused')
}

const ROOM_MS = '30000'
/**
 * For a test of a deadline: a held-up step takes fifteen seconds, and the
 * answer has to come in ten. What that proves is that the deadline decided,
 * not the step. The room between the deadline and the bound is for the rest of
 * the call, which in a full run waits whenever another file is creating tables
 * (#194).
 */
const HELD_UP_MS = 15_000
const ANSWERED_WITHIN_MS = 10_000
/** For a test whose subject is the count's own deadline: the one a deployment has. */
const atTheDeployedDeadline = () => {
  process.env.COMMENTS_SINCE_BODY_DEADLINE_MS_OVERRIDE = String(COMMENTS_SINCE_BODY_DEADLINE_MS)
}

const unique = (label: string) => `${label} ${Math.random().toString(36).slice(2, 8)}`

type Written = { pageId: string; revisionId: string; issueNumber?: number }
const create = async (title: string, content = 'body', type = 'document') =>
  (await mutate('writePage', { title, content, type })) as unknown as Written

beforeAll(async () => {
  if (!available) return
  await createTables(localClient(), suffix)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  useLocalEnvironment(env)
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  // Room for a shared, loaded DynamoDB Local; the tests of the deadline itself set the deployed one (#178).
  process.env.COMMENTS_SINCE_BODY_DEADLINE_MS_OVERRIDE = ROOM_MS
  ;({ handler } = (await import('./handler')) as never)
  await db.send(
    new PutCommand({
      TableName: tableName('Member', suffix),
      Item: { workspaceId: WORKSPACE_ID, memberId: member, role: 'member', status: 'active', createdAt: 'now', updatedAt: 'now' },
    }),
  )
  await db.send(
    new PutCommand({
      TableName: tableName('Workspace', suffix),
      Item: { workspaceId: WORKSPACE_ID, adminCount: 1, treeVersion: 0, createdAt: 'now' },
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

describe.skipIf(!available)('every revision can be found and opened (#123 §8-2)', () => {
  it('lists all four revisions of a body edited three times, and opens each one', async () => {
    const title = unique('history')
    const bodies = ['first body', 'second body', 'third body', 'fourth body']
    const created = await create(title, bodies[0])
    const ids = [created.revisionId]
    for (const body of bodies.slice(1)) {
      const edited = (await mutate('writePage', {
        pageId: created.pageId,
        expectedRevisionId: ids[ids.length - 1],
        content: body,
      })) as unknown as Written
      ids.push(edited.revisionId)
    }

    const history = (await query('pageHistory', { title })) as unknown as {
      entries: { entry: string; revisionId?: string; content?: string }[]
      cursor?: string
    }
    const revisions = history.entries.filter((entry) => entry.entry === 'revision')
    expect(revisions.map((entry) => entry.revisionId)).toEqual(ids)
    // A history is a list, and a list never carries bodies.
    for (const entry of history.entries) expect(entry).not.toHaveProperty('content')

    for (const [index, revisionId] of ids.entries()) {
      const opened = await query('readPage', { title, revisionId })
      expect({ revisionId, content: opened.content }).toEqual({ revisionId, content: bodies[index] })
      expect(opened.currentRevisionId).toBe(ids[ids.length - 1])
      // What it was written over, current or not: how a revision's change is
      // opened without finding its row in the history first (#131).
      expect(opened.parentRevisionId ?? null).toBe(index === 0 ? null : ids[index - 1])
    }
  })

  it('says what a revision was written over even when the history buries it under comments (#131)', async () => {
    const created = await create(unique('buried'), 'before')
    const edited = (await mutate('writePage', {
      pageId: created.pageId,
      expectedRevisionId: created.revisionId,
      content: 'after',
      comment: 'what changed',
    })) as unknown as Written
    for (let index = 0; index < 55; index += 1) {
      await mutate('commentOnPage', { pageId: created.pageId, body: `later ${index}` })
    }

    // The screen's first page of the history, newest first, no longer reaches the edit…
    const first = (await query('pageHistory', { pageId: created.pageId, newestFirst: true, limit: 50 })) as unknown as {
      entries: { entry: string; revisionId?: string }[]
    }
    expect(first.entries.some((entry) => entry.revisionId === edited.revisionId)).toBe(false)
    // …and the revision itself still says what it changed.
    const opened = await query('readPage', { pageId: created.pageId, revisionId: edited.revisionId })
    expect(opened).toMatchObject({ content: 'after', parentRevisionId: created.revisionId })
    // Fifty-five comments one after another: 13 ms each alone, two seconds each
    // while another file is creating tables, so a full run can take it past the
    // default minute (#194).
  }, 180_000)

  it('pages through a long history with no row twice and none missed', async () => {
    const page = await create(unique('long history'), 'v1')
    let revisionId = page.revisionId
    const expected: string[] = [revisionId]
    for (let n = 0; n < 4; n += 1) {
      const commented = (await mutate('commentOnPage', { pageId: page.pageId, body: `note ${n}` })) as {
        commentId: string
      }
      expected.push(commented.commentId)
      const edited = (await mutate('writePage', {
        pageId: page.pageId,
        expectedRevisionId: revisionId,
        content: `v${n + 2}`,
      })) as unknown as Written
      revisionId = edited.revisionId
      expected.push(revisionId)
    }

    const seen: string[] = []
    let cursor: string | undefined
    do {
      const history = (await query('pageHistory', { pageId: page.pageId, limit: 3, cursor })) as unknown as {
        entries: { revisionId?: string; commentId?: string }[]
        cursor?: string
      }
      seen.push(...history.entries.map((entry) => entry.revisionId ?? entry.commentId!))
      cursor = history.cursor
    } while (cursor)
    expect(seen).toEqual(expected)
  })

  it("refuses an old revision of another page, and a cursor from another page's history", async () => {
    const one = await create(unique('one'))
    const two = await create(unique('two'))
    expect(await refusedWith(query('readPage', { pageId: two.pageId, revisionId: one.revisionId }))).toBe('notFound')

    await mutate('commentOnPage', { pageId: one.pageId, body: 'a' })
    const first = (await query('pageHistory', { pageId: one.pageId, limit: 1 })) as { cursor?: string }
    expect(first.cursor).toBeDefined()
    await expect(query('pageHistory', { pageId: two.pageId, cursor: first.cursor })).rejects.toThrow(/different page/)
    // A refusal, said as one: the word before the colon is what a caller
    // branches on, and without it this read as a failure of the service.
    expect(await refusedWith(query('pageHistory', { pageId: two.pageId, cursor: first.cursor }))).toBe('invalid')
  })
})

type Opened = {
  activeComments: { commentSk: string; body: string }[]
  hiddenCommentCount: number
  hiddenCommentsReadWith?: string
  currentRevisionId: string
}

describe.skipIf(!available)('hiding a comment and showing it again (#123 §8-2)', () => {
  it('hides it from the page, keeps it readable in the history, and brings it back with its counts', async () => {
    const page = await create(unique('discussion'))
    const kept = (await mutate('commentOnPage', { pageId: page.pageId, body: 'still open' })) as { commentSk: string }
    const settled = (await mutate('commentOnPage', { pageId: page.pageId, body: 'settled: use X' })) as {
      commentSk: string
    }

    // The edit takes the discussion in, and hides it once it has committed.
    const edit = (await mutate('writePage', {
      pageId: page.pageId,
      expectedRevisionId: page.revisionId,
      content: 'body, now using X',
      resolvesComments: [settled.commentSk],
    })) as unknown as Written & { commentsHidden: string[]; commentsNotHidden: unknown[] }
    expect(edit.commentsHidden).toEqual([settled.commentSk])
    expect(edit.commentsNotHidden).toEqual([])

    let opened = (await query('readPage', { pageId: page.pageId })) as unknown as Opened
    expect(opened.activeComments.map((comment) => comment.commentSk)).toEqual([kept.commentSk])
    expect(opened.hiddenCommentCount).toBe(1)
    expect(opened.hiddenCommentsReadWith).toContain('page_history')

    const history = (await query('pageHistory', { pageId: page.pageId })) as unknown as {
      entries: { commentSk?: string; body?: string; status?: string; resolvedRevisionId?: string }[]
    }
    expect(history.entries.find((entry) => entry.commentSk === settled.commentSk)).toMatchObject({
      body: 'settled: use X',
      status: 'inactive',
      resolvedRevisionId: edit.revisionId,
    })

    // Hiding it again is not an error and changes nothing.
    const again = await mutate('setCommentStatus', {
      pageId: page.pageId,
      commentSks: [settled.commentSk],
      status: 'inactive',
    })
    expect(again).toMatchObject({ changed: [], unchanged: [settled.commentSk] })

    const restored = await mutate('setCommentStatus', {
      pageId: page.pageId,
      commentSks: [settled.commentSk],
      status: 'active',
    })
    expect(restored).toMatchObject({ changed: [settled.commentSk], unchanged: [] })

    opened = (await query('readPage', { pageId: page.pageId })) as unknown as Opened
    expect(opened.activeComments.map((comment) => comment.commentSk).sort()).toEqual(
      [kept.commentSk, settled.commentSk].sort(),
    )
    expect(opened.hiddenCommentCount).toBe(0)
    expect(opened.hiddenCommentsReadWith ?? null).toBeNull()

    // Showing it again twice is not an error either, and counts once.
    const twice = await mutate('setCommentStatus', {
      pageId: page.pageId,
      commentSks: [settled.commentSk],
      status: 'active',
    })
    expect(twice).toMatchObject({ changed: [], unchanged: [settled.commentSk] })
    const { Item } = await db.send(
      new GetCommand({ TableName: tableName('Page', suffix), Key: { workspaceId: WORKSPACE_ID, pageId: page.pageId } }),
    )
    expect({ commentCount: Item?.commentCount, activeCommentCount: Item?.activeCommentCount }).toEqual({
      commentCount: 2,
      activeCommentCount: 2,
    })

    // What hiding recorded goes with it: the comment is not resolved by a revision now.
    const after = (await query('pageHistory', { pageId: page.pageId })) as unknown as {
      entries: { commentSk?: string; status?: string; resolvedRevisionId?: string | null }[]
    }
    const back = after.entries.find((entry) => entry.commentSk === settled.commentSk)!
    expect(back.status).toBe('active')
    expect(back.resolvedRevisionId ?? null).toBeNull()
  })

  it('refuses to show an event, which never was shown', async () => {
    const page = await create(unique('closing'))
    await mutate('setPageStatus', { pageId: page.pageId, status: 'inactive' })
    const history = (await query('pageHistory', { pageId: page.pageId })) as unknown as {
      entries: { entry: string; commentSk?: string }[]
    }
    const event = history.entries.find((entry) => entry.entry === 'event')!
    expect(
      await refusedWith(mutate('setCommentStatus', { pageId: page.pageId, commentSks: [event.commentSk], status: 'active' })),
    ).toBe('invalid')
  })

  it('reports a comment an edit could not hide, and keeps the edit', async () => {
    const page = await create(unique('half resolved'))
    const edit = (await mutate('writePage', {
      pageId: page.pageId,
      expectedRevisionId: page.revisionId,
      content: 'edited',
      resolvesComments: ['2026-01-01T00:00:00.000Z#no-such-comment'],
    })) as unknown as Written & { commentsNotHidden: { commentSk: string; reason: string }[] }
    expect(edit.commentsNotHidden).toHaveLength(1)
    expect(edit.commentsNotHidden[0]!.reason).toMatch(/^notFound/)
    expect((await query('readPage', { pageId: page.pageId })).currentRevisionId).toBe(edit.revisionId)
  })
})

describe.skipIf(!available)('readPage', () => {
  it('opens a document by title, an issue by number, and either by id', async () => {
    const title = unique('Readable Doc')
    const doc = await create(title, 'see [[somewhere]]')
    const issue = await create(unique('an issue'), 'to do', 'issue')
    expect(issue.issueNumber).toBeGreaterThan(0)

    // The title is matched as it is normalised.
    const byTitle = await query('readPage', { title: title.toUpperCase() })
    expect(byTitle).toMatchObject({ pageId: doc.pageId, type: 'document', status: 'active', content: 'see [[somewhere]]' })
    expect(byTitle.keywords).toEqual(['somewhere'])
    expect(byTitle.revisionId).toBe(doc.revisionId)
    expect(byTitle.indexed).toBe(true)

    expect(await query('readPage', { issueNumber: issue.issueNumber })).toMatchObject({ pageId: issue.pageId, type: 'issue' })
    expect(await query('readPage', { pageId: doc.pageId })).toMatchObject({ title })
  })

  it('refuses no name, two names, and a name that answers to nothing', async () => {
    expect(await refusedWith(query('readPage', {}))).toBe('invalid')
    const doc = await create(unique('two names'))
    expect(await refusedWith(query('readPage', { pageId: doc.pageId, issueNumber: 1 }))).toBe('invalid')
    expect(await refusedWith(query('readPage', { title: unique('nothing') }))).toBe('notFound')
    expect(await refusedWith(query('readPage', { issueNumber: 999_999 }))).toBe('notFound')
    expect(await refusedWith(query('readPage', { pageId: 'no-such-page' }))).toBe('notFound')
  })

  it('says an empty pageId is empty, rather than talking about issue numbers', async () => {
    // Seen against a sandbox (PR #128): `pageId: ""` came back as "an issue
    // number is a whole number from 1", for a call that named no issue.
    for (const pageId of ['', '   ']) {
      const message = await query('readPage', { pageId }).then(
        () => 'it was not refused',
        (error: unknown) => String((error as Error).message),
      )
      expect(message).toMatch(/^invalid: pageId is empty/)
      expect(message).not.toMatch(/issue number/)
    }
  })

  it('refuses a caller who is not a member', async () => {
    await expect(call('Query', 'readPage', { title: 'Home' }, { actor: 'stranger' })).rejects.toThrow(/not an active member/)
  })
})

describe.skipIf(!available)('writePage', () => {
  it('refuses to create a document whose title is taken, and names the page and revision to edit instead', async () => {
    const title = unique('Taken')
    const first = await create(title)
    let message = ''
    try {
      await mutate('writePage', { title: title.toLowerCase(), content: 'second' })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message.startsWith('nameTaken:')).toBe(true)
    expect(message).toContain(first.pageId)
    expect(message).toContain(first.revisionId)
  })

  it('refuses an edit against a revision that is no longer current', async () => {
    const page = await create(unique('contested'))
    await mutate('writePage', { pageId: page.pageId, expectedRevisionId: page.revisionId, content: 'mine' })
    expect(
      await refusedWith(mutate('writePage', { pageId: page.pageId, expectedRevisionId: page.revisionId, content: 'theirs' })),
    ).toBe('conflict')
  })

  it('renames, closes and converts in an edit, naming the page by its number', async () => {
    const issue = await create(unique('to convert'), 'body', 'issue')
    const newTitle = unique('Converted')
    const edited = (await mutate('writePage', {
      issueNumber: issue.issueNumber,
      expectedRevisionId: issue.revisionId,
      title: newTitle,
      type: 'document',
      status: 'inactive',
    })) as unknown as Written
    expect(await query('readPage', { title: newTitle })).toMatchObject({
      pageId: issue.pageId,
      type: 'document',
      status: 'inactive',
      currentRevisionId: edited.revisionId,
      content: 'body',
    })
  })

  it('refuses what a create cannot be', async () => {
    const page = await create(unique('exists'))
    expect(await refusedWith(mutate('writePage', { pageId: page.pageId, content: 'x' }))).toBe('invalid')
    expect(await refusedWith(mutate('writePage', { content: 'x' }))).toBe('invalid')
    expect(await refusedWith(mutate('writePage', { title: unique('closed'), status: 'inactive' }))).toBe('invalid')
    expect(await refusedWith(mutate('writePage', { title: unique('typed'), type: 'note' }))).toBe('invalid')
    expect(await refusedWith(mutate('writePage', { title: '#12' }))).toBe('invalid')
  })
})

/**
 * A comment carried by the write itself (#131): one transaction with the
 * revision, so the two are there together or not at all, and the comment
 * names the revision it came with.
 */
describe.skipIf(!available)('writePage with a comment', () => {
  type WithComment = Written & {
    commentId?: string | null
    commentSk?: string | null
    created: boolean
    updatedAt: string
  }
  type Thread = {
    entries: { entry: string; commentSk?: string; body?: string; status?: string; postedWithRevisionId?: string | null }[]
  }
  type OpenedWith = Opened & { activeComments: { commentSk: string; body: string; postedWithRevisionId?: string | null }[] }
  const counts = async (pageId: string) => {
    const { Item } = await db.send(
      new GetCommand({
        TableName: tableName('Page', suffix),
        Key: { workspaceId: WORKSPACE_ID, pageId },
        ConsistentRead: true,
      }),
    )
    return {
      commentCount: Item?.commentCount,
      activeCommentCount: Item?.activeCommentCount,
      currentRevisionId: Item?.currentRevisionId,
    }
  }
  const thread = async (pageId: string) => ((await query('pageHistory', { pageId })) as unknown as Thread).entries

  it('posts the comment with the revision, counts it, and names the revision on every read', async () => {
    const page = await create(unique('summarised'))
    const edit = (await mutate('writePage', {
      pageId: page.pageId,
      expectedRevisionId: page.revisionId,
      content: 'second',
      comment: 'rewrote the body: it said the wrong thing',
    })) as unknown as WithComment
    expect(edit.commentId).toBeTruthy()
    expect(edit.commentSk).toBe(`${edit.updatedAt}#${edit.commentId}`)
    expect(await counts(page.pageId)).toEqual({
      commentCount: 1,
      activeCommentCount: 1,
      currentRevisionId: edit.revisionId,
    })

    const opened = (await query('readPage', { pageId: page.pageId })) as unknown as OpenedWith
    expect(opened.activeComments).toEqual([
      expect.objectContaining({
        commentSk: edit.commentSk,
        body: 'rewrote the body: it said the wrong thing',
        postedWithRevisionId: edit.revisionId,
      }),
    ])
    expect((await thread(page.pageId)).find((entry) => entry.commentSk === edit.commentSk)).toMatchObject({
      entry: 'comment',
      status: 'active',
      postedWithRevisionId: edit.revisionId,
    })
  })

  it('posts none for a comment left empty or blank, and refuses one too long with nothing written', async () => {
    const page = await create(unique('quiet'))
    let current = page.revisionId
    for (const comment of ['', '  \n ', null]) {
      const edit = (await mutate('writePage', {
        pageId: page.pageId,
        expectedRevisionId: current,
        content: `edit ${String(comment)}`,
        comment,
      })) as unknown as WithComment
      expect(edit.commentId ?? null).toBeNull()
      expect(edit.commentSk ?? null).toBeNull()
      current = edit.revisionId
    }
    expect(await counts(page.pageId)).toMatchObject({ commentCount: 0, activeCommentCount: 0 })

    const atLimit = (await mutate('writePage', {
      pageId: page.pageId,
      expectedRevisionId: current,
      content: 'at the limit',
      comment: 'a'.repeat(MAX_COMMENT_BYTES),
    })) as unknown as WithComment
    expect(atLimit.commentId).toBeTruthy()
    current = atLimit.revisionId

    expect(
      await refusedWith(
        mutate('writePage', {
          pageId: page.pageId,
          expectedRevisionId: current,
          content: 'one byte too many',
          comment: 'a'.repeat(MAX_COMMENT_BYTES + 1),
        }),
      ),
    ).toBe('invalid')
    expect(
      await refusedWith(mutate('writePage', { title: unique('too long'), comment: 'a'.repeat(MAX_COMMENT_BYTES + 1) })),
    ).toBe('invalid')
    expect(await counts(page.pageId)).toEqual({ commentCount: 1, activeCommentCount: 1, currentRevisionId: current })
  })

  it('writes neither the revision nor the comment when the edit conflicts', async () => {
    const page = await create(unique('raced'))
    const theirs = (await mutate('writePage', {
      pageId: page.pageId,
      expectedRevisionId: page.revisionId,
      content: 'theirs',
    })) as unknown as Written
    expect(
      await refusedWith(
        mutate('writePage', {
          pageId: page.pageId,
          expectedRevisionId: page.revisionId,
          content: 'mine',
          comment: 'my summary',
        }),
      ),
    ).toBe('conflict')
    expect(await counts(page.pageId)).toEqual({
      commentCount: 0,
      activeCommentCount: 0,
      currentRevisionId: theirs.revisionId,
    })
    expect((await thread(page.pageId)).filter((entry) => entry.entry !== 'revision')).toEqual([])
  })

  it('leaves an event and a comment, side by side, when the edit also closes', async () => {
    const issue = await create(unique('closing with a summary'), 'x', 'issue')
    const edit = (await mutate('writePage', {
      pageId: issue.pageId,
      expectedRevisionId: issue.revisionId,
      content: 'done',
      status: 'inactive',
      comment: 'fixed, and closed',
    })) as unknown as WithComment
    const rows = (await thread(issue.pageId)).filter((entry) => entry.entry !== 'revision')
    expect(rows.map((row) => row.entry).sort()).toEqual(['comment', 'event'])
    expect(new Set(rows.map((row) => row.commentSk)).size).toBe(2)
    expect(rows.find((row) => row.entry === 'comment')).toMatchObject({
      commentSk: edit.commentSk,
      body: 'fixed, and closed',
      postedWithRevisionId: edit.revisionId,
    })
    expect(await query('readPage', { pageId: issue.pageId })).toMatchObject({ status: 'inactive' })
    expect(await counts(issue.pageId)).toMatchObject({ commentCount: 1, activeCommentCount: 1 })
  })

  it('creates a page with its first comment, counted from the start', async () => {
    const created = (await mutate('writePage', {
      title: unique('born with a comment'),
      content: 'new',
      type: 'issue',
      comment: 'opened because the build broke',
    })) as unknown as WithComment
    expect(created.created).toBe(true)
    expect(await counts(created.pageId)).toEqual({
      commentCount: 1,
      activeCommentCount: 1,
      currentRevisionId: created.revisionId,
    })
    const opened = (await query('readPage', { pageId: created.pageId })) as unknown as OpenedWith
    expect(opened.activeComments).toEqual([
      expect.objectContaining({ commentSk: created.commentSk, postedWithRevisionId: created.revisionId }),
    ])
  })

  it('hides what resolvesComments names and leaves the comment it posts showing', async () => {
    const page = await create(unique('folded'))
    const settled = (await mutate('commentOnPage', { pageId: page.pageId, body: 'use X' })) as { commentSk: string }
    const edit = (await mutate('writePage', {
      pageId: page.pageId,
      expectedRevisionId: page.revisionId,
      content: 'uses X',
      resolvesComments: [settled.commentSk],
      comment: 'took in the discussion about X',
    })) as unknown as WithComment & { commentsHidden: string[] }
    expect(edit.commentsHidden).toEqual([settled.commentSk])

    const opened = (await query('readPage', { pageId: page.pageId })) as unknown as OpenedWith
    expect(opened.activeComments.map((comment) => comment.commentSk)).toEqual([edit.commentSk])
    expect(opened.hiddenCommentCount).toBe(1)
    expect(await counts(page.pageId)).toMatchObject({ commentCount: 2, activeCommentCount: 1 })
  })
})

describe.skipIf(!available)('commentOnPage, setPageStatus and deletePage', () => {
  it('closes an issue with a comment, and reopens it with a status change that says whether it changed', async () => {
    const issue = await create(unique('closing issue'), 'x', 'issue')
    const commented = await mutate('commentOnPage', { issueNumber: issue.issueNumber, body: 'done', status: 'inactive' })
    expect(commented).toMatchObject({ pageId: issue.pageId })
    expect(String(commented.commentSk)).toContain(String(commented.commentId))
    expect(await query('readPage', { pageId: issue.pageId })).toMatchObject({ status: 'inactive' })

    expect(await mutate('setPageStatus', { pageId: issue.pageId, status: 'active' })).toMatchObject({ changed: true })
    expect(await mutate('setPageStatus', { pageId: issue.pageId, status: 'active' })).toMatchObject({ changed: false })
    expect(await refusedWith(mutate('setPageStatus', { pageId: issue.pageId, status: 'closed' }))).toBe('invalid')
    expect(await refusedWith(mutate('commentOnPage', { pageId: issue.pageId, body: '   ' }))).toBe('invalid')
  })

  it('deletes against the current revision only, leaves the history readable, and frees the title', async () => {
    const title = unique('Doomed')
    const page = await create(title, 'what it said')
    expect(await refusedWith(mutate('deletePage', { title, expectedRevisionId: 'stale' }))).toBe('conflict')
    const deleted = await mutate('deletePage', { title, expectedRevisionId: page.revisionId })
    expect(deleted).toMatchObject({ pageId: page.pageId })
    expect(deleted.lately).toBeUndefined()

    expect(await refusedWith(query('readPage', { pageId: page.pageId }))).toBe('gone')
    expect(await query('readPage', { pageId: page.pageId, revisionId: page.revisionId })).toMatchObject({
      content: 'what it said',
      deletedAt: expect.any(String),
    })
    expect(await refusedWith(query('readPage', { title }))).toBe('notFound')
    const history = (await query('pageHistory', { pageId: page.pageId })) as { entries: unknown[] }
    expect(history.entries).toHaveLength(2)

    const again = await create(title, 'a new one')
    expect(again.pageId).not.toBe(page.pageId)
    expect(await refusedWith(mutate('commentOnPage', { pageId: page.pageId, body: 'too late' }))).toBe('gone')
  })
})

type Summary = { pageId: string; title: string; deleted: boolean; contentBytes: number }
type Listed = { pages: Summary[]; cursor?: string; since?: string }

describe.skipIf(!available)('the lists', () => {
  it('lists open issues, recent changes, the untouched, the longest and a title prefix', async () => {
    const issue = await create(unique('open one'), 'x', 'issue')
    const prefix = `Prefix${Math.random().toString(36).slice(2, 7)}`
    const long = await create(`${prefix} long`, 'y'.repeat(50_000))
    const short = await create(`${prefix} short`, 'y')

    const open = (await query('listDerivedPages', { list: 'open_issues', limit: 100 })) as unknown as Listed
    expect(open.pages.map((page) => page.pageId)).toContain(issue.pageId)
    expect(open.pages.every((page) => (page as unknown as { type: string }).type === 'issue')).toBe(true)

    const recent = (await query('listDerivedPages', { list: 'recent', limit: 1 })) as unknown as Listed
    expect(recent.pages[0]!.pageId).toBe(short.pageId)
    expect(recent.since).toBeDefined()

    const longest = (await query('listDerivedPages', { list: 'longest', limit: 1 })) as unknown as Listed
    expect(longest.pages[0]!.contentBytes).toBeGreaterThanOrEqual(50_000)

    const ancient = (await query('listDerivedPages', { list: 'ancient', limit: 100 })) as unknown as Listed
    const order = ancient.pages.map((page) => page.pageId)
    expect(order.indexOf(long.pageId)).toBeLessThan(order.indexOf(short.pageId))

    const titled = (await query('listDerivedPages', { prefix: prefix.toLowerCase() })) as unknown as Listed
    expect(titled.pages.map((page) => page.title)).toEqual([`${prefix} long`, `${prefix} short`])

    // contains finds them by the middle of the title too, walked to the end.
    const contained: string[] = []
    let cursor: string | undefined
    do {
      const page = (await query('listDerivedPages', {
        contains: `${prefix.slice(3)} L`,
        limit: 100,
        cursor,
      })) as unknown as Listed & { scanned: number }
      expect(page.scanned).toBeGreaterThanOrEqual(page.pages.length)
      contained.push(...page.pages.map((one) => one.title))
      cursor = page.cursor
    } while (cursor)
    expect(contained).toEqual([`${prefix} long`])
  })

  it('lists the closed issues, newest activity first, and not one that was reopened', async () => {
    const a = await create(unique('closed a'), 'x', 'issue')
    const b = await create(unique('closed b'), 'x', 'issue')
    const reopened = await create(unique('closed then reopened'), 'x', 'issue')
    await mutate('setPageStatus', { pageId: reopened.pageId, status: 'inactive' })
    await mutate('setPageStatus', { pageId: reopened.pageId, status: 'active' })
    await mutate('setPageStatus', { pageId: a.pageId, status: 'inactive' })
    await mutate('setPageStatus', { pageId: b.pageId, status: 'inactive' })

    const closed = (await query('listDerivedPages', { list: 'closed_issues', limit: 100 })) as unknown as Listed
    const order = closed.pages.map((page) => page.pageId)
    expect(order).toContain(a.pageId)
    expect(order).toContain(b.pageId)
    expect(order).not.toContain(reopened.pageId)
    expect(order.indexOf(b.pageId)).toBeLessThan(order.indexOf(a.pageId))
    expect(closed.pages.every((page) => (page as unknown as { type: string }).type === 'issue')).toBe(true)
  })

  it('narrows both issue lists by a keyword and below it, walked by cursor (#336)', async () => {
    const ns = `ns${Math.random().toString(36).slice(2, 7)}`
    const exact = await create(unique('kw exact'), `[[${ns}]] and [[${ns}]] again, #1`, 'issue')
    const below = await create(unique('kw below'), `[[${ns}/sub]]`, 'issue')
    const lookalike = await create(unique('kw lookalike'), `[[${ns}x]]`, 'issue')
    const closed = await create(unique('kw closed'), `[[${ns}/sub]]`, 'issue')
    await mutate('setPageStatus', { pageId: closed.pageId, status: 'inactive' })

    /** Every page of a filtered list, one issue a call, so that empty pages and cursors are walked. */
    const walk = async (args: Record<string, unknown>) => {
      const found: string[] = []
      let cursor: string | undefined
      do {
        const page = (await query('listDerivedPages', { ...args, limit: 1, cursor })) as unknown as Listed & {
          scanned: number
        }
        // One row a call, or none on the last: DynamoDB may hand a cursor back with the last row.
        expect(page.scanned).toBeLessThanOrEqual(1)
        found.push(...page.pages.map((one) => one.pageId))
        cursor = page.cursor
      } while (cursor)
      return found
    }

    expect(await walk({ list: 'open_issues', keyword: ns.toUpperCase() })).toEqual([exact.pageId])
    expect(await walk({ list: 'open_issues', keyword: `[[${ns}]]`, includeDescendants: true })).toEqual([
      below.pageId,
      exact.pageId,
    ])
    expect(await walk({ list: 'closed_issues', keyword: ns, includeDescendants: true })).toEqual([closed.pageId])
    expect(await walk({ list: 'open_issues', keyword: `${ns}x` })).toEqual([lookalike.pageId])

    // A cursor belongs to its filter: another keyword, or none, is refused rather than read from.
    const first = (await query('listDerivedPages', { list: 'open_issues', keyword: ns, limit: 1 })) as unknown as Listed
    expect(first.cursor).toBeDefined()
    for (const args of [{ keyword: `${ns}x` }, { keyword: ns, includeDescendants: true }, {}]) {
      expect(
        await refusedWith(query('listDerivedPages', { list: 'open_issues', ...args, limit: 1, cursor: first.cursor })),
      ).toBe('invalid')
    }
  })

  it('counts the open issues per keyword over every batch, without issue references (#336)', async () => {
    const ns = `count${Math.random().toString(36).slice(2, 7)}`
    await create(unique('count a'), `[[${ns}]] [[${ns}]] [[${ns}/b]] #1`, 'issue')
    await create(unique('count b'), `[[${ns}]]`, 'issue')
    const gone = await create(unique('count closed'), `[[${ns}]]`, 'issue')
    await mutate('setPageStatus', { pageId: gone.pageId, status: 'inactive' })

    const total = new Map<string, number>()
    let cursor: string | undefined
    do {
      const batch = (await query('countOpenIssueKeywords', { cursor })) as unknown as {
        counts: { keyword: string; count: number }[]
        issues: number
        cursor?: string
      }
      for (const { keyword, count } of batch.counts) total.set(keyword, (total.get(keyword) ?? 0) + count)
      cursor = batch.cursor
    } while (cursor)
    expect(total.get(ns)).toBe(2)
    expect(total.get(`${ns}/b`)).toBe(1)
    expect([...total.keys()].some((keyword) => /^#[0-9]+$/.test(keyword))).toBe(false)
  })

  it('refuses a list and a prefix together, neither, an unknown list, and a type where it chooses nothing', async () => {
    expect(await refusedWith(query('listDerivedPages', { list: 'recent', prefix: 'a' }))).toBe('invalid')
    expect(await refusedWith(query('listDerivedPages', { list: 'recent', contains: 'a' }))).toBe('invalid')
    expect(await refusedWith(query('listDerivedPages', { prefix: 'a', contains: 'a' }))).toBe('invalid')
    expect(await refusedWith(query('listDerivedPages', { contains: '  ' }))).toBe('invalid')
    expect(await refusedWith(query('listDerivedPages', { list: 'contains' }))).toBe('invalid')
    expect(await refusedWith(query('listDerivedPages', {}))).toBe('invalid')
    expect(await refusedWith(query('listDerivedPages', { list: 'popular' }))).toBe('invalid')
    expect(await refusedWith(query('listDerivedPages', { list: 'recent', type: 'issue' }))).toBe('invalid')
    expect(await refusedWith(query('listDerivedPages', { list: 'closed_issues', type: 'issue' }))).toBe('invalid')
  })

  it('carries on from the newest of recent with the feed, and the feed reports a deletion', async () => {
    const recent = (await query('listDerivedPages', { list: 'recent', limit: 1 })) as unknown as Listed
    const later = await create(unique('later'))
    await mutate('deletePage', { pageId: later.pageId, expectedRevisionId: later.revisionId })

    const feed = (await query('listPageChanges', { since: recent.since })) as unknown as {
      items: Summary[]
      cursor?: string
    }
    expect(feed.items.map((item) => item.pageId)).toEqual([later.pageId])
    expect(feed.items[0]!.deleted).toBe(true)

    const quiet = (await query('listPageChanges', { since: feed.cursor })) as unknown as { items: Summary[] }
    expect(quiet.items).toEqual([])
  })
})

describe.skipIf(!available)('pagesLinking and listKeywords', () => {
  it('finds the pages that link a keyword, however the caller writes it, and can leave out the inactive', async () => {
    const keyword = `topic:${Math.random().toString(36).slice(2, 8)}`
    const issue = await create(unique('linked issue'), 'x', 'issue')
    const linking = await create(unique('linking'), `about [[${keyword}]] and #${issue.issueNumber}`)
    const closed = await create(unique('closed linking'), `also [[${keyword}|label]]`)
    await mutate('setPageStatus', { pageId: closed.pageId, status: 'inactive' })

    const all = (await query('pagesLinking', { keyword: `[[${keyword.toUpperCase()}]]` })) as unknown as Listed & {
      keyword: string
    }
    expect(all.keyword).toBe(keyword)
    expect(all.pages.map((page) => page.pageId).sort()).toEqual([linking.pageId, closed.pageId].sort())

    const active = (await query('pagesLinking', { keyword, activeOnly: true })) as unknown as Listed
    expect(active.pages.map((page) => page.pageId)).toEqual([linking.pageId])
    // A listing says what each page links, which is how the hook tells the
    // changes about this repository from the rest without opening each one.
    expect((active.pages[0] as unknown as { keywords: string[] }).keywords.sort()).toEqual(
      [keyword, `#${issue.issueNumber}`].sort(),
    )

    const references = (await query('pagesLinking', { keyword: `#0${issue.issueNumber}` })) as unknown as Listed
    expect(references.pages.map((page) => page.pageId)).toEqual([linking.pageId])
  })

  it('finds a link to [[#012]] by that link, and not by the issue number it is not', async () => {
    // A link's target is a title, so `[[#0n]]` is indexed as `#0n` as written;
    // a bare `#0n` is issue n. Asked the way each was written, each finds its own.
    const n = 10_000_000 + Math.floor(Math.random() * 89_999_999)
    const titled = await create(unique('links a title'), `see [[#0${n}]]`)
    const numbered = await create(unique('links an issue'), `see #0${n}`)
    const byLink = (await query('pagesLinking', { keyword: `[[#0${n}]]` })) as unknown as Listed & { keyword: string }
    expect(byLink.keyword).toBe(`#0${n}`)
    expect(byLink.pages.map((page) => page.pageId)).toEqual([titled.pageId])
    const byNumber = (await query('pagesLinking', { keyword: `#0${n}` })) as unknown as Listed & { keyword: string }
    expect(byNumber.keyword).toBe(`#${n}`)
    expect(byNumber.pages.map((page) => page.pageId)).toEqual([numbered.pageId])
  })

  it('lists a keyword as wanted until a document has its title', async () => {
    const keyword = `Wanted ${Math.random().toString(36).slice(2, 8)}`
    await create(unique('wanting'), `needs [[${keyword}]]`)
    const words = (await query('listKeywords', { limit: 100 })) as unknown as { keywords: { keyword: string }[] }
    expect(words.keywords.map((row) => row.keyword)).toContain(keyword.toLowerCase())

    const wanted = async () =>
      ((await query('listKeywords', { which: 'wanted', limit: 100 })) as unknown as { keywords: { keyword: string }[] }).keywords.map(
        (row) => row.keyword,
      )
    expect(await wanted()).toContain(keyword.toLowerCase())
    await create(keyword, 'written up')
    expect(await wanted()).not.toContain(keyword.toLowerCase())
    expect(await refusedWith(query('listKeywords', { which: 'popular' }))).toBe('invalid')
  })
})

describe.skipIf(!available)('the news on page answers', () => {
  it('rides on every page field the list names, for an agent, with page rows', async () => {
    const page = await create(unique('newsworthy'))
    const comment = (await mutate('commentOnPage', { pageId: page.pageId, body: 'c' })) as { commentSk: string }
    const answers: Record<string, Answer> = {
      writePage: await mutate('writePage', { title: unique('news write') }),
      commentOnPage: await mutate('commentOnPage', { pageId: page.pageId, body: 'more' }),
      setPageStatus: await mutate('setPageStatus', { pageId: page.pageId, status: 'inactive' }),
      setCommentStatus: await mutate('setCommentStatus', {
        pageId: page.pageId,
        commentSks: [comment.commentSk],
        status: 'inactive',
      }),
      pagesLinking: await query('pagesLinking', { keyword: 'anything' }),
    }
    expect(Object.keys(answers).sort()).toEqual([...PAGE_FIELDS_CARRYING_LATELY].sort())
    for (const [field, answer] of Object.entries(answers)) {
      expect({ field, readWith: answer.lately?.readWith }).toEqual({ field, readWith: expect.stringContaining('read_page') })
      expect(answer.lately!.recent.length).toBeGreaterThan(0)
      expect(answer.lately!.recent[0]).toHaveProperty('pageId')
    }
  })

  it('does not ride on reads, on a delete, or for a person, or when the caller declines it', async () => {
    const page = await create(unique('quiet'))
    expect((await query('readPage', { pageId: page.pageId })).lately).toBeUndefined()
    expect((await query('pageHistory', { pageId: page.pageId })).lately).toBeUndefined()
    expect((await query('listDerivedPages', { list: 'recent' })).lately).toBeUndefined()
    expect((await call('Mutation', 'writePage', { title: unique('by a person') }, { as: 'person' })).lately).toBeUndefined()
    expect((await mutate('writePage', { title: unique('declined'), withLately: false })).lately).toBeUndefined()
  })
})

/** Where DynamoDB itself ends each page of a query: the running count of rows after each. */
const pageEnds = async (input: QueryCommandInput): Promise<number[]> => {
  const ends: number[] = []
  let seen = 0
  let start: Record<string, unknown> | undefined
  do {
    const result = await db.send(new QueryCommand({ ...input, ...(start ? { ExclusiveStartKey: start } : {}) }))
    seen += result.Items?.length ?? 0
    ends.push(seen)
    start = result.LastEvaluatedKey
  } while (start)
  return ends
}

/** What an answer weighs as JSON. These fields carry no `lately`, and that is checked rather than assumed. */
const bytesOf = (answer: Answer): number => {
  expect(answer.lately).toBeUndefined()
  return Buffer.byteLength(JSON.stringify(answer))
}

/** Waits long enough for the next write's timestamp to sort after the last one's. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

type CommentView = { commentSk: string; body: string }
type OpenedPage = { activeComments: CommentView[]; commentsCursor?: string | null; content: string; revisionId: string }
type HistoryPage = {
  entries: { entry: string; revisionId?: string; commentSk?: string }[]
  cursor?: string | null
}

/**
 * A discussion too large for one answer.
 *
 * A page opened with all its comments, or a history of a hundred rows, used to
 * come back whole whatever it weighed, and a hundred comments at the largest a
 * comment may be are past what a Lambda can return: the page could no longer
 * be opened at all. Each answer here is held to the budget, and following the
 * cursors has to give back every comment and every row exactly once, in order
 * — including when the budget runs out partway through a page DynamoDB
 * returned, so that the cursor has to name the last row sent rather than the
 * last row read.
 */
describe.skipIf(!available)('a discussion larger than one answer', () => {
  const COMMENTS = 100
  const body = 'b'.repeat(300 * 1024)
  let page: Written
  const sks: string[] = []

  beforeAll(async () => {
    if (!available) return
    page = await create(unique('long discussion'), body)
    for (let n = 0; n < COMMENTS; n += 1) {
      const text = `${String(n).padStart(3, '0')} ${'c'.repeat(MAX_COMMENT_BYTES - 4)}`
      const added = (await mutate('commentOnPage', { pageId: page.pageId, body: text })) as { commentSk: string }
      sks.push(added.commentSk)
    }
    sks.sort()
  }, 120_000)

  it('is a discussion the old read could not have returned', () => {
    expect(COMMENTS * MAX_COMMENT_BYTES + body.length).toBeGreaterThan(INVOKE_PAYLOAD_LIMIT_BYTES)
  })

  it('opens the page with as many comments as fit, and the rest by following the cursor', async () => {
    const seen: string[] = []
    const sizes: number[] = []
    let cursor: string | undefined
    let first: OpenedPage | undefined
    do {
      const answer = await query('readPage', { pageId: page.pageId, ...(cursor ? { commentsCursor: cursor } : {}) })
      sizes.push(bytesOf(answer))
      const opened = answer as unknown as OpenedPage
      first ??= opened
      expect(opened.content).toBe(body)
      expect(opened.activeComments.length).toBeGreaterThan(0)
      seen.push(...opened.activeComments.map((comment) => comment.commentSk))
      cursor = opened.commentsCursor ?? undefined
    } while (cursor && sizes.length < 50)

    for (const size of sizes) expect(size).toBeLessThanOrEqual(PAGE_READ_BUDGET_BYTES)
    expect(sizes.length).toBeGreaterThan(1)
    expect(seen).toEqual(sks)

    // The first answer stopped inside a page DynamoDB returned, not at its end.
    const ends = await pageEnds({
      TableName: tableName('Comment', suffix),
      IndexName: 'byPageActive',
      KeyConditionExpression: 'activeCommentPk = :pk',
      ExpressionAttributeValues: { ':pk': activeCommentPk(WORKSPACE_ID, page.pageId) },
    })
    expect(ends).not.toContain(first!.activeComments.length)
  })

  it("refuses a cursor from another page's comments", async () => {
    const opened = (await query('readPage', { pageId: page.pageId })) as unknown as OpenedPage
    expect(opened.commentsCursor).toBeTruthy()
    const other = await create(unique('another page'))
    await expect(query('readPage', { pageId: other.pageId, commentsCursor: opened.commentsCursor })).rejects.toThrow(
      /different page/,
    )
    expect(await refusedWith(query('readPage', { pageId: other.pageId, commentsCursor: opened.commentsCursor }))).toBe(
      'invalid',
    )
  })

  it('reads a history of a hundred large rows in answers that fit, every row once, either way round', async () => {
    const expected = [page.revisionId, ...sks]
    for (const newestFirst of [false, true]) {
      const seen: string[] = []
      const sizes: number[] = []
      let cursor: string | undefined
      let firstCount = 0
      do {
        const answer = await query('pageHistory', { pageId: page.pageId, limit: DRIVE_PAGE_SIZE, newestFirst, cursor })
        sizes.push(bytesOf(answer))
        const history = answer as unknown as HistoryPage
        if (sizes.length === 1) firstCount = history.entries.filter((entry) => entry.entry === 'comment').length
        expect(history.entries.length).toBeGreaterThan(0)
        seen.push(...history.entries.map((entry) => entry.revisionId ?? entry.commentSk!))
        cursor = history.cursor ?? undefined
      } while (cursor && sizes.length < 50)

      // The entries are held to the budget; the envelope beside them is a page id and a cursor.
      for (const size of sizes) expect(size).toBeLessThanOrEqual(PAGE_READ_BUDGET_BYTES + 2048)
      expect(sizes.length).toBeGreaterThan(1)
      expect(seen).toEqual(newestFirst ? [...expected].reverse() : expected)

      const ends = await pageEnds({
        TableName: tableName('Comment', suffix),
        KeyConditionExpression: 'workspacePageId = :k',
        ExpressionAttributeValues: { ':k': workspacePageId(WORKSPACE_ID, page.pageId) },
        ScanIndexForward: !newestFirst,
        Limit: DRIVE_PAGE_SIZE,
      })
      expect(ends).not.toContain(firstCount)
    }
  })
})

describe.skipIf(!available)('a comments cursor over a discussion that moves', () => {
  it('carries on after the last comment returned even once that comment is hidden, and with an old revision', async () => {
    const page = await create(unique('moving discussion'), 'first body')
    const sks: string[] = []
    for (let n = 0; n < 30; n += 1) {
      const text = `${String(n).padStart(3, '0')} ${'d'.repeat(MAX_COMMENT_BYTES - 4)}`
      sks.push(((await mutate('commentOnPage', { pageId: page.pageId, body: text })) as { commentSk: string }).commentSk)
    }
    sks.sort()
    await mutate('writePage', { pageId: page.pageId, expectedRevisionId: page.revisionId, content: 'second body' })

    const first = (await query('readPage', { pageId: page.pageId, revisionId: page.revisionId })) as unknown as OpenedPage
    expect(first.content).toBe('first body')
    expect(first.commentsCursor).toBeTruthy()
    const last = first.activeComments[first.activeComments.length - 1]!.commentSk
    await mutate('setCommentStatus', { pageId: page.pageId, commentSks: [last], status: 'inactive' })

    const seen = first.activeComments.map((comment) => comment.commentSk)
    let cursor = first.commentsCursor ?? undefined
    while (cursor) {
      const next = (await query('readPage', {
        pageId: page.pageId,
        revisionId: page.revisionId,
        commentsCursor: cursor,
      })) as unknown as OpenedPage
      expect(next.content).toBe('first body')
      seen.push(...next.activeComments.map((comment) => comment.commentSk))
      cursor = next.commentsCursor ?? undefined
    }
    expect(seen).toEqual(sks)
  })
})

/**
 * Who hid a comment and who showed it again, as the history says it.
 *
 * Showing one again removes what hiding recorded; hiding it again keeps what
 * showing recorded. So the history of a comment hidden, shown and hidden again
 * carries both, and the later time is the one its status follows.
 */
describe.skipIf(!available)('a comment hidden, shown again, and hidden again', () => {
  const other = 'member-pages-other'

  beforeAll(async () => {
    if (!available) return
    await db.send(
      new PutCommand({
        TableName: tableName('Member', suffix),
        Item: { workspaceId: WORKSPACE_ID, memberId: other, role: 'member', status: 'active', createdAt: 'now', updatedAt: 'now' },
      }),
    )
  })

  type Entry = {
    commentSk?: string
    status?: string
    hiddenAt?: string | null
    hiddenByActorId?: string | null
    restoredAt?: string | null
    restoredByActorId?: string | null
  }
  const entryOf = async (pageId: string, commentSk: string): Promise<Entry> => {
    const history = (await query('pageHistory', { pageId })) as unknown as { entries: Entry[] }
    return history.entries.find((entry) => entry.commentSk === commentSk)!
  }
  const setStatus = (pageId: string, commentSk: string, status: string, actor: string) =>
    call('Mutation', 'setCommentStatus', { pageId, commentSks: [commentSk], status }, { actor })

  it('says who did each, and the later time is the one the status follows', async () => {
    const page = await create(unique('back and forth'))
    const { commentSk } = (await mutate('commentOnPage', { pageId: page.pageId, body: 'a point' })) as { commentSk: string }

    await setStatus(page.pageId, commentSk, 'inactive', member)
    await tick()
    await setStatus(page.pageId, commentSk, 'active', other)
    const shown = await entryOf(page.pageId, commentSk)
    expect(shown).toMatchObject({ status: 'active', restoredByActorId: other, restoredAt: expect.any(String) })
    expect(shown.hiddenAt ?? null).toBeNull()
    expect(shown.hiddenByActorId ?? null).toBeNull()

    await tick()
    await setStatus(page.pageId, commentSk, 'inactive', member)
    const hidden = await entryOf(page.pageId, commentSk)
    expect(hidden).toMatchObject({
      status: 'inactive',
      hiddenByActorId: member,
      restoredByActorId: other,
      restoredAt: shown.restoredAt,
    })
    expect(hidden.hiddenAt! > hidden.restoredAt!).toBe(true)
  })
})

/**
 * What comment_on_page and the seeds now tell writers (#170): a comment's
 * `[[keyword]]` and `#12` are not indexed, and the same link in a body is.
 * If comments are ever indexed (#117 asks whether they should be), this is the
 * test that has to change, and the descriptions with it.
 */
describe.skipIf(!available)('a link in a comment', () => {
  it('is not found by pages_linking, while the same link in a body is', async () => {
    const keyword = unique('comment-link').toLowerCase()
    const target = await create(unique('target issue'), 'body', 'issue')
    const commented = await create(unique('commented'), 'no links here')
    await mutate('commentOnPage', {
      pageId: commented.pageId,
      body: `moved to [[${keyword}]] and #${target.issueNumber}`,
    })

    type Linking = { pages: { pageId: string }[] }
    const byKeyword = (await query('pagesLinking', { keyword })) as unknown as Linking
    const byIssue = (await query('pagesLinking', { keyword: `#${target.issueNumber}` })) as unknown as Linking
    expect(byKeyword.pages.map((page) => page.pageId)).not.toContain(commented.pageId)
    expect(byIssue.pages.map((page) => page.pageId)).not.toContain(commented.pageId)

    const linking = await create(unique('linking'), `moved to [[${keyword}]] and #${target.issueNumber}`)
    const nowByKeyword = (await query('pagesLinking', { keyword })) as unknown as Linking
    const nowByIssue = (await query('pagesLinking', { keyword: `#${target.issueNumber}` })) as unknown as Linking
    expect(nowByKeyword.pages.map((page) => page.pageId)).toEqual([linking.pageId])
    expect(nowByIssue.pages.map((page) => page.pageId)).toEqual([linking.pageId])
  })
})

/**
 * Progress piling up past a body that no longer says what is true (#176):
 * real issues were read with five and ten comments past a body written once.
 * The server counts them and, when they pile up, suggests folding them in —
 * it never edits, and never refuses.
 */
describe.skipIf(!available)('comments past the body', () => {
  type Commented = { commentSk: string; commentsSinceBody: number | null; fold?: string | null }
  type Read = { currentRevisionId: string; commentsSinceBody?: number | null }
  const comment = (pageId: string, body: string, status?: string) =>
    mutate('commentOnPage', { pageId, body, ...(status ? { status } : {}) }) as unknown as Promise<Commented>
  const read = (pageId: string, revisionId?: string) =>
    query('readPage', { pageId, ...(revisionId ? { revisionId } : {}) }) as unknown as Promise<Read>

  it('counts only the active comments after the current body, and suggests folding from the third', async () => {
    const page = await create(unique('fold'), 'the plan', 'issue')
    expect((await read(page.pageId)).commentsSinceBody).toBe(0)

    const first = await comment(page.pageId, 'did one thing')
    expect(first).toMatchObject({ commentsSinceBody: 1 })
    expect(first.fold ?? undefined).toBeUndefined()
    expect((await comment(page.pageId, 'did another')).fold ?? undefined).toBeUndefined()
    const third = await comment(page.pageId, 'and a third')
    expect(third.commentsSinceBody).toBe(3)
    expect(third.fold).toMatch(/^3 active comments have come since this page's body was last written/)
    expect(third.fold).toMatch(/resolvesComments/)
    expect((await read(page.pageId)).commentsSinceBody).toBe(3)

    // Folded in: the body is written again, with its summary, and two of them hidden.
    const edited = (await mutate('writePage', {
      pageId: page.pageId,
      expectedRevisionId: page.revisionId,
      content: 'the plan, as it now stands',
      comment: 'took in the progress so far',
      resolvesComments: [first.commentSk],
    })) as unknown as { revisionId: string }
    // The summary posted with the revision is not past it; the comments before it are not either.
    expect((await read(page.pageId)).commentsSinceBody).toBe(0)
    expect((await comment(page.pageId, 'after the fold'))).toMatchObject({ commentsSinceBody: 1 })

    // An older revision is not the body the comments moved past.
    expect((await read(page.pageId, page.revisionId)).commentsSinceBody ?? undefined).toBeUndefined()
    expect((await read(page.pageId, edited.revisionId)).commentsSinceBody).toBe(1)
  })

  it('does not count a hidden comment', async () => {
    const page = await create(unique('fold hidden'), 'body')
    const kept = await comment(page.pageId, 'one')
    await comment(page.pageId, 'two')
    await mutate('setCommentStatus', { pageId: page.pageId, commentSks: [kept.commentSk], status: 'inactive' })
    expect((await read(page.pageId)).commentsSinceBody).toBe(1)
  })

  it('says so when an issue is closed past comments its body never took in', async () => {
    const page = await create(unique('fold closing'), 'the plan', 'issue')
    await comment(page.pageId, 'progress')
    const closed = await comment(page.pageId, 'done: it worked', 'inactive')
    expect(closed.commentsSinceBody).toBe(2)
    expect(closed.fold).toMatch(/^2 active comments came after this page's body was last written, and the page is now closed/)
  })

  it('answers the comment without the count when the count cannot be had, and logs why', async () => {
    const page = await create(unique('fold failing'), 'body')
    proxy.onRequest = (event) => {
      if (event.operation === 'Query' && event.body?.Select === 'COUNT') {
        return { status: 400, type: 'com.amazonaws.dynamodb.v20120810#ValidationException', message: 'injected' }
      }
      return undefined
    }
    const errors: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      errors.push(String(line))
    })
    try {
      const answered = await comment(page.pageId, 'still posted')
      expect(answered.commentSk).toBeTruthy()
      expect(answered.commentsSinceBody).toBeNull()
      expect(answered.fold ?? undefined).toBeUndefined()
    } finally {
      spy.mockRestore()
      proxy.onRequest = undefined
    }
    expect(errors.some((line) => line.includes('page.comments_since_body_failed'))).toBe(true)
  })
})

/**
 * The count against how DynamoDB really behaves (#177 review): an index that
 * has not caught up, comments in the same millisecond as the body, a clock
 * that went back, an edit landing while the count is taken, and a count that
 * spans pages.
 */
describe.skipIf(!available)('comments past the body, as the tables really behave', () => {
  type Commented = { commentSk: string; commentsSinceBody: number | null; fold?: string | null }
  type Read = { currentRevisionId: string; commentsSinceBody?: number | null }
  const comment = (pageId: string, body: string, status?: string) =>
    mutate('commentOnPage', { pageId, body, ...(status ? { status } : {}) }) as unknown as Promise<Commented>
  const read = (pageId: string) => query('readPage', { pageId }) as unknown as Promise<Read>

  afterEach(() => {
    vi.useRealTimers()
    proxy.rewriteRequest = undefined
    process.env.COMMENTS_SINCE_BODY_DEADLINE_MS_OVERRIDE = ROOM_MS
  })

  it('still suggests the fold on the third comment while byPageActive has not caught up', async () => {
    const page = await create(unique('fold lagging'), 'the plan', 'issue')
    await comment(page.pageId, 'one')
    await comment(page.pageId, 'two')
    // The index as it is just after a write: missing what was just written —
    // here, everything. A count taken from it would read nothing.
    const counted: Record<string, unknown>[] = []
    proxy.rewriteRequest = (event, body) => {
      if (event.operation !== 'Query') return undefined
      if (body.Select === 'COUNT') counted.push(body)
      if (body.IndexName !== 'byPageActive') return undefined
      return { ...body, ExpressionAttributeValues: { ...(body.ExpressionAttributeValues as object), ':pk': { S: 'not-caught-up' } } }
    }
    const third = await comment(page.pageId, 'three')
    expect(third.commentsSinceBody).toBe(3)
    expect(third.fold).toMatch(/^3 active comments/)
    const closed = await comment(page.pageId, 'done', 'inactive')
    expect(closed.fold).toMatch(/^4 active comments came after .* now closed/)
    // Counted from the table, strongly, not from the index.
    expect(counted.length).toBeGreaterThan(0)
    for (const body of counted) expect(body).toMatchObject({ ConsistentRead: true })
    for (const body of counted) expect(body).not.toHaveProperty('IndexName')
  })

  it('counts comments in the very millisecond of the body, and leaves out only the summary posted with it', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-12T05:00:00.000Z') })
    const page = await create(unique('fold same instant'), 'the plan', 'issue')
    expect((await comment(page.pageId, 'a')).commentsSinceBody).toBe(1)
    expect((await comment(page.pageId, 'b')).commentsSinceBody).toBe(2)
    const third = await comment(page.pageId, 'c')
    expect(third.commentSk.startsWith('2026-11-12T05:00:00.000Z#')).toBe(true)
    expect(third).toMatchObject({ commentsSinceBody: 3 })
    expect(third.fold).toMatch(/^3 active comments/)

    // An edit in the same millisecond, with its summary: the summary is the
    // revision's own and is not counted. The three before it share its instant
    // and cannot be told from comments after it, so they still count — erring
    // toward a suggestion, never away from one.
    await mutate('writePage', {
      pageId: page.pageId,
      expectedRevisionId: page.revisionId,
      content: 'the plan, now',
      comment: 'took in a, b and c',
    })
    expect((await read(page.pageId)).commentsSinceBody).toBe(3)
  })

  it('counts comments written by a clock that went back behind the body', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-12T06:00:00.000Z') })
    const page = await create(unique('fold clock back'), 'the plan', 'issue')
    vi.setSystemTime(new Date('2026-11-12T05:59:00.000Z'))
    const behind = await comment(page.pageId, 'from a slow clock')
    // Stamped no earlier than the page (`notBefore`): the body's own instant.
    expect(behind.commentSk.startsWith('2026-11-12T06:00:00.000Z#')).toBe(true)
    expect(behind.commentsSinceBody).toBe(1)
    await comment(page.pageId, 'again')
    expect((await comment(page.pageId, 'and again')).fold).toMatch(/^3 active comments/)
  })

  it('counts against the body as it stands when an edit lands while the count is taken', async () => {
    const page = await create(unique('fold racing'), 'the plan', 'issue')
    await comment(page.pageId, 'one')
    await comment(page.pageId, 'two')
    let edited = false
    proxy.onRequest = async (event) => {
      if (edited || event.operation !== 'GetItem') return
      if (event.body?.ProjectionExpression !== 'currentRevisionId') return
      edited = true
      proxy.onRequest = undefined
      await mutate('writePage', { pageId: page.pageId, expectedRevisionId: page.revisionId, content: 'folded in' })
    }
    const third = await comment(page.pageId, 'three')
    expect(edited).toBe(true)
    // The three are behind the body that took them in by the time they are counted.
    expect(third.commentsSinceBody).toBe(0)
    expect(third.fold ?? undefined).toBeUndefined()
  })

  it('counts across every page of the query', async () => {
    const page = await create(unique('fold paging'), 'the plan', 'issue')
    for (const body of ['1', '2', '3', '4']) await comment(page.pageId, body)
    let pages = 0
    proxy.rewriteRequest = (event, body) => {
      if (event.operation !== 'Query' || body.Select !== 'COUNT') return undefined
      pages += 1
      return { ...body, Limit: 1 }
    }
    expect((await read(page.pageId)).commentsSinceBody).toBe(4)
    // Four rows and the empty page that says there are no more: exactly the bound.
    expect(pages).toBe(5)
  })

  /**
   * The count is bounded (#177 review): it rides on a read, and on a comment
   * already written, and must not be what times either out. Stopped short, it
   * answers no count — a floor is not one — and still suggests the fold when
   * the floor reaches it.
   */
  it('stops at the page bound, answers no count, and still suggests the fold from what it read', async () => {
    const page = await create(unique('fold bounded'), 'the plan', 'issue')
    for (const body of ['1', '2', '3', '4', '5', '6']) await comment(page.pageId, body)
    let pages = 0
    proxy.rewriteRequest = (event, body) => {
      if (event.operation !== 'Query' || body.Select !== 'COUNT') return undefined
      pages += 1
      return { ...body, Limit: 1 }
    }
    const errors: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      errors.push(String(line))
    })
    try {
      const seventh = await comment(page.pageId, '7')
      expect(pages).toBe(5)
      expect(seventh.commentSk).toBeTruthy()
      expect(seventh.commentsSinceBody).toBeNull()
      expect(seventh.fold).toMatch(/^At least 5 active comments have come since/)
      pages = 0
      expect((await read(page.pageId)).commentsSinceBody).toBeNull()
      expect(pages).toBe(5)
    } finally {
      spy.mockRestore()
    }
    expect(errors.some((line) => line.includes('page.comments_since_body_incomplete') && line.includes('"atLeast":5'))).toBe(
      true,
    )
  })

  /**
   * The reads before the count are under the same deadline (#177 review): the
   * page's current revision and that revision's time. Either one held up —
   * throttled, or retried by the SDK — ends the count, not the invocation.
   */
  const slowRead = async (pageId: string, isTheRead: (body: Record<string, unknown>) => boolean, ms: number) => {
    proxy.onRequest = async (event) => {
      if (event.operation === 'GetItem' && event.body && isTheRead(event.body)) await new Promise((done) => setTimeout(done, ms))
    }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const began = Date.now()
    try {
      const answered = await comment(pageId, 'written before a slow read')
      return { answered, took: Date.now() - began }
    } finally {
      spy.mockRestore()
      proxy.onRequest = undefined
    }
  }
  const onceInHistory = async (pageId: string, body: string) => {
    const history = (await query('pageHistory', { pageId })) as unknown as { entries: { body?: string | null }[] }
    return history.entries.filter((entry) => entry.body === body).length
  }

  for (const [which, isTheRead] of [
    ['the page', (body: Record<string, unknown>) => body.ProjectionExpression === 'currentRevisionId'],
    ['the revision', (body: Record<string, unknown>) => body.ProjectionExpression === 'createdAt'],
  ] as const) {
    it(`gives up when the read of ${which} before the count is slow, and answers the comment`, async () => {
      const page = await create(unique(`fold slow ${which}`), 'the plan', 'issue')
      atTheDeployedDeadline()
      const { answered, took } = await slowRead(page.pageId, isTheRead, HELD_UP_MS)
      expect(took).toBeLessThan(ANSWERED_WITHIN_MS)
      expect(answered.commentSk).toBeTruthy()
      expect(answered.commentsSinceBody).toBeNull()
      expect(answered.fold ?? undefined).toBeUndefined()
      expect(await onceInHistory(page.pageId, 'written before a slow read')).toBe(1)
    })
  }

  it('spends the reads and the query out of one allowance, not one each', async () => {
    const page = await create(unique('fold one allowance'), 'the plan', 'issue')
    atTheDeployedDeadline()
    // Each step alone is inside the deadline; together they are past it. With
    // an allowance each, all three would finish and the count would come back;
    // with one, the count is cut off. So the proof is that no count came back —
    // not a wall-clock bound, which three steps inside one deadline cannot tell
    // apart from the rest of the call waiting on a loaded database (#194).
    proxy.onRequest = async (event) => {
      const slow =
        (event.operation === 'GetItem' && event.body?.ProjectionExpression === 'currentRevisionId') ||
        (event.operation === 'GetItem' && event.body?.ProjectionExpression === 'createdAt') ||
        (event.operation === 'Query' && event.body?.Select === 'COUNT')
      if (slow) await new Promise((done) => setTimeout(done, 450))
    }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let answered: Commented
    try {
      answered = await comment(page.pageId, 'three slow steps')
    } finally {
      spy.mockRestore()
      proxy.onRequest = undefined
    }
    expect(answered.commentsSinceBody).toBeNull()
    expect(await onceInHistory(page.pageId, 'three slow steps')).toBe(1)
  })

  it('gives up on a slow count at its deadline, and answers the comment it has already written', async () => {
    const page = await create(unique('fold slow'), 'the plan', 'issue')
    atTheDeployedDeadline()
    proxy.onRequest = async (event) => {
      if (event.operation === 'Query' && event.body?.Select === 'COUNT') await new Promise((done) => setTimeout(done, HELD_UP_MS))
    }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const began = Date.now()
    let answered: Commented
    try {
      answered = await comment(page.pageId, 'written before the count')
    } finally {
      spy.mockRestore()
      proxy.onRequest = undefined
    }
    // The count's own bound, not the slow query, decided when this answered.
    expect(Date.now() - began).toBeLessThan(ANSWERED_WITHIN_MS)
    expect(answered.commentSk).toBeTruthy()
    expect(answered.commentsSinceBody).toBeNull()
    expect(answered.fold ?? undefined).toBeUndefined()
    // And the comment is there, once: answering did not depend on the count.
    const history = (await query('pageHistory', { pageId: page.pageId })) as unknown as {
      entries: { entry: string; body?: string | null }[]
    }
    expect(history.entries.filter((entry) => entry.body === 'written before the count')).toHaveLength(1)
  })
})

/**
 * Where a new document might belong (#179): real use had twenty one-off
 * records under one repository keyword and a Home that led to none of them.
 * Said back on the write that made one; never a refusal, never an edit.
 */
describe.skipIf(!available)('placement, on a document just created', () => {
  type Created = { pageId: string; revisionId: string; placement?: string | null }
  const make = (title: string, content: string, type = 'document') =>
    mutate('writePage', { title, content, type }) as unknown as Promise<Created>

  afterEach(() => {
    proxy.onRequest = undefined
    process.env.COMMENTS_SINCE_BODY_DEADLINE_MS_OVERRIDE = ROOM_MS
  })

  it('names a subject three other pages already link, with their newest titles, and not itself', async () => {
    const subject = `repo:github.com/example/${unique('placed').replace(/\s/g, '-')}`
    const titles = [unique('record one'), unique('record two'), unique('record three')]
    for (const title of titles) await make(title, `[[${subject}]] did a thing`)
    const fourth = unique('record four')
    const placed = await make(fourth, `[[${subject}]] did another thing`)
    expect(placed.placement).toContain(`When this was written, pages_linking found 3 other pages linking [[${subject}]]`)
    for (const title of titles) expect(placed.placement).toContain(JSON.stringify(title))
    expect(placed.placement).not.toContain(JSON.stringify(fourth))
    expect(placed.placement).toMatch(/belongs as a comment on the document for the subject/)
    expect(placed.placement).toMatch(/When this was written, pages_linking found no page linking this one — a link made a moment ago may not show yet/)
  })

  it('says nothing about a subject only two other pages link', async () => {
    const subject = `project:${unique('pair').replace(/\s/g, '-')}`
    await make(unique('a'), `[[${subject}]]`)
    await make(unique('b'), `[[${subject}]]`)
    const placed = await make(unique('c'), `[[${subject}]]`)
    expect(placed.placement ?? '').not.toMatch(/other pages linking/)
  })

  it('does not say nothing links a page that something already does', async () => {
    const title = unique('wanted subject')
    await make(unique('points at it'), `see [[${title}]]`)
    const placed = await make(title, 'now written')
    expect(placed.placement ?? undefined).toBeUndefined()
  })

  it('is not said on an issue, nor on an edit', async () => {
    const subject = `project:${unique('busy').replace(/\s/g, '-')}`
    for (const n of [1, 2, 3]) await make(unique(`busy ${n}`), `[[${subject}]]`)
    const issue = await make(unique('an issue'), `[[${subject}]]`, 'issue')
    expect(issue.placement ?? undefined).toBeUndefined()
    const document = await make(unique('a document'), `[[${subject}]]`)
    const edited = (await mutate('writePage', {
      pageId: document.pageId,
      expectedRevisionId: document.revisionId,
      content: `[[${subject}]] edited`,
    })) as unknown as Created
    expect(edited.placement ?? undefined).toBeUndefined()
  })

  it('writes the page and answers no placement when the reads are slow or fail', async () => {
    // Placement reads under the count's deadline.
    atTheDeployedDeadline()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const isPostingRead = (event: { operation: string; body?: Record<string, unknown> }) =>
        event.operation === 'Query' && event.body?.IndexName === 'byKeyword'
      proxy.onRequest = async (event) => {
        if (isPostingRead(event)) await new Promise((done) => setTimeout(done, HELD_UP_MS))
      }
      const began = Date.now()
      const slow = await make(unique('slow placement'), 'body')
      expect(Date.now() - began).toBeLessThan(ANSWERED_WITHIN_MS)
      expect(slow.placement).toBeNull()
      expect(((await query('readPage', { pageId: slow.pageId })) as unknown as { content: string }).content).toBe('body')

      proxy.onRequest = (event) => {
        if (isPostingRead(event)) {
          return { status: 400, type: 'com.amazonaws.dynamodb.v20120810#ValidationException', message: 'injected' }
        }
        return undefined
      }
      const failed = await make(unique('failed placement'), 'body')
      expect(failed.placement).toBeNull()
      expect(failed.pageId).toBeTruthy()
    } finally {
      spy.mockRestore()
    }
  })
})

/**
 * The tallies are not the claim (#180 review). `KeywordStat` is moved after
 * the write, a failure there is logged and passed over, and some keywords can
 * be moved and others not, whatever `indexed` said — so placement says only
 * what the posting list shows, and says "at least" when it stopped reading.
 */
describe.skipIf(!available)('placement, when the tallies and the posting list disagree', () => {
  type Created = { pageId: string; placement?: string | null; indexed: boolean }
  const make = (title: string, content: string) =>
    mutate('writePage', { title, content, type: 'document' }) as unknown as Promise<Created>
  const subjectNamed = (label: string) => `project:${unique(label).replace(/\s/g, '-')}`
  const setTally = (keyword: string, count: number) =>
    db.send(
      new UpdateCommand({
        TableName: tableName('KeywordStat', suffix),
        Key: { workspaceId: WORKSPACE_ID, keyword },
        UpdateExpression: 'SET #count = :count',
        ExpressionAttributeNames: { '#count': 'count' },
        ExpressionAttributeValues: { ':count': count },
      }),
    )
  const failTallies = (only?: string) => {
    proxy.onRequest = (event) => {
      if (event.operation !== 'UpdateItem' || event.body?.TableName !== tableName('KeywordStat', suffix)) return
      if (only && !JSON.stringify(event.body.Key ?? {}).includes(only)) return
      return { status: 400, type: 'com.amazonaws.dynamodb.v20120810#ValidationException', message: 'injected' }
    }
  }

  const tally = async (keyword: string) =>
    Number(
      (
        await db.send(
          new GetCommand({
            TableName: tableName('KeywordStat', suffix),
            Key: { workspaceId: WORKSPACE_ID, keyword },
            ConsistentRead: true,
          }),
        )
      ).Item?.count ?? 0,
    )

  afterEach(() => {
    proxy.onRequest = undefined
  })

  it('still finds three when this page’s own tally failed to move', async () => {
    const subject = subjectNamed('own tally')
    for (const n of [1, 2, 3]) await make(unique(`own ${n}`), `[[${subject}]]`)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let placed: Created
    try {
      failTallies()
      placed = await make(unique('own fourth'), `[[${subject}]]`)
    } finally {
      spy.mockRestore()
      proxy.onRequest = undefined
    }
    // The failure really landed: the tally did not count this page.
    expect(await tally(subject)).toBe(3)
    expect(placed.placement).toContain(`When this was written, pages_linking found 3 other pages linking [[${subject}]]`)
  })

  it('still finds three when the tally says none, and claims nothing when it says ten over two', async () => {
    const low = subjectNamed('low tally')
    for (const n of [1, 2, 3]) await make(unique(`low ${n}`), `[[${low}]]`)
    await setTally(low, 0)
    expect((await make(unique('low fourth'), `[[${low}]]`)).placement).toContain(
      `When this was written, pages_linking found 3 other pages linking [[${low}]]`,
    )

    const high = subjectNamed('high tally')
    for (const n of [1, 2]) await make(unique(`high ${n}`), `[[${high}]]`)
    await setTally(high, 10)
    expect((await make(unique('high third'), `[[${high}]]`)).placement ?? '').not.toMatch(/other pages linking/)
  })

  it('names both subjects when only some of this page’s tallies moved', async () => {
    const one = subjectNamed('part one')
    const two = subjectNamed('part two')
    for (const n of [1, 2, 3]) await make(unique(`parts ${n}`), `[[${one}]] [[${two}]]`)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let placed: Created
    try {
      failTallies(one)
      placed = await make(unique('parts fourth'), `[[${one}]] [[${two}]]`)
    } finally {
      spy.mockRestore()
      proxy.onRequest = undefined
    }
    // One tally moved and the other did not.
    expect([await tally(one), await tally(two)]).toEqual([3, 4])
    expect(placed.placement).toContain(`When this was written, pages_linking found 3 other pages linking [[${one}]]`)
    expect(placed.placement).toContain(`When this was written, pages_linking found 3 other pages linking [[${two}]]`)
  })

  it('says "at least" when it stopped reading before the posting list ran out', async () => {
    const busy = subjectNamed('many')
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) await make(unique(`many ${n}`), `[[${busy}]]`)
    const placed = await make(unique('many ninth'), `[[${busy}]]`)
    expect(placed.placement).toMatch(new RegExp(`pages_linking found at least \\d+ other pages linking`))
    expect(placed.placement).not.toMatch(/found 8 other pages/)
  })
})

/**
 * What the index shows is not a fact about the wiki (#180 re-review):
 * `byKeyword` is eventually consistent, and only a few keywords are read.
 * Placement says what it found, when, and how far it looked — never that
 * nothing links a page, nor that it named every busy subject.
 */
describe.skipIf(!available)('placement, read from an index that lags', () => {
  type Created = { pageId: string; placement?: string | null }
  const make = (title: string, content: string) =>
    mutate('writePage', { title, content, type: 'document' }) as unknown as Promise<Created>

  afterEach(() => {
    proxy.rewriteRequest = undefined
  })

  it('does not say nothing links a page when the index has not caught up with a link that is there', async () => {
    const title = unique('linked before')
    await make(unique('links to it'), `see [[${title}]]`)
    // byKeyword as just after that write: the row not yet in it.
    proxy.rewriteRequest = (event, body) => {
      if (event.operation !== 'Query' || body.IndexName !== 'byKeyword') return undefined
      return { ...body, ExpressionAttributeValues: { ...(body.ExpressionAttributeValues as object), ':pk': { S: 'not-caught-up' } } }
    }
    const placed = await make(title, 'now written')
    // What it read is said as what it read, and the advice is conditional.
    expect(placed.placement).toMatch(/^When this was written, pages_linking found no page linking this one/)
    expect(placed.placement).toMatch(/a link made a moment ago may not show yet/)
    expect(placed.placement).toMatch(/If nothing does lead here/)
    expect(placed.placement).not.toMatch(/Nothing links this page/)
  })

  it('says a count is what the index showed then, and that the subjects named are not all of them', async () => {
    const subject = `project:${unique('lagging count').replace(/\s/g, '-')}`
    for (const n of [1, 2, 3]) await make(unique(`lag ${n}`), `[[${subject}]]`)
    const placed = await make(unique('lag fourth'), `[[${subject}]]`)
    expect(placed.placement).toContain(`When this was written, pages_linking found 3 other pages linking [[${subject}]]`)
    expect(placed.placement).toMatch(/the real number can differ/)
    expect(placed.placement).toMatch(/not necessarily its busiest subjects/)
  })
})
