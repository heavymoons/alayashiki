import { BatchGetCommand, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb'
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { PAGE_READ_BUDGET_BYTES } from '../../shared/constants'
import { listRevisions, pageHistory, readPage } from './page-reads'

/**
 * Opening a page whose revision cannot be read.
 *
 * The page row names its current revision; the revision is a second read. If
 * that read comes back empty — an eventually consistent read that has not seen
 * the revision yet, or a revision that is simply not there — the page must not
 * open as an empty body under that revision's id, because an edit against it
 * would pass the compare-and-swap and write the emptiness back (#118 §8-13).
 * DynamoDB Local answers every read consistently, so the miss is injected here.
 */
beforeAll(() => {
  for (const variable of ['PAGE_TABLE', 'PAGE_REVISION_TABLE', 'COMMENT_TABLE']) {
    process.env[variable] = `${variable}-unit`
  }
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** A client that has the page, has no revision, and records what it was asked. */
const missingRevision = () => {
  const asked: unknown[] = []
  const client = {
    send: async (command: unknown) => {
      asked.push(command)
      if (command instanceof GetCommand && command.input.TableName === 'PAGE_TABLE-unit') {
        return { Item: { workspaceId: 'w', pageId: 'page-1', currentRevisionId: 'rev-9' } }
      }
      if (command instanceof GetCommand) return {}
      if (command instanceof QueryCommand) return { Items: [] }
      throw new Error('unexpected command')
    },
  } as unknown as DynamoDBDocumentClient
  return { client, asked }
}

describe('opening a page', () => {
  it('reads the revision strongly, as it reads the page', async () => {
    const { client, asked } = missingRevision()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await readPage(client, { workspaceRef: 'ref-unit', pageId: 'page-1' }).catch(() => undefined)
    const revisionRead = asked.find(
      (command) => command instanceof GetCommand && command.input.TableName === 'PAGE_REVISION_TABLE-unit',
    ) as GetCommand
    expect(revisionRead.input.ConsistentRead).toBe(true)
  })

  it('refuses, and says so, rather than open a missing revision as an empty body', async () => {
    const { client } = missingRevision()
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(readPage(client, { workspaceRef: 'ref-unit', pageId: 'page-1' })).rejects.toThrow(/rev-9/)
    expect(logged).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(logged.mock.calls[0]![0]))).toEqual({
      event: 'page.revision_missing',
      pageId: 'page-1',
      revisionId: 'rev-9',
    })
  })
})

/**
 * A page's history, read from two tables as one list.
 *
 * Against a client that pages like DynamoDB — a `Limit`, an
 * `ExclusiveStartKey`, and a `LastEvaluatedKey` while rows remain — because the
 * properties worth holding are about paging: every row comes back exactly
 * once, in time order, across as many calls as it takes, including the calls
 * where only one of the two tables has anything to give.
 */
describe("a page's history", () => {
  const ref = 'ref-unit'
  type Row = Record<string, unknown>
  const revision = (n: number, at: string): Row => ({
    workspacePageId: 'ws-default#page-1',
    revisionId: `rev-${n}`,
    createdAt: at,
    createdByActorId: 'member-1',
    title: 'T',
    type: 'document',
    contentBytes: n,
    // A body the listing must never carry, whatever the table holds.
    content: `body ${n}`,
  })
  const comment = (n: number, at: string, over: Row = {}): Row => ({
    workspacePageId: 'ws-default#page-1',
    commentSk: `${at}#c-${n}`,
    commentId: `c-${n}`,
    createdAt: at,
    createdByActorId: 'member-2',
    kind: 'comment',
    body: `comment ${n}`,
    status: 'active',
    ...over,
  })
  const at = (second: number) => `2026-10-29T00:00:${String(second).padStart(2, '0')}.000Z`

  /**
   * A table that answers queries the way DynamoDB does, sorted on its sort key.
   *
   * `lagging` is the table as it is now, when what `revisions` and `comments`
   * hold is what an index or an eventually consistent read still answers with
   * (#231): a strong read — a `BatchGet`, or a query with `ConsistentRead` —
   * gets `now`, and everything else the rows a moment behind.
   */
  const pagingClient = (revisions: Row[], comments: Row[], lagging?: { page: Row; now: { revisions: Row[]; comments: Row[] } }) => {
    const asked: QueryCommand[] = []
    const strong: unknown[] = []
    const client = {
      send: async (command: unknown) => {
        if (command instanceof GetCommand && command.input.TableName === 'PAGE_TABLE-unit') {
          strong.push(command)
          return { Item: lagging?.page ?? { workspaceId: 'ws-default', pageId: 'page-1' } }
        }
        if (command instanceof BatchGetCommand) {
          strong.push(command)
          const tableName = Object.keys(command.input.RequestItems!)[0]!
          const request = command.input.RequestItems![tableName]!
          const isRevisions = tableName === 'PAGE_REVISION_TABLE-unit'
          const idKey = isRevisions ? 'revisionId' : 'commentSk'
          const rows = lagging ? (isRevisions ? lagging.now.revisions : lagging.now.comments) : []
          const keys = (request.Keys ?? []).map((key) => key[idKey])
          return { Responses: { [tableName]: rows.filter((row) => keys.includes(row[idKey])) } }
        }
        if (!(command instanceof QueryCommand)) throw new Error('unexpected command')
        asked.push(command)
        const input = command.input
        const isRevisions = input.TableName === 'PAGE_REVISION_TABLE-unit'
        const sortKey = isRevisions ? 'createdAt' : 'commentSk'
        const idKey = isRevisions ? 'revisionId' : 'commentSk'
        const fresh = lagging !== undefined && input.ConsistentRead === true && !input.IndexName
        const rows = [
          ...(fresh ? (isRevisions ? lagging!.now.revisions : lagging!.now.comments) : isRevisions ? revisions : comments),
        ].sort((a, b) =>
          String(a[sortKey]).localeCompare(String(b[sortKey])),
        )
        if (input.ScanIndexForward === false) rows.reverse()
        const start = input.ExclusiveStartKey
        const from = start ? rows.findIndex((row) => row[idKey] === start[idKey]) + 1 : 0
        const slice = rows.slice(from, from + (input.Limit ?? rows.length))
        const more = from + slice.length < rows.length
        const last = slice[slice.length - 1]
        // A projection, as DynamoDB applies one: only the attributes named.
        const projected = input.ProjectionExpression
          ? slice.map((row) => {
              const names = input.ExpressionAttributeNames ?? {}
              const kept: Row = {}
              for (const token of input.ProjectionExpression!.split(',').map((t) => t.trim())) {
                const name = names[token] ?? token
                if (name in row) kept[name] = row[name]
              }
              return kept
            })
          : slice
        return {
          Items: projected,
          ...(more && last
            ? {
                LastEvaluatedKey: isRevisions
                  ? { workspacePageId: last.workspacePageId, revisionId: last.revisionId, createdAt: last.createdAt }
                  : { workspacePageId: last.workspacePageId, commentSk: last.commentSk },
              }
            : {}),
        }
      },
    } as unknown as DynamoDBDocumentClient
    return { client, asked, strong }
  }

  // Revisions at 1, 2, 3, 4 and 9; comments at 5, 6, 7 and 8 — so with two
  // rows a call, the second and third calls take from one table only.
  const revisions = [revision(1, at(1)), revision(2, at(2)), revision(3, at(3)), revision(4, at(4)), revision(9, at(9))]
  const comments = [
    comment(5, at(5)),
    comment(6, at(6), { status: 'inactive', resolvedRevisionId: 'rev-9', hiddenAt: at(10) }),
    comment(7, at(7), { kind: 'event', status: undefined, fromStatus: 'active', toStatus: 'inactive' }),
    comment(8, at(8)),
  ]

  const walk = async (client: DynamoDBDocumentClient, newestFirst = false) => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let call = 0; call < 20; call += 1) {
      const page = await pageHistory(client, { workspaceRef: ref, pageId: 'page-1', limit: 2, cursor, descending: newestFirst })
      seen.push(...page.entries.map((entry) => ('revisionId' in entry ? entry.revisionId : entry.commentId)))
      cursor = page.cursor
      if (!cursor) return seen
    }
    throw new Error('the history never ended')
  }

  it('returns every row once, in time order, across calls that each take from one table only', async () => {
    const { client } = pagingClient(revisions, comments)
    expect(await walk(client)).toEqual(['rev-1', 'rev-2', 'rev-3', 'rev-4', 'c-5', 'c-6', 'c-7', 'c-8', 'rev-9'])
  })

  it('does the same newest first', async () => {
    const { client } = pagingClient(revisions, comments)
    expect(await walk(client, true)).toEqual(['rev-9', 'c-8', 'c-7', 'c-6', 'c-5', 'rev-4', 'rev-3', 'rev-2', 'rev-1'])
  })

  it('keeps two rows written in the same millisecond apart', async () => {
    // One write can leave a revision and an event at one time; a key of the
    // time alone, or one id for the whole page, would merge them into one.
    const { client } = pagingClient([revision(1, at(1))], [comment(1, at(1), { kind: 'event' })])
    expect(await walk(client)).toHaveLength(2)
  })

  it('carries hidden comments with their bodies and status, events as events, and no revision body', async () => {
    const { client } = pagingClient(revisions, comments)
    const { entries } = await pageHistory(client, { workspaceRef: ref, pageId: 'page-1', limit: 100 })
    const hidden = entries.find((entry) => entry.entry === 'comment' && entry.commentId === 'c-6')
    expect(hidden).toMatchObject({ body: 'comment 6', status: 'inactive', resolvedRevisionId: 'rev-9' })
    expect(entries.find((entry) => entry.entry === 'event')).toMatchObject({ fromStatus: 'active', toStatus: 'inactive' })
    for (const entry of entries.filter((e) => e.entry === 'revision')) expect(entry).not.toHaveProperty('content')
  })

  it('carries who showed a comment again and when, beside who hid it', async () => {
    const { client } = pagingClient(
      [revision(1, at(1))],
      [
        comment(2, at(2), { restoredAt: at(4), restoredByActorId: 'member-3' }),
        comment(3, at(3), {
          status: 'inactive',
          hiddenAt: at(6),
          hiddenByActorId: 'member-4',
          restoredAt: at(5),
          restoredByActorId: 'member-3',
        }),
      ],
    )
    const { entries } = await pageHistory(client, { workspaceRef: ref, pageId: 'page-1', limit: 100 })
    expect(entries.find((entry) => 'commentId' in entry && entry.commentId === 'c-2')).toMatchObject({
      status: 'active',
      restoredAt: at(4),
      restoredByActorId: 'member-3',
    })
    expect(entries.find((entry) => 'commentId' in entry && entry.commentId === 'c-3')).toMatchObject({
      status: 'inactive',
      hiddenAt: at(6),
      hiddenByActorId: 'member-4',
      restoredAt: at(5),
      restoredByActorId: 'member-3',
    })
  })

  /**
   * A hundred rows is a legal call, and each comment row carries its body: a
   * history of large comments must come back in answers that can be sent,
   * still every row once and in order. Here the whole history is one table
   * page per stream, so the first call's merge reaches the end of both — and
   * the rows the budget left out are still owed a cursor.
   */
  it('stops at the byte budget, and resumes after the last row it returned', async () => {
    const large = 'x'.repeat(60_000)
    const many = Array.from({ length: 40 }, (_, n) => comment(n + 10, `2026-10-29T00:01:${String(n).padStart(2, '0')}.000Z`, { body: `${n} ${large}` }))
    const expected = ['rev-1', ...many.map((row) => String(row.commentId)), 'rev-9']
    for (const newestFirst of [false, true]) {
      const { client } = pagingClient([revision(1, at(1)), revision(9, '2026-10-29T00:02:00.000Z')], many)
      const seen: string[] = []
      let cursor: string | undefined
      let calls = 0
      do {
        const page = await pageHistory(client, { workspaceRef: ref, pageId: 'page-1', limit: 100, cursor, descending: newestFirst })
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(PAGE_READ_BUDGET_BYTES + 1024)
        expect(page.entries.length).toBeGreaterThan(0)
        seen.push(...page.entries.map((entry) => ('revisionId' in entry ? entry.revisionId : entry.commentId)))
        cursor = page.cursor
        calls += 1
      } while (cursor && calls < 20)
      expect(calls).toBeGreaterThan(1)
      expect(seen).toEqual(newestFirst ? [...expected].reverse() : expected)
    }
  })

  it('returns one row past the budget rather than none, so the cursor moves', async () => {
    // Escaped six times over as JSON: each row alone is past the budget.
    const huge = '\u0001'.repeat(200_000)
    const { client } = pagingClient([], Array.from({ length: 3 }, (_, n) => comment(n, at(n), { body: huge })))
    const seen: string[] = []
    let cursor: string | undefined
    for (let call = 0; call < 3; call += 1) {
      const page = await pageHistory(client, { workspaceRef: ref, pageId: 'page-1', limit: 100, cursor })
      expect(page.entries).toHaveLength(1)
      seen.push(...page.entries.map((entry) => ('commentId' in entry ? entry.commentId : '')))
      cursor = page.cursor
    }
    expect(seen).toEqual(['c-0', 'c-1', 'c-2'])
    expect(cursor).toBeUndefined()
  })

  it("refuses a cursor from another page's history", async () => {
    const { client } = pagingClient(revisions, comments)
    const first = await pageHistory(client, { workspaceRef: ref, pageId: 'page-1', limit: 2 })
    await expect(
      pageHistory(client, { workspaceRef: ref, pageId: 'page-2', limit: 2, cursor: first.cursor }),
    ).rejects.toThrow(/different page/)
  })

  it('lists revisions without their bodies, by byPageTime', async () => {
    const { client, asked } = pagingClient(revisions, comments)
    const listed = await listRevisions(client, { workspaceRef: ref, pageId: 'page-1', limit: 3 })
    expect(listed.revisions.map((row) => row.revisionId)).toEqual(['rev-1', 'rev-2', 'rev-3'])
    expect(listed.revisions[0]).not.toHaveProperty('content')
    expect(listed.cursor).toBeDefined()
    expect(asked[0]!.input.IndexName).toBe('byPageTime')
    const rest = await listRevisions(client, { workspaceRef: ref, pageId: 'page-1', limit: 3, cursor: listed.cursor })
    expect(rest.revisions.map((row) => row.revisionId)).toEqual(['rev-4', 'rev-9'])
    expect(rest.cursor).toBeUndefined()
  })

  /**
   * Straight after a redaction (#231), with the index and the table's
   * eventually consistent reads a moment behind: they still hold the old
   * title and the old comment body, and the table itself does not.
   */
  describe('straight after a redaction, with the index behind', () => {
    const redactedAt = at(20)
    const stale = {
      revisions: [{ ...revision(1, at(1)), title: 'the secret title' }, revision(2, at(2))],
      comments: [comment(3, at(3), { body: 'the secret body' }), comment(4, at(4))],
    }
    const now = {
      revisions: [
        { ...revision(1, at(1)), title: '', contentBytes: 0, content: '', redactedAt, redactedByActorId: 'admin-1' },
        revision(2, at(2)),
      ],
      comments: [
        comment(3, at(3), { body: '', status: 'inactive', redactedAt, redactedByActorId: 'admin-1' }),
        comment(4, at(4)),
      ],
    }
    const page = { workspaceId: 'ws-default', pageId: 'page-1', historyRedactedAt: redactedAt }

    it('never returns what was redacted, and says it was', async () => {
      const { client } = pagingClient(stale.revisions, stale.comments, { page, now })
      const { entries } = await pageHistory(client, { workspaceRef: ref, pageId: 'page-1' })
      expect(JSON.stringify(entries)).not.toMatch(/secret/)
      const first = entries.find((entry) => 'revisionId' in entry && entry.revisionId === 'rev-1')!
      expect(first).toMatchObject({ title: '', contentBytes: 0, redactedAt, redactedByActorId: 'admin-1' })
      const third = entries.find((entry) => 'commentId' in entry && entry.commentId === 'c-3')!
      expect(third).toMatchObject({ body: '', status: 'inactive', redactedAt })
      // What was not redacted is as it was.
      expect(entries.find((entry) => 'revisionId' in entry && entry.revisionId === 'rev-2')).toMatchObject({ title: 'T' })
    })

    it('reads the comments strongly, and the revisions it returns by key', async () => {
      const { client, asked, strong } = pagingClient(stale.revisions, stale.comments, { page, now })
      await pageHistory(client, { workspaceRef: ref, pageId: 'page-1' })
      const commentQuery = asked.find((command) => command.input.TableName === 'COMMENT_TABLE-unit')!
      expect(commentQuery.input.ConsistentRead).toBe(true)
      const checked = strong.find((command) => command instanceof BatchGetCommand) as BatchGetCommand
      const request = checked.input.RequestItems!['PAGE_REVISION_TABLE-unit']!
      expect(request.ConsistentRead).toBe(true)
      expect(request.Keys!.map((key) => key.revisionId)).toEqual(['rev-1', 'rev-2'])
    })

    it('adds nothing to the history of a page that was never redacted', async () => {
      const { client, asked, strong } = pagingClient(revisions, comments)
      await pageHistory(client, { workspaceRef: ref, pageId: 'page-1' })
      expect(strong.filter((command) => command instanceof BatchGetCommand)).toHaveLength(0)
      expect(asked.every((command) => command.input.ConsistentRead !== true)).toBe(true)
    })
  })
})

/**
 * Opening a page straight after a comment on it was redacted (#231):
 * `byPageActive` may still offer the comment, body and all, and the table no
 * longer has it active.
 */
describe('opening a page straight after a redaction, with byPageActive behind', () => {
  const redactedAt = '2026-11-21T10:00:00.000Z'
  const row = (n: number, over: Record<string, unknown> = {}) => ({
    workspacePageId: 'ws-default#page-1',
    activeCommentPk: 'ws-default#page-1#active',
    commentSk: `2026-11-20T00:00:0${n}.000Z#c-${n}`,
    commentId: `c-${n}`,
    createdAt: `2026-11-20T00:00:0${n}.000Z`,
    createdByActorId: 'member-2',
    kind: 'comment',
    status: 'active',
    body: `comment ${n}`,
    ...over,
  })

  const client = (page: Record<string, unknown>) => {
    const asked: unknown[] = []
    const send = async (command: unknown) => {
      asked.push(command)
      if (command instanceof GetCommand && command.input.TableName === 'PAGE_TABLE-unit') return { Item: page }
      if (command instanceof GetCommand) return { Item: { revisionId: 'rev-9', content: 'body', createdAt: '2026-11-19T00:00:00.000Z' } }
      // The index, a moment behind: it still has comment 1 active, with its old body.
      if (command instanceof QueryCommand) return { Items: [row(1, { body: 'the secret body' }), row(2)] }
      if (command instanceof BatchGetCommand) {
        // The table now: comment 1 was redacted.
        return {
          Responses: {
            'COMMENT_TABLE-unit': [
              { commentSk: row(1).commentSk, redactedAt, redactedByActorId: 'admin-1' },
              { commentSk: row(2).commentSk },
            ],
          },
        }
      }
      throw new Error('unexpected command')
    }
    return { client: { send } as unknown as DynamoDBDocumentClient, asked }
  }

  it('does not return a comment the table has redacted', async () => {
    const page = { workspaceId: 'w', pageId: 'page-1', currentRevisionId: 'rev-9', historyRedactedAt: redactedAt }
    const { client: reader, asked } = client(page)
    const opened = await readPage(reader, { workspaceRef: 'ref-unit', pageId: 'page-1' })
    expect(JSON.stringify(opened)).not.toMatch(/secret/)
    expect(opened!.activeComments.map((comment) => comment.commentId)).toEqual(['c-2'])
    const checked = asked.find((command) => command instanceof BatchGetCommand) as BatchGetCommand
    expect(checked.input.RequestItems!['COMMENT_TABLE-unit']!.ConsistentRead).toBe(true)
  })

  it('checks nothing more on a page that was never redacted', async () => {
    const page = { workspaceId: 'w', pageId: 'page-1', currentRevisionId: 'rev-9' }
    const { client: reader, asked } = client(page)
    const opened = await readPage(reader, { workspaceRef: 'ref-unit', pageId: 'page-1' })
    expect(opened!.activeComments).toHaveLength(2)
    expect(asked.some((command) => command instanceof BatchGetCommand)).toBe(false)
  })
})
