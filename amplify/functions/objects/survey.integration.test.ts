import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { startDdbProxy } from '../../testing/ddb'
import type { DdbProxy } from '../../testing/ddb'
import { LOCAL_ENDPOINT, localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * `surveyWiki` (#181), against a real DynamoDB: what it measures, what it says
 * it read, and what it says it did not — an empty wiki, a used one, a bound
 * reached, a step out of time, a step that fails.
 */
const available = await localAvailable()
const db = DynamoDBDocumentClient.from(localClient())
const stamp = Date.now()
const empty = `svE${stamp}`
const used = `svU${stamp}`
/** Its own wiki, so the pages it writes do not change what the others count. */
const pastBody = `svP${stamp}`
const all = [empty, used, pastBody]

type Handler = (event: unknown) => Promise<Record<string, unknown>>
let handler: Handler
let proxy: DdbProxy
const member = 'member-survey'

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

type Indicator = {
  name: string
  value: number | null
  complete: boolean
  approximate: boolean
  scope: string
  basis: string
  items: { label: string; value?: number | null; detail?: string | null }[]
  note?: string | null
  outOf?: number | null
  cursor?: string | null
}
type Survey = { observedAt: string; indicators: Indicator[]; notMeasured: { name: string; why: string }[] }
const survey = async () => (await call('Query', 'surveyWiki', {})) as unknown as Survey
const indicator = (answer: Survey, name: string) => answer.indicators.find((entry) => entry.name === name)
const write = (title: string, content: string, type = 'document') => call('Mutation', 'writePage', { title, content, type })

const use = (suffix: string) => {
  useLocalEnvironment(tableEnvironment(suffix))
  process.env.AWS_ENDPOINT_URL_DYNAMODB = proxy.endpoint
  // Room for a shared, loaded DynamoDB Local; the deadline case sets its own.
  process.env.SURVEY_DEADLINE_MS_OVERRIDE = '30000'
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
  use(empty)
  ;({ handler } = (await import('./handler')) as never)
}, 240_000)

afterEach(() => {
  if (!proxy) return
  proxy.onRequest = undefined
  proxy.rewriteRequest = undefined
})

afterAll(async () => {
  if (!available) return
  // Not there when setting up did not get that far; the tables made so far still go.
  if (proxy) await proxy.close()
  for (const suffix of all) await dropTables(localClient(), suffix)
})

describe.skipIf(!available)('surveying the wiki', () => {
  it('says what an empty wiki has, and what it does not know, without making anything up', async () => {
    use(empty)
    const before = new Date().toISOString()
    const answer = await survey()
    expect(answer.observedAt >= before).toBe(true)
    for (const name of ['pages.document.active', 'pages.document.inactive', 'pages.issue.active', 'pages.issue.inactive']) {
      expect(indicator(answer, name)).toMatchObject({ value: 0, complete: true })
    }
    expect(indicator(answer, 'home')).toMatchObject({ value: null, note: 'there is no page titled Home' })
    // No guide, so no review time — and none invented.
    expect(indicator(answer, 'lastReview')).toMatchObject({ value: null, items: [] })
    expect(indicator(answer, 'lastReview')?.note).toMatch(/^unknown: there is no guide page/)
    expect(answer.notMeasured.map((gap) => gap.name)).toEqual(['commentsPastBody', 'duplicateSubjects', 'staleContent'])
    for (const entry of answer.indicators) {
      expect(entry.scope.length).toBeGreaterThan(0)
      expect(entry.basis.length).toBeGreaterThan(0)
    }
  })

  it('measures a wiki in use, each value with what it read', async () => {
    use(used)
    const home = await write('Home', 'start here: [[Linked subject]] [[repo:github.com/o/r]]')
    await write('Linked subject', 'about it [[repo:github.com/o/r]] and [[Not written yet]]')
    await write('Lonely record', `a record [[repo:github.com/o/r]] ${'x'.repeat(5_000)}`)
    await write('An issue', 'to do [[repo:github.com/o/r]]', 'issue')
    const closing = (await write('Closed one', 'old')) as { pageId: string }
    await call('Mutation', 'setPageStatus', { pageId: closing.pageId, status: 'inactive' })

    const answer = await survey()
    expect(indicator(answer, 'pages.document.active')).toMatchObject({ value: 3, complete: true, approximate: true })
    expect(indicator(answer, 'pages.document.inactive')).toMatchObject({ value: 1 })
    expect(indicator(answer, 'pages.issue.active')).toMatchObject({ value: 1 })
    expect(indicator(answer, 'home')?.value).toBe(Buffer.byteLength('start here: [[Linked subject]] [[repo:github.com/o/r]]'))
    expect(indicator(answer, 'home')?.items[0]).toEqual({ label: 'keywords it links', value: 2, detail: null })
    expect(indicator(answer, 'largestPages')?.items[0]?.label).toBe('Lonely record')
    // A prefixed keyword is a search keyword, not a missing page.
    const wanted = indicator(answer, 'wantedTitles')!
    expect(wanted.items.map((item) => item.label)).toEqual(['not written yet'])
    expect(wanted).toMatchObject({ value: 1, complete: true, approximate: true })
    expect(indicator(answer, 'busyKeywords')?.items[0]).toMatchObject({ label: 'repo:github.com/o/r', value: 4 })
    // Linked by Home: not unlinked. Nobody links the record or Home itself.
    const unlinked = indicator(answer, 'unlinkedRecentDocuments')!
    expect(unlinked.items.map((item) => item.label).sort()).toEqual(['Home', 'Lonely record'])
    expect(unlinked).toMatchObject({ value: 2, approximate: true })
    expect(home).toBeTruthy()
  })

  it('reads the review time off the guide only when one was left there, and says what it is', async () => {
    use(used)
    const guide = (await write('Growing the contents', 'the guide')) as { pageId: string }
    const none = await survey()
    expect(indicator(none, 'lastReview')).toMatchObject({ value: null, items: [] })
    expect(indicator(none, 'lastReview')?.note).toMatch(/^unknown: no review has been recorded/)

    const left = (await call('Mutation', 'commentOnPage', { pageId: guide.pageId, body: 'reviewed: 3 calls to reach X' })) as {
      commentSk: string
    }
    const after = await survey()
    const review = indicator(after, 'lastReview')!
    expect(review.value).toBeNull()
    expect(review.items).toEqual([{ label: 'newest comment on the guide', value: null, detail: left.commentSk.split('#')[0] }])
    expect(review.note).toMatch(/not necessarily a review/)
  })

  it('does not take a summary posted with an edit of the guide for a review (#189)', async () => {
    use(empty)
    // A guide created and then edited with a summary each time: no review in it.
    const guide = (await call('Mutation', 'writePage', {
      title: '目次の育て方',
      content: 'the guide',
      type: 'document',
      comment: '個人用 wiki に目次の運用ガイドを導入。',
    })) as { pageId: string; revisionId: string }
    let revisionId = guide.revisionId
    for (let n = 0; n < 12; n += 1) {
      const edited = (await call('Mutation', 'writePage', {
        pageId: guide.pageId,
        expectedRevisionId: revisionId,
        content: `the guide, edit ${n}`,
        comment: `edit ${n}`,
      })) as { revisionId: string }
      revisionId = edited.revisionId
    }
    const summariesOnly = indicator(await survey(), 'lastReview')!
    expect(summariesOnly).toMatchObject({ value: null, items: [] })
    expect(summariesOnly.note).toMatch(/^unknown: no review has been recorded/)
    expect(summariesOnly.basis).toMatch(/a summary posted with an edit of the guide is not counted/)
  })

  it('finds a comment of its own on the guide behind a run of edit summaries', async () => {
    use(empty)
    const guide = (await call('Query', 'readPage', { title: '目次の育て方' })) as { pageId: string; currentRevisionId: string }
    const left = (await call('Mutation', 'commentOnPage', { pageId: guide.pageId, body: 'reviewed: nothing to move yet' })) as {
      commentSk: string
    }
    let revisionId = guide.currentRevisionId
    for (let n = 0; n < 12; n += 1) {
      const edited = (await call('Mutation', 'writePage', {
        pageId: guide.pageId,
        expectedRevisionId: revisionId,
        content: `the guide, later edit ${n}`,
        comment: `later edit ${n}`,
      })) as { revisionId: string }
      revisionId = edited.revisionId
    }
    const review = indicator(await survey(), 'lastReview')!
    expect(review.items).toEqual([{ label: 'newest comment on the guide', value: null, detail: left.commentSk.split('#')[0] }])
    expect(review.note).toMatch(/a comment of its own/)
  })

  it('names the pages whose comments ran past their body, and drops one once its body takes them in (#170)', async () => {
    use(pastBody)
    const log = (await write('Running log', 'the plan', 'issue')) as { pageId: string; revisionId: string }
    const notes = (await write('Source notes', 'what was found')) as { pageId: string; revisionId: string }
    for (let n = 0; n < 4; n += 1) await call('Mutation', 'commentOnPage', { pageId: log.pageId, body: `progress ${n}` })
    for (let n = 0; n < 3; n += 1) await call('Mutation', 'commentOnPage', { pageId: notes.pageId, body: `found ${n}` })
    // Three summaries posted with edits: three active comments, none past the body.
    let edited = (await write('Tidied', 'v0')) as { pageId: string; revisionId: string }
    for (let n = 1; n <= 3; n += 1) {
      edited = (await call('Mutation', 'writePage', {
        pageId: edited.pageId,
        expectedRevisionId: edited.revisionId,
        content: `v${n}`,
        comment: `edit ${n}`,
      })) as { pageId: string; revisionId: string }
    }
    // A hidden comment is not one past the body, and does not take up a row read.
    const hidden = (await call('Mutation', 'commentOnPage', { pageId: notes.pageId, body: 'withdrawn' })) as { commentSk: string }
    await call('Mutation', 'setCommentStatus', { pageId: notes.pageId, commentSks: [hidden.commentSk], status: 'inactive' })

    // Only this test's pages are looked at: other tests may have left pages in this
    // wiki, all changed before these, which are read first, newest first.
    const own = (answer: Indicator) =>
      answer.items.filter((item) => ['Running log', 'Source notes', 'Tidied'].includes(item.label.replace(/^#\d+ /, '')))
    const before = indicator(await survey(), 'pagesPastBody')!
    expect(before).toMatchObject({ approximate: true })
    expect(own(before)).toEqual([
      { label: expect.stringMatching(/^#\d+ Running log$/), value: 4, detail: null },
      { label: 'Source notes', value: 3, detail: null },
    ])

    await call('Mutation', 'writePage', {
      pageId: log.pageId,
      expectedRevisionId: log.revisionId,
      content: 'the plan, and where the progress has got to',
    })
    const after = indicator(await survey(), 'pagesPastBody')!
    expect(own(after).map((item) => item.label)).toEqual(['Source notes'])
  })

  it('lists every page past its body once across calls by cursor, each call that step alone (#210)', async () => {
    // The same wiki as the other pagesPastBody tests, in whatever order they run:
    // what they left there may be listed too, and only these pages are checked for.
    use(pastBody)
    const titles: string[] = []
    for (let n = 0; n < 12; n += 1) {
      const title = `Walked ${String(n).padStart(2, '0')}`
      titles.push(title)
      const opened = (await write(title, 'the plan', n % 2 === 0 ? 'issue' : 'document')) as { pageId: string }
      for (let c = 0; c < 3; c += 1) await call('Mutation', 'commentOnPage', { pageId: opened.pageId, body: `progress ${c}` })
    }
    // These twelve are the newest, so the first call stops at five of them.
    const first = indicator(await survey(), 'pagesPastBody')!
    expect(first).toMatchObject({ value: 5, outOf: 5, complete: false })
    expect(first.cursor).toEqual(expect.any(String))

    const listed = first.items.map((item) => item.label.replace(/^#\d+ /, ''))
    let cursor = first.cursor
    for (let call_ = 0; cursor && call_ < 10; call_ += 1) {
      const rest = (await call('Query', 'surveyWiki', { pastBodyCursor: cursor })) as unknown as Survey
      // That step alone: no other indicator read again, nothing named as not measured.
      expect(rest.indicators.map((entry) => entry.name)).toEqual(['pagesPastBody'])
      expect(rest.notMeasured).toEqual([])
      listed.push(...rest.indicators[0]!.items.map((item) => item.label.replace(/^#\d+ /, '')))
      cursor = rest.indicators[0]!.cursor
    }
    expect(cursor).toBeNull()
    // Nothing listed twice, and each of these twelve listed once.
    expect(new Set(listed).size).toBe(listed.length)
    expect(listed.filter((label) => titles.includes(label)).sort()).toEqual(titles)
  })

  it('refuses a pastBodyCursor that is not one that step handed back, whatever else it is', async () => {
    use(pastBody)
    const refused = /^invalid: this cursor is not one pagesPastBody handed back/
    // Six pages past their body, newer than any another test left: one more than a
    // call lists, so the survey hands back a cursor to take apart whatever else is here.
    for (let n = 0; n < 6; n += 1) {
      const opened = (await write(`Refused ${n}`, 'the plan')) as { pageId: string }
      for (let c = 0; c < 3; c += 1) await call('Mutation', 'commentOnPage', { pageId: opened.pageId, body: `progress ${c}` })
    }
    const first = indicator(await survey(), 'pagesPastBody')!
    expect(first.cursor).toEqual(expect.any(String))
    const envelope = JSON.parse(Buffer.from(first.cursor!.slice(1), 'base64').toString('utf8')) as { ref: string; k: unknown }
    const reseal = (k: unknown) => '!' + Buffer.from(JSON.stringify({ ref: envelope.ref, k })).toString('base64')
    // A cursor this workspace issued for another listing.
    const listing = (await call('Query', 'listDerivedPages', { list: 'recent', limit: 1 })) as { cursor?: string | null }
    expect(listing.cursor).toEqual(expect.any(String))
    for (const cursor of [
      listing.cursor!,
      // Damaged, or never an envelope at all: no older form of this cursor exists to start over from.
      'not-a-cursor',
      first.cursor!.slice(0, -4),
      // This step's envelope, holding something else.
      reseal({ pastBodyBefore: 'not a key' }),
      reseal({ pastBodyBefore: (envelope.k as { pastBodyBefore: string }).pastBodyBefore, more: 1 }),
      reseal('2026-11-14T00:00:00.000Z#page'),
    ]) {
      await expect(call('Query', 'surveyWiki', { pastBodyCursor: cursor })).rejects.toThrow(refused)
    }
  })

  it('says a count is not complete when it reached its bound, rather than reading on', async () => {
    use(used)
    proxy.rewriteRequest = (event, body) => {
      if (event.operation !== 'Query' || body.Select !== 'COUNT') return undefined
      return { ...body, Limit: 1 }
    }
    const answer = await survey()
    // Three active documents and more, read one row at a time, two queries at most.
    expect(indicator(answer, 'pages.document.active')).toMatchObject({ value: 2, complete: false })
    expect(indicator(answer, 'pages.issue.active')).toMatchObject({ value: 1 })
  })

  it('names a step it ran out of time for, answers the rest, and stays inside its deadline', async () => {
    use(used)
    process.env.SURVEY_DEADLINE_MS_OVERRIDE = '2500'
    proxy.onRequest = async (event) => {
      if (event.operation === 'Query' && event.body?.IndexName === 'bySize') await new Promise((done) => setTimeout(done, 6_000))
    }
    const began = Date.now()
    const answer = await survey()
    // Answered at the deadline, not after the held query.
    expect(Date.now() - began).toBeLessThan(5_000)
    expect(indicator(answer, 'pages.document.active')).toBeDefined()
    expect(indicator(answer, 'home')).toBeDefined()
    expect(indicator(answer, 'largestPages')).toBeUndefined()
    expect(answer.notMeasured).toEqual(
      expect.arrayContaining([{ name: 'largestPages', why: 'out of time: the survey reached its deadline before this' }]),
    )
  })

  it('names a step that failed, logs why, and answers the rest', async () => {
    use(used)
    proxy.onRequest = (event) => {
      if (event.operation === 'Query' && event.body?.IndexName === 'byWanted') {
        return { status: 400, type: 'com.amazonaws.dynamodb.v20120810#ValidationException', message: 'injected' }
      }
      return undefined
    }
    const errors: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      errors.push(String(line))
    })
    let answer: Survey
    try {
      answer = await survey()
    } finally {
      spy.mockRestore()
    }
    expect(indicator(answer, 'wantedTitles')).toBeUndefined()
    expect(answer.notMeasured).toEqual(
      expect.arrayContaining([{ name: 'wantedTitles', why: 'could not be read; the log says why' }]),
    )
    expect(indicator(answer, 'busyKeywords')).toBeDefined()
    expect(errors.some((line) => line.includes('survey.step_failed') && line.includes('wantedTitles'))).toBe(true)
  })

  it('answers with a fixed number of indicators and examples, however many pages there are', async () => {
    use(used)
    for (let n = 0; n < 8; n += 1) await write(`Filler ${n}`, `[[Wanted ${n}]]`)
    const answer = await survey()
    expect(answer.indicators).toHaveLength(12)
    for (const entry of answer.indicators) expect(entry.items.length).toBeLessThanOrEqual(5)
  })
})
