import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { KEYWORD_BATCH_ACTIONS, WORKSPACE_ID } from '../../shared/constants'
import {
  documentName,
  indexPendingPk,
  issueName,
  keywordPk,
  keywordStatSk,
  linkedSk,
  vocabularyPk,
  wantedPk,
  workspacePageId,
} from '../../shared/keys'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbEvent, DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The page writes against a real DynamoDB.
 *
 * What these check is what a condition does, which reading the code cannot
 * settle: that two documents cannot take one title, that a rename and a create
 * racing for a title leave exactly one owner, that a keyword catch-up refused
 * halfway is finished correctly by whoever comes next, and that a status change
 * does not collide with an edit.
 *
 * Two clients: `db` straight to the database, and `slow` through a proxy where
 * a hook can act between two of a write's requests — which is the only place
 * an interleaving can be arranged rather than hoped for.
 */
const suffix = `pag${Date.now()}`
const available = await localAvailable()
const direct = DynamoDBDocumentClient.from(localClient())
const env = tableEnvironment(suffix)
const ref = 'workspace-ref-pages'
const who = { actorId: 'member-1' }

type Pages = typeof import('./pages')
type Reads = typeof import('./page-reads')
let pages: Pages
let reads: Reads
let collectPendingIndexes: (
  cutoff: string,
  deadline: number,
) => Promise<{ indexed: number; rowsFailed: number; drained: boolean }>
let recountKeywordStats: (
  now: string,
  cutoff: string,
  deadline: number,
) => Promise<{ examined: number; observed: number; corrected: number; rowsFailed: number; drained: boolean }>
let proxy: DdbProxy
let slow: DynamoDBDocumentClient

beforeAll(async () => {
  if (!available) return
  await createTables(localClient(), suffix)
  useLocalEnvironment(env)
  pages = await import('./pages')
  reads = await import('./page-reads')
  ;({ collectPendingIndexes, recountKeywordStats } = (await import('../reconcile/handler')) as never)
  proxy = await startDdbProxy(LOCAL_ENDPOINT)
  slow = DynamoDBDocumentClient.from(localClient(proxy.endpoint))
})

afterEach(() => {
  if (proxy) proxy.onRequest = undefined
})

afterAll(async () => {
  if (!available) return
  await proxy.close()
  await dropTables(localClient(), suffix)
})

const unique = (label: string) => `${label}-${Math.random().toString(36).slice(2, 8)}`

const pageRow = async (pageId: string) =>
  (
    await direct.send(
      new GetCommand({
        TableName: tableName('Page', suffix),
        Key: { workspaceId: WORKSPACE_ID, pageId },
        ConsistentRead: true,
      }),
    )
  ).Item!

const keywordRows = async (pageId: string): Promise<string[]> => {
  const { Items } = await direct.send(
    new QueryCommand({
      TableName: tableName('PageKeyword', suffix),
      KeyConditionExpression: 'workspacePageId = :k',
      ExpressionAttributeValues: { ':k': workspacePageId(WORKSPACE_ID, pageId) },
      ConsistentRead: true,
    }),
  )
  return (Items ?? []).map((item) => String(item.keyword)).sort()
}

const nameRow = async (name: string) =>
  (
    await direct.send(
      new GetCommand({
        TableName: tableName('PageName', suffix),
        Key: { workspaceId: WORKSPACE_ID, name },
        ConsistentRead: true,
      }),
    )
  ).Item

const stat = async (keyword: string) =>
  (
    await direct.send(
      new GetCommand({
        TableName: tableName('KeywordStat', suffix),
        Key: { workspaceId: WORKSPACE_ID, keyword },
        ConsistentRead: true,
      }),
    )
  ).Item

const links = (keywords: readonly string[]) => keywords.map((keyword) => `[[${keyword}]]`).join(' ')
const set = (label: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${label} ${String(i).padStart(3, '0')}`)

const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected a refusal')
}

/** The catch-up's own batches: transactions that write `PageKeyword`. */
const isCatchUp = (event: DdbEvent) =>
  event.operation === 'TransactWriteItems' &&
  (event.transactTables ?? []).includes(tableName('PageKeyword', suffix))

describe.skipIf(!available)('creating and editing', () => {
  it('writes the page, its name, its revision and its keyword rows', async () => {
    const title = unique('Design')
    const created = await pages.createPage(direct, {
      type: 'document',
      title,
      content: 'see [[Alpha]] and [[beta|B]] and #7',
      ...who,
    })
    expect(created.indexed).toBe(true)

    const page = await pageRow(created.pageId)
    expect(page.currentRevisionId).toBe(created.revisionId)
    expect(page.indexedRevisionId).toBe(created.revisionId)
    expect(page.indexPendingPk).toBeUndefined()
    expect(page.keywords).toEqual(['alpha', 'beta', '#7'])
    expect(await keywordRows(created.pageId)).toEqual(['#7', 'alpha', 'beta'])
    expect((await nameRow(documentName(title.toLowerCase())))?.pageId).toBe(created.pageId)
    expect(await reads.resolveDocument(direct, `  ${title.toUpperCase()} `)).toBe(created.pageId)
  })

  it('refuses an edit against a revision that is no longer current', async () => {
    const created = await pages.createPage(direct, {
      type: 'document',
      title: unique('Cas'),
      content: 'one',
      ...who,
    })
    await pages.editPage(direct, {
      pageId: created.pageId,
      expectedRevisionId: created.revisionId,
      content: 'two',
      ...who,
    })
    const stale = await refusal(
      pages.editPage(direct, {
        pageId: created.pageId,
        expectedRevisionId: created.revisionId,
        content: 'three',
        ...who,
      }),
    )
    expect(stale).toBeInstanceOf(pages.PageRefusal)
    expect((stale as InstanceType<Pages['PageRefusal']>).code).toBe('conflict')
  })

  it('lets one of two edits of the same revision win, in the transaction', async () => {
    const created = await pages.createPage(direct, {
      type: 'document',
      title: unique('Race'),
      content: 'start',
      ...who,
    })
    // Both read the page before either writes, so the read-time check passes
    // for both and only the condition can tell them apart.
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    let held = 0
    proxy.onRequest = async (event) => {
      if (event.operation === 'TransactWriteItems' && !isCatchUp(event)) {
        held += 1
        if (held === 2) release()
        await gate
      }
    }
    const results = await Promise.allSettled(
      ['left', 'right'].map((content) =>
        pages.editPage(slow, {
          pageId: created.pageId,
          expectedRevisionId: created.revisionId,
          content,
          ...who,
        }),
      ),
    )
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const lost = results.find((result) => result.status === 'rejected') as PromiseRejectedResult
    expect((lost.reason as InstanceType<Pages['PageRefusal']>).code).toBe('conflict')
  })

  it('writes neither the revision nor the comment an edit carries when another edit wins in the transaction', async () => {
    const created = await pages.createPage(direct, {
      type: 'document',
      title: unique('Summarised race'),
      content: 'start',
      ...who,
    })
    // The edit with a comment has read the page and passed the read-time
    // check; another edit commits before its transaction is sent, so only the
    // condition stands between the comment and a revision that never landed.
    let winner: { revisionId: string } | undefined
    proxy.onRequest = async (event) => {
      if (event.operation !== 'TransactWriteItems' || isCatchUp(event)) return
      proxy.onRequest = undefined
      winner = await pages.editPage(direct, {
        pageId: created.pageId,
        expectedRevisionId: created.revisionId,
        content: 'theirs',
        ...who,
      })
    }
    const lost = await refusal(
      pages.editPage(slow, {
        pageId: created.pageId,
        expectedRevisionId: created.revisionId,
        content: 'mine',
        comment: 'my summary of mine',
        ...who,
      }),
    )
    expect((lost as InstanceType<Pages['PageRefusal']>).code).toBe('conflict')

    const page = await pageRow(created.pageId)
    expect(page.currentRevisionId).toBe(winner!.revisionId)
    expect(page.commentCount).toBe(0)
    expect(page.activeCommentCount).toBe(0)
    expect(await reads.readTimeline(direct, created.pageId)).toEqual([])
  })

  it('counts the comment an edit carries with the revision, in one transaction', async () => {
    const created = await pages.createPage(direct, {
      type: 'document',
      title: unique('Summarised'),
      content: 'start',
      comment: 'first draft',
      ...who,
    })
    // Every request that wrote the thread, and which tables each one named.
    const writes: string[][] = []
    proxy.onRequest = (event) => {
      const tables = event.transactTables ?? []
      if (event.operation === 'TransactWriteItems' && tables.includes(tableName('Comment', suffix))) {
        writes.push([...tables].sort())
      }
      if (event.table === tableName('Comment', suffix)) writes.push([event.operation])
    }
    const edited = await pages.editPage(slow, {
      pageId: created.pageId,
      expectedRevisionId: created.revisionId,
      content: 'second',
      comment: 'second draft',
      ...who,
    })
    expect(writes).toEqual([
      [tableName('Comment', suffix), tableName('Page', suffix), tableName('PageRevision', suffix)].sort(),
    ])

    const page = await pageRow(created.pageId)
    expect(page.currentRevisionId).toBe(edited.revisionId)
    expect(page.commentCount).toBe(2)
    expect(page.activeCommentCount).toBe(2)
    const timeline = await reads.readTimeline(direct, created.pageId)
    expect(timeline.map((row) => [row.commentSk, row.body, row.postedWithRevisionId, row.kind, row.status])).toEqual([
      [created.commentSk, 'first draft', created.revisionId, 'comment', 'active'],
      [edited.commentSk, 'second draft', edited.revisionId, 'comment', 'active'],
    ])
    // At the revision's own time, so the history puts them side by side.
    expect(timeline[1]!.createdAt).toBe(edited.updatedAt)
  })

  it('lets only one of two documents with the same title be created', async () => {
    const title = unique('Twin')
    const results = await Promise.allSettled([
      pages.createPage(direct, { type: 'document', title, content: 'a', ...who }),
      pages.createPage(direct, { type: 'document', title: title.toUpperCase(), content: 'b', ...who }),
    ])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const lost = results.find((result) => result.status === 'rejected') as PromiseRejectedResult
    expect((lost.reason as InstanceType<Pages['PageRefusal']>).code).toBe('nameTaken')
  })

  it('lets a rename and a create racing for one title leave exactly one owner', async () => {
    const from = unique('Alpha')
    const to = unique('Beta')
    const existing = await pages.createPage(direct, { type: 'document', title: from, content: 'x', ...who })

    // Hold the rename's transaction until the create has read nothing in its
    // way, then let both go.
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    let held = 0
    proxy.onRequest = async (event) => {
      if (event.operation === 'TransactWriteItems' && !isCatchUp(event)) {
        held += 1
        if (held === 2) release()
        await gate
      }
    }
    const results = await Promise.allSettled([
      pages.editPage(slow, {
        pageId: existing.pageId,
        expectedRevisionId: existing.revisionId,
        title: to,
        ...who,
      }),
      pages.createPage(slow, { type: 'document', title: to, content: 'y', ...who }),
    ])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const lost = results.find((result) => result.status === 'rejected') as PromiseRejectedResult
    expect((lost.reason as InstanceType<Pages['PageRefusal']>).code).toBe('nameTaken')

    const owner = (await nameRow(documentName(to.toLowerCase())))?.pageId
    if (results[0]!.status === 'fulfilled') {
      expect(owner).toBe(existing.pageId)
      // The old title is free the moment the rename commits.
      expect(await nameRow(documentName(from.toLowerCase()))).toBeUndefined()
      await pages.createPage(direct, { type: 'document', title: from, content: 'reuse', ...who })
    } else {
      expect(owner).toBe((results[1] as PromiseFulfilledResult<{ pageId: string }>).value.pageId)
      expect((await nameRow(documentName(from.toLowerCase())))?.pageId).toBe(existing.pageId)
    }
  })

  it('keeps an issue its number through becoming a document and back', async () => {
    const issue = await pages.createPage(direct, { type: 'issue', title: 'Do it', content: 'x', ...who })
    const title = unique('Now a document')
    const asDocument = await pages.editPage(direct, {
      pageId: issue.pageId,
      expectedRevisionId: issue.revisionId,
      type: 'document',
      title,
      ...who,
    })
    expect(await reads.resolveDocument(direct, title)).toBe(issue.pageId)
    expect(await reads.resolveIssue(direct, issue.issueNumber!)).toBe(issue.pageId)

    const back = await pages.editPage(direct, {
      pageId: issue.pageId,
      expectedRevisionId: asDocument.revisionId,
      type: 'issue',
      ...who,
    })
    expect(back.issueNumber).toBeUndefined()
    expect((await pageRow(issue.pageId)).issueNumber).toBe(issue.issueNumber)
    expect(await reads.resolveDocument(direct, title)).toBeUndefined()
  })

  it('refuses every write while an import holds the workspace, before sending anything', async () => {
    const before = await pages.createPage(direct, { type: 'document', title: unique('Before'), content: 'x', ...who })
    await direct.send(
      new PutCommand({
        TableName: tableName('Workspace', suffix),
        Item: {
          workspaceId: WORKSPACE_ID,
          transferKind: 'import',
          transferId: 'import-1',
          transferPhase: 'importing',
        },
      }),
    )
    // Every request the writes make, as they reach the database.
    const seen: DdbEvent[] = []
    proxy.onRequest = (event) => {
      seen.push(event)
    }
    try {
      for (const write of [
        () => pages.createPage(slow, { type: 'document', title: unique('Held'), content: 'x', ...who }),
        () =>
          pages.editPage(slow, {
            pageId: before.pageId,
            expectedRevisionId: before.revisionId,
            content: 'y',
            ...who,
          }),
        () => pages.addComment(slow, { pageId: before.pageId, body: 'held', ...who }),
        () => pages.setPageStatus(slow, { pageId: before.pageId, status: 'inactive', ...who }),
        () => pages.deletePage(slow, { pageId: before.pageId, expectedRevisionId: before.revisionId, ...who }),
      ]) {
        const held = await refusal(write())
        expect((held as InstanceType<Pages['PageRefusal']>).code).toBe('importing')
      }
      // Asked of the Workspace row strongly, and refused before any transaction
      // was sent: the fence is no longer inside one (#121).
      expect(seen.some((event) => event.table === tableName('Workspace', suffix) && event.consistentRead)).toBe(true)
      expect(seen.filter((event) => event.operation === 'TransactWriteItems')).toEqual([])
      expect((await pageRow(before.pageId)).currentRevisionId).toBe(before.revisionId)
    } finally {
      proxy.onRequest = undefined
      await direct.send(
        new DeleteCommand({ TableName: tableName('Workspace', suffix), Key: { workspaceId: WORKSPACE_ID } }),
      )
    }
  })
})

describe.skipIf(!available)('bringing the keyword index up to date', () => {
  it('ends on the current revision when a second writer cuts into the first one\'s batches', async () => {
    const initial = set(unique('initial'), 100)
    const created = await pages.createPage(direct, {
      type: 'document',
      title: unique('Interleaved'),
      content: links(initial),
      ...who,
    })
    const first = set(unique('first'), 100)
    const second = set(unique('second'), 100)

    // The first writer replaces all hundred keywords, which is three batches:
    // a hundred rows in and a hundred out. Before its second — a batch that is
    // not the last, so only its revision check stands between it and the
    // table — a second writer commits a newer revision and catches up in full,
    // starting from rows that belong to neither revision.
    let batches = 0
    let secondRevision = ''
    proxy.onRequest = async (event) => {
      if (!isCatchUp(event)) return
      batches += 1
      if (batches !== 2) return
      proxy.onRequest = undefined
      const page = await pageRow(created.pageId)
      const written = await pages.editPage(direct, {
        pageId: created.pageId,
        expectedRevisionId: String(page.currentRevisionId),
        content: links(second),
        ...who,
      })
      secondRevision = written.revisionId
      expect(written.indexed).toBe(true)
    }

    const firstWrite = await pages.editPage(slow, {
      pageId: created.pageId,
      expectedRevisionId: created.revisionId,
      content: links(first),
      ...who,
    })
    // Its second batch was refused whole: the page had moved on.
    expect(firstWrite.indexed).toBe(false)

    const page = await pageRow(created.pageId)
    expect(page.currentRevisionId).toBe(secondRevision)
    expect(page.indexedRevisionId).toBe(secondRevision)
    expect(page.indexPendingPk).toBeUndefined()
    expect(await keywordRows(created.pageId)).toEqual(second.map((k) => k.toLowerCase()).sort())

    // The tallies count what landed: the first writer's rows came and went.
    expect((await stat(first[0]!.toLowerCase()))?.count).toBe(0)
    expect((await stat(first[99]!.toLowerCase()))?.count ?? 0).toBe(0)
    expect((await stat(initial[0]!.toLowerCase()))?.count).toBe(0)
    expect((await stat(second[0]!.toLowerCase()))?.count).toBe(1)
  })

  it('leaves a page it could not finish in byIndexPending, and the sweep finishes it', async () => {
    const created = await pages.createPage(direct, {
      type: 'document',
      title: unique('Stopped'),
      content: 'nothing yet',
      ...who,
    })
    const target = set(unique('stopped'), 100)

    let batches = 0
    proxy.onRequest = (event) => {
      if (!isCatchUp(event)) return
      batches += 1
      if (batches === 2) {
        return {
          status: 400,
          type: 'com.amazon.coral.validate#ValidationException',
          message: 'injected: the request died here',
        }
      }
    }
    const written = await pages.editPage(slow, {
      pageId: created.pageId,
      expectedRevisionId: created.revisionId,
      content: links(target),
      ...who,
    })
    proxy.onRequest = undefined
    expect(written.indexed).toBe(false)
    expect(await keywordRows(created.pageId)).toHaveLength(KEYWORD_BATCH_ACTIONS)

    const pending = await direct.send(
      new QueryCommand({
        TableName: tableName('Page', suffix),
        IndexName: 'byIndexPending',
        KeyConditionExpression: 'indexPendingPk = :pk',
        ExpressionAttributeValues: { ':pk': indexPendingPk(WORKSPACE_ID) },
      }),
    )
    expect((pending.Items ?? []).map((item) => item.pageId)).toContain(created.pageId)

    const swept = await collectPendingIndexes(
      new Date(Date.now() + 60_000).toISOString(),
      Date.now() + 30_000,
    )
    expect(swept.indexed).toBeGreaterThanOrEqual(1)
    expect(swept.drained).toBe(true)

    const page = await pageRow(created.pageId)
    expect(page.indexedRevisionId).toBe(written.revisionId)
    expect(page.indexPendingPk).toBeUndefined()
    expect(await keywordRows(created.pageId)).toEqual(target.map((k) => k.toLowerCase()).sort())
    expect((await stat(target[99]!.toLowerCase()))?.count).toBe(1)
  })

  it('has the sweep ask about an import before a catch-up batch, and send none while one holds', async () => {
    const created = await pages.createPage(direct, {
      type: 'document',
      title: unique('Swept'),
      content: 'nothing yet',
      ...who,
    })
    // A write whose request died after its transaction: the page owes a catch-up.
    proxy.onRequest = (event) =>
      isCatchUp(event)
        ? { status: 400, type: 'com.amazon.coral.validate#ValidationException', message: 'injected' }
        : undefined
    const written = await pages.editPage(slow, {
      pageId: created.pageId,
      expectedRevisionId: created.revisionId,
      content: `[[${unique('swept')}]]`,
      ...who,
    })
    proxy.onRequest = undefined
    expect(written.indexed).toBe(false)

    await direct.send(
      new PutCommand({
        TableName: tableName('Workspace', suffix),
        Item: { workspaceId: WORKSPACE_ID, transferKind: 'import', transferId: 'import-2', transferPhase: 'importing' },
      }),
    )
    try {
      const swept = await collectPendingIndexes(new Date(Date.now() + 60_000).toISOString(), Date.now() + 30_000)
      expect(swept.rowsFailed).toBeGreaterThanOrEqual(1)
      expect((await pageRow(created.pageId)).indexPendingPk).toBeDefined()
      expect(await keywordRows(created.pageId)).toEqual([])
    } finally {
      await direct.send(
        new DeleteCommand({ TableName: tableName('Workspace', suffix), Key: { workspaceId: WORKSPACE_ID } }),
      )
    }
    const swept = await collectPendingIndexes(new Date(Date.now() + 60_000).toISOString(), Date.now() + 30_000)
    expect(swept.drained).toBe(true)
    expect((await pageRow(created.pageId)).indexedRevisionId).toBe(written.revisionId)
  })

  it('keeps the linkedAt of a keyword the page goes on declaring', async () => {
    const kept = unique('kept')
    const created = await pages.createPage(direct, {
      type: 'document',
      title: unique('Linked'),
      content: `[[${kept}]]`,
      ...who,
    })
    const before = await direct.send(
      new GetCommand({
        TableName: tableName('PageKeyword', suffix),
        Key: { workspacePageId: workspacePageId(WORKSPACE_ID, created.pageId), keyword: kept },
      }),
    )
    await pages.editPage(direct, {
      pageId: created.pageId,
      expectedRevisionId: created.revisionId,
      content: `[[${kept}]] [[another]]`,
      ...who,
    })
    const after = await direct.send(
      new GetCommand({
        TableName: tableName('PageKeyword', suffix),
        Key: { workspacePageId: workspacePageId(WORKSPACE_ID, created.pageId), keyword: kept },
      }),
    )
    expect(after.Item?.linkedSk).toBe(before.Item?.linkedSk)
  })

  it('counts a removal once when two catch-ups of one revision both read the row', async () => {
    const shared = unique('shared')
    await pages.createPage(direct, { type: 'document', title: unique('Keeper'), content: `[[${shared}]]`, ...who })
    const leaver = await pages.createPage(direct, {
      type: 'document',
      title: unique('Leaver'),
      content: `[[${shared}]]`,
      ...who,
    })
    expect((await stat(shared))?.count).toBe(2)

    // The writer's catch-up has read the row and is about to remove it; a
    // second catch-up of the same revision — the sweep, say — removes it first.
    proxy.onRequest = async (event) => {
      if (!isCatchUp(event)) return
      proxy.onRequest = undefined
      const other = await pages.convergeKeywords(direct, leaver.pageId)
      expect(other.removed).toEqual([shared])
    }
    const written = await pages.editPage(slow, {
      pageId: leaver.pageId,
      expectedRevisionId: leaver.revisionId,
      content: 'no links any more',
      ...who,
    })
    expect(written.indexed).toBe(true)

    // One page still links it, so it is counted once and still vocabulary.
    expect(await keywordRows(leaver.pageId)).toEqual([])
    expect((await stat(shared))?.count).toBe(1)
    const vocabulary = await reads.listKeywords(direct, { workspaceRef: ref, which: 'vocabulary' })
    expect(vocabulary.keywords.map((row) => row.keyword)).toContain(shared)
  })
})

describe.skipIf(!available)('deleting', () => {
  it('empties the posting list and frees the title', async () => {
    const title = unique('Gamma')
    const word = unique('gamma-link')
    const created = await pages.createPage(direct, {
      type: 'document',
      title,
      content: `[[${word}]] #3`,
      ...who,
    })
    const deleted = await pages.deletePage(direct, {
      pageId: created.pageId,
      expectedRevisionId: created.revisionId,
      ...who,
    })
    expect(deleted.indexed).toBe(true)
    expect(await keywordRows(created.pageId)).toEqual([])
    expect(await reads.resolveDocument(direct, title)).toBeUndefined()

    const page = await pageRow(created.pageId)
    expect(page.deletedAt).toBeDefined()
    expect(page.typeStatusPk).toBeUndefined()
    expect(page.titlePk).toBeUndefined()
    expect(page.sizePk).toBeUndefined()
    expect(page.wsUpdatedPk).toBeDefined()

    const again = await pages.createPage(direct, { type: 'document', title, content: 'new', ...who })
    expect(again.pageId).not.toBe(created.pageId)
    expect(await reads.resolveDocument(direct, title)).toBe(again.pageId)

    const gone = await refusal(
      pages.editPage(direct, { pageId: created.pageId, expectedRevisionId: deleted.revisionId, content: 'x', ...who }),
    )
    expect((gone as InstanceType<Pages['PageRefusal']>).code).toBe('gone')
  })

  it('never gives a deleted issue\'s number to another', async () => {
    const first = await pages.createPage(direct, { type: 'issue', title: 'One', content: 'x', ...who })
    await pages.deletePage(direct, {
      pageId: first.pageId,
      expectedRevisionId: first.revisionId,
      ...who,
    })
    const second = await pages.createPage(direct, { type: 'issue', title: 'One', content: 'y', ...who })
    expect(second.issueNumber).toBeGreaterThan(first.issueNumber!)
    expect((await nameRow(issueName(first.issueNumber!)))?.pageId).toBe(first.pageId)
    expect(await reads.resolveIssue(direct, second.issueNumber!)).toBe(second.pageId)
  })
})

describe.skipIf(!available)('status and comments', () => {
  it('closes an issue without conflicting with an edit, and leaves an event', async () => {
    const issue = await pages.createPage(direct, { type: 'issue', title: 'Close me', content: 'x', ...who })
    const closed = await pages.setPageStatus(direct, { pageId: issue.pageId, status: 'inactive', ...who })
    expect(closed.changed).toBe(true)
    // The revision read before the close is still the one to edit against.
    await pages.editPage(direct, {
      pageId: issue.pageId,
      expectedRevisionId: issue.revisionId,
      content: 'edited after closing',
      ...who,
    })

    const page = await pageRow(issue.pageId)
    expect(page.status).toBe('inactive')
    const timeline = await reads.readTimeline(direct, issue.pageId)
    expect(timeline.map((row) => [row.kind, row.fromStatus, row.toStatus])).toEqual([
      ['event', 'active', 'inactive'],
    ])
    expect(timeline[0]!.activeCommentPk).toBeUndefined()
    expect((await pages.setPageStatus(direct, { pageId: issue.pageId, status: 'inactive', ...who })).changed).toBe(
      false,
    )
  })

  it('refuses an edit that changes the type if the status moved under it', async () => {
    const issue = await pages.createPage(direct, { type: 'issue', title: 'Moving', content: 'x', ...who })
    // The edit has read the page as active; the close lands before its
    // transaction does.
    proxy.onRequest = async (event) => {
      if (event.operation !== 'TransactWriteItems' || isCatchUp(event)) return
      proxy.onRequest = undefined
      await pages.setPageStatus(direct, { pageId: issue.pageId, status: 'inactive', ...who })
    }
    const moved = await refusal(
      pages.editPage(slow, {
        pageId: issue.pageId,
        expectedRevisionId: issue.revisionId,
        type: 'document',
        title: unique('Moved'),
        ...who,
      }),
    )
    expect((moved as InstanceType<Pages['PageRefusal']>).code).toBe('conflict')
    const page = await pageRow(issue.pageId)
    expect(page.typeStatusPk).toBe(`WS#${WORKSPACE_ID}#TYPE#issue#STATUS#inactive`)
  })

  it('refuses a status change if the type moved under it', async () => {
    const issue = await pages.createPage(direct, { type: 'issue', title: 'Retyped', content: 'x', ...who })
    proxy.onRequest = async (event) => {
      if (event.operation !== 'TransactWriteItems' || isCatchUp(event)) return
      proxy.onRequest = undefined
      await pages.editPage(direct, {
        pageId: issue.pageId,
        expectedRevisionId: issue.revisionId,
        type: 'document',
        title: unique('Retyped'),
        ...who,
      })
    }
    const moved = await refusal(
      pages.setPageStatus(slow, { pageId: issue.pageId, status: 'inactive', ...who }),
    )
    expect((moved as InstanceType<Pages['PageRefusal']>).code).toBe('conflict')
    const page = await pageRow(issue.pageId)
    expect(page.typeStatusPk).toBe(`WS#${WORKSPACE_ID}#TYPE#document#STATUS#active`)
  })

  it('refuses a status change or a comment on a page deleted under it', async () => {
    for (const write of ['status', 'comment'] as const) {
      const issue = await pages.createPage(direct, { type: 'issue', title: 'Doomed', content: 'x', ...who })
      proxy.onRequest = async (event) => {
        if (event.operation !== 'TransactWriteItems' || isCatchUp(event)) return
        proxy.onRequest = undefined
        await pages.deletePage(direct, {
          pageId: issue.pageId,
          expectedRevisionId: issue.revisionId,
          ...who,
        })
      }
      const refused = await refusal(
        write === 'status'
          ? pages.setPageStatus(slow, { pageId: issue.pageId, status: 'inactive', ...who })
          : pages.addComment(slow, { pageId: issue.pageId, body: 'too late', ...who }),
      )
      expect({ write, code: (refused as InstanceType<Pages['PageRefusal']>).code }).toEqual({
        write,
        code: 'gone',
      })
      expect((await pageRow(issue.pageId)).wsUpdatedSk).not.toContain('undefined')
      expect(await reads.readTimeline(direct, issue.pageId)).toEqual([])
    }
  })

  it('refuses a write that named the status it read, if the status moved under it', async () => {
    for (const write of ['comment', 'edit'] as const) {
      // A document, so that a write this lets through by mistake, at a time
      // ahead of the clock, lands nowhere the open-issue listing below reads.
      const named = await pages.createPage(direct, {
        type: 'document',
        title: unique('Stays closed'),
        content: 'x',
        ...who,
      })
      await pages.setPageStatus(direct, { pageId: named.pageId, status: 'inactive', ...who })
      // The write has read the page as closed and says closed; a reopen lands
      // before its transaction does. Its own time is well ahead, so only the
      // status it holds can refuse it.
      proxy.onRequest = async (event) => {
        if (event.operation !== 'TransactWriteItems' || isCatchUp(event)) return
        proxy.onRequest = undefined
        await pages.setPageStatus(direct, { pageId: named.pageId, status: 'active', ...who })
      }
      const later = new Date(Date.now() + 600_000).toISOString()
      const refused = await refusal(
        write === 'comment'
          ? pages.addComment(slow, { pageId: named.pageId, body: 'closed for good', status: 'inactive', now: later, ...who })
          : pages.editPage(slow, {
              pageId: named.pageId,
              expectedRevisionId: named.revisionId,
              content: 'closed for good',
              status: 'inactive',
              now: later,
              ...who,
            }),
      )
      expect({ write, code: (refused as InstanceType<Pages['PageRefusal']>).code }).toEqual({
        write,
        code: 'conflict',
      })
      const page = await pageRow(named.pageId)
      expect(page.status).toBe('active')
      expect(page.currentRevisionId).toBe(named.revisionId)
      expect(page.commentCount).toBe(0)
    }
  })

  it('never moves updatedAt back when an edit that read first commits after a comment', async () => {
    const created = await pages.createPage(direct, {
      type: 'document',
      title: unique('Timely'),
      content: 'x',
      ...who,
    })
    // The edit's time is the page's own, the earliest it could have; the
    // comment's is the clock's, a moment later. Neither is ahead of the clock,
    // so nothing here outlives the test in any listing's order.
    const earlier = created.updatedAt
    let later = ''

    // The edit fixed its time and read the page; a comment commits a later
    // time before the edit's transaction arrives. The comment does not move
    // the revision, so the edit's compare-and-swap still holds.
    proxy.onRequest = async (event) => {
      if (event.operation !== 'TransactWriteItems' || isCatchUp(event)) return
      proxy.onRequest = undefined
      await new Promise((resolve) => setTimeout(resolve, 5))
      later = (await pages.addComment(direct, { pageId: created.pageId, body: 'in between', ...who })).updatedAt
    }
    const edited = await pages.editPage(slow, {
      pageId: created.pageId,
      expectedRevisionId: created.revisionId,
      content: 'committed last',
      now: earlier,
      ...who,
    })
    expect(later > earlier).toBe(true)

    const page = await pageRow(created.pageId)
    expect(page.currentRevisionId).toBe(edited.revisionId)
    expect(page.commentCount).toBe(1)
    expect(page.updatedAt).toBe(later)
    expect(page.wsUpdatedSk).toBe(`${later}#${created.pageId}`)
    expect(edited.updatedAt).toBe(later)
  })

  it('opens a page with its active comments only, and hides idempotently', async () => {
    const created = await pages.createPage(direct, {
      type: 'document',
      title: unique('Discussed'),
      content: 'x',
      ...who,
    })
    const comments: { commentSk: string }[] = []
    for (const body of ['first', 'second', 'third']) {
      comments.push(await pages.addComment(direct, { pageId: created.pageId, body, ...who }))
    }

    const hidden = await pages.hideComments(direct, {
      pageId: created.pageId,
      commentSks: [comments[1]!.commentSk],
      resolvedRevisionId: created.revisionId,
      ...who,
    })
    expect(hidden).toEqual({ hidden: [comments[1]!.commentSk], alreadyHidden: [] })
    const again = await pages.hideComments(direct, {
      pageId: created.pageId,
      commentSks: [comments[1]!.commentSk, comments[2]!.commentSk],
      ...who,
    })
    expect(again).toEqual({ hidden: [comments[2]!.commentSk], alreadyHidden: [comments[1]!.commentSk] })

    const opened = (await reads.readPage(direct, { workspaceRef: ref, pageId: created.pageId }))!
    expect(opened.activeComments.map((comment) => comment.body)).toEqual(['first'])
    expect(opened.inactiveCommentCount).toBe(2)
    expect(opened.page.commentCount).toBe(3)
    expect(opened.page.activeCommentCount).toBe(1)

    const timeline = await reads.readTimeline(direct, created.pageId)
    expect(timeline.find((row) => row.commentSk === comments[1]!.commentSk)?.resolvedRevisionId).toBe(
      created.revisionId,
    )
  })

  it('closes with a comment, and will not hide an event', async () => {
    const issue = await pages.createPage(direct, { type: 'issue', title: 'Done', content: 'x', ...who })
    await pages.addComment(direct, { pageId: issue.pageId, body: 'fixed', status: 'inactive', ...who })
    const page = await pageRow(issue.pageId)
    expect(page.status).toBe('inactive')
    expect(page.commentCount).toBe(1)

    const event = (await reads.readTimeline(direct, issue.pageId)).find((row) => row.kind === 'event')!
    const refused = await refusal(
      pages.hideComments(direct, { pageId: issue.pageId, commentSks: [String(event.commentSk)], ...who }),
    )
    expect((refused as InstanceType<Pages['PageRefusal']>).code).toBe('invalid')
  })
})

describe.skipIf(!available)('the listings', () => {
  const ids = (rows: Record<string, unknown>[]) => rows.map((row) => String(row.pageId))

  it('byTypeStatus lists open issues, and a closed one moves out', async () => {
    const issue = await pages.createPage(direct, { type: 'issue', title: 'Open', content: 'x', ...who })
    const open = async () =>
      ids(
        (
          await reads.listPages(direct, {
            workspaceRef: ref,
            listing: { by: 'typeStatus', type: 'issue', status: 'active' },
            descending: true,
          })
        ).pages,
      )
    expect((await open())[0]).toBe(issue.pageId)
    await pages.setPageStatus(direct, { pageId: issue.pageId, status: 'inactive', ...who })
    expect(await open()).not.toContain(issue.pageId)
  })

  it('bySize lists the longest first', async () => {
    const tag = unique('size')
    const small = await pages.createPage(direct, { type: 'document', title: `${tag}-s`, content: 'a'.repeat(10_000), ...who })
    const large = await pages.createPage(direct, { type: 'document', title: `${tag}-l`, content: 'a'.repeat(200_000), ...who })
    const listed = ids(
      (await reads.listPages(direct, { workspaceRef: ref, listing: { by: 'size' }, descending: true })).pages,
    ).filter((id) => id === small.pageId || id === large.pageId)
    expect(listed).toEqual([large.pageId, small.pageId])
  })

  it('byTitle answers a prefix, within a type, normalised', async () => {
    const tag = unique('Zeta')
    const a = await pages.createPage(direct, { type: 'document', title: `${tag} Alpha`, content: 'x', ...who })
    const b = await pages.createPage(direct, { type: 'document', title: `${tag} Beta`, content: 'x', ...who })
    await pages.createPage(direct, { type: 'issue', title: `${tag} Issue`, content: 'x', ...who })
    const found = await reads.listPages(direct, {
      workspaceRef: ref,
      listing: { by: 'titlePrefix', type: 'document', prefix: tag.toUpperCase() },
    })
    expect(ids(found.pages)).toEqual([a.pageId, b.pageId])
  })

  it('byWanted holds a linked keyword exactly while no document has it', async () => {
    const wanted = unique('wanted')
    const wantedNow = async () =>
      (await reads.listKeywords(direct, { workspaceRef: ref, which: 'wanted' })).keywords.map(
        (row) => row.keyword,
      )
    await pages.createPage(direct, { type: 'document', title: unique('Linker'), content: `[[${wanted}]]`, ...who })
    expect(await wantedNow()).toContain(wanted)

    const written = await pages.createPage(direct, { type: 'document', title: wanted, content: 'here it is', ...who })
    expect(await wantedNow()).not.toContain(wanted)
    const vocabulary = await reads.listKeywords(direct, { workspaceRef: ref, which: 'vocabulary' })
    expect(vocabulary.keywords.map((row) => row.keyword)).toContain(wanted)

    await pages.deletePage(direct, { pageId: written.pageId, expectedRevisionId: written.revisionId, ...who })
    expect(await wantedNow()).toContain(wanted)
  })

  it('keeps a title given up by a rename and taken again out of byWanted, whatever order the tallies land in', async () => {
    const title = unique('released')
    const wantedNow = async () =>
      (await reads.listKeywords(direct, { workspaceRef: ref, which: 'wanted' })).keywords.map(
        (row) => row.keyword,
      )
    await pages.createPage(direct, { type: 'document', title: unique('Linker'), content: `[[${title}]]`, ...who })
    const renamed = await pages.createPage(direct, { type: 'document', title, content: 'x', ...who })

    // The rename has committed, so the title is free, and its writer has not
    // yet reached the title's KeywordStat row when a new document takes the
    // title and finishes, start to end.
    let created = ''
    proxy.onRequest = async (event) => {
      if (event.table !== tableName('KeywordStat', suffix)) return
      if (!JSON.stringify(event.body ?? {}).includes(title)) return
      proxy.onRequest = undefined
      created = (await pages.createPage(direct, { type: 'document', title, content: 'y', ...who })).pageId
    }
    await pages.editPage(slow, {
      pageId: renamed.pageId,
      expectedRevisionId: renamed.revisionId,
      title: unique('Elsewhere'),
      ...who,
    })

    expect(created).not.toBe('')
    expect(await reads.resolveDocument(direct, title)).toBe(created)
    expect((await stat(title))?.hasDocument).toBe(true)
    expect(await wantedNow()).not.toContain(title)
  })

  it('lists a keyword\'s pages — backlinks — with inactive ones dropped on request', async () => {
    const target = unique('Target')
    const issue = await pages.createPage(direct, { type: 'issue', title: 'Refers', content: `[[${target}]]`, ...who })
    const doc = await pages.createPage(direct, {
      type: 'document',
      title: unique('Also'),
      content: `[[${target}]] and #${issue.issueNumber}`,
      ...who,
    })
    await pages.setPageStatus(direct, { pageId: issue.pageId, status: 'inactive', ...who })

    const all = await reads.pagesByKeyword(direct, { workspaceRef: ref, keyword: target })
    expect(ids(all.pages).sort()).toEqual([issue.pageId, doc.pageId].sort())
    const active = await reads.pagesByKeyword(direct, { workspaceRef: ref, keyword: target, activeOnly: true })
    expect(ids(active.pages)).toEqual([doc.pageId])
    expect(active.rowsRead).toBe(2)

    const backlinks = await reads.pagesByKeyword(direct, { workspaceRef: ref, keyword: `#${issue.issueNumber}` })
    expect(ids(backlinks.pages)).toEqual([doc.pageId])
  })

  it('pages with a sealed cursor and refuses one from elsewhere', async () => {
    const first = await reads.listPages(direct, {
      workspaceRef: ref,
      listing: { by: 'updated' },
      descending: true,
      limit: 1,
    })
    expect(first.cursor).toBeDefined()
    await expect(
      reads.listPages(direct, { workspaceRef: 'another', listing: { by: 'updated' }, cursor: first.cursor }),
    ).rejects.toThrow(/different alayashiki/)
  })
})

describe.skipIf(!available)('recounting the keyword tallies', () => {
  /** A count that lost an add or a subtract: moved without its version, as a lost tally leaves it. */
  const drift = async (keyword: string, count: number) =>
    direct.send(
      new UpdateCommand({
        TableName: tableName('KeywordStat', suffix),
        Key: { workspaceId: WORKSPACE_ID, keyword },
        UpdateExpression: 'SET #count = :count',
        ExpressionAttributeNames: { '#count': 'count' },
        ExpressionAttributeValues: { ':count': count },
      }),
    )
  const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString()
  const long = () => Date.now() + 60_000
  /** A run, with its clock at `now` and anything observed before `cutoff` old enough to act on. */
  const run = (now: string, cutoff: string) => recountKeywordStats(now, cutoff, long())

  it('corrects a drifted count over two looks a grace window apart, and settles its index keys', async () => {
    const word = unique('drifted')
    await pages.createPage(direct, { type: 'document', title: unique('One'), content: `[[${word}]]`, ...who })
    await pages.createPage(direct, { type: 'document', title: unique('Two'), content: `[[${word}]]`, ...who })
    const settled = await stat(word)
    expect(settled?.count).toBe(2)
    await drift(word, 5)

    // First look: written down, nothing corrected, version unmoved.
    const first = await run(at(0), at(-600_000))
    expect(first.drained).toBe(true)
    const looked = await stat(word)
    expect(looked).toMatchObject({ count: 5, observedCount: 2, observedVersion: settled?.version, version: settled?.version })

    // A second look inside the window leaves it alone.
    await run(at(1_000), at(-600_000))
    expect((await stat(word))?.count).toBe(5)

    // Once the window has passed, with the version and the rows as they were: corrected.
    await run(at(700_000), at(100_000))
    const fixed = await stat(word)
    expect(fixed?.count).toBe(2)
    expect(fixed?.version).toBe(Number(settled?.version) + 1)
    expect(fixed?.observedCount).toBeUndefined()
    expect(fixed?.observedAt).toBeUndefined()
    expect(fixed?.vocabularyPk).toBeDefined()
    expect(fixed?.wantedPk).toBeDefined()
  })

  it('takes a keyword nothing links any more out of WantedPages', async () => {
    const word = unique('ghost')
    const linker = await pages.createPage(direct, { type: 'document', title: unique('Ghost'), content: `[[${word}]]`, ...who })
    await pages.editPage(direct, { pageId: linker.pageId, expectedRevisionId: linker.revisionId, content: 'none', ...who })
    // The subtract was lost: the count still says one page links it, and the
    // index keys are still the ones the last tally that landed settled.
    const lastLinkedAt = String((await stat(word))?.lastLinkedAt)
    await direct.send(
      new UpdateCommand({
        TableName: tableName('KeywordStat', suffix),
        Key: { workspaceId: WORKSPACE_ID, keyword: word },
        UpdateExpression: 'SET #count = :one, vocabularyPk = :v, vocabularySk = :sk, wantedPk = :w, wantedSk = :sk',
        ExpressionAttributeNames: { '#count': 'count' },
        ExpressionAttributeValues: {
          ':one': 1,
          ':v': vocabularyPk(WORKSPACE_ID),
          ':w': wantedPk(WORKSPACE_ID),
          ':sk': keywordStatSk(lastLinkedAt, word),
        },
      }),
    )
    const listed = await reads.listKeywords(direct, { workspaceRef: ref, which: 'wanted' })
    expect(listed.keywords.map((row) => row.keyword)).toContain(word)
    await run(at(0), at(-600_000))
    await run(at(700_000), at(100_000))
    const fixed = await stat(word)
    expect(fixed?.count).toBe(0)
    expect(fixed?.wantedPk).toBeUndefined()
    expect(fixed?.vocabularyPk).toBeUndefined()
    const wanted = await reads.listKeywords(direct, { workspaceRef: ref, which: 'wanted' })
    expect(wanted.keywords.map((row) => row.keyword)).not.toContain(word)
  })

  it('does not correct when a tally landed between the two looks', async () => {
    const word = unique('moving')
    await pages.createPage(direct, { type: 'document', title: unique('Mover'), content: `[[${word}]]`, ...who })
    await drift(word, 4)
    await run(at(0), at(-600_000))
    const looked = await stat(word)
    expect(looked?.observedCount).toBe(1)

    // An add that was on its way at the first look lands now.
    await pages.bumpKeywordStats(direct, new Map([[word, 1]]), at(0))
    const bumped = await stat(word)
    expect(bumped?.count).toBe(5)

    await run(at(700_000), at(100_000))
    const after = await stat(word)
    // Not corrected: the version moved, so this run only looked again.
    expect(after?.count).toBe(5)
    expect(after?.version).toBe(bumped?.version)
    expect(after?.observedVersion).toBe(bumped?.version)
  })

  it('does not correct when the rows changed between the two looks', async () => {
    const word = unique('rowed')
    const linker = await pages.createPage(direct, { type: 'document', title: unique('Rows'), content: `[[${word}]]`, ...who })
    await drift(word, 3)
    await run(at(0), at(-600_000))
    expect((await stat(word))?.observedCount).toBe(1)

    // A row arrives whose tally has not: the count is not touched, the rows are.
    await direct.send(
      new PutCommand({
        TableName: tableName('PageKeyword', suffix),
        Item: {
          workspacePageId: workspacePageId(WORKSPACE_ID, `${linker.pageId}-other`),
          keyword: word,
          workspaceId: WORKSPACE_ID,
          pageId: `${linker.pageId}-other`,
          keywordPk: keywordPk(WORKSPACE_ID, word),
          linkedSk: linkedSk(at(0), `${linker.pageId}-other`),
          linkedAt: at(0),
        },
      }),
    )
    await run(at(700_000), at(100_000))
    const after = await stat(word)
    expect(after?.count).toBe(3)
    expect(after?.observedCount).toBe(2)
  })

  it('leaves a count that agrees, and gives an issue reference no tally', async () => {
    const issue = await pages.createPage(direct, { type: 'issue', title: 'Counted', content: 'x', ...who })
    const word = unique('agreed')
    await pages.createPage(direct, {
      type: 'document',
      title: unique('Refers'),
      content: `[[${word}]] and #${issue.issueNumber}`,
      ...who,
    })
    const before = await stat(word)
    await run(at(0), at(-600_000))
    await run(at(700_000), at(100_000))
    expect(await stat(word)).toEqual(before)
    expect(await stat(`#${issue.issueNumber}`)).toBeUndefined()
  })
})
