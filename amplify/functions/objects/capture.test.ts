import { beforeAll, describe, expect, it } from 'vitest'

import {
  CAPTURE_MAX_ITEMS,
  MAX_TRANSACT_ACTIONS,
  captureActionsPerItem,
  captureMaxItems,
} from '../../shared/constants'
import {
  CRITERIA_CLOSE,
  CRITERIA_OPEN,
  captureDecided,
  captureLines,
  criteriaIn,
} from '../../shared/decisions'
import type { CapturedLine } from '../../shared/decisions'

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

/**
 * The lines of a batch, with however many of them arrived already decided.
 *
 * The decided ones are built by `captureDecided` rather than written out here,
 * because what they cost depends on what it puts in them: the criteria block is
 * the body, and `context:agent` is the tag that makes an offered line cost a
 * row more than a captured one. A hand-made shape could get either wrong and
 * every number below would still agree with it.
 */
const mix = (args: { lines: number; decided?: number; offered?: number }): CapturedLine[] => {
  const decided = args.decided ?? args.offered ?? 0
  const offered = args.offered ?? 0
  const captured = Math.max(0, args.lines - decided)
  return [
    ...Array.from({ length: captured }, (_, i) => ({
      title: `line ${i}`,
      body: '',
      status: 'inbox' as const,
      offered: false,
    })),
    ...captureDecided(
      Array.from({ length: decided }, (_, i) => ({
        line: `decided ${i}`,
        criteria: 'done when the suite is green',
        forAgent: i < offered,
      })),
      { maxTitleLength: 200, maxCriteriaLength: 1000 },
    ),
  ]
}

const build = (
  lineCount: number,
  tags: readonly string[],
  offered = 0,
) => {
  const lines = mix({ lines: lineCount, offered })
  return captureTransactItems({
    lines,
    objectIds: lines.map((_, i) => `obj-${i}`),
    routingTags: tags,
    memberId: 'member-1',
    now: '2026-08-30T00:00:00.000Z',
  })
}

/**
 * What each step of the trade between tags and lines costs.
 *
 * Written out rather than derived, so that this and `captureMaxItems` are two
 * statements of the same thing and a change to either has to be a change to
 * both. `actionsPerItem` is a revision, the object, its facet, one row per
 * routing tag, and one for the `userId:` tag nobody passes.
 *
 * `offered` is the mix. A line that arrives decided and offered to agents
 * carries `context:agent` as well, which is one more row — so the budget is not
 * a price per line any more, and a table of "lines at this many tags" would be
 * true only of a batch that offered nothing. Every row names how many of its
 * lines were offered, and the rows that offer some are the point of it: 2 tags
 * and 4 offers reaches exactly a hundred actions, which is the number that
 * would have been overrun silently.
 */
const TRADE = [
  { tags: 0, offered: 0, actionsPerItem: 4, maxItems: 20, boundBy: 'the line cap' },
  { tags: 0, offered: 20, actionsPerItem: 4, maxItems: 20, boundBy: 'the transaction' },
  { tags: 1, offered: 0, actionsPerItem: 5, maxItems: 20, boundBy: 'the transaction' },
  { tags: 1, offered: 16, actionsPerItem: 5, maxItems: 16, boundBy: 'the transaction' },
  { tags: 2, offered: 0, actionsPerItem: 6, maxItems: 16, boundBy: 'the transaction' },
  { tags: 2, offered: 4, actionsPerItem: 6, maxItems: 16, boundBy: 'the transaction' },
  { tags: 3, offered: 0, actionsPerItem: 7, maxItems: 14, boundBy: 'the transaction' },
  { tags: 3, offered: 2, actionsPerItem: 7, maxItems: 14, boundBy: 'the transaction' },
  { tags: 3, offered: 12, actionsPerItem: 7, maxItems: 12, boundBy: 'the transaction' },
] as const

/** How a row reads in a failure, so a table of nine says which one it was. */
const at = (row: (typeof TRADE)[number]) => ({ tags: row.tags, offered: row.offered })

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
      // One captured line, which is the price every line pays before the offer.
      expect({ ...at(row), actions: build(1, routingTags(row.tags)).length }).toEqual({
        ...at(row),
        actions: row.actionsPerItem,
      })
      // And one offered line, which pays one row more for `context:agent`.
      expect({ ...at(row), actions: build(1, routingTags(row.tags), 1).length }).toEqual({
        ...at(row),
        actions: row.actionsPerItem + 1,
      })
      expect({ ...at(row), maxItems: captureMaxItems(row.tags, row.offered) }).toEqual({
        ...at(row),
        maxItems: row.maxItems,
      })
    }
  })

  it('prices a line the same whether or not it is offered, except for the offer', () => {
    // The two halves of the arithmetic, held to each other: `captureMaxItems`
    // divides by the captured price and subtracts the offers, so an offered
    // line costing anything other than one more would make that wrong.
    for (const tags of [0, 1, 2, 3]) {
      expect({
        tags,
        captured: captureActionsPerItem({ routingTagCount: tags, offered: false }),
        offered: captureActionsPerItem({ routingTagCount: tags, offered: true }),
      }).toEqual({ tags, captured: tags + 4, offered: tags + 5 })
    }
  })

  it('costs the captured price for a decided line nobody offered', () => {
    // `next` with criteria and no `context:agent` writes the same rows an
    // inbox line does: the body is not an action, and the status is not a row
    // of its own. A budget that charged for deciding would refuse batches that
    // fit.
    const plain = build(1, routingTags(2)).length
    const decided = captureTransactItems({
      lines: mix({ lines: 1, decided: 1, offered: 0 }),
      objectIds: ['obj-0'],
      routingTags: routingTags(2),
      memberId: 'member-1',
      now: '2026-08-30T00:00:00.000Z',
    }).length
    expect({ plain, decided }).toEqual({ plain: 6, decided: 6 })
  })

  it('stays within the limit at the most lines each row allows', () => {
    for (const row of TRADE) {
      expect({
        ...at(row),
        fits: build(row.maxItems, routingTags(row.tags), row.offered).length <= MAX_TRANSACT_ACTIONS,
      }).toEqual({ ...at(row), fits: true })
    }
  })

  it('has nothing to spare, except where the line cap is what stopped it', () => {
    // A limit with room left over is one somebody lowered by accident, so what
    // is checked is that the next line over would genuinely not have fit.
    for (const row of TRADE) {
      const actions = build(row.maxItems + 1, routingTags(row.tags), row.offered).length
      expect({ ...at(row), overflows: actions > MAX_TRANSACT_ACTIONS }).toEqual({
        ...at(row),
        overflows: row.boundBy === 'the transaction',
      })
    }
  })

  it('never offers more lines than a capture may carry at all', () => {
    for (const row of TRADE) expect(row.maxItems).toBeLessThanOrEqual(CAPTURE_MAX_ITEMS)
  })

  it('answers no lines at all rather than a negative number', () => {
    // A caller may ask for more offers than the whole transaction has room for.
    // The count is refused either way, but "at most -1 lines" is not a sentence
    // to put in front of anybody.
    expect(captureMaxItems(0, MAX_TRANSACT_ACTIONS + 4)).toBe(0)
    expect(captureMaxItems(3, MAX_TRANSACT_ACTIONS)).toBe(0)
  })

  it('refuses one line past the limit, naming the limit that applied and why', () => {
    for (const row of TRADE) {
      const maxItems = captureMaxItems(row.tags, row.offered)
      const lines = Array.from({ length: maxItems + 1 }, (_, i) => `t${i}`)
      expect(() =>
        captureLines(lines, {
          maxItems,
          maxTitleLength: 200,
          maxItemsBecause: `with ${row.tags} routing tags and ${row.offered} offered to agents`,
        }),
      ).toThrow(
        new RegExp(
          `at most ${row.maxItems} lines .* with ${row.tags} routing tags and ${row.offered} ` +
            `offered to agents; this is ${lines.length}`,
        ),
      )
    }
  })

  it('refuses a batch that asks for more offers than there is room for lines', () => {
    // Fourteen lines fit at three anchors, and fourteen offers do not: the
    // offers cost fourteen rows of their own, which leaves room for twelve
    // lines. The caller is told twelve rather than left to meet the
    // transaction's own refusal, which says nothing about anchors or offers.
    expect(captureMaxItems(3, 14)).toBe(12)
    expect(() =>
      captureLines([], {
        maxItems: captureMaxItems(3, 14),
        maxTitleLength: 200,
        maxItemsBecause: 'with 3 routing tags and 14 offered to agents',
        beside: Array.from({ length: 14 }, (_, i) => `decided ${i}`),
      }),
    ).toThrow(/at most 12 lines .* and 14 offered to agents; this is 14/)
  })

  it('counts both halves of the batch against the one limit', () => {
    // The decided lines are not in `items`, so a count taken from `items`
    // alone would wave through a batch of fourteen plus fourteen and let the
    // transaction do the refusing — in words about DynamoDB, after the caller
    // has been told the limit was fourteen.
    const decided = mix({ lines: 8, decided: 8, offered: 0 }).map((line) => line.title)
    expect(() =>
      captureLines(Array.from({ length: 10 }, (_, i) => `t${i}`), {
        maxItems: 16,
        maxTitleLength: 200,
        beside: decided,
      }),
    ).toThrow(/at most 16 lines can be captured at once; this is 18/)
  })

  it('writes one task for a line sent as both decided and captured', () => {
    // Two tasks for one line is the failure a caller cannot see and cannot
    // undo in one call, so the decided one wins and the item is dropped.
    const kept = captureLines(['the same line', 'another'], {
      maxItems: 20,
      maxTitleLength: 200,
      beside: ['the same line'],
    })
    expect(kept).toEqual(['another'])
  })
})

describe('what a captured task carries', () => {
  const built = () =>
    captureTransactItems({
      lines: mix({ lines: 2 }),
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

/**
 * What a decided line is written as.
 *
 * The transaction is the only place these four facts exist together — the
 * status, the tag that offers it, the body the criteria went into and the
 * snippet a listing will show — and getting any of them wrong produces a task
 * that looks captured, or one that looks offered and says nothing.
 */
describe('what a decided task carries', () => {
  const built = (forAgent: boolean) => {
    const lines = captureDecided(
      [{ line: 'ship the thing', criteria: 'the suite is green on main', forAgent }],
      { maxTitleLength: 200, maxCriteriaLength: 1000 },
    )
    return captureTransactItems({
      lines,
      objectIds: ['obj-decided'],
      routingTags: ['project:alayashiki'],
      memberId: 'member-1',
      now: '2026-08-30T00:00:00.000Z',
    })
  }

  const item = (forAgent: boolean, typename: string) =>
    built(forAgent)
      .map((entry) => (entry as { Put?: { Item?: Record<string, unknown> } }).Put?.Item)
      .find((entry) => entry?.__typename === typename)!

  it('lands in next rather than inbox', () => {
    expect(item(true, 'TaskFacet').status).toBe('next')
    expect(item(false, 'TaskFacet').status).toBe('next')
  })

  it('carries what would finish it at the top of the body', () => {
    expect(item(true, 'ObjectRevision').content).toBe(
      `${CRITERIA_OPEN}\nthe suite is green on main\n${CRITERIA_CLOSE}`,
    )
    // The same block `clarify_task` would have written, read back by the same
    // parser every other reader of a task body uses.
    const found = criteriaIn(String(item(true, 'ObjectRevision').content))
    expect(found).toEqual({ ok: true, criteria: 'the suite is green on main', rest: '' })
  })

  it('offers it to agents only where forAgent said so', () => {
    expect(item(true, 'Object').tags).toContain('context:agent')
    expect(item(false, 'Object').tags).not.toContain('context:agent')
    // Offered is not handed over: taking it is still claim_task's.
    expect((item(true, 'Object').tags as string[]).some((tag) => tag.startsWith('user:'))).toBe(
      false,
    )
  })

  it('refuses to build an offered task that says nothing', () => {
    // The guard rather than the comment: `captureDecided` cannot produce this,
    // and what is checked is that the builder would not write it if it could.
    expect(() =>
      captureTransactItems({
        lines: [{ title: 'nothing said', body: '', status: 'next', offered: true }],
        objectIds: ['obj-empty'],
        memberId: 'member-1',
        now: '2026-08-30T00:00:00.000Z',
      }),
    ).toThrow(/nothing saying what would finish it/)
  })
})
