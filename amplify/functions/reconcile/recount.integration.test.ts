import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { WORKSPACE_ID } from '../../shared/constants'
import { keywordPk, keywordStatSk, linkedSk, vocabularyPk, wantedPk, workspacePageId } from '../../shared/keys'
import { localAvailable, localClient, useLocalEnvironment } from '../../testing/local'
import { createTables, dropTables, tableEnvironment, tableName } from '../../testing/tables'

/**
 * The two-look recount of the keyword tallies, against a real DynamoDB (#121).
 *
 * A count that disagrees with its rows is written down at one look and
 * corrected only at a second, a grace window later, if neither the version nor
 * the rows have moved. These pin that, and what the correction settles.
 *
 * They have tables of their own because a pass reads every `KeywordStat` row
 * in the workspace and makes a query for each: sharing the page tests' tables
 * made each pass read some 440 rows to check one or two, and under a full
 * parallel run of the integration suite that alone approached the sixty-second
 * budget of a test (#178).
 */
const suffix = `rct${Date.now()}`
const available = await localAvailable()
const direct = DynamoDBDocumentClient.from(localClient())
const env = tableEnvironment(suffix)
const ref = 'workspace-ref-recount'
const who = { actorId: 'member-1' }

type Pages = typeof import('../shared/pages')
type Reads = typeof import('../shared/page-reads')
let pages: Pages
let reads: Reads
let recountKeywordStats: (
  now: string,
  cutoff: string,
  deadline: number,
) => Promise<{ examined: number; observed: number; corrected: number; rowsFailed: number; drained: boolean }>

beforeAll(async () => {
  if (!available) return
  await createTables(localClient(), suffix)
  useLocalEnvironment(env)
  pages = await import('../shared/pages')
  reads = await import('../shared/page-reads')
  ;({ recountKeywordStats } = (await import('./handler')) as never)
})

afterAll(async () => {
  if (!available) return
  await dropTables(localClient(), suffix)
})

const unique = (label: string) => `${label}-${Math.random().toString(36).slice(2, 8)}`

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
