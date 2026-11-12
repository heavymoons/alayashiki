import { beforeEach, describe, expect, it, vi } from 'vitest'

import { surveyWiki } from './survey'

/**
 * What `surveyWiki` does when DynamoDB leaves keys of a `BatchGetItem`
 * unprocessed (#182 review). That answer cannot be made by a proxy in front of
 * DynamoDB Local, which processes every key, so the client is a stand-in that
 * scripts it; every other read answers as an empty wiki would.
 */
const TABLES = {
  PAGE_TABLE: 'Page',
  PAGE_NAME_TABLE: 'PageName',
  KEYWORD_STAT_TABLE: 'KeywordStat',
  COMMENT_TABLE: 'Comment',
} as const

type Input = Record<string, unknown> & { RequestItems?: Record<string, { Keys: Record<string, unknown>[] }> }
type Script = (table: string, keys: Record<string, unknown>[], attempt: number) => {
  rows: Record<string, unknown>[]
  unprocessed: Record<string, unknown>[]
}

const GUIDE = { name: 't:growing the contents', pageId: 'guide-en' }
const GUIDE_JA = { name: 't:目次の育て方', pageId: 'guide-ja' }

/** A client whose batch reads follow `script`, whose recent documents are `documents`, and whose guide has `commentAt`. */
const clientWith = (options: {
  script: Script
  documents?: Record<string, unknown>[]
  commentAt?: string
  reviewPages?: (input: Input) => Record<string, unknown>
}) => {
  const attempts = new Map<string, number>()
  const batchCalls: { table: string; keys: number }[] = []
  const send = vi.fn(async (command: { constructor: { name: string }; input: Input }) => {
    const kind = command.constructor.name
    const input = command.input
    if (kind === 'BatchGetCommand') {
      const [table, request] = Object.entries(input.RequestItems!)[0]!
      const attempt = attempts.get(table) ?? 0
      attempts.set(table, attempt + 1)
      batchCalls.push({ table, keys: request.Keys.length })
      const { rows, unprocessed } = options.script(table, request.Keys, attempt)
      return {
        Responses: { [table]: rows },
        ...(unprocessed.length > 0 ? { UnprocessedKeys: { [table]: { Keys: unprocessed } } } : {}),
      }
    }
    if (kind === 'QueryCommand') {
      if (input.Select === 'COUNT') return { Count: 0 }
      if (input.IndexName === 'byTypeStatus') return { Items: options.documents ?? [] }
      if (input.IndexName === 'byPageActive') {
        if (options.reviewPages) return options.reviewPages(input)
        return { Items: options.commentAt ? [{ createdAt: options.commentAt }] : [] }
      }
      return { Items: [] }
    }
    return {}
  })
  return { client: { send } as never, batchCalls }
}

/** Every key, all at once, with these rows for the ones that exist. */
const whole = (existing: Record<string, unknown>[]): Script => (_table, keys) => ({
  rows: existing.filter((row) => keys.some((key) => key.name === row.name || key.keyword === row.keyword)),
  unprocessed: [],
})

beforeEach(() => {
  for (const [variable, name] of Object.entries(TABLES)) process.env[variable] = name
  delete process.env.SURVEY_DEADLINE_MS_OVERRIDE
})

const lastReview = (answer: Awaited<ReturnType<typeof surveyWiki>>) =>
  answer.indicators.find((entry) => entry.name === 'lastReview')

describe('the guide names, read whole or not at all', () => {
  it('reads the guide after every key came back unprocessed once, and finds its comment', async () => {
    const { client, batchCalls } = clientWith({
      commentAt: '2026-11-12T08:00:00.000Z',
      script: (table, keys, attempt) =>
        table === 'PageName' && attempt === 0 ? { rows: [], unprocessed: keys } : whole([GUIDE])(table, keys, attempt),
    })
    const answer = await surveyWiki(client)
    expect(batchCalls.filter((call) => call.table === 'PageName')).toEqual([
      { table: 'PageName', keys: 2 },
      { table: 'PageName', keys: 2 },
    ])
    expect(lastReview(answer)).toMatchObject({ value: null, complete: true })
    expect(lastReview(answer)?.items).toEqual([
      { label: 'newest comment on the guide', value: null, detail: '2026-11-12T08:00:00.000Z' },
    ])
    expect(answer.notMeasured.map((gap) => gap.name)).not.toContain('lastReview')
  })

  it('reads the rest after some keys came back unprocessed, keeping what came first', async () => {
    const { client, batchCalls } = clientWith({
      commentAt: '2026-11-12T09:00:00.000Z',
      script: (table, keys, attempt) => {
        if (table !== 'PageName') return whole([])(table, keys, attempt)
        // First the Japanese guide comes back and the English key is left; then the English one.
        if (attempt === 0) {
          return { rows: [GUIDE_JA], unprocessed: keys.filter((key) => key.name !== GUIDE_JA.name) }
        }
        return whole([GUIDE])(table, keys, attempt)
      },
    })
    const answer = await surveyWiki(client)
    expect(batchCalls.filter((call) => call.table === 'PageName').map((call) => call.keys)).toEqual([2, 1])
    expect(lastReview(answer)?.items[0]?.detail).toBe('2026-11-12T09:00:00.000Z')
  })

  it('does not say there is no guide when the keys never came back, and says it did not read them whole', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { client } = clientWith({
        script: (table, keys, attempt) =>
          table === 'PageName' ? { rows: [], unprocessed: keys } : whole([])(table, keys, attempt),
      })
      const began = Date.now()
      const answer = await surveyWiki(client, { deadlineMs: 600 })
      expect(Date.now() - began).toBeLessThan(1_500)
      expect(lastReview(answer)).toBeUndefined()
      expect(answer.notMeasured).toEqual(
        expect.arrayContaining([
          {
            name: 'lastReview',
            why: 'not read whole: DynamoDB left keys unprocessed and they were not all read before the deadline',
          },
        ]),
      )
      expect(JSON.stringify(answer)).not.toContain('there is no guide page')
    } finally {
      spy.mockRestore()
    }
  })

  it('does not report a guide missing when part of the keys never came back', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { client } = clientWith({
        script: (table, keys) =>
          table === 'PageName'
            ? { rows: [], unprocessed: keys.filter((key) => key.name === GUIDE.name) }
            : { rows: [], unprocessed: [] },
      })
      const answer = await surveyWiki(client, { deadlineMs: 600 })
      expect(lastReview(answer)).toBeUndefined()
      expect(answer.notMeasured.map((gap) => gap.name)).toContain('lastReview')
    } finally {
      spy.mockRestore()
    }
  })
})

describe('the tallies of recent documents, read whole or not at all', () => {
  const documents = [
    { pageId: 'a', title: 'A', normalizedTitle: 'a', updatedAt: '2026-11-12T00:00:01.000Z' },
    { pageId: 'b', title: 'B', normalizedTitle: 'b', updatedAt: '2026-11-12T00:00:00.000Z' },
  ]

  it('counts a document as unlinked only from a tally that came back, after reading what was left', async () => {
    const { client } = clientWith({
      documents,
      script: (table, keys, attempt) => {
        if (table !== 'KeywordStat') return whole([])(table, keys, attempt)
        // The tally that says "a" is linked is left unprocessed at first.
        if (attempt === 0) return { rows: [], unprocessed: keys.filter((key) => key.keyword === 'a') }
        return { rows: [{ keyword: 'a', count: 2 }], unprocessed: [] }
      },
    })
    const answer = await surveyWiki(client)
    const unlinked = answer.indicators.find((entry) => entry.name === 'unlinkedRecentDocuments')!
    expect(unlinked.items.map((item) => item.label)).toEqual(['B'])
    expect(unlinked.value).toBe(1)
  })

  it('is not measured when the tallies never all came back', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { client } = clientWith({
        documents,
        script: (table, keys, attempt) =>
          table === 'KeywordStat' ? { rows: [], unprocessed: keys } : whole([])(table, keys, attempt),
      })
      const answer = await surveyWiki(client, { deadlineMs: 600 })
      expect(answer.indicators.find((entry) => entry.name === 'unlinkedRecentDocuments')).toBeUndefined()
      expect(answer.notMeasured.map((gap) => gap.name)).toContain('unlinkedRecentDocuments')
    } finally {
      spy.mockRestore()
    }
  })
})

describe('what the unlinked indicator says the list is', () => {
  it('points at list_pages unlinked as candidates, never as every one (#184 review)', async () => {
    const { client } = clientWith({
      documents: [{ pageId: 'a', title: 'A', normalizedTitle: 'a', updatedAt: '2026-11-12T00:00:00.000Z' }],
      script: whole([]),
    })
    const answer = await surveyWiki(client)
    const basis = answer.indicators.find((entry) => entry.name === 'unlinkedRecentDocuments')!.basis
    expect(basis).toContain('list_pages unlinked lists more candidates')
    expect(basis).toContain('not a full list either')
    expect(basis).not.toMatch(/every one|all of them/)
  })
})

describe('the newest review, past edit summaries (#189)', () => {
  it('is not measured when only summaries were read up to the bound and more are left', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const pages: Input[] = []
      const { client } = clientWith({
        script: whole([GUIDE]),
        // Every page filtered to nothing, with more left: summaries all the way down.
        reviewPages: (input) => {
          pages.push(input)
          return { Items: [], LastEvaluatedKey: { commentSk: `k${pages.length}` } }
        },
      })
      const answer = await surveyWiki(client)
      expect(pages).toHaveLength(3)
      for (const input of pages) expect(input.FilterExpression).toBe('attribute_not_exists(postedWithRevisionId)')
      expect(lastReview(answer)).toBeUndefined()
      expect(answer.notMeasured.map((gap) => gap.name)).toContain('lastReview')
      expect(JSON.stringify(answer)).not.toContain('no review has been recorded')
    } finally {
      spy.mockRestore()
    }
  })

  it('says no review when the comments ran out with none of their own', async () => {
    const { client } = clientWith({ script: whole([GUIDE]), reviewPages: () => ({ Items: [] }) })
    expect(lastReview(await surveyWiki(client))?.note).toMatch(/^unknown: no review has been recorded/)
  })
})
