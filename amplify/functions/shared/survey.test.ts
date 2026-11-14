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
  PAGE_REVISION_TABLE: 'PageRevision',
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
  /**
   * What the index hands back, after its filter, when asked for active pages
   * with enough comments: by type, and the types with more rows past the bound.
   */
  pastBody?: { document?: Record<string, unknown>[]; issue?: Record<string, unknown>[]; more?: string[] }
  /** The filtered listing queries, as asked. */
  listings?: Input[]
  /** A page's revision rows, by `revisionId`. */
  revisions?: Record<string, { createdAt: string }>
  /** The count of comments past a body, asked on `byPageActive`. */
  commentCounts?: (input: Input) => Record<string, unknown>
  /** How long each read takes, to see whether any overlap. */
  delayMs?: number
}) => {
  const attempts = new Map<string, number>()
  const batchCalls: { table: string; keys: number }[] = []
  const reads: string[] = []
  let inFlight = 0
  let mostAtOnce = 0
  const send = vi.fn(async (command: { constructor: { name: string }; input: Input }, extra?: { abortSignal?: AbortSignal }) => {
    inFlight += 1
    mostAtOnce = Math.max(mostAtOnce, inFlight)
    try {
      if (options.delayMs) {
        await new Promise<void>((done, fail) => {
          const timer = setTimeout(done, options.delayMs)
          extra?.abortSignal?.addEventListener('abort', () => {
            clearTimeout(timer)
            fail(new Error('aborted'))
          })
        })
      }
      return answer(command)
    } finally {
      inFlight -= 1
    }
  })
  const answer = (command: { constructor: { name: string }; input: Input }) => {
    const kind = command.constructor.name
    const input = command.input
    reads.push(`${kind}:${String(input.TableName)}:${String(input.IndexName ?? '')}`)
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
      if (input.Select === 'COUNT') {
        if (input.TableName === 'Comment') return options.commentCounts ? options.commentCounts(input) : { Count: 0 }
        return { Count: 0 }
      }
      if (input.IndexName === 'byTypeStatus') {
        if (String(input.FilterExpression ?? '').includes('activeCommentCount')) {
          options.listings?.push(input)
          const pk = String((input.ExpressionAttributeValues as Record<string, unknown>)[':pk'])
          const type = pk.includes('#TYPE#issue#') ? 'issue' : 'document'
          const rows = options.pastBody?.[type] ?? []
          return { Items: rows, ...(options.pastBody?.more?.includes(type) ? { LastEvaluatedKey: { pageId: 'next' } } : {}) }
        }
        return { Items: options.documents ?? [] }
      }
      if (input.IndexName === 'byPageActive') {
        if (options.reviewPages) return options.reviewPages(input)
        return { Items: options.commentAt ? [{ createdAt: options.commentAt }] : [] }
      }
      return { Items: [] }
    }
    if (kind === 'GetCommand' && input.TableName === 'PageRevision') {
      const key = input.Key as { revisionId: string }
      const revision = options.revisions?.[key.revisionId]
      return revision ? { Item: revision } : {}
    }
    return {}
  }
  return { client: { send } as never, batchCalls, reads, mostAtOnce: () => mostAtOnce }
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

describe('the active pages whose comments ran past their body (#170)', () => {
  /** An active page with enough comments, as the index hands it back, changed at minute `at`. */
  const page = (id: string, type: 'issue' | 'document', at: number, own: Record<string, unknown> = {}) => ({
    pageId: id,
    type,
    title: `Page ${id}`,
    ...(type === 'issue' ? { issueNumber: Number(id.slice(1)) } : {}),
    currentRevisionId: `r-${id}`,
    activeCommentCount: 40,
    typeStatusSk: `2026-11-14T00:${String(at).padStart(2, '0')}:00.000Z#${id}`,
    ...own,
  })
  const revisionsOf = (pages: Record<string, unknown>[]) =>
    Object.fromEntries(pages.map((row) => [String(row.currentRevisionId), { createdAt: `body-of-${String(row.pageId)}` }]))
  const pastBody = (answer: Awaited<ReturnType<typeof surveyWiki>>) =>
    answer.indicators.find((entry) => entry.name === 'pagesPastBody')
  /** The count for a page, from its `activeCommentPk` (`WS#<workspace>#PAGE#<pageId>`). */
  const countsOf = (counts: Record<string, number>, more: string[] = []) => (input: Input) => {
    const pageId = String((input.ExpressionAttributeValues as Record<string, unknown>)[':pk']).split('#').pop()!
    return { Count: counts[pageId] ?? 0, ...(more.includes(pageId) ? { LastEvaluatedKey: { commentSk: 'x' } } : {}) }
  }

  it('asks the index for only pages with enough active comments, for each type', async () => {
    const listings: Input[] = []
    const { client } = clientWith({ script: whole([]), listings })
    await surveyWiki(client, { only: ['pagesPastBody'] })
    expect(listings).toHaveLength(2)
    for (const input of listings) {
      expect(input.FilterExpression).toBe('activeCommentCount >= :least')
      expect((input.ExpressionAttributeValues as Record<string, unknown>)[':least']).toBe(3)
      expect(input.Limit).toBe(25)
      expect(input.ScanIndexForward).toBe(false)
    }
    const partitions = listings.map((input) => String((input.ExpressionAttributeValues as Record<string, unknown>)[':pk']))
    expect(partitions.some((pk) => pk.includes('#TYPE#issue#STATUS#active'))).toBe(true)
    expect(partitions.some((pk) => pk.includes('#TYPE#document#STATUS#active'))).toBe(true)
  })

  it('counts documents and issues alike, on the active comments index past their body, most first', async () => {
    const all = [page('i6', 'issue', 3), page('long', 'document', 2), page('i8', 'issue', 1)]
    const countInputs: Input[] = []
    const { client } = clientWith({
      script: whole([]),
      pastBody: { issue: [all[0]!, all[2]!], document: [all[1]!] },
      revisions: revisionsOf(all),
      commentCounts: (input) => {
        countInputs.push(input)
        return countsOf({ i6: 26, long: 33, i8: 2 })(input)
      },
    })
    const found = pastBody(await surveyWiki(client))!
    expect(found).toMatchObject({ value: 2, outOf: 3, complete: true, approximate: true, note: null })
    expect(found.items).toEqual([
      { label: 'Page long', value: 33, detail: null },
      { label: '#6 Page i6', value: 26, detail: null },
    ])
    // Newest first, each counted on byPageActive from its own body, leaving out what was posted with it.
    for (const input of countInputs) {
      expect(input).toMatchObject({ TableName: 'Comment', IndexName: 'byPageActive', Select: 'COUNT', Limit: 100 })
      expect(input.FilterExpression).toBe('attribute_not_exists(postedWithRevisionId) OR postedWithRevisionId <> :revision')
    }
    const values = countInputs.map((input) => input.ExpressionAttributeValues as Record<string, unknown>)
    expect(values.map((entry) => entry[':revision'])).toEqual(['r-i6', 'r-long', 'r-i8'])
    expect(values.map((entry) => entry[':from'])).toEqual(['body-of-i6', 'body-of-long', 'body-of-i8'])
  })

  it('says only the five with most comments are listed when more are past their body', async () => {
    const all = Array.from({ length: 7 }, (_, n) => page(`d${n}`, 'document', n))
    const { client } = clientWith({
      script: whole([]),
      pastBody: { document: all },
      revisions: revisionsOf(all),
      commentCounts: countsOf(Object.fromEntries(all.map((row, n) => [String(row.pageId), 3 + n]))),
    })
    const found = pastBody(await surveyWiki(client))!
    expect(found).toMatchObject({ value: 7, outOf: 7, complete: true })
    expect(found.items.map((item) => item.value)).toEqual([9, 8, 7, 6, 5])
    expect(found.note).toBe('7 pages are past their body; only the 5 with the most comments are listed')
  })

  it('says "at least" for a count that reached its rows, and which types had more pages than it read', async () => {
    const all = [page('i1', 'issue', 1)]
    const { client } = clientWith({
      script: whole([]),
      pastBody: { issue: all, more: ['issue'] },
      revisions: revisionsOf(all),
      commentCounts: countsOf({ i1: 100 }, ['i1']),
    })
    const found = pastBody(await surveyWiki(client))!
    expect(found).toMatchObject({ value: 1, complete: false })
    expect(found.items[0]).toEqual({ label: '#1 Page i1', value: 100, detail: 'at least: more comments past the body were not read' })
    expect(found.note).toBe('only the 25 most recently changed active issues were read')
  })

  it('checks at most ten, newest first, one read at a time, and says how many it left', async () => {
    const all = Array.from({ length: 12 }, (_, n) => page(`d${n}`, 'document', n))
    const { client, reads, mostAtOnce } = clientWith({
      script: whole([]),
      pastBody: { document: all },
      revisions: revisionsOf(all),
      commentCounts: countsOf(Object.fromEntries(all.map((row) => [String(row.pageId), 4]))),
      delayMs: 1,
    })
    const found = pastBody(await surveyWiki(client, { only: ['pagesPastBody'] }))!
    expect(found).toMatchObject({ value: 10, outOf: 10, complete: false })
    // The ten newest are checked; the two oldest, d1 and d0, are left.
    expect(found.items.map((item) => item.label)).toEqual(['Page d11', 'Page d10', 'Page d9', 'Page d8', 'Page d7'])
    expect(found.note).toContain('2 more pages with 3 or more comments were not checked: the bound is 10')
    expect(reads).toHaveLength(2 + 2 * 10)
    expect(mostAtOnce()).toBe(1)
  })

  it('says how many it did not check when the deadline came part way, and keeps those it did', async () => {
    const all = Array.from({ length: 10 }, (_, n) => page(`d${n}`, 'document', n))
    const { client } = clientWith({
      script: whole([]),
      pastBody: { document: all },
      revisions: revisionsOf(all),
      commentCounts: countsOf(Object.fromEntries(all.map((row) => [String(row.pageId), 5]))),
      // Two reads to list, then two per page: a few pages fit in the deadline.
      delayMs: 25,
    })
    const found = pastBody(await surveyWiki(client, { only: ['pagesPastBody'], deadlineMs: 250 }))!
    expect(found.complete).toBe(false)
    expect(found.outOf).toBeGreaterThan(0)
    expect(found.outOf).toBeLessThan(10)
    expect(found.value).toBe(found.outOf)
    expect(found.note).toBe(`${10 - found.outOf!} of the 10 pages to check were not checked before the deadline`)
  })

  it('is not measured when the deadline came before any page was checked', async () => {
    const all = [page('i1', 'issue', 1)]
    const { client } = clientWith({
      script: whole([]),
      pastBody: { issue: all },
      revisions: revisionsOf(all),
      delayMs: 60,
    })
    const answer = await surveyWiki(client, { only: ['pagesPastBody'], deadlineMs: 150 })
    expect(pastBody(answer)).toBeUndefined()
    expect(answer.notMeasured).toEqual([
      { name: 'pagesPastBody', why: 'out of time: the survey reached its deadline before this' },
    ])
  })

  it('says none, completely, when no active page has enough comments', async () => {
    const { client, reads } = clientWith({ script: whole([]) })
    expect(pastBody(await surveyWiki(client, { only: ['pagesPastBody'] }))).toMatchObject({
      value: 0,
      outOf: 0,
      complete: true,
      items: [],
    })
    // The two listings, and nothing more.
    expect(reads).toHaveLength(2)
  })
})
