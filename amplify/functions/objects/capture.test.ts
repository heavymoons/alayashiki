import { beforeAll, describe, expect, it } from 'vitest'

import { CAPTURE_MAX_ITEMS, MAX_TRANSACT_ACTIONS, captureMaxItems } from '../../shared/constants'
import { captureLines } from '../../shared/decisions'

// The builder reads table names lazily, so the environment only has to exist.
for (const name of [
  'OBJECT_TABLE',
  'REVISION_TABLE',
  'OBJECT_TAG_TABLE',
  'TASK_FACET_TABLE',
  'FILE_FACET_TABLE',
  'MEMBER_TABLE',
  'WORKSPACE_TABLE',
  'TAG_STAT_TABLE',
  'ARTIFACT_TABLE',
]) {
  process.env[name] = process.env[name] ?? `test-${name}`
}

let captureTransactItems: typeof import('./handler')['captureTransactItems']

beforeAll(async () => {
  ;({ captureTransactItems } = await import('./handler'))
})

const routingTags = (count: number): string[] =>
  Array.from({ length: count }, (_, i) => `project:p${i}`)

const build = (lineCount: number, tags: readonly string[]) =>
  captureTransactItems({
    lines: Array.from({ length: lineCount }, (_, i) => `line ${i}`),
    objectIds: Array.from({ length: lineCount }, (_, i) => `obj-${i}`),
    routingTags: tags,
    memberId: 'member-1',
    now: '2026-08-30T00:00:00.000Z',
  })

/**
 * What each step of the trade between tags and lines costs.
 *
 * Written out rather than derived, so that this and `captureMaxItems` are two
 * statements of the same thing and a change to either has to be a change to
 * both. `actionsPerItem` is a revision, the object, its facet, one row per
 * routing tag, and one for the `userId:` tag nobody passes.
 */
const TRADE = [
  { tags: 0, actionsPerItem: 4, maxItems: 20, boundBy: 'the line cap' },
  { tags: 1, actionsPerItem: 5, maxItems: 20, boundBy: 'the transaction' },
  { tags: 2, actionsPerItem: 6, maxItems: 16, boundBy: 'the transaction' },
  { tags: 3, actionsPerItem: 7, maxItems: 14, boundBy: 'the transaction' },
] as const

/**
 * `TransactWriteItems` refuses more than a hundred actions, and how many lines
 * fit under that depends on how many tags each of them carries. The point of
 * building the real transaction here — rather than multiplying two constants —
 * is that a new machine tag in `mergeMachineTags` would silently add an action
 * per line, and this is what notices.
 */
describe('a full capture fits in one transaction', () => {
  it('costs what the trade says it costs, row by row', () => {
    for (const row of TRADE) {
      expect({ tags: row.tags, actions: build(1, routingTags(row.tags)).length }).toEqual({
        tags: row.tags,
        actions: row.actionsPerItem,
      })
      expect({ tags: row.tags, maxItems: captureMaxItems(row.tags) }).toEqual({
        tags: row.tags,
        maxItems: row.maxItems,
      })
    }
  })

  it('stays within the limit at the most lines each row allows', () => {
    for (const row of TRADE) {
      expect({
        tags: row.tags,
        fits: build(row.maxItems, routingTags(row.tags)).length <= MAX_TRANSACT_ACTIONS,
      }).toEqual({ tags: row.tags, fits: true })
    }
  })

  it('has nothing to spare, except where the line cap is what stopped it', () => {
    // A limit with room left over is one somebody lowered by accident, so what
    // is checked is that the next line over would genuinely not have fit.
    for (const row of TRADE) {
      const actions = build(row.maxItems + 1, routingTags(row.tags)).length
      expect({ tags: row.tags, overflows: actions > MAX_TRANSACT_ACTIONS }).toEqual({
        tags: row.tags,
        overflows: row.boundBy === 'the transaction',
      })
    }
  })

  it('never offers more lines than a capture may carry at all', () => {
    for (const row of TRADE) expect(row.maxItems).toBeLessThanOrEqual(CAPTURE_MAX_ITEMS)
  })

  it('refuses one line past the limit, naming the limit that applied and why', () => {
    for (const row of TRADE) {
      const lines = Array.from({ length: row.maxItems + 1 }, (_, i) => `t${i}`)
      expect(() =>
        captureLines(lines, {
          maxItems: captureMaxItems(row.tags),
          maxTitleLength: 200,
          maxItemsBecause: `with ${row.tags} routing tags`,
        }),
      ).toThrow(
        new RegExp(
          `at most ${row.maxItems} lines .* with ${row.tags} routing tags; this is ${lines.length}`,
        ),
      )
    }
  })
})

describe('what a captured task carries', () => {
  const built = () =>
    captureTransactItems({
      lines: ['first', 'second'],
      objectIds: ['obj-a', 'obj-b'],
      routingTags: ['repo:github.com/heavymoons/alayashiki', 'project:alayashiki'],
      memberId: 'member-1',
      agent: 'claude',
      now: '2026-08-30T00:00:00.000Z',
    })

  const items = (typename: string) =>
    built()
      .map((item) => (item as { Put?: { Item?: Record<string, unknown> } }).Put?.Item)
      .filter((item) => item?.__typename === typename)

  it('lands in inbox with no due date', () => {
    for (const facet of items('TaskFacet')) {
      expect(facet!.status).toBe('inbox')
      expect(facet!.dueAt).toBeUndefined()
    }
  })

  it('orders the batch by position, though every item shares one createdAt', () => {
    const [first, second] = items('TaskFacet')
    expect(String(first!.statusDueSk)).toContain('#00#')
    expect(String(second!.statusDueSk)).toContain('#01#')
    expect([String(second!.statusDueSk), String(first!.statusDueSk)].sort()).toEqual([
      String(first!.statusDueSk),
      String(second!.statusDueSk),
    ])
  })

  it('routes by every anchor it was given, but decides nothing', () => {
    for (const object of items('Object')) {
      const tags = object!.tags as string[]
      expect(tags).toContain('repo:github.com/heavymoons/alayashiki')
      expect(tags).toContain('project:alayashiki')
      expect(tags).toContain('userId:member-1')
      // Capture decides nothing about who does it.
      expect(tags.some((tag) => tag.startsWith('context:'))).toBe(false)
      expect(tags.some((tag) => tag.startsWith('user:'))).toBe(false)
      expect(object!.kind).toBe('task')
      expect(object!.snippet).toBe('')
    }
  })

  it('writes a row for every anchor, so the task is found by each of them', () => {
    const rows = built()
      .map((item) => (item as { Put?: { Item?: Record<string, unknown> } }).Put?.Item)
      .filter((item) => item?.__typename === 'ObjectTag')
      .map((item) => String(item!.tag))
    expect(rows.filter((tag) => tag === 'repo:github.com/heavymoons/alayashiki')).toHaveLength(2)
    expect(rows.filter((tag) => tag === 'project:alayashiki')).toHaveLength(2)
  })

  it('writes an empty body, so nothing spills to S3', () => {
    const revisions = items('ObjectRevision')
    expect(revisions).toHaveLength(2)
    for (const revision of revisions) {
      expect(revision!.content).toBe('')
      expect(revision!.contentS3Key).toBeUndefined()
    }
  })
})
