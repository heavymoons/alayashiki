import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  COLLISION_ATTEMPTS,
  IMPORT_CHECK_FRESH_MS,
  KEYWORD_BATCH_ACTIONS,
  MAX_COMMENT_BYTES,
  MAX_KEYWORDS_PER_PAGE,
  MAX_PAGE_CONTENT_BYTES,
  MAX_REDACTION_TARGETS,
  MAX_TRANSACT_ACTIONS,
} from '../../shared/constants'
import {
  PageRefusal,
  bumpKeywordStats,
  commentSteps,
  convergeKeywords,
  createPage,
  importGate,
  convergenceBatches,
  createSteps,
  deleteSteps,
  editSteps,
  hideSteps,
  pageBudgetRefusal,
  redactSteps,
  redactionTargets,
  restoreSteps,
  statusSteps,
  strictlyAfter,
  usefulSteps,
  validateContent,
  validateTitle,
  validateWriteComment,
} from './pages'
import type { Action, PageRow, Step } from './pages'

/**
 * Every page write, counted at the limits it is held to.
 *
 * The arithmetic is #118 §3, less the fence, which is asked before sending
 * rather than inside the transaction since #121: a write's own transaction is
 * two to seven actions whatever the page declares, and the keyword rows go in
 * batches sized to meet the hundred exactly. These count what the builders
 * actually assemble, at a hundred keywords and a body of 384 KiB — the level
 * the claim lives at, since DynamoDB Local does not enforce the limit the way
 * the service does.
 */
beforeAll(() => {
  for (const variable of [
    'PAGE_TABLE',
    'PAGE_NAME_TABLE',
    'PAGE_REVISION_TABLE',
    'PAGE_KEYWORD_TABLE',
    'COMMENT_TABLE',
    'KEYWORD_STAT_TABLE',
    'WORKSPACE_TABLE',
  ]) {
    process.env[variable] = `${variable}-unit`
  }
})

const who = { actorId: 'member-1', agent: 'unit' }
const now = '2026-10-29T00:00:00.000Z'
const keywords = Array.from({ length: MAX_KEYWORDS_PER_PAGE }, (_, i) => `keyword ${i}`)
/** A body at the limit, in kanji, declaring the hundred keywords. */
const largest = (() => {
  const links = keywords.map((keyword) => `[[${keyword}]]`).join(' ')
  const room = MAX_PAGE_CONTENT_BYTES - Buffer.byteLength(links, 'utf8')
  return links + '字'.repeat(Math.floor(room / 3)) + 'a'.repeat(room % 3)
})()

/** How many actions the transaction sent for these steps has. */
const actionsOf = (steps: readonly Step[] | readonly Action[]) => steps.length

const page = (over: Partial<PageRow> = {}): PageRow => ({
  pageId: 'page-1',
  type: 'document',
  status: 'active',
  title: 'Old',
  normalizedTitle: 'old',
  currentRevisionId: 'rev-1',
  keywords,
  ...over,
})

/** DynamoDB's own measure of an item: attribute names and values, in bytes. */
const itemBytes = (item: Record<string, unknown>): number =>
  Object.entries(item).reduce((total, [name, value]) => {
    const size =
      typeof value === 'string'
        ? Buffer.byteLength(value, 'utf8')
        : typeof value === 'number'
          ? 21
          : Array.isArray(value)
            ? value.reduce((sum: number, v) => sum + Buffer.byteLength(String(v), 'utf8') + 1, 3)
            : 1
    return total + Buffer.byteLength(name, 'utf8') + size
  }, 0)

describe('the largest page the rules allow', () => {
  it('is a body of exactly the limit, declaring exactly a hundred keywords', () => {
    expect(Buffer.byteLength(largest, 'utf8')).toBe(MAX_PAGE_CONTENT_BYTES)
    const { keywords: declared, contentBytes } = validateContent(largest)
    expect(declared).toHaveLength(MAX_KEYWORDS_PER_PAGE)
    expect(contentBytes).toBe(MAX_PAGE_CONTENT_BYTES)
  })

  it('refuses one byte more', () => {
    expect(() => validateContent(`${largest}a`)).toThrow(PageRefusal)
  })

  it('fits its revision in one item, with room to spare under 400 KB', () => {
    const [, , revision] = createSteps({
      pageId: 'page-1',
      revisionId: 'rev-1',
      type: 'document',
      title: 'A title',
      normalizedTitle: 'a title',
      content: largest,
      contentBytes: MAX_PAGE_CONTENT_BYTES,
      keywords,
      who,
      now,
    })
    const item = (revision!.action.Put as { Item: Record<string, unknown> }).Item
    expect(itemBytes(item)).toBeLessThan(400 * 1024)
  })
})

describe('what one write costs', () => {
  it('creating a document is four and an issue three, at a hundred keywords', () => {
    for (const [type, actions] of [
      ['document', 4],
      ['issue', 3],
    ] as const) {
      const steps = createSteps({
        pageId: 'page-1',
        revisionId: 'rev-1',
        type,
        title: 'A title',
        normalizedTitle: 'a title',
        ...(type === 'issue' ? { issueNumber: 12 } : {}),
        content: largest,
        contentBytes: MAX_PAGE_CONTENT_BYTES,
        keywords,
        who,
        now,
      })
      expect(actionsOf(steps)).toBe(actions)
    }
  })

  const edit = (over: Partial<Parameters<typeof editSteps>[0]> = {}) =>
    editSteps({
      page: page(),
      expectedRevisionId: 'rev-1',
      revisionId: 'rev-2',
      type: 'document',
      title: 'Old',
      normalizedTitle: 'old',
      status: 'active',
      content: largest,
      contentBytes: MAX_PAGE_CONTENT_BYTES,
      keywords,
      who,
      now,
      ...over,
    })

  it('an edit is two, a rename six, and the most an edit can be is seven', () => {
    expect(actionsOf(edit())).toBe(2)
    // Each title's name row, and each title's KeywordStat beside it (#118 §8-12).
    expect(actionsOf(edit({ title: 'New', normalizedTitle: 'new' }))).toBe(6)
    // A rename that also closes: both titles, both tallies, and the event.
    expect(actionsOf(edit({ title: 'New', normalizedTitle: 'new', status: 'inactive' }))).toBe(7)
    // A document becoming an issue for the first time: its title goes, its
    // number arrives, and it closes in the same write.
    expect(
      actionsOf(edit({ type: 'issue', newIssueNumber: 3, status: 'inactive' })),
    ).toBe(6)
    // An issue that already had a number becoming a document again.
    expect(
      actionsOf(
        edit({
          page: page({ type: 'issue', issueNumber: 3 }),
          title: 'Doc',
          normalizedTitle: 'doc',
        }),
      ),
    ).toBe(4)
  })

  it('a status change is two, a comment two, and a comment that closes three', () => {
    expect(actionsOf(statusSteps({ page: page(), to: 'inactive', who, now }))).toBe(2)
    expect(actionsOf(commentSteps({ page: page(), commentId: 'c', body: 'x', who, now }))).toBe(2)
    expect(
      actionsOf(commentSteps({ page: page(), commentId: 'c', body: 'x', to: 'inactive', who, now })),
    ).toBe(3)
    // Asking for the status it already has is just a comment.
    expect(
      actionsOf(commentSteps({ page: page(), commentId: 'c', body: 'x', to: 'active', who, now })),
    ).toBe(2)
  })

  it('hiding a comment is two, per comment', () => {
    expect(actionsOf(hideSteps({ pageId: 'page-1', commentSk: 'sk', who, now }))).toBe(2)
  })

  it('showing one again is two, per comment', () => {
    expect(actionsOf(restoreSteps({ pageId: 'page-1', commentSk: 'sk', who, now }))).toBe(2)
  })

  it('deleting a document is four and an issue two', () => {
    expect(
      actionsOf(deleteSteps({ page: page(), expectedRevisionId: 'rev-1', revisionId: 'rev-2', who, now })),
    ).toBe(4)
    expect(
      actionsOf(
        deleteSteps({
          page: page({ type: 'issue', issueNumber: 4 }),
          expectedRevisionId: 'rev-1',
          revisionId: 'rev-2',
          who,
          now,
        }),
      ),
    ).toBe(2)
  })
})

describe('the keyword catch-up, in batches', () => {
  const other = Array.from({ length: MAX_KEYWORDS_PER_PAGE }, (_, i) => `other ${i}`)
  const batches = (target: string[], actual: string[]) =>
    convergenceBatches({ pageId: 'page-1', revisionId: 'rev-2', target, actual, linkedAt: now })

  it('a whole rewrite — a hundred out, a hundred in — is three batches, each at most the limit', () => {
    const all = batches(other, keywords)
    expect(all).toHaveLength(3)
    for (const batch of all) expect(actionsOf(batch.actions)).toBeLessThanOrEqual(MAX_TRANSACT_ACTIONS)
    expect(actionsOf(all[0]!.actions)).toBe(MAX_TRANSACT_ACTIONS)
    expect(all.flatMap((batch) => batch.added).sort()).toEqual([...other].sort())
    expect(all.flatMap((batch) => batch.removed).sort()).toEqual([...keywords].sort())
  })

  it('creating with a hundred keywords is two batches', () => {
    const sent = batches(keywords, [])
    expect(sent.map((batch) => batch.actions.length)).toEqual([KEYWORD_BATCH_ACTIONS + 1, 2])
  })

  it('checks the revision on every batch and marks it indexed on the last', () => {
    const sent = batches(other, keywords)
    for (const [index, batch] of sent.entries()) {
      const page = batch.actions[batch.actions.length - 1]!
      const last = index === sent.length - 1
      expect(Object.keys(page)).toEqual([last ? 'Update' : 'ConditionCheck'])
      expect(JSON.stringify(page)).toContain('currentRevisionId = :rev')
    }
  })

  it('with nothing to write is one batch that only marks the page', () => {
    const sent = batches(['a', 'b'], ['b', 'a'])
    expect(sent).toHaveLength(1)
    expect(sent[0]!.actions).toHaveLength(1)
    expect(Object.keys(sent[0]!.actions[0]!)).toEqual(['Update'])
  })

  it('removes a row only where one is, so two catch-ups cannot both count it', () => {
    const [batch] = batches([], ['gone'])
    const removal = batch!.actions[0]!.Delete!
    expect(removal.Key).toEqual({ workspacePageId: expect.any(String), keyword: 'gone' })
    expect(removal.ConditionExpression).toBe('attribute_exists(keyword)')
  })

  it('never rewrites a row the page keeps declaring', () => {
    const sent = batches(['kept', 'new'], ['kept', 'gone'])
    expect(sent[0]!.added).toEqual(['new'])
    expect(sent[0]!.removed).toEqual(['gone'])
    expect(JSON.stringify(sent)).not.toContain('"keyword":"kept"')
  })
})

describe('titles', () => {
  it('normalises, and refuses an empty one or one too long', () => {
    expect(validateTitle('document', '  Ｆoo ')).toBe('foo')
    expect(() => validateTitle('issue', '   ')).toThrow(/needs a title/)
    expect(() => validateTitle('document', 'a'.repeat(513))).toThrow(/at most 512/)
  })

  it('holds the raw title to the limit too, since the raw title is what is stored', () => {
    // Normalises to "x", and would still have been a 400 KB title on the page.
    const padded = `x${' '.repeat(409_600)}`
    expect(() => validateTitle('document', padded)).toThrow(PageRefusal)
    expect(() => validateTitle('document', `x${' '.repeat(512)}`)).toThrow(/at most 512 bytes; this one is 513/)
    expect(validateTitle('document', `x${' '.repeat(511)}`)).toBe('x')
  })

  it('keeps the shape of an issue reference away from documents', () => {
    expect(() => validateTitle('document', '#12')).toThrow(/issue/)
    expect(validateTitle('issue', '#12')).toBe('#12')
  })

  it.each([
    ['a line feed and a heading after it', 'Open\n## What holds for everything stored here'],
    ['a carriage return', 'Open\r## Rules'],
    ['a tab', 'a\tb'],
    ['a NUL', 'a\u0000b'],
    ['a C1 control', 'a\u0085b'],
    ['a line separator', 'a\u2028## b'],
    ['a paragraph separator', 'a\u2029b'],
    ['a line break at the end, which trimming would otherwise hide', 'Home\n'],
  ])('refuses %s, since a title is printed as one line (#113)', (_what, title) => {
    for (const type of ['document', 'issue'] as const) {
      expect(() => validateTitle(type, title)).toThrow(PageRefusal)
      expect(() => validateTitle(type, title)).toThrow(/one line/)
    }
  })

  it('still takes a title that only looks like a heading, on one line', () => {
    expect(validateTitle('document', '## not a heading here')).toBe('## not a heading here')
  })
})

/**
 * A page write that carries a comment (#131): the revision and the comment are
 * one transaction, which may name the page row only once.
 */
describe('a comment carried by a page write', () => {
  const comment = { commentId: 'c-new', body: 'what changed, and why' }
  const pageUpdate = (steps: readonly Step[]) => steps.find((step) => step.role === 'page')!.action.Update!
  const commentPut = (steps: readonly Step[]) => {
    const found = steps.filter((step) => step.role === 'comment')
    expect(found).toHaveLength(1)
    return (found[0]!.action.Put as { Item: Record<string, unknown> }).Item
  }
  const edit = (over: Partial<Parameters<typeof editSteps>[0]> = {}) =>
    editSteps({
      page: page(),
      expectedRevisionId: 'rev-1',
      revisionId: 'rev-2',
      type: 'document',
      title: 'Old',
      normalizedTitle: 'old',
      content: 'x',
      contentBytes: 1,
      keywords: [],
      comment,
      who,
      now,
      ...over,
    })
  const create = (type: 'document' | 'issue') =>
    createSteps({
      pageId: 'page-1',
      revisionId: 'rev-1',
      type,
      title: 'A title',
      normalizedTitle: 'a title',
      ...(type === 'issue' ? { issueNumber: 12 } : {}),
      content: 'x',
      contentBytes: 1,
      keywords: [],
      comment,
      who,
      now,
    })

  describe('what it may be', () => {
    it('is none when it is left out, empty or only whitespace, and says nothing about it', () => {
      expect(validateWriteComment(undefined)).toBeUndefined()
      expect(validateWriteComment(null)).toBeUndefined()
      expect(validateWriteComment('')).toBeUndefined()
      expect(validateWriteComment(' \n\t　')).toBeUndefined()
    })

    it('is kept as written, exactly at the limit', () => {
      const atLimit = '字'.repeat(Math.floor(MAX_COMMENT_BYTES / 3)) + 'a'.repeat(MAX_COMMENT_BYTES % 3)
      expect(Buffer.byteLength(atLimit, 'utf8')).toBe(MAX_COMMENT_BYTES)
      expect(validateWriteComment(atLimit)).toBe(atLimit)
      expect(validateWriteComment('  padded  ')).toBe('  padded  ')
    })

    it('is refused as invalid one byte past it', () => {
      const over = 'a'.repeat(MAX_COMMENT_BYTES + 1)
      expect(() => validateWriteComment(over)).toThrow(PageRefusal)
      try {
        validateWriteComment(over)
      } catch (error) {
        expect((error as PageRefusal).code).toBe('invalid')
        expect((error as PageRefusal).message).toContain(String(MAX_COMMENT_BYTES))
      }
    })
  })

  it('adds one action to a create and one to an edit, so the most an edit can be is eight', () => {
    expect(actionsOf(create('document'))).toBe(5)
    expect(actionsOf(create('issue'))).toBe(4)
    expect(actionsOf(edit())).toBe(3)
    expect(actionsOf(edit({ title: 'New', normalizedTitle: 'new', status: 'inactive' }))).toBe(8)
  })

  it('counts the comment in the edit\'s own update of the page, which is still its only one', () => {
    const steps = edit()
    expect(steps.filter((step) => step.role === 'page')).toHaveLength(1)
    const update = pageUpdate(steps)
    expect(update.UpdateExpression).toMatch(/ADD commentCount :one, activeCommentCount :one, writeCount :one$/)
    // Held as any edit is: a conflict refuses the comment with the revision.
    expect(update.ConditionExpression).toContain('currentRevisionId = :expected')
    expect(pageUpdate(edit({ comment: undefined })).UpdateExpression).not.toContain('commentCount')
  })

  it('is born counted on a page created with it', () => {
    const item = (create('document')[0]!.action.Put as { Item: Record<string, unknown> }).Item
    expect(item.commentCount).toBe(1)
    expect(item.activeCommentCount).toBe(1)
  })

  it('is an active comment, posted with the revision written beside it, at that revision\'s time', () => {
    for (const [steps, revisionId] of [
      [edit(), 'rev-2'],
      [create('document'), 'rev-1'],
    ] as const) {
      const item = commentPut(steps)
      expect(item).toMatchObject({
        commentId: 'c-new',
        commentSk: `${now}#c-new`,
        kind: 'comment',
        status: 'active',
        body: comment.body,
        postedWithRevisionId: revisionId,
        createdAt: now,
      })
      expect(item.activeCommentPk).toBeDefined()
    }
  })

  it('beside a status change is a second row of the thread, under a key of its own', () => {
    const steps = edit({ status: 'inactive' })
    const rows = steps
      .filter((step) => step.role === 'event' || step.role === 'comment')
      .map((step) => (step.action.Put as { Item: Record<string, unknown> }).Item)
    expect(rows.map((row) => row.kind).sort()).toEqual(['comment', 'event'])
    expect(new Set(rows.map((row) => row.commentSk)).size).toBe(2)
    expect(new Set(rows.map((row) => row.commentId)).size).toBe(2)
  })

  it('leaves a comment posted on its own without a revision to name', () => {
    const steps = commentSteps({ page: page(), commentId: 'c', body: 'x', who, now })
    expect(commentPut(steps)).not.toHaveProperty('postedWithRevisionId')
  })
})

describe('what a page write holds of the row it read', () => {
  const pageUpdate = (steps: readonly Step[]) =>
    steps.find((step) => step.role === 'page')!.action.Update!
  const edit = (status?: 'active' | 'inactive') =>
    editSteps({
      page: page(),
      expectedRevisionId: 'rev-1',
      revisionId: 'rev-2',
      type: 'document',
      title: 'Old',
      normalizedTitle: 'old',
      ...(status ? { status } : {}),
      content: 'x',
      contentBytes: 1,
      keywords: [],
      who,
      now,
    })

  it('an edit that names the status it read still holds it, and leaves no event', () => {
    const steps = edit('active')
    expect(pageUpdate(steps).ConditionExpression).toContain('#status = :readStatus')
    expect(pageUpdate(steps).ExpressionAttributeValues![':readStatus']).toBe('active')
    expect(pageUpdate(steps).UpdateExpression).not.toContain('#status = :status')
    expect(steps.map((step) => step.role)).not.toContain('event')
  })

  it('an edit that leaves the status out holds nothing of it', () => {
    expect(pageUpdate(edit()).ConditionExpression).not.toContain('#status')
  })

  it('a comment that names the status it read still holds it, and leaves no event', () => {
    const steps = commentSteps({ page: page(), commentId: 'c', body: 'x', to: 'active', who, now })
    expect(pageUpdate(steps).ConditionExpression).toContain('#status = :readStatus')
    expect(pageUpdate(steps).ExpressionAttributeValues![':readStatus']).toBe('active')
    expect(steps.map((step) => step.role)).not.toContain('event')
    const plain = commentSteps({ page: page(), commentId: 'c', body: 'x', who, now })
    expect(pageUpdate(plain).ConditionExpression).not.toContain('#status')
  })

  it('every write that sets updatedAt holds it at or below its own', () => {
    for (const steps of [
      edit(),
      statusSteps({ page: page(), to: 'inactive', who, now }),
      commentSteps({ page: page(), commentId: 'c', body: 'x', who, now }),
      deleteSteps({ page: page(), expectedRevisionId: 'rev-1', revisionId: 'rev-2', who, now }),
    ]) {
      const update = pageUpdate(steps)
      expect(update.UpdateExpression).toContain('updatedAt = :now')
      expect(update.ConditionExpression).toContain('(attribute_not_exists(updatedAt) OR updatedAt <= :now)')
      expect(update.ExpressionAttributeValues![':now']).toBe(now)
    }
  })
})

describe('the budget refusal', () => {
  it('says nothing at the limit and names the count past it', () => {
    expect(pageBudgetRefusal(MAX_TRANSACT_ACTIONS, 'x')).toBeNull()
    expect(pageBudgetRefusal(MAX_TRANSACT_ACTIONS + 1, 'x')).toMatch(/101 actions/)
  })
})

describe('no page transaction names the Workspace row', () => {
  it('in any write the builders assemble, or any catch-up batch', () => {
    const all: (readonly Step[] | readonly Action[])[] = [
      createSteps({
        pageId: 'page-1',
        revisionId: 'rev-1',
        type: 'document',
        title: 'A',
        normalizedTitle: 'a',
        content: 'x',
        contentBytes: 1,
        keywords: [],
        who,
        now,
      }),
      editSteps({
        page: page(),
        expectedRevisionId: 'rev-1',
        revisionId: 'rev-2',
        type: 'issue',
        title: 'New',
        normalizedTitle: 'new',
        newIssueNumber: 4,
        status: 'inactive',
        content: 'x',
        contentBytes: 1,
        keywords: [],
        who,
        now,
      }),
      statusSteps({ page: page(), to: 'inactive', who, now }),
      commentSteps({ page: page(), commentId: 'c', body: 'x', to: 'inactive', who, now }),
      hideSteps({ pageId: 'page-1', commentSk: 'sk', who, now }),
      restoreSteps({ pageId: 'page-1', commentSk: 'sk', who, now }),
      deleteSteps({ page: page(), expectedRevisionId: 'rev-1', revisionId: 'rev-2', who, now }),
      ...convergenceBatches({ pageId: 'page-1', revisionId: 'rev-2', target: ['a'], actual: ['b'], linkedAt: now }).map(
        (batch) => batch.actions,
      ),
    ]
    for (const steps of all) {
      for (const step of steps) {
        const action = 'role' in step ? step.action : step
        const target = Object.values(action)[0] as { TableName?: string }
        expect(target.TableName).not.toBe('WORKSPACE_TABLE-unit')
      }
    }
  })
})

/**
 * What a page write sends, against a client that answers as told.
 *
 * DynamoDB Local serialises transactions and so never answers
 * `TransactionConflict` (see `conflict.ts`); the only place a collision can be
 * made to happen is a client that says it did. `Math.random` is held at zero
 * so the waits between attempts are zero too.
 */
describe('sending a page write', () => {
  type Sent = { name: string; input: Record<string, unknown> }
  const fake = (answer: (sent: Sent) => unknown) => {
    const sent: Sent[] = []
    const client = {
      send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        const entry = { name: command.constructor.name, input: command.input }
        sent.push(entry)
        const result = answer(entry)
        if (result instanceof Error) throw result
        return result
      },
    } as unknown as DynamoDBDocumentClient
    return { client, sent }
  }
  const cancelled = (...codes: string[]) =>
    Object.assign(new Error('Transaction cancelled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: codes.map((Code) => ({ Code })),
    })
  const itemCollision = () =>
    Object.assign(new Error('Transaction is ongoing for the item'), { name: 'TransactionConflictException' })
  const indexedPage = {
    pageId: 'page-1',
    type: 'document',
    status: 'active',
    title: 'A',
    normalizedTitle: 'a',
    currentRevisionId: 'rev-1',
    indexedRevisionId: 'rev-1',
    keywords: [],
  }
  /** Everything a document's create reads and writes, with the transaction answered by `transact`. */
  const creating = (transact: (attempt: number) => unknown, workspace: unknown = {}) => {
    let attempts = 0
    return fake(({ name, input }) => {
      if (name === 'TransactWriteCommand') return transact(++attempts)
      if (name === 'GetCommand' && input.TableName === 'WORKSPACE_TABLE-unit') return workspace
      if (name === 'GetCommand' && input.TableName === 'PAGE_TABLE-unit') return { Item: indexedPage }
      return {}
    })
  }
  const transacts = (sent: Sent[]) => sent.filter((entry) => entry.name === 'TransactWriteCommand')
  const create = (client: DynamoDBDocumentClient) =>
    createPage(client, { type: 'document', title: 'A', content: 'x', ...who })

  afterEach(() => {
    vi.restoreAllMocks()
  })
  const quiet = () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    return vi.spyOn(console, 'error').mockImplementation(() => {})
  }

  it('asks the Workspace row strongly before the transaction, and the transaction does not name it', async () => {
    quiet()
    const { client, sent } = creating(() => ({}))
    await create(client)
    const workspace = sent.findIndex(
      (entry) => entry.name === 'GetCommand' && entry.input.TableName === 'WORKSPACE_TABLE-unit',
    )
    const transaction = sent.findIndex((entry) => entry.name === 'TransactWriteCommand')
    expect(workspace).toBeGreaterThanOrEqual(0)
    expect(workspace).toBeLessThan(transaction)
    expect(sent[workspace]!.input.ConsistentRead).toBe(true)
    expect(JSON.stringify(transacts(sent))).not.toContain('WORKSPACE_TABLE-unit')
  })

  it('refuses while an import holds the workspace, and sends nothing', async () => {
    quiet()
    const { client, sent } = creating(() => ({}), {
      Item: { workspaceId: 'ws', transferId: 'import-1', transferKind: 'import', transferPhase: 'importing' },
    })
    const error = await create(client).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(PageRefusal)
    expect((error as PageRefusal).code).toBe('importing')
    expect(transacts(sent)).toHaveLength(0)
  })

  it('does not refuse for an export, which never stopped writes', async () => {
    quiet()
    const { client, sent } = creating(() => ({}), {
      Item: { workspaceId: 'ws', transferId: 'export-1', transferKind: 'export' },
    })
    await create(client)
    expect(transacts(sent)).toHaveLength(1)
  })

  it('sends a transaction that only collided again, and it goes through', async () => {
    quiet()
    const { client, sent } = creating((attempt) =>
      attempt <= 2 ? cancelled('None', 'None', 'None', 'TransactionConflict') : {},
    )
    const written = await create(client)
    expect(written.pageId).toEqual(expect.any(String))
    expect(transacts(sent)).toHaveLength(3)
    // The same transaction each time: a cancelled one wrote nothing.
    expect(new Set(transacts(sent).map((entry) => JSON.stringify(entry.input))).size).toBe(1)
    // One look at the hold vouched for every attempt in the request.
    expect(
      sent.filter((entry) => entry.name === 'GetCommand' && entry.input.TableName === 'WORKSPACE_TABLE-unit'),
    ).toHaveLength(1)
  })

  it('says it met simultaneous writes when every attempt collided, not that the page changed', async () => {
    const logged = quiet()
    const { client, sent } = creating(() => cancelled('TransactionConflict', 'None', 'None', 'None'))
    const error = await create(client).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(PageRefusal)
    expect((error as PageRefusal).code).toBe('conflict')
    expect((error as PageRefusal).message).toMatch(/met other writes to the same rows at the same moment/)
    expect((error as PageRefusal).message).not.toMatch(/changed/)
    expect(transacts(sent)).toHaveLength(COLLISION_ATTEMPTS)
    expect(JSON.stringify(logged.mock.calls)).toContain('page.collided_out')
  })

  it('never sends again a transaction whose condition failed, collided or not', async () => {
    quiet()
    for (const codes of [
      ['None', 'ConditionalCheckFailed', 'None', 'None'],
      ['None', 'ConditionalCheckFailed', 'TransactionConflict', 'None'],
    ]) {
      const { client, sent } = creating(() => cancelled(...codes))
      const error = await create(client).catch((caught: unknown) => caught)
      expect((error as PageRefusal).code).toBe('nameTaken')
      expect(transacts(sent)).toHaveLength(1)
    }
  })

  it('sends a catch-up batch that only collided again', async () => {
    quiet()
    let attempts = 0
    const { client, sent } = fake(({ name, input }) => {
      if (name === 'TransactWriteCommand') {
        attempts += 1
        return attempts <= 2 ? cancelled('None', 'TransactionConflict') : {}
      }
      if (name === 'GetCommand' && input.TableName === 'PAGE_TABLE-unit') {
        return { Item: { ...indexedPage, indexedRevisionId: undefined, keywords: ['k'] } }
      }
      if (name === 'GetCommand' && input.TableName === 'PAGE_REVISION_TABLE-unit') return { Item: { createdAt: now } }
      if (name === 'QueryCommand') return { Items: [] }
      if (name === 'UpdateCommand') return { Attributes: { keyword: 'k', count: 1, version: 1, lastLinkedAt: now } }
      return {}
    })
    // One attempt, so only sending the batch again — not reading the rows
    // again — can bring it through.
    const result = await convergeKeywords(client, 'page-1', { now, attempts: 1 })
    expect(result.outcome).toBe('indexed')
    expect(result.added).toEqual(['k'])
    expect(transacts(sent)).toHaveLength(3)
  })

  it('counts a keyword whose tally row was inside a rename at that moment', async () => {
    const logged = quiet()
    let adds = 0
    const { client, sent } = fake(({ name, input }) => {
      if (name !== 'UpdateCommand') return {}
      if (String(input.UpdateExpression).startsWith('ADD #count')) {
        adds += 1
        return adds <= 2 ? itemCollision() : { Attributes: { keyword: 'k', count: 1, version: 5, lastLinkedAt: now } }
      }
      return {}
    })
    await bumpKeywordStats(client, new Map([['k', 1]]), now)
    expect(adds).toBe(3)
    // And the index keys were settled from the row the third attempt returned.
    expect(sent.filter((entry) => entry.name === 'UpdateCommand')).toHaveLength(4)
    expect(JSON.stringify(logged.mock.calls)).not.toContain('keywordstats.partial')
  })
})

describe('the import gate', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('reads again once its last look is older than IMPORT_CHECK_FRESH_MS', async () => {
    let reads = 0
    const client = {
      send: async () => {
        reads += 1
        return {}
      },
    } as unknown as DynamoDBDocumentClient
    let clock = 1_000_000
    const gate = importGate(client, () => clock)
    await gate()
    clock += IMPORT_CHECK_FRESH_MS - 1
    await gate()
    expect(reads).toBe(1)
    clock += 1
    await gate()
    expect(reads).toBe(2)
  })

  it('never trusts a look that saw a hold', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    let held = true
    let reads = 0
    const client = {
      send: async () => {
        reads += 1
        return held ? { Item: { transferId: 'import-1', transferKind: 'import' } } : {}
      },
    } as unknown as DynamoDBDocumentClient
    const gate = importGate(client, () => 0)
    await expect(gate()).rejects.toThrow(PageRefusal)
    held = false
    await gate()
    await gate()
    expect(reads).toBe(2)
  })
})

/**
 * Showing a hidden comment again, as `hideSteps` hides one, the other way round.
 *
 * What these hold is what the condition and the update say, because those are
 * the two things that make a restore count once and put the comment back
 * where a page opening reads it: `byPageActive` is keyed on `activeCommentPk`,
 * and a restore that set the status without it would leave a comment called
 * active that no page ever shows.
 */
describe('showing a hidden comment again', () => {
  // Built inside each test: the builders read their table names from the
  // environment, which is set in `beforeAll`.
  const built = () => {
    const [comment, pageStep] = restoreSteps({ pageId: 'page-1', commentSk: 'sk-1', who, now })
    return { update: comment!.action.Update!, pageStep: pageStep!, pageUpdate: pageStep!.action.Update! }
  }

  it('holds that it is a hidden comment, so showing twice counts once and an event is never shown', () => {
    const { update } = built()
    // Nor a redacted one (#231): its body is gone, and it stays hidden for good.
    expect(update.ConditionExpression).toBe(
      'attribute_exists(commentSk) AND kind = :comment AND #status = :inactive AND attribute_not_exists(redactedAt)',
    )
    expect(update.ExpressionAttributeValues).toMatchObject({ ':comment': 'comment', ':inactive': 'inactive' })
  })

  it('puts it back in the index a page opens from, active', () => {
    const { update } = built()
    expect(update.UpdateExpression).toContain('#status = :active')
    expect(update.UpdateExpression).toContain('activeCommentPk = :activePk')
    expect(update.ExpressionAttributeValues![':activePk']).toBe('WS#ws-default#PAGE#page-1')
  })

  it('takes away what hiding recorded, and records who showed it', () => {
    const { update } = built()
    expect(update.UpdateExpression).toMatch(/REMOVE hiddenByActorId, hiddenAt, resolvedRevisionId$/)
    expect(update.UpdateExpression).toContain('restoredByActorId = :actor')
    expect(update.ExpressionAttributeValues![':actor']).toBe(who.actorId)
  })

  it('counts it as active on the page again', () => {
    const { pageStep, pageUpdate } = built()
    expect(pageUpdate.UpdateExpression).toBe('ADD activeCommentCount :one, writeCount :one')
    expect(pageUpdate.ExpressionAttributeValues).toEqual({ ':one': 1 })
    expect(pageStep.role).toBe('page')
  })
})

/**
 * Every transaction that writes a page row counts itself on it (#124 §2).
 *
 * The export reads a page before and after its children and trusts what it
 * read only when the two `writeCount`s agree, so a page transaction that did
 * not move it would be a write the export could read across without knowing.
 * All seven builders with a `page` step are listed here; the keyword catch-up,
 * which leaves it alone on purpose, is held to that as well.
 */
describe('the count of writes on a page', () => {
  const pageStepOf = (steps: readonly Step[]) => {
    const found = steps.filter((step) => step.role === 'page')
    expect(found).toHaveLength(1)
    return found[0]!.action
  }
  const adds = (action: Action) => {
    const update = action.Update
    if (!update) return action.Put!.Item!.writeCount === 1
    return /\bADD\b.*\bwriteCount :one\b/.test(String(update.UpdateExpression)) &&
      (update.ExpressionAttributeValues as Record<string, unknown>)[':one'] === 1
  }

  it('is moved by every one of the seven page transactions', () => {
    const built = {
      create: createSteps({
        pageId: 'page-1', revisionId: 'rev-1', type: 'document', title: 'T', normalizedTitle: 't',
        content: 'x', contentBytes: 1, keywords: [], who, now,
      }),
      edit: editSteps({
        page: page(), expectedRevisionId: 'rev-1', revisionId: 'rev-2', type: 'document', title: 'Old',
        normalizedTitle: 'old', content: 'x', contentBytes: 1, keywords: [], who, now,
      }),
      status: statusSteps({ page: page(), to: 'inactive', who, now }),
      comment: commentSteps({ page: page(), commentId: 'c-1', body: 'b', who, now }),
      hide: hideSteps({ pageId: 'page-1', commentSk: 'sk-1', who, now }),
      restore: restoreSteps({ pageId: 'page-1', commentSk: 'sk-1', who, now }),
      delete: deleteSteps({ page: page(), expectedRevisionId: 'rev-1', revisionId: 'rev-2', who, now }),
    }
    expect(Object.keys(built)).toHaveLength(7)
    for (const [name, steps] of Object.entries(built)) expect(adds(pageStepOf(steps)), name).toBe(true)
  })

  it('is left alone by the keyword catch-up', () => {
    for (const batch of convergenceBatches({ pageId: 'page-1', revisionId: 'rev-1', target: ['a'], actual: [], linkedAt: now })) {
      expect(JSON.stringify(batch.actions)).not.toContain('writeCount')
    }
  })

  it('is moved by a redaction, which writes the page row too (#231)', () => {
    process.env.MEMBER_TABLE ??= 'MEMBER_TABLE-unit'
    process.env.AUDIT_EVENT_TABLE ??= 'AUDIT_EVENT_TABLE-unit'
    const steps = redactSteps({
      pageId: 'page-1', deleted: false, revisionIds: ['rev-1'], comments: [], now, clock: now, eventId: 'e-1',
      redactor: { actorId: 'admin-1', caller: { via: 'session' } },
    })
    expect(adds(pageStepOf(steps))).toBe(true)
  })
})

/**
 * What one redaction sends (#231), read off what the builder assembles.
 *
 * The transaction is the whole of the guarantee — who may, with which key,
 * against which state — so what these hold is its conditions, its updates and
 * its size, and that nothing it writes carries a body, a title or the key.
 */
describe('a redaction', () => {
  beforeAll(() => {
    for (const variable of ['MEMBER_TABLE', 'API_KEY_TABLE', 'AUDIT_EVENT_TABLE']) {
      process.env[variable] ??= `${variable}-unit`
    }
  })

  const admin = { actorId: 'admin-1', caller: { via: 'session' as const } }
  const agent = { actorId: 'admin-1', caller: { via: 'key' as const, tokenHash: 'hash-of-the-key' } }
  const build = (over: Partial<Parameters<typeof redactSteps>[0]> = {}) =>
    redactSteps({
      pageId: 'page-1',
      deleted: false,
      revisionIds: ['rev-1', 'rev-2'],
      comments: [
        { commentSk: 'sk-active', status: 'active' },
        { commentSk: 'sk-hidden', status: 'inactive' },
      ],
      redactor: admin,
      now,
      clock: now,
      eventId: 'event-1',
      ...over,
    })
  const byRole = (steps: readonly Step[], role: string) => steps.filter((step) => step.role === role)

  describe('the targets it names', () => {
    it('are deduplicated, and counted together against the limit', () => {
      expect(redactionTargets({ revisionIds: ['a', 'a', 'b'], commentSks: ['c', 'c'] })).toEqual({
        revisionIds: ['a', 'b'],
        commentSks: ['c'],
      })
      const revisionIds = Array.from({ length: MAX_REDACTION_TARGETS - 1 }, (_, i) => `r-${i}`)
      expect(() => redactionTargets({ revisionIds, commentSks: ['c'] })).not.toThrow()
      expect(() => redactionTargets({ revisionIds, commentSks: ['c', 'd'] })).toThrow(
        new RegExp(`at most ${MAX_REDACTION_TARGETS}.*names ${MAX_REDACTION_TARGETS + 1}`),
      )
    })

    it('are at least one, and none of them empty', () => {
      for (const args of [{}, { revisionIds: [], commentSks: [] }, { revisionIds: null, commentSks: null }]) {
        expect(() => redactionTargets(args)).toThrow(/name at least one/)
      }
      expect(() => redactionTargets({ revisionIds: [' '] })).toThrow(/revisionId is empty/)
      expect(() => redactionTargets({ commentSks: [null] })).toThrow(/commentSk is empty/)
      try {
        redactionTargets({})
      } catch (error) {
        expect(error).toBeInstanceOf(PageRefusal)
        expect((error as PageRefusal).code).toBe('invalid')
      }
    })
  })

  it('checks the member is still an active administrator, in the transaction', () => {
    const [member] = byRole(build(), 'member')
    expect(member!.action.ConditionCheck).toMatchObject({
      TableName: 'MEMBER_TABLE-unit',
      Key: { memberId: 'admin-1' },
      ConditionExpression: '#role = :admin AND #status = :active',
      ExpressionAttributeValues: { ':admin': 'admin', ':active': 'active' },
    })
  })

  it('checks an agent\'s key is still unrevoked, unexpired and the actor\'s — and only an agent\'s', () => {
    expect(byRole(build(), 'apiKey')).toEqual([])
    const [key] = byRole(build({ redactor: agent, clock: '2026-10-28T00:00:00.000Z' }), 'apiKey')
    const check = key!.action.ConditionCheck!
    expect(check.Key).toEqual({ tokenHash: 'hash-of-the-key' })
    expect(check.ConditionExpression).toBe(
      'attribute_exists(tokenHash) AND attribute_not_exists(revokedAt) AND memberId = :actor' +
        ' AND (attribute_not_exists(expiresAt) OR expiresAt > :clock)',
    )
    expect(check.ExpressionAttributeValues).toEqual({ ':actor': 'admin-1', ':clock': '2026-10-28T00:00:00.000Z' })
    // Nothing of the key's row comes back into an error.
    expect(check).not.toHaveProperty('ReturnValuesOnConditionCheckFailure')
  })

  it('holds that no transfer has the workspace', () => {
    const [workspace] = byRole(build(), 'workspace')
    expect(workspace!.action.ConditionCheck!.ConditionExpression).toContain('attribute_not_exists(transferId)')
  })

  it('writes the page once: live, strictly forward, no target current, marked, and the active comments it takes away', () => {
    const pages = byRole(build(), 'page')
    expect(pages).toHaveLength(1)
    const update = pages[0]!.action.Update!
    // Strictly: a redaction at the page's own time would leave its feed key
    // where it was, and a reader at that key would not hear of it.
    expect(update.ConditionExpression).toBe(
      'attribute_exists(pageId) AND attribute_not_exists(deletedAt) AND attribute_not_exists(purgeState)' +
        ' AND (attribute_not_exists(updatedAt) OR updatedAt < :now) AND NOT (currentRevisionId IN (:r0, :r1))',
    )
    expect(update.UpdateExpression).toBe(
      'SET updatedAt = :now, wsUpdatedSk = :wsSk, historyRedactedAt = :now, typeStatusSk = :tsSk' +
        ' ADD activeCommentCount :minus, writeCount :one',
    )
    expect(update.ExpressionAttributeValues).toMatchObject({ ':r0': 'rev-1', ':r1': 'rev-2', ':minus': -1, ':one': 1 })
  })

  it('moves no listing key of a deleted page, and holds only that it is not being purged', () => {
    const update = byRole(build({ deleted: true, comments: [] }), 'page')[0]!.action.Update!
    expect(update.UpdateExpression).toBe(
      'SET updatedAt = :now, wsUpdatedSk = :wsSk, historyRedactedAt = :now ADD writeCount :one',
    )
    expect(update.ConditionExpression).toMatch(/^attribute_exists\(pageId\) AND attribute_not_exists\(purgeState\) AND /)
    expect(update.ExpressionAttributeValues).not.toHaveProperty(':tsSk')
    expect(update.ExpressionAttributeValues).not.toHaveProperty(':minus')
  })

  it('empties each revision\'s body and title, once', () => {
    const revisions = byRole(build(), 'revision')
    expect(revisions).toHaveLength(2)
    const update = revisions[0]!.action.Update!
    expect(update.Key).toEqual({ workspacePageId: 'ws-default#page-1', revisionId: 'rev-1' })
    expect(update.UpdateExpression).toBe(
      'SET content = :empty, title = :empty, contentBytes = :zero, redactedAt = :now, redactedByActorId = :actor',
    )
    expect(update.ConditionExpression).toBe('attribute_exists(revisionId) AND attribute_not_exists(redactedAt)')
    expect(update.ExpressionAttributeValues).toEqual({ ':empty': '', ':zero': 0, ':now': now, ':actor': 'admin-1' })
  })

  it('empties each comment and hides it for good, holding the status it was read in', () => {
    const comments = byRole(build(), 'comment')
    expect(comments).toHaveLength(2)
    for (const [step, read] of [
      [comments[0]!, 'active'],
      [comments[1]!, 'inactive'],
    ] as const) {
      const update = step.action.Update!
      expect(update.UpdateExpression).toBe(
        'SET body = :empty, #status = :inactive, redactedAt = :now, redactedByActorId = :actor REMOVE activeCommentPk',
      )
      expect(update.ConditionExpression).toBe(
        'attribute_exists(commentSk) AND kind = :comment AND #status = :read AND attribute_not_exists(redactedAt)',
      )
      expect(update.ExpressionAttributeValues![':read']).toBe(read)
    }
  })

  it('leaves an audit row of who, which page and how many — never a body, a title or the key', () => {
    const steps = build({ redactor: agent })
    const [audit] = byRole(steps, 'audit')
    expect(audit!.action.Put!.Item).toMatchObject({
      action: 'redact',
      actorId: 'admin-1',
      objectId: 'page-1',
      note: 'redacted 2 past revisions and 2 comments',
      eventSk: `${now}#event-1`,
    })
    // The key is in its own check and nowhere else.
    const mentions = steps.filter((step) => JSON.stringify(step).includes('hash-of-the-key'))
    expect(mentions.map((step) => step.role)).toEqual(['apiKey'])
  })

  it('is the checks alone when nothing is left to redact, and writes nothing', () => {
    expect(build({ revisionIds: [], comments: [] }).map((step) => step.role)).toEqual(['member', 'workspace'])
    expect(build({ revisionIds: [], comments: [], redactor: agent }).map((step) => step.role)).toEqual([
      'member',
      'apiKey',
      'workspace',
    ])
  })

  it('fits one transaction at the limit, with room to spare', () => {
    const steps = build({
      redactor: agent,
      revisionIds: Array.from({ length: 15 }, (_, i) => `r-${i}`),
      comments: Array.from({ length: MAX_REDACTION_TARGETS - 15 }, (_, i) => ({ commentSk: `c-${i}`, status: 'active' as const })),
    })
    expect(steps).toHaveLength(5 + MAX_REDACTION_TARGETS)
    expect(pageBudgetRefusal(steps.length, 'redact')).toBeNull()
  })
})

/**
 * A redaction's place in the feed (#231): `get_updates` reads `wsUpdatedSk >
 * since`, so a redaction that kept the page's own time would keep its key,
 * and a reader whose cursor is that row would never hear of it.
 */
describe("a redaction's time", () => {
  const page = '2026-11-21T10:00:00.500Z'

  it('is the clock when the clock is later', () => {
    expect(strictlyAfter('2026-11-21T10:00:01.000Z', page)).toBe('2026-11-21T10:00:01.000Z')
  })

  it('is a millisecond past the page in the same millisecond', () => {
    expect(strictlyAfter(page, page)).toBe('2026-11-21T10:00:00.501Z')
  })

  it('is a millisecond past the page when the clock has stepped back', () => {
    expect(strictlyAfter('2026-11-21T09:59:59.000Z', page)).toBe('2026-11-21T10:00:00.501Z')
  })

  it('is the clock for a page with no time', () => {
    expect(strictlyAfter(page, undefined)).toBe(page)
  })

  it('always gives the page a feed key past the one it had', () => {
    for (const clock of [page, '2026-11-21T09:00:00.000Z', '2026-11-21T10:00:00.499Z']) {
      const before = `${page}#page-1`
      expect(`${strictlyAfter(clock, page)}#page-1` > before, clock).toBe(true)
    }
  })
})

/**
 * When a page was last active (#266): what moves `lastActiveAt` and its key in
 * `byTypeActive`, and what leaves them alone.
 */
describe('the activity a page is listed by', () => {
  const pageStep = (steps: readonly Step[]) => steps.find((step) => step.role === 'page')!.action
  const later = '2026-10-29T00:00:05.000Z'

  it('is set by a create, to the time it was created, with the key built from it', () => {
    const item = pageStep(
      createSteps({
        pageId: 'page-1', revisionId: 'rev-1', type: 'document', title: 'T', normalizedTitle: 't',
        content: 'x', contentBytes: 1, keywords: [], who, now,
      }),
    ).Put!.Item!
    expect(item.lastActiveAt).toBe(now)
    expect(item.typeActiveSk).toBe(`${now}#page-1`)
  })

  it('is set by an edit, a close in the same write included, to the edit’s own time', () => {
    const edit = (over: Partial<Parameters<typeof editSteps>[0]> = {}) =>
      pageStep(
        editSteps({
          page: page(), expectedRevisionId: 'rev-1', revisionId: 'rev-2', type: 'document', title: 'Old',
          normalizedTitle: 'old', content: 'x', contentBytes: 1, keywords: [], who, now, ...over,
        }),
      ).Update!
    const plain = edit()
    expect(plain.UpdateExpression).toContain('lastActiveAt = :active')
    expect(plain.UpdateExpression).toContain('typeActiveSk = :taSk')
    expect(plain.ExpressionAttributeValues).toMatchObject({ ':active': now, ':taSk': `${now}#page-1` })
    expect(edit({ status: 'inactive' }).UpdateExpression).toContain('typeActiveSk = :taSk')
  })

  it('is left alone by a status change, a comment, hiding, showing again and a redaction', () => {
    process.env.MEMBER_TABLE ??= 'MEMBER_TABLE-unit'
    process.env.AUDIT_EVENT_TABLE ??= 'AUDIT_EVENT_TABLE-unit'
    const built = {
      status: statusSteps({ page: page(), to: 'inactive', who, now }),
      comment: commentSteps({ page: page(), commentId: 'c-1', body: 'b', who, now }),
      closingComment: commentSteps({ page: page(), commentId: 'c-1', body: 'b', to: 'inactive', who, now }),
      hide: hideSteps({ pageId: 'page-1', commentSk: 'sk-1', who, now }),
      restore: restoreSteps({ pageId: 'page-1', commentSk: 'sk-1', who, now }),
      redact: redactSteps({
        pageId: 'page-1', deleted: false, revisionIds: ['rev-1'], comments: [], now, clock: now, eventId: 'e-1',
        redactor: { actorId: 'admin-1', caller: { via: 'session' } },
      }),
    }
    for (const [name, steps] of Object.entries(built)) {
      const written = JSON.stringify(steps.map((step) => step.action))
      expect(written, name).not.toContain('lastActiveAt')
      expect(written, name).not.toContain('typeActiveSk')
    }
  })

  it('loses its key on a delete, with the other listing keys, and keeps the time as what it was', () => {
    const update = pageStep(
      deleteSteps({ page: page(), expectedRevisionId: 'rev-1', revisionId: 'rev-2', who, now }),
    ).Update!
    expect(update.UpdateExpression).toMatch(/REMOVE [\w, ]*\btypeActiveSk\b/)
    expect(update.UpdateExpression).not.toContain('lastActiveAt')
  })

  describe('marked useful', () => {
    const marked = () => usefulSteps({ pageId: 'page-1', now: later })[0]!.action.Update!

    it('is one update of the page row, and nothing else', () => {
      const steps = usefulSteps({ pageId: 'page-1', now: later })
      expect(steps.map((step) => step.role)).toEqual(['page'])
      expect(marked().TableName).toBe('PAGE_TABLE-unit')
    })

    it('sets the time and its key, counts the write, and names nothing else of the row', () => {
      expect(marked().UpdateExpression).toBe('SET lastActiveAt = :now, typeActiveSk = :taSk ADD writeCount :one')
      expect(marked().ExpressionAttributeValues).toEqual({ ':now': later, ':taSk': `${later}#page-1`, ':one': 1 })
      for (const untouched of ['updatedAt', 'wsUpdatedSk', 'typeStatusSk', 'typeStatusPk', 'currentRevisionId', 'status', 'keywords', 'pendingSince', 'commentCount']) {
        expect(marked().UpdateExpression).not.toContain(untouched)
      }
    })

    it('holds only that the page exists and is live: the last of two near-simultaneous writes wins', () => {
      expect(marked().ConditionExpression).toBe(
        'attribute_exists(pageId) AND attribute_not_exists(deletedAt) AND attribute_not_exists(purgeState)',
      )
      expect(marked().ReturnValuesOnConditionCheckFailure).toBe('ALL_OLD')
    })
  })
})

describe('a body format (#339)', () => {
  const svg = '<svg><title>[[Heading]]</title><desc>#4</desc><text>[[Caption]]</text></svg>'
  const itemOf = (step: Step) => (step.action.Put as { Item: Record<string, unknown> }).Item
  const create = (format?: 'markdown' | 'svg') =>
    createSteps({
      pageId: 'page-1',
      revisionId: 'rev-1',
      type: 'document',
      title: 'Drawing',
      normalizedTitle: 'drawing',
      content: svg,
      contentBytes: Buffer.byteLength(svg, 'utf8'),
      ...(format ? { format } : {}),
      keywords: [],
      who,
      now,
    })

  it('reads a drawing’s keywords from its <title> and <desc> only, and Markdown’s from all of it', () => {
    expect(validateContent(svg, 'svg').keywords).toEqual(['heading', '#4'])
    expect(validateContent(svg).keywords).toEqual(['heading', 'caption', '#4'])
  })

  it('holds the source as written to the same limit, whatever the format', () => {
    expect(() => validateContent(`${largest}a`, 'svg')).toThrow(PageRefusal)
  })

  it('records svg on the revision and the page row, and Markdown as no field at all', () => {
    const [drawnPage, , drawnRevision] = create('svg')
    expect(itemOf(drawnRevision!).format).toBe('svg')
    expect(itemOf(drawnPage!).format).toBe('svg')
    // A drawing's snippet is what it says about itself, not its markup.
    expect(itemOf(drawnPage!).snippet).toBe('[[Heading]] — #4')
    for (const steps of [create('markdown'), create()]) {
      expect(itemOf(steps[2]!)).not.toHaveProperty('format')
      expect(itemOf(steps[0]!)).not.toHaveProperty('format')
    }
  })

  const update = (format?: 'markdown' | 'svg') => {
    const [revision, row] = editSteps({
      page: page(),
      expectedRevisionId: 'rev-1',
      revisionId: 'rev-2',
      type: 'document',
      title: 'Old',
      normalizedTitle: 'old',
      content: svg,
      contentBytes: Buffer.byteLength(svg, 'utf8'),
      ...(format ? { format } : {}),
      keywords: [],
      who,
      now,
    })
    const updateAction = row!.action.Update as {
      UpdateExpression: string
      ExpressionAttributeNames: Record<string, string>
      ExpressionAttributeValues: Record<string, unknown>
    }
    return { revision: itemOf(revision!), update: updateAction }
  }

  it('sets the row’s format for a drawing, and removes it for Markdown, in the revision’s own transaction', () => {
    const drawn = update('svg')
    expect(drawn.revision.format).toBe('svg')
    expect(drawn.update.UpdateExpression).toContain('#format = :format')
    expect(drawn.update.ExpressionAttributeValues[':format']).toBe('svg')
    expect(drawn.update.ExpressionAttributeNames['#format']).toBe('format')
    const written = update()
    expect(written.revision).not.toHaveProperty('format')
    expect(written.update.UpdateExpression).toMatch(/ REMOVE #format ADD /)
  })
})
