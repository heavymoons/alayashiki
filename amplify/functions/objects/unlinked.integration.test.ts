import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * `list_pages`' `unlinked` (#183), against a real DynamoDB: every active
 * document nothing links, by cursor, checked against the posting list — and
 * refused rather than answered from part of it.
 */
const available = await localAvailable()
const db = DynamoDBDocumentClient.from(localClient())
const stamp = Date.now()
const wiki = `ulW${stamp}`
const all = [wiki]

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler
let proxy: DdbProxy
const member = 'member-unlinked'
/**
 * For the deadline tests: a held-up query takes fifteen seconds, and the
 * refusal has to come in ten, well past the three-second deadline. What that
 * proves is that the deadline decided, not the query; the room is for the rest
 * of the call, which in a full run waits whenever another file is creating
 * tables (#194).
 */
const HELD_UP_MS = 15_000
const ANSWERED_WITHIN_MS = 10_000

const call = (typeName: 'Query' | 'Mutation', fieldName: string, args: Record<string, unknown>) =>
  handler({
    typeName,
    fieldName,
    arguments: { ...args, actorId: member, agent: 'test-agent' },
    identity: { userArn: 'arn:aws:sts::111122223333:assumed-role/alayashiki-mcp/session' },
    source: null,
    request: { headers: {} },
    prev: null,
  })

type Listed = { pages: { pageId: string; title: string }[]; cursor?: string | null; scanned?: number | null }
const unlinked = async (args: Record<string, unknown> = {}) =>
  (await call('Query', 'listDerivedPages', { list: 'unlinked', ...args })) as unknown as Listed
/** Every page of the list, followed to the end. */
const allUnlinked = async (limit: number) => {
  const titles: string[] = []
  let scanned = 0
  let cursor: string | null | undefined
  let calls = 0
  do {
    const page = await unlinked({ limit, ...(cursor ? { cursor } : {}) })
    titles.push(...page.pages.map((entry) => entry.title))
    scanned += page.scanned ?? 0
    cursor = page.cursor
    calls += 1
  } while (cursor)
  return { titles, scanned, calls }
}

const write = (title: string, content: string, type = 'document') => call('Mutation', 'writePage', { title, content, type })

const use = (suffix: string) => {
  useLocalEnvironment(tableEnvironment(suffix))
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
}

beforeAll(async () => {
  if (!available) return
  for (const suffix of all) {
    await createTables(localClient(), suffix)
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
  }
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  use(wiki)
  ;({ handler } = (await import('./handler')) as never)
}, 240_000)

afterEach(() => {
  if (!proxy) return
  proxy.onRequest = undefined
  proxy.rewriteRequest = undefined
})

afterAll(async () => {
  if (!available) return
  await proxy.close()
  for (const suffix of all) await dropTables(localClient(), suffix)
})

describe.skipIf(!available)('the documents nothing links', () => {
  it('lists every document no page links, by cursor, and none that a page does', async () => {
    use(wiki)
    const hub = (await write('Hub', 'see [[Linked one]] and [[Linked two]]')) as { pageId: string }
    await write('Linked one', 'body')
    await write('Linked two', 'body')
    await write('Lonely one', 'body')
    await write('Lonely two', 'links itself: [[Lonely two]]')
    await write('An issue nobody links', 'body', 'issue')

    // Two at a time: some pages hold none, and the cursor still leads on.
    const walked = await allUnlinked(2)
    expect(walked.titles.sort()).toEqual(['Hub', 'Lonely one', 'Lonely two'])
    expect(walked.scanned).toBe(5)
    expect(walked.calls).toBeGreaterThanOrEqual(3)
    expect(hub).toBeTruthy()
  })

  it('stops listing a document once a page links it, and lists it again when that page is deleted', async () => {
    use(wiki)
    const pointer = (await write('Pointer', 'now see [[Lonely one]]')) as { pageId: string; revisionId: string }
    expect((await allUnlinked(25)).titles).not.toContain('Lonely one')

    await call('Mutation', 'deletePage', { pageId: pointer.pageId, expectedRevisionId: pointer.revisionId })
    expect((await allUnlinked(25)).titles).toContain('Lonely one')
  })

  it('does not count a link from a closed page as no link, nor list a closed document', async () => {
    use(wiki)
    const closer = (await write('Closer', 'about [[Lonely two]]')) as { pageId: string }
    await call('Mutation', 'setPageStatus', { pageId: closer.pageId, status: 'inactive' })
    const titles = (await allUnlinked(25)).titles
    expect(titles).not.toContain('Lonely two')
    expect(titles).not.toContain('Closer')
  })

  it('refuses, and lists none, when a check does not finish in time', async () => {
    use(wiki)
    proxy.onRequest = async (event) => {
      if (event.operation === 'Query' && event.body?.IndexName === 'byKeyword') await new Promise((done) => setTimeout(done, HELD_UP_MS))
    }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const began = Date.now()
    try {
      await expect(unlinked({ limit: 5 })).rejects.toThrow(/^invalid: not every document read could be checked/)
    } finally {
      spy.mockRestore()
    }
    expect(Date.now() - began).toBeLessThan(ANSWERED_WITHIN_MS)
  })

  /** The active-documents query, pointed at another partition: what a stale index image hands back. */
  const offer = (type: string, status: string) => {
    proxy.rewriteRequest = (event, body) => {
      if (event.operation !== 'Query' || body.IndexName !== 'byTypeStatus') return undefined
      return {
        ...body,
        ExpressionAttributeValues: {
          ...(body.ExpressionAttributeValues as object),
          ':pk': { S: `WS#${WORKSPACE_ID}#TYPE#${type}#STATUS#${status}` },
        },
      }
    }
  }

  it('lists nothing the table says is no longer an active document, whatever the index offered', async () => {
    use(wiki)
    // Pages the active-documents partition could still hold a moment after they changed.
    const closed = (await write('Closed lately', 'body')) as { pageId: string }
    await call('Mutation', 'setPageStatus', { pageId: closed.pageId, status: 'inactive' })
    try {
      offer('document', 'inactive')
      const fromClosed = await unlinked({ limit: 25 })
      expect(fromClosed.pages).toEqual([])
      expect(fromClosed.scanned).toBe(0)
      offer('issue', 'active')
      expect((await unlinked({ limit: 25 })).pages).toEqual([])
    } finally {
      proxy.rewriteRequest = undefined
    }
  })

  it('refuses within its deadline when the first query is held up', async () => {
    use(wiki)
    proxy.onRequest = async (event) => {
      if (event.operation === 'Query' && event.body?.IndexName === 'byTypeStatus') await new Promise((done) => setTimeout(done, HELD_UP_MS))
    }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const began = Date.now()
    try {
      await expect(unlinked({ limit: 5 })).rejects.toThrow(/^invalid: not every document read could be checked/)
    } finally {
      spy.mockRestore()
    }
    expect(Date.now() - began).toBeLessThan(ANSWERED_WITHIN_MS)
  })

  it('reads on past rows that do not count to the link that does, instead of stalling on them', async () => {
    use(wiki)
    // Linked first by a live page; its own self-link is newer, so it comes first.
    await write('Early linker', 'about [[Self first]]')
    await write('Self first', 'I am [[Self first]]')
    // One posting row per read: the first holds only its own row, with more past it.
    let postingReads = 0
    proxy.rewriteRequest = (event, body) => {
      if (event.operation !== 'Query' || body.IndexName !== 'byKeyword') return undefined
      postingReads += 1
      return { ...body, Limit: 1 }
    }
    try {
      const titles = (await allUnlinked(25)).titles
      expect(titles).not.toContain('Self first')
      expect(postingReads).toBeGreaterThan(1)
    } finally {
      proxy.rewriteRequest = undefined
    }
  })
})

