import { beforeAll, describe, expect, it } from 'vitest'

import {
  KEYWORD_BATCH_ACTIONS,
  MAX_KEYWORDS_PER_PAGE,
  MAX_PAGE_CONTENT_BYTES,
  MAX_TRANSACT_ACTIONS,
} from '../../shared/constants'
import {
  PageRefusal,
  commentSteps,
  convergenceBatches,
  createSteps,
  deleteSteps,
  editSteps,
  hideSteps,
  pageBudgetRefusal,
  statusSteps,
  validateContent,
  validateTitle,
} from './pages'
import type { Action, PageRow, Step } from './pages'
import { fenceForImport } from './transfer'

/**
 * Every page write, counted at the limits it is held to.
 *
 * The arithmetic is #118 §3: a write's own transaction is three to eight
 * actions whatever the page declares, and the keyword rows go in batches sized to meet
 * the hundred exactly. These count what the builders actually assemble, with
 * the fence on, at a hundred keywords and a body of 384 KiB — the level the
 * claim lives at, since DynamoDB Local does not enforce the limit the way the
 * service does.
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

const withFence = (steps: readonly Step[] | readonly Action[]) =>
  fenceForImport(steps.map((step) => ('role' in step ? step.action : step))).items.length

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

describe('what one write costs, with the fence', () => {
  it('creating a document is five and an issue four, at a hundred keywords', () => {
    for (const [type, actions] of [
      ['document', 5],
      ['issue', 4],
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
      expect(withFence(steps)).toBe(actions)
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

  it('an edit is three, a rename seven, and the most an edit can be is eight', () => {
    expect(withFence(edit())).toBe(3)
    // Each title's name row, and each title's KeywordStat beside it (#118 §8-12).
    expect(withFence(edit({ title: 'New', normalizedTitle: 'new' }))).toBe(7)
    // A rename that also closes: both titles, both tallies, and the event.
    expect(withFence(edit({ title: 'New', normalizedTitle: 'new', status: 'inactive' }))).toBe(8)
    // A document becoming an issue for the first time: its title goes, its
    // number arrives, and it closes in the same write.
    expect(
      withFence(edit({ type: 'issue', newIssueNumber: 3, status: 'inactive' })),
    ).toBe(7)
    // An issue that already had a number becoming a document again.
    expect(
      withFence(
        edit({
          page: page({ type: 'issue', issueNumber: 3 }),
          title: 'Doc',
          normalizedTitle: 'doc',
        }),
      ),
    ).toBe(5)
  })

  it('a status change is three, a comment three, and a comment that closes four', () => {
    expect(withFence(statusSteps({ page: page(), to: 'inactive', who, now }))).toBe(3)
    expect(withFence(commentSteps({ page: page(), commentId: 'c', body: 'x', who, now }))).toBe(3)
    expect(
      withFence(commentSteps({ page: page(), commentId: 'c', body: 'x', to: 'inactive', who, now })),
    ).toBe(4)
    // Asking for the status it already has is just a comment.
    expect(
      withFence(commentSteps({ page: page(), commentId: 'c', body: 'x', to: 'active', who, now })),
    ).toBe(3)
  })

  it('hiding a comment is three, per comment', () => {
    expect(withFence(hideSteps({ pageId: 'page-1', commentSk: 'sk', who, now }))).toBe(3)
  })

  it('deleting a document is five and an issue three', () => {
    expect(
      withFence(deleteSteps({ page: page(), expectedRevisionId: 'rev-1', revisionId: 'rev-2', who, now })),
    ).toBe(5)
    expect(
      withFence(
        deleteSteps({
          page: page({ type: 'issue', issueNumber: 4 }),
          expectedRevisionId: 'rev-1',
          revisionId: 'rev-2',
          who,
          now,
        }),
      ),
    ).toBe(3)
  })
})

describe('the keyword catch-up, in batches', () => {
  const other = Array.from({ length: MAX_KEYWORDS_PER_PAGE }, (_, i) => `other ${i}`)
  const batches = (target: string[], actual: string[]) =>
    convergenceBatches({ pageId: 'page-1', revisionId: 'rev-2', target, actual, linkedAt: now })

  it('a whole rewrite — a hundred out, a hundred in — is three batches, each at most the limit', () => {
    const sent = batches(other, keywords)
    expect(sent).toHaveLength(3)
    for (const batch of sent) expect(withFence(batch.actions)).toBeLessThanOrEqual(MAX_TRANSACT_ACTIONS)
    expect(withFence(sent[0]!.actions)).toBe(MAX_TRANSACT_ACTIONS)
    expect(sent.flatMap((batch) => batch.added).sort()).toEqual([...other].sort())
    expect(sent.flatMap((batch) => batch.removed).sort()).toEqual([...keywords].sort())
  })

  it('creating with a hundred keywords is two batches', () => {
    const sent = batches(keywords, [])
    expect(sent.map((batch) => batch.actions.length)).toEqual([KEYWORD_BATCH_ACTIONS + 1, 3])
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
