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
   * The active partitions of `byTypeStatus`, by type, every row in them: the
   * listing is answered as DynamoDB would — the key condition, then `Limit`
   * rows read newest first, then the filter, and the last row read as
   * `LastEvaluatedKey` when more are left.
   */
  partitions?: { document?: Record<string, unknown>[]; issue?: Record<string, unknown>[] }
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
          const values = input.ExpressionAttributeValues as Record<string, unknown>
          const type = String(values[':pk']).includes('#TYPE#issue#') ? 'issue' : 'document'
          const before = values[':before'] as string | undefined
          const keyed = [...(options.partitions?.[type] ?? [])]
            .filter((row) => before === undefined || String(row.typeStatusSk) < before)
            .sort((a, b) => (String(a.typeStatusSk) < String(b.typeStatusSk) ? 1 : -1))
          const read = keyed.slice(0, Number(input.Limit))
          const last = read[read.length - 1]
          return {
            Items: read.filter((row) => Number(row.activeCommentCount ?? 0) >= Number(values[':least'])),
            ...(keyed.length > read.length && last
              ? { LastEvaluatedKey: { pageId: last.pageId, typeStatusPk: values[':pk'], typeStatusSk: last.typeStatusSk } }
              : {}),
          }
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
    typeStatusSk: `2026-11-14T01:${String(at).padStart(2, '0')}:00.000Z#${id}`,
    ...own,
  })
  /** The rows, each in its type's partition. */
  const partitionsOf = (rows: Record<string, unknown>[]) => ({
    document: rows.filter((row) => row.type === 'document'),
    issue: rows.filter((row) => row.type === 'issue'),
  })
  /** Rows the filter drops — too few comments — at an hour of the day, older than any `page` at 01:00 or later. */
  const quiet = (prefix: string, type: 'issue' | 'document', count: number, hour = 0) =>
    Array.from({ length: count }, (_, n) =>
      page(`${prefix}${n}`, type, 0, {
        activeCommentCount: 0,
        typeStatusSk: `2026-11-14T${String(hour).padStart(2, '0')}:00:${String(n).padStart(2, '0')}.000Z#${prefix}${n}`,
      }),
    )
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
      partitions: partitionsOf(all),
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

  it('stops checking once five are past their body, lists all five, and hands the rest on', async () => {
    const all = Array.from({ length: 7 }, (_, n) => page(`d${n}`, 'document', n))
    const { client } = clientWith({
      script: whole([]),
      partitions: partitionsOf(all),
      revisions: revisionsOf(all),
      commentCounts: countsOf(Object.fromEntries(all.map((row, n) => [String(row.pageId), 3 + n]))),
    })
    const found = pastBody(await surveyWiki(client))!
    // Newest first, d6 to d2: every one checked is listed, most comments first.
    expect(found).toMatchObject({ value: 5, outOf: 5, complete: false })
    expect(found.items.map((item) => item.value)).toEqual([9, 8, 7, 6, 5])
    expect(found.cursor).toBe(String(all[2]!.typeStatusSk))
    expect(found.note).toBe(
      '2 more pages with 3 or more comments were not checked in this call; pass cursor to survey_wiki as pastBodyCursor for the rest',
    )
  })

  it('says "at least" for a count that reached its rows, and which types had more pages than it read', async () => {
    const all = [page('i1', 'issue', 1)]
    const { client } = clientWith({
      script: whole([]),
      // Thirty older issues with too few comments: the read stops among them.
      partitions: { issue: [...all, ...quiet('q', 'issue', 30)] },
      revisions: revisionsOf(all),
      commentCounts: countsOf({ i1: 100 }, ['i1']),
    })
    const found = pastBody(await surveyWiki(client))!
    expect(found).toMatchObject({ value: 1, complete: false })
    expect(found.items[0]).toEqual({ label: '#1 Page i1', value: 100, detail: 'at least: more comments past the body were not read' })
    expect(found.note).toBe(
      'only the 25 most recently changed active issues were read; pass cursor to survey_wiki as pastBodyCursor for the rest',
    )
    expect(found.cursor).toBe(`2026-11-14T00:00:06.000Z#q6`)
  })

  it('checks at most ten, newest first, one read at a time, and says how many it left', async () => {
    const all = Array.from({ length: 12 }, (_, n) => page(`d${n}`, 'document', n))
    const { client, reads, mostAtOnce } = clientWith({
      script: whole([]),
      partitions: partitionsOf(all),
      revisions: revisionsOf(all),
      // Only the two newest are past their body: the rest are checked and not listed.
      commentCounts: countsOf({ d11: 4, d10: 4 }),
      delayMs: 1,
    })
    const found = pastBody(await surveyWiki(client, { only: ['pagesPastBody'] }))!
    expect(found).toMatchObject({ value: 2, outOf: 10, complete: false })
    // The ten newest are checked; the two oldest, d1 and d0, are left, below the last one checked.
    expect(found.items.map((item) => item.label)).toEqual(['Page d11', 'Page d10'])
    expect(found.note).toContain('2 more pages with 3 or more comments were not checked in this call')
    expect(found.cursor).toBe(String(all[2]!.typeStatusSk))
    expect(reads).toHaveLength(2 + 2 * 10)
    expect(mostAtOnce()).toBe(1)
  })

  it('says how many it did not check when the deadline came part way, and keeps those it did', async () => {
    const all = Array.from({ length: 10 }, (_, n) => page(`d${n}`, 'document', n))
    const { client } = clientWith({
      script: whole([]),
      partitions: partitionsOf(all),
      revisions: revisionsOf(all),
      commentCounts: countsOf(Object.fromEntries(all.map((row) => [String(row.pageId), 5]))),
      // Two reads to list, then two per page: about three pages fit in the deadline, fewer than five.
      delayMs: 30,
    })
    const found = pastBody(await surveyWiki(client, { only: ['pagesPastBody'], deadlineMs: 250 }))!
    expect(found.complete).toBe(false)
    expect(found.outOf).toBeGreaterThan(0)
    expect(found.outOf).toBeLessThan(10)
    expect(found.value).toBe(found.outOf)
    expect(found.note).toBe(
      `${10 - found.outOf!} of the 10 pages to check were not checked before the deadline; pass cursor to survey_wiki as pastBodyCursor for the rest`,
    )
    // Newest first: the last one checked is the cursor, and those not reached are below it.
    expect(found.cursor).toBe(String(all[10 - found.outOf!]!.typeStatusSk))
  })

  it('is not measured when the deadline came before any page was checked', async () => {
    const all = [page('i1', 'issue', 1)]
    const { client } = clientWith({
      script: whole([]),
      partitions: partitionsOf(all),
      revisions: revisionsOf(all),
      delayMs: 60,
    })
    const answer = await surveyWiki(client, { only: ['pagesPastBody'], deadlineMs: 150 })
    expect(pastBody(answer)).toBeUndefined()
    expect(answer.notMeasured).toEqual([
      { name: 'pagesPastBody', why: 'out of time: the survey reached its deadline before this' },
    ])
  })

  /**
   * Follows the cursor to the end, as an agent would: each call only this
   * step, below the last. Answers which pages were counted, in order, which
   * were listed back — all an agent sees — and the calls it took. `past` is
   * how many comments each page has past its body; 3 for any not named.
   */
  const walk = async (
    partitions: { document?: Record<string, unknown>[]; issue?: Record<string, unknown>[] },
    revisions: Record<string, { createdAt: string }>,
    first?: { deadlineMs: number; delayMs: number },
    past: Record<string, number> = {},
  ) => {
    const counted: string[] = []
    const listed: string[] = []
    const listings: Input[] = []
    const answers: NonNullable<ReturnType<typeof pastBody>>[] = []
    let before: string | undefined
    for (let call = 0; call < 50; call += 1) {
      const slow = call === 0 && first !== undefined
      const { client } = clientWith({
        script: whole([]),
        partitions,
        revisions,
        listings,
        ...(slow ? { delayMs: first.delayMs } : {}),
        commentCounts: (input) => {
          const pageId = String((input.ExpressionAttributeValues as Record<string, unknown>)[':pk']).split('#').pop()!
          counted.push(pageId)
          return { Count: past[pageId] ?? 3 }
        },
      })
      const found = pastBody(
        await surveyWiki(client, {
          only: ['pagesPastBody'],
          ...(slow ? { deadlineMs: first.deadlineMs } : {}),
          ...(before ? { pastBody: { before } } : {}),
        }),
      )!
      answers.push(found)
      listed.push(...found.items.map((item) => item.label.replace(/^#\d+ /, '').replace(/^Page /, '')))
      if (!found.cursor) break
      // Each cursor is below the one before: the walk always moves on.
      if (before) expect(found.cursor < before).toBe(true)
      before = found.cursor
    }
    return { counted, listed, listings, answers }
  }
  /** Every page that should be counted, newest first. */
  const qualifying = (partitions: { document?: Record<string, unknown>[]; issue?: Record<string, unknown>[] }) =>
    [...(partitions.document ?? []), ...(partitions.issue ?? [])]
      .filter((row) => Number(row.activeCommentCount) >= 3)
      .sort((a, b) => (String(a.typeStatusSk) < String(b.typeStatusSk) ? 1 : -1))
      .map((row) => String(row.pageId))

  it('reads on below the cursor by key, and lists every page past its body once, ending with no cursor', async () => {
    const all = [
      ...Array.from({ length: 8 }, (_, n) => page(`d${n}`, 'document', 2 * n)),
      ...Array.from({ length: 7 }, (_, n) => page(`i${n + 1}`, 'issue', 2 * n + 1)),
    ]
    const partitions = partitionsOf(all)
    const { counted, listed, listings, answers } = await walk(partitions, revisionsOf(all))
    expect(counted).toEqual(qualifying(partitions))
    // All fifteen are past their body: five a call, each listed.
    expect(answers.map((answer) => answer.outOf)).toEqual([5, 5, 5])
    expect([...listed].sort()).toEqual([...qualifying(partitions)].sort())
    expect(answers[2]).toMatchObject({ cursor: null, complete: true })
    expect(answers[1]!.scope).toMatch(/^past the cursor, /)
    // Each call after the first asks the index for keys below the cursor the call before handed back.
    expect(listings.slice(0, 2).every((input) => input.KeyConditionExpression === 'typeStatusPk = :pk')).toBe(true)
    for (let call = 1; call < answers.length; call += 1) {
      for (const input of listings.slice(2 * call, 2 * call + 2)) {
        expect(input.KeyConditionExpression).toBe('typeStatusPk = :pk AND typeStatusSk < :before')
        expect((input.ExpressionAttributeValues as Record<string, unknown>)[':before']).toBe(answers[call - 1]!.cursor)
      }
    }
  })

  it('lists every page past its body across calls, with others between and both types stopping at their bound', async () => {
    // Each type: 40 rows, every one with enough comments to be read, past or not
    // past its body by turns — more than one call checks, and both stop at 25 rows.
    const documents = Array.from({ length: 40 }, (_, n) =>
      page(`d${n}`, 'document', 0, { typeStatusSk: `2026-11-14T01:${String(n).padStart(2, '0')}:00.000Z#d${n}` }),
    )
    const issues = Array.from({ length: 40 }, (_, n) =>
      page(`i${n + 1}`, 'issue', 0, { typeStatusSk: `2026-11-14T01:${String(n).padStart(2, '0')}:30.000Z#i${n + 1}` }),
    )
    const all = [...documents, ...issues]
    // Past their body: every third page, and a run of seven together near the top.
    const isPast = (n: number) => n % 3 === 0 || (n >= 30 && n < 37)
    const past = Object.fromEntries(
      all.map((row, n) => [String(row.pageId), isPast(n % 40) ? 4 + (n % 5) : 0]),
    )
    const expected = all.filter((row) => (past[String(row.pageId)] ?? 0) >= 3).map((row) => String(row.pageId))
    expect(expected.length).toBeGreaterThan(6)
    const { counted, listed, answers } = await walk({ document: documents, issue: issues }, revisionsOf(all), undefined, past)
    // Listed, together, are exactly the pages past their body — none missed, none twice.
    expect([...listed].sort()).toEqual([...expected].sort())
    expect(new Set(counted).size).toBe(counted.length)
    expect(counted.sort()).toEqual(all.map((row) => String(row.pageId)).sort())
    expect(answers[answers.length - 1]).toMatchObject({ cursor: null })
    for (const answer of answers) expect(answer.items.length).toBeLessThanOrEqual(5)
  })

  it('checks nothing below where one type’s read stopped, until a later call reads below it', async () => {
    // Documents: one new candidate, then 30 quiet rows the read stops among (at 00:00:06).
    // Issues: read whole, with a candidate older than that point and one newer.
    const documents = [page('dnew', 'document', 59), ...quiet('q', 'document', 30, 0)]
    const issues = [
      page('i1', 'issue', 30),
      page('i2', 'issue', 0, { typeStatusSk: '2026-11-13T23:00:00.000Z#i2' }),
    ]
    const partitions = { document: documents, issue: issues }
    const { counted, answers } = await walk(partitions, revisionsOf([...documents, ...issues]))
    // The first call counts only what is above the documents' stopping point: dnew and i1, not i2.
    expect(answers[0]).toMatchObject({ outOf: 2, complete: false, cursor: '2026-11-14T00:00:06.000Z#q6' })
    expect(counted).toEqual(['dnew', 'i1', 'i2'])
    expect(answers[answers.length - 1]!.cursor).toBeNull()
  })

  it('moves on past rows the filter dropped, even when a whole read held no candidate', async () => {
    // Twenty-five quiet documents first, then one with enough comments below them.
    const documents = [
      ...quiet('q', 'document', 25, 2),
      page('old', 'document', 0, { typeStatusSk: '2026-11-14T00:30:00.000Z#old' }),
    ]
    const { counted, answers } = await walk({ document: documents }, revisionsOf(documents))
    expect(answers[0]).toMatchObject({ value: 0, outOf: 0, complete: false })
    expect(answers[0]!.cursor).toBe('2026-11-14T02:00:00.000Z#q0')
    expect(counted).toEqual(['old'])
  })

  it('picks up after a deadline part way, counting the rest and none twice', async () => {
    const all = Array.from({ length: 10 }, (_, n) => page(`d${n}`, 'document', n))
    const partitions = partitionsOf(all)
    const { counted, answers } = await walk(partitions, revisionsOf(all), { deadlineMs: 250, delayMs: 25 })
    expect(answers[0]!.outOf).toBeLessThan(10)
    expect(counted).toEqual(qualifying(partitions))
    expect(answers[answers.length - 1]!.cursor).toBeNull()
  })

  it('hands the next key to the caller to seal, and reads the key it is given', async () => {
    const all = Array.from({ length: 11 }, (_, n) => page(`d${n}`, 'document', n))
    const { client } = clientWith({ script: whole([]), partitions: partitionsOf(all), revisions: revisionsOf(all) })
    const found = pastBody(
      await surveyWiki(client, { only: ['pagesPastBody'], pastBody: { seal: (key) => `sealed(${key})` } }),
    )!
    expect(found.cursor).toBe(`sealed(${String(all[1]!.typeStatusSk)})`)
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
